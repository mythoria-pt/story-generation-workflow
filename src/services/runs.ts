/**
 * Runs Service
 * Handles database operations for story generation runs and steps
 */

import { eq, and, sql, gte, lte, gt, or, asc, isNull, lt, inArray } from 'drizzle-orm';
import { isStoryCreatedEligible } from './story-created-eligibility.js';
import { getWorkflowsDatabase } from '@/db/workflows-db.js';
import { storyGenerationRuns, storyGenerationSteps } from '@/db/workflows-db.js';
import { logger } from '@/config/logger.js';

export interface RunUpdate {
  status?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'blocked' | undefined;
  currentStep?: string | undefined;
  failureStage?: string | undefined;
  failureCode?: string | undefined;
  errorMessage?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
  gcpWorkflowExecution?: string | undefined;
  expectedWorkflowExecution?: string | undefined;
}

const terminalStatuses = ['completed', 'failed', 'cancelled', 'blocked'];

export class RunExecutionConflictError extends Error {
  constructor() {
    super('Workflow execution has been superseded');
  }
}

export interface StepResult {
  status: 'pending' | 'running' | 'completed' | 'failed';
  result?: unknown;
  error?: string;
}

const normalizeFailureStage = (value?: string | null): string =>
  value
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'unknown';

const normalizeFailureCode = (value?: string | null): string => {
  const normalized = value?.toLowerCase() || '';
  if (/chapter not found|chapter_not_persisted/.test(normalized)) {
    return 'chapter_persistence_race';
  }
  if (/audiobook incomplete|expected chapters|generated chapters/.test(normalized)) {
    return 'incomplete_output';
  }
  if (/ghostscript|puppeteer|pdf generation|render.*pdf/.test(normalized)) {
    return 'pdf_generation_failed';
  }
  if (/quality.?check|print qa|qa route/.test(normalized)) return 'qa_failed';
  if (/storage|gcs|upload/.test(normalized)) return 'storage_failed';
  if (/email|notification|delivery/.test(normalized)) return 'delivery_failed';
  if (/timeout|timed out|deadline/.test(normalized)) return 'timeout';
  if (/rate.?limit|too many requests/.test(normalized)) return 'rate_limited';
  if (/quota|resource exhausted/.test(normalized)) return 'quota_exhausted';
  if (/safety|content policy|moderation/.test(normalized)) return 'safety_blocked';
  if (/auth|credential|permission|forbidden|unauthorized/.test(normalized)) return 'auth_error';
  if (/invalid|validation|schema/.test(normalized)) return 'invalid_input';
  if (/provider|upstream|service unavailable/.test(normalized)) return 'provider_error';
  return 'unknown_failure';
};

export class RunStoryConflictError extends Error {
  constructor(
    readonly runId: string,
    readonly existingStoryId: string,
    readonly requestedStoryId: string,
  ) {
    super(`Run ${runId} already belongs to story ${existingStoryId}`);
    this.name = 'RunStoryConflictError';
  }
}

export class RunsService {
  private db = getWorkflowsDatabase();

  /**
   * Create a new story generation run
   */
  async createRun(storyId: string, runId: string, gcpWorkflowExecution?: string) {
    try {
      const runData = {
        runId,
        storyId,
        gcpWorkflowExecution,
        status: 'queued' as const,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const [createdRun] = await this.db.insert(storyGenerationRuns).values(runData).returning();

      if (!createdRun) {
        throw new Error(`Failed to create run: ${runId}`);
      }

      logger.info('Run created successfully', {
        runId,
        storyId,
        status: createdRun.status,
      });

      return createdRun;
    } catch (error) {
      logger.error('Failed to create run', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        storyId,
      });
      throw error;
    }
  }

  /** Reserve a queued run before starting an external workflow execution. */
  async reserveRun(storyId: string, runId: string, metadata?: Record<string, unknown>) {
    const now = new Date().toISOString();
    const [created] = await this.db
      .insert(storyGenerationRuns)
      .values({
        runId,
        storyId,
        status: 'queued',
        ...(metadata ? { metadata } : {}),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: storyGenerationRuns.runId })
      .returning();
    if (created) return { reserved: true as const, run: created };

    const existing = await this.getRun(runId);
    if (!existing) throw new Error(`Failed to read run after reservation conflict: ${runId}`);
    if (existing.storyId !== storyId) {
      throw new RunStoryConflictError(runId, existing.storyId, storyId);
    }
    return { reserved: false as const, run: existing };
  }

  async reclaimSelfPrintDispatch(runId: string) {
    const now = Date.now();
    const [lease] = await this.db
      .update(storyGenerationRuns)
      .set({ updatedAt: new Date(now).toISOString() })
      .where(
        and(
          eq(storyGenerationRuns.runId, runId),
          eq(storyGenerationRuns.status, 'queued'),
          isNull(storyGenerationRuns.gcpWorkflowExecution),
          lt(storyGenerationRuns.updatedAt, new Date(now - 90_000).toISOString()),
        ),
      )
      .returning({ runId: storyGenerationRuns.runId });
    return Boolean(lease);
  }

  async linkSelfPrintExecution(runId: string, executionId: string) {
    const [linked] = await this.db
      .update(storyGenerationRuns)
      .set({ gcpWorkflowExecution: executionId, updatedAt: new Date().toISOString() })
      .where(
        and(eq(storyGenerationRuns.runId, runId), isNull(storyGenerationRuns.gcpWorkflowExecution)),
      )
      .returning({ executionId: storyGenerationRuns.gcpWorkflowExecution });
    return linked?.executionId || (await this.getRun(runId))?.gcpWorkflowExecution || executionId;
  }

  /** Atomically allow only the first workflow execution to start a run. */
  async claimRun(storyId: string, runId: string, gcpWorkflowExecution?: string) {
    const now = new Date().toISOString();
    const [claimedRun] = await this.db
      .insert(storyGenerationRuns)
      .values({
        runId,
        storyId,
        gcpWorkflowExecution,
        status: 'running',
        currentStep: 'generate_outline',
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: storyGenerationRuns.runId,
        set: {
          ...(gcpWorkflowExecution ? { gcpWorkflowExecution } : {}),
          status: 'running',
          currentStep: 'generate_outline',
          failureStage: null,
          failureCode: null,
          errorMessage: null,
          startedAt: now,
          endedAt: null,
          updatedAt: now,
        },
        setWhere: sql`${storyGenerationRuns.storyId} = ${storyId} and ${storyGenerationRuns.status} = ${'queued'}`,
      })
      .returning();

    if (claimedRun) {
      logger.info('Run claimed', { runId, storyId });
      return { claimed: true as const, run: claimedRun };
    }

    const existingRun = await this.getRun(runId);
    if (!existingRun) throw new Error(`Failed to read run after claim conflict: ${runId}`);
    if (existingRun.storyId !== storyId) {
      throw new RunStoryConflictError(runId, existingRun.storyId, storyId);
    }

    logger.info('Duplicate workflow did not claim run', {
      runId,
      storyId,
      status: existingRun.status,
    });
    return { claimed: false as const, run: existingRun };
  }

  async claimPremiumResume(
    storyId: string,
    runId: string,
    prior: { status: 'running' | 'failed' | 'blocked'; updatedAt: string },
    gcpWorkflowExecution: string,
  ) {
    const [run] = await this.db
      .update(storyGenerationRuns)
      .set({
        status: 'running',
        currentStep: 'premium_storyboard',
        gcpWorkflowExecution,
        endedAt: null,
        failureStage: null,
        failureCode: null,
        errorMessage: null,
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(storyGenerationRuns.storyId, storyId),
          eq(storyGenerationRuns.runId, runId),
          eq(storyGenerationRuns.status, prior.status),
          eq(storyGenerationRuns.updatedAt, prior.updatedAt),
        ),
      )
      .returning();
    return run;
  }

  /**
   * Create run if it doesn't exist, otherwise return existing run
   */
  async createOrGetRun(storyId: string, runId: string, gcpWorkflowExecution?: string) {
    try {
      // First try to get existing run
      const existingRun = await this.getRun(runId);
      if (existingRun) {
        logger.debug('Run already exists', { runId, storyId });
        return existingRun;
      }

      // Create new run if it doesn't exist
      const [createdRun] = await this.db
        .insert(storyGenerationRuns)
        .values({
          runId,
          storyId,
          gcpWorkflowExecution,
          status: 'queued' as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        .onConflictDoNothing({ target: storyGenerationRuns.runId })
        .returning();
      if (createdRun) return createdRun;

      const concurrentRun = await this.getRun(runId);
      if (!concurrentRun) throw new Error(`Failed to create or get run: ${runId}`);
      if (concurrentRun.storyId !== storyId) {
        throw new RunStoryConflictError(runId, concurrentRun.storyId, storyId);
      }
      return concurrentRun;
    } catch (error) {
      logger.error('Failed to create or get run', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        storyId,
      });
      throw error;
    }
  }

  /**
   * Update a story generation run
   */ async updateRun(runId: string, updates: RunUpdate) {
    try {
      const existingRun = await this.getRun(runId);
      if (!existingRun) {
        throw new Error(`Run not found: ${runId}`);
      }
      if (
        updates.expectedWorkflowExecution &&
        existingRun.gcpWorkflowExecution !== updates.expectedWorkflowExecution
      )
        throw new RunExecutionConflictError();
      if (
        updates.status &&
        existingRun.status !== updates.status &&
        terminalStatuses.includes(existingRun.status)
      )
        return existingRun;

      const updatedRun = await this.writeRun(this.db, existingRun, updates);
      if (updatedRun) return updatedRun;

      const current = await this.getRun(runId);
      if (
        updates.expectedWorkflowExecution &&
        current?.gcpWorkflowExecution !== updates.expectedWorkflowExecution
      )
        throw new RunExecutionConflictError();
      if (current && terminalStatuses.includes(current.status)) return current;
      throw new Error(`Run not found: ${runId}`);
    } catch (error) {
      logger.error('Failed to update run', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        updates,
      });
      throw error;
    }
  }

  async updateAudiobookRun(
    runId: string,
    storyId: string,
    updates: RunUpdate,
    persistStory: () => Promise<unknown>,
  ) {
    return this.db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(storyGenerationRuns)
        .where(eq(storyGenerationRuns.runId, runId))
        .for('update');
      if (!run || run.storyId !== storyId) return null;
      if (terminalStatuses.includes(run.status)) return run;

      // Serialize callbacks around the core story write. A completed run always has its output.
      await persistStory();
      return this.writeRun(tx, run, updates);
    });
  }

  private async writeRun(
    db: Pick<ReturnType<typeof getWorkflowsDatabase>, 'update'>,
    existingRun: typeof storyGenerationRuns.$inferSelect,
    updates: RunUpdate,
  ) {
    const updateData: Omit<Partial<typeof storyGenerationRuns.$inferInsert>, 'endedAt'> & {
      endedAt?: string | ReturnType<typeof sql>;
    } = {
      updatedAt: new Date().toISOString(),
    };

    if (updates.status) {
      updateData.status = updates.status;

      if (updates.status === 'running' && !existingRun.startedAt) {
        updateData.startedAt = updates.startedAt || new Date().toISOString();
      }

      if (terminalStatuses.includes(updates.status)) {
        updateData.endedAt =
          existingRun.status === updates.status && existingRun.endedAt
            ? existingRun.endedAt
            : sql`coalesce(${storyGenerationRuns.endedAt}, ${updates.endedAt || new Date().toISOString()}::timestamptz)`;
      }

      if (updates.status === 'failed') {
        updateData.failureStage =
          updates.failureStage ||
          existingRun.failureStage ||
          normalizeFailureStage(updates.currentStep || existingRun.currentStep);
        updateData.failureCode =
          updates.failureCode ||
          existingRun.failureCode ||
          normalizeFailureCode(updates.errorMessage || existingRun.errorMessage);
      }
    }

    if (updates.startedAt && !existingRun.startedAt) {
      updateData.startedAt = updates.startedAt;
    }

    if (updates.gcpWorkflowExecution) {
      updateData.gcpWorkflowExecution = updates.gcpWorkflowExecution;
    }

    if (updates.currentStep) {
      updateData.currentStep = updates.currentStep;
    }

    if (updates.failureStage) {
      updateData.failureStage = updates.failureStage;
    }

    if (updates.failureCode) {
      updateData.failureCode = updates.failureCode;
    }

    if (updates.errorMessage) {
      updateData.errorMessage = updates.errorMessage;
    }

    if (updates.metadata) {
      const currentMetadata =
        existingRun.metadata && typeof existingRun.metadata === 'object'
          ? (existingRun.metadata as Record<string, unknown>)
          : {};
      updateData.metadata = {
        ...currentMetadata,
        ...updates.metadata,
      };
    }

    const [updatedRun] = await db
      .update(storyGenerationRuns)
      .set(updateData)
      .where(
        and(
          eq(storyGenerationRuns.runId, existingRun.runId),
          updates.status
            ? or(
                inArray(storyGenerationRuns.status, ['queued', 'running']),
                eq(storyGenerationRuns.status, updates.status),
              )
            : undefined,
          updates.expectedWorkflowExecution
            ? eq(storyGenerationRuns.gcpWorkflowExecution, updates.expectedWorkflowExecution)
            : undefined,
        ),
      )
      .returning();

    return updatedRun;
  }

  /**
   * Get a story generation run by ID
   */
  async getRun(runId: string) {
    try {
      const [run] = await this.db
        .select()
        .from(storyGenerationRuns)
        .where(eq(storyGenerationRuns.runId, runId));

      return run || null;
    } catch (error) {
      logger.error('Failed to get run', {
        error: error instanceof Error ? error.message : String(error),
        runId,
      });
      throw error;
    }
  }

  async getStoryCreatedCandidate(runId: string) {
    const run = await this.getRun(runId);
    if (!run || run.status !== 'completed' || !run.endedAt) return null;
    const steps = run.metadata == null ? await this.getRunSteps(runId) : [];
    if (!isStoryCreatedEligible(run.metadata, steps)) return null;
    return {
      runId: run.runId,
      storyId: run.storyId,
      completedAt: new Date(run.endedAt).toISOString(),
    };
  }

  async listStoryCreatedCandidates(input: {
    from: string;
    to: string;
    limit: number;
    after?: { completedAt: string; runId: string };
  }) {
    const position = input.after;
    const rows = await this.db
      .select()
      .from(storyGenerationRuns)
      .where(
        and(
          eq(storyGenerationRuns.status, 'completed'),
          gte(storyGenerationRuns.endedAt, input.from),
          lte(storyGenerationRuns.endedAt, input.to),
          position
            ? or(
                gt(storyGenerationRuns.endedAt, position.completedAt),
                and(
                  eq(storyGenerationRuns.endedAt, position.completedAt),
                  gt(storyGenerationRuns.runId, position.runId),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(asc(storyGenerationRuns.endedAt), asc(storyGenerationRuns.runId))
      .limit(input.limit + 1);
    const page = rows.slice(0, input.limit);
    const candidates = [];
    for (const run of page) {
      const steps = run.metadata == null ? await this.getRunSteps(run.runId) : [];
      if (run.endedAt && isStoryCreatedEligible(run.metadata, steps)) {
        candidates.push({
          runId: run.runId,
          storyId: run.storyId,
          completedAt: new Date(run.endedAt).toISOString(),
        });
      }
    }
    const last = page.at(-1);
    return {
      candidates,
      after:
        rows.length > input.limit && last?.endedAt
          ? { completedAt: last.endedAt, runId: last.runId }
          : null,
    };
  }

  /**
   * Get all steps for a run
   */
  async getRunSteps(runId: string) {
    try {
      const steps = await this.db
        .select()
        .from(storyGenerationSteps)
        .where(eq(storyGenerationSteps.runId, runId));

      return steps;
    } catch (error) {
      logger.error('Failed to get run steps', {
        error: error instanceof Error ? error.message : String(error),
        runId,
      });
      throw error;
    }
  }

  /**
   * Store the result of a workflow step
   */ async storeStepResult(runId: string, stepName: string, stepResult: StepResult) {
    try {
      const stepData = {
        runId,
        stepName,
        status: stepResult.status,
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        startedAt: null as string | null,
        endedAt: null as string | null,
        detailJson: null as unknown,
      };

      if (stepResult.status === 'running') {
        stepData.startedAt = new Date().toISOString();
      }

      if (['completed', 'failed'].includes(stepResult.status)) {
        stepData.endedAt = new Date().toISOString();
      }

      if (stepResult.result) {
        stepData.detailJson = stepResult.result;
      }

      // Upsert step record
      const existingStep = await this.db
        .select()
        .from(storyGenerationSteps)
        .where(
          and(eq(storyGenerationSteps.runId, runId), eq(storyGenerationSteps.stepName, stepName)),
        );

      if (existingStep.length > 0) {
        // Update existing step
        await this.db
          .update(storyGenerationSteps)
          .set(stepData)
          .where(
            and(eq(storyGenerationSteps.runId, runId), eq(storyGenerationSteps.stepName, stepName)),
          );
      } else {
        // Insert new step
        stepData.createdAt = new Date().toISOString();
        await this.db.insert(storyGenerationSteps).values(stepData);
      }
    } catch (error) {
      logger.error('Failed to store step result', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        stepName,
        stepResult,
      });
      throw error;
    }
  }

  /**
   * Get a specific step result
   */
  async getStepResult(runId: string, stepName: string) {
    try {
      const [step] = await this.db
        .select()
        .from(storyGenerationSteps)
        .where(
          and(eq(storyGenerationSteps.runId, runId), eq(storyGenerationSteps.stepName, stepName)),
        );

      return step || null;
    } catch (error) {
      logger.error('Failed to get step result', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        stepName,
      });
      throw error;
    }
  }

  /**
   * Delete a specific step result (used to clear stale data before retries)
   */
  async deleteStepResult(runId: string, stepName: string) {
    try {
      await this.db
        .delete(storyGenerationSteps)
        .where(
          and(eq(storyGenerationSteps.runId, runId), eq(storyGenerationSteps.stepName, stepName)),
        );
    } catch (error) {
      logger.error('Failed to delete step result', {
        error: error instanceof Error ? error.message : String(error),
        runId,
        stepName,
      });
      throw error;
    }
  }
}
