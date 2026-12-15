/**
 * Internal API Routes
 * Endpoints for story generation run management and workflow coordination
 */

import { Router, Request, Response } from 'express';
import { premiumAudiobookRouter } from './premium-audiobook.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { logger } from '@/config/logger.js';
import { RunExecutionConflictError, RunStoryConflictError, RunsService } from '@/services/runs.js';
import { TTSService } from '@/services/tts.js';
import { ProgressTrackerService } from '@/services/progress-tracker.js';
import { StoryService } from '@/services/story.js';
import { ChapterNotPersistedError, ChaptersService } from '@/services/chapters.js';
import { serializeError } from '@/utils/errorHandling.js';
import type { OutlineData } from '@/types/database.js';
import { analyticsReconciliationService } from '@/services/analytics.js';
import { schedulerAuth } from '@/middleware/schedulerAuth.js';
import { apiKeyAuth } from '@/middleware/apiKeyAuth.js';
import { getTTSHttpError, isTTSGenerationError } from '@/services/tts-errors.js';
import { StoryTextService } from '@/services/story-text.js';
import {
  findPremiumSelfPrintFunding,
  readPremiumSelfPrintSource,
} from '@/services/premium-self-print.js';
import {
  cleanPremiumTerminalDrafts,
  hasPremiumStoryMarker,
  markPremiumTerminalFailure,
  resolvePremiumTerminalStatus,
  verifyPremiumClaim,
} from '@/services/premium-book.js';
import {
  hasPremiumMarker,
  PremiumBookError,
  PREMIUM_BOOK_TYPE,
} from '@/services/premium-book-contract.js';

const router = Router();
router.use('/audiobook/premium', premiumAudiobookRouter);
const analyticsReference = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 12);

// Initialize services
const runsService = new RunsService();
const ttsService = new TTSService();
const progressTracker = new ProgressTrackerService();
const storyService = new StoryService();
const chaptersService = new ChaptersService();

const textRunSchema = z.object({ runId: z.string().uuid() });
router.post('/runs/:runId/text/:operation', apiKeyAuth, async (req, res) => {
  try {
    const { runId } = textRunSchema.parse(req.params);
    const operation = z.enum(['plan', 'advance']).parse(req.params.operation);
    const service = new StoryTextService();
    if (operation === 'plan') {
      res.json(await service.plan(runId));
      return;
    }
    const { chapterNumber } = z
      .object({ chapterNumber: z.number().int().positive() })
      .strict()
      .parse(req.body);
    res.json(await service.advance(runId, chapterNumber));
  } catch (error) {
    const status =
      error instanceof z.ZodError ? 400 : ((error as { status?: number }).status ?? 500);
    logger.error('Story text advancement failed', { status, runId: req.params.runId });
    res.status(status).json({
      success: false,
      error:
        status === 422 ? 'Story text blocked by safety policy' : 'Story text advancement failed',
      code: (error as { code?: string }).code,
    });
  }
});

// Request schemas
const UpdateRunRequestSchema = z.object({
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled', 'blocked']).optional(),
  currentStep: z.string().optional(),
  failureStage: z.string().trim().max(120).optional(),
  failureCode: z.string().trim().max(120).optional(),
  errorMessage: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  storyId: z.string().uuid().optional(), // Added to support creating missing runs
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  expectedWorkflowExecution: z.string().max(255).optional(),
});

const ClaimRunRequestSchema = z.object({
  storyId: z.string().uuid(),
  gcpWorkflowExecution: z.string().max(255).optional(),
  bookType: z.literal(PREMIUM_BOOK_TYPE).nullish(),
});

function authorizePremiumRunWrite(req: Request, res: Response): boolean {
  let authorized = false;
  apiKeyAuth(req, res, () => {
    authorized = true;
  });
  return authorized;
}

const StoreOutlineRequestSchema = z.object({
  outline: z.record(z.string(), z.unknown()),
});

const StoreChapterRequestSchema = z.object({
  chapterNumber: z.number().int().positive(),
  chapter: z.string(),
  imagePrompts: z.array(z.string()).optional(),
  chapterTitle: z.string(), // Add chapter title
});

const StoreImageRequestSchema = z.object({
  chapterNumber: z.number().int().positive().optional(),
  chapterId: z.string().uuid().optional(),
  chapterVersion: z.number().int().positive().optional(),
  imageType: z.enum(['front_cover', 'back_cover', 'chapter']),
  imageUrl: z.string().url(),
  filename: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

/**
 * GET /internal/auth/status
 * Returns whether the API key is configured (no secret value leakage)
 */
router.get('/auth/status', async (_req, res) => {
  const raw = process.env.STORY_GENERATION_WORKFLOW_API_KEY || '';
  const trimmed = raw.trim();
  res.json({
    success: true,
    apiKeyConfigured: trimmed.length > 0,
    keyLength: trimmed.length,
  });
});

const candidateTime = z.iso.datetime({ offset: true });
const candidateCursor = z.object({
  from: candidateTime,
  to: candidateTime,
  after: z.object({
    completedAt: z
      .string()
      .max(80)
      .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/),
    runId: z.string().uuid(),
  }),
});

router.get('/notifications/story-created-candidates', apiKeyAuth, async (req, res) => {
  try {
    const query = z
      .object({
        from: candidateTime.optional(),
        to: candidateTime.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(100),
        cursor: z.string().max(2048).optional(),
      })
      .parse(req.query);
    let cursor: z.infer<typeof candidateCursor> | undefined;
    if (query.cursor) {
      try {
        cursor = candidateCursor.parse(
          JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')),
        );
      } catch {
        res.status(400).json({ error: 'Invalid cursor' });
        return;
      }
    }
    if (
      cursor &&
      ((query.from && query.from !== cursor.from) || (query.to && query.to !== cursor.to))
    ) {
      res.status(400).json({ error: 'Cursor does not match time window' });
      return;
    }
    const to = cursor?.to ?? query.to ?? new Date().toISOString();
    const from =
      cursor?.from ?? query.from ?? new Date(Date.parse(to) - 7 * 86400000).toISOString();
    if (Date.parse(from) > Date.parse(to)) {
      res.status(400).json({ error: 'Invalid time window' });
      return;
    }
    const result = await runsService.listStoryCreatedCandidates({
      from,
      to,
      limit: query.limit,
      ...(cursor ? { after: cursor.after } : {}),
    });
    const nextCursor = result.after
      ? Buffer.from(JSON.stringify({ from, to, after: result.after })).toString('base64url')
      : null;
    res.json({ candidates: result.candidates, nextCursor });
  } catch (error) {
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid candidate query' });
      return;
    }
    logger.error('Failed to list story notification candidates', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to list candidates' });
  }
});

router.get('/notifications/story-created-candidates/:runId', apiKeyAuth, async (req, res) => {
  const parsed = z.string().uuid().safeParse(req.params.runId);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid runId' });
    return;
  }
  try {
    const candidate = await runsService.getStoryCreatedCandidate(parsed.data);
    if (!candidate) {
      res.status(404).json({ error: 'Candidate not found' });
      return;
    }
    res.json(candidate);
  } catch (error) {
    logger.error('Failed to get story notification candidate', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to get candidate' });
  }
});

/** POST /internal/runs/:runId/claim - atomically claim a workflow run. */
router.post('/runs/:runId/claim', async (req: Request, res: Response) => {
  try {
    const runId = z.string().uuid().parse(req.params.runId);
    const input = ClaimRunRequestSchema.parse(req.body);
    const reserved = await runsService.getRun(runId);
    const printSource = readPremiumSelfPrintSource(reserved?.metadata);
    if (printSource || input.bookType || (await hasPremiumStoryMarker(input.storyId))) {
      if (!authorizePremiumRunWrite(req, res)) return;
      if (!input.gcpWorkflowExecution) {
        res.status(409).json({ error: 'Premium workflow claim requires an execution identity' });
        return;
      }
      if (printSource) {
        if (
          reserved?.storyId !== input.storyId ||
          !(await findPremiumSelfPrintFunding(input.storyId, runId, printSource, true))
        ) {
          res.status(409).json({ error: 'Premium self-print funding or story is unavailable' });
          return;
        }
      } else {
        await verifyPremiumClaim(input.storyId, runId);
      }
    }
    const result = await runsService.claimRun(input.storyId, runId, input.gcpWorkflowExecution);
    if (result.claimed) {
      if (printSource && input.gcpWorkflowExecution) {
        await analyticsReconciliationService
          .markProductRunRunning(runId, input.gcpWorkflowExecution)
          .catch(() => {
            logger.warn('Premium self-print running state needs reconciliation', { runId });
          });
      } else {
        await analyticsReconciliationService.markProductRunRunning(runId);
      }
    }
    res.json({
      claimed: result.claimed,
      status: result.run.status,
      runId: result.run.runId,
      storyId: result.run.storyId,
    });
  } catch (error) {
    if (error instanceof PremiumBookError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: 'Invalid claim request', details: error.issues });
      return;
    }
    if (error instanceof RunStoryConflictError) {
      res.status(409).json({
        error: 'Run belongs to a different story',
        runId: error.runId,
        storyId: error.existingStoryId,
      });
      return;
    }
    logger.error('Internal API: Failed to claim run', {
      runId: req.params.runId,
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ error: 'Failed to claim run' });
  }
});

/**
 * PATCH /internal/runs/:runId
 * Update run status and metadata
 */
router.patch('/runs/:runId', async (req: Request<{ runId: string }>, res: Response) => {
  try {
    const runId = req.params.runId;
    if (!runId) {
      res.status(400).json({ success: false, error: 'Missing runId parameter' });
      return;
    }

    const updates = UpdateRunRequestSchema.parse(req.body);

    // Read the durable story identity before creating or mutating a run.
    let run = await runsService.getRun(runId);
    const linkedStoryId = run?.storyId ?? updates.storyId;
    const printSource = readPremiumSelfPrintSource(run?.metadata);
    const premium =
      !printSource &&
      ((run?.metadata as { premiumBook?: boolean } | null)?.premiumBook === true ||
        Boolean(linkedStoryId && (await hasPremiumStoryMarker(linkedStoryId))));
    if (
      premium ||
      printSource ||
      updates.metadata?.premiumBook !== undefined ||
      updates.metadata?.premiumSelfPrint !== undefined
    ) {
      if (!authorizePremiumRunWrite(req, res)) return;
      if (
        !run ||
        !updates.expectedWorkflowExecution ||
        (updates.storyId !== undefined && updates.storyId !== run.storyId)
      ) {
        res
          .status(409)
          .json({ error: 'Premium workflow write requires the claimed execution and story' });
        return;
      }
    }
    if (
      updates.metadata?.premiumSelfPrint !== undefined ||
      updates.metadata?.premiumSelfPrintDispatch !== undefined
    ) {
      res.status(409).json({ error: 'Premium self-print source is immutable' });
      return;
    }
    logger.info('Internal API: Updating run', {
      runId,
      ...(premium ? { status: updates.status } : { updates }),
    });
    if (!run && updates.storyId) {
      logger.warn('Run not found, creating new run', {
        runId,
        storyId: updates.storyId,
      });

      run = await runsService.createOrGetRun(updates.storyId, runId);
    } else if (!run) {
      logger.error('Run not found and no storyId provided', { runId });
      res.status(404).json({
        success: false,
        error: `Run not found: ${runId}. Please provide storyId to create missing run.`,
      });
      return;
    }

    if (
      updates.expectedWorkflowExecution &&
      run.gcpWorkflowExecution !== updates.expectedWorkflowExecution
    ) {
      res.status(409).json({ error: 'Workflow execution has been superseded' });
      return;
    }

    // Parallel Workflows errors wrap the original HTTP code; retain a recorded safety block.
    if (run.status === 'blocked' && updates.status === 'failed') updates.status = 'blocked';
    if (
      premium &&
      (updates.status === 'completed' ||
        updates.status === 'failed' ||
        updates.status === 'blocked')
    ) {
      const outcome = await resolvePremiumTerminalStatus(run.storyId, runId, updates.status);
      if (outcome === 'completed') {
        updates.currentStep = 'done';
        delete updates.errorMessage;
      }
      updates.status = outcome;
      updates.metadata = { ...updates.metadata, premiumBook: true, serviceCode: 'storyGeneration' };
    }
    const updatedRun = await runsService.updateRun(runId, updates);

    if (
      premium &&
      updates.expectedWorkflowExecution &&
      (updates.status === 'completed' || updates.status === 'cancelled') &&
      updatedRun.status === updates.status
    ) {
      await cleanPremiumTerminalDrafts(run.storyId, runId, updates.expectedWorkflowExecution).catch(
        () => logger.warn('Premium review draft cleanup needs reconciliation', { runId }),
      );
    }

    if (
      premium &&
      updates.expectedWorkflowExecution &&
      (updatedRun.status === 'failed' || updatedRun.status === 'blocked')
    ) {
      await markPremiumTerminalFailure(run.storyId, runId, updates.expectedWorkflowExecution).catch(
        () => logger.warn('Premium terminal story status needs reconciliation', { runId }),
      );
    }

    if (
      updatedRun.status === 'completed' ||
      updatedRun.status === 'failed' ||
      (updatedRun.status === 'blocked' &&
        (updatedRun.metadata as { premiumBook?: boolean } | null)?.premiumBook === true)
    ) {
      try {
        await analyticsReconciliationService.recordTerminalRun(updatedRun);
      } catch (analyticsError) {
        logger.warn('Terminal analytics will be repaired by reconciliation', {
          runId,
          error: analyticsError instanceof Error ? analyticsError.message : String(analyticsError),
        });
      }
    }

    // Update progress percentage whenever a run is updated
    try {
      // Only update progress for active runs to avoid unnecessary processing
      if (updatedRun.status === 'running' || updatedRun.status === 'completed') {
        await progressTracker.updateStoryProgress(runId);
      } else {
        logger.debug('Skipping progress update for inactive run', {
          runId,
          status: updatedRun.status,
        });
      }
    } catch (progressError) {
      // Don't fail the entire request if progress update fails
      logger.warn('Failed to update progress percentage', {
        runId,
        error: progressError instanceof Error ? progressError.message : String(progressError),
      });
    }

    res.json({
      success: true,
      run: updatedRun,
    });
    return;
  } catch (error) {
    if (error instanceof RunExecutionConflictError || error instanceof PremiumBookError) {
      const status = error instanceof PremiumBookError ? error.status : 409;
      res.status(status).json({ error: error.message });
      return;
    }
    logger.error('Internal API: Failed to update run', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return;
  }
});

router.post('/analytics/reconcile', schedulerAuth, async (_req, res) => {
  try {
    const [stories, products] = await Promise.all([
      analyticsReconciliationService.reconcileRecentTerminalRuns(),
      analyticsReconciliationService.reconcileRecentProductRuns(),
    ]);
    logger.info('Analytics reconciliation completed', { stories, products });
    res.json({ success: true, stories, products });
  } catch (error) {
    logger.error('Analytics reconciliation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    res.status(500).json({ success: false, error: 'Analytics reconciliation failed' });
  }
});

/**
 * GET /internal/runs/:runId
 * Get run details with steps
 */
router.get('/runs/:runId', async (req, res) => {
  try {
    const runId = req.params.runId;

    logger.debug('Internal API: Getting run', { runId });

    const run = await runsService.getRun(runId);
    if (!run) {
      res.status(404).json({
        success: false,
        error: 'Run not found',
      });
      return;
    }

    const steps = await runsService.getRunSteps(runId);

    res.json({
      success: true,
      run,
      steps,
    });
  } catch (error) {
    logger.error('Internal API: Failed to get run', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * GET /internal/prompts/:runId/:chapterNumber
 * Get chapter photo prompt from stored outline
 */
router.get('/prompts/:runId/:chapterNumber', async (req, res) => {
  try {
    const runId = req.params.runId;
    const chapterNumber = parseInt(req.params.chapterNumber);

    logger.debug('Internal API: Getting chapter prompt', { runId, chapterNumber }); // Get the outline step result to access chapter photo prompts
    const steps = await runsService.getRunSteps(runId);
    const outlineStep = steps.find((step) => step.stepName === 'generate_outline');

    if (!outlineStep || !outlineStep.detailJson) {
      res.status(404).json({
        success: false,
        error: 'Outline not found for this run',
      });
      return;
    }

    const outline = outlineStep.detailJson as OutlineData;

    if (!outline.chapters || !Array.isArray(outline.chapters)) {
      res.status(400).json({
        success: false,
        error: 'Invalid outline structure - chapters not found',
      });
      return;
    }

    // Find the specific chapter
    const chapter = outline.chapters.find((ch) => ch.chapterNumber === chapterNumber);

    if (!chapter) {
      res.status(404).json({
        success: false,
        error: `Chapter ${chapterNumber} not found in outline`,
      });
      return;
    }

    if (!chapter.chapterPhotoPrompt) {
      res.status(404).json({
        success: false,
        error: `No photo prompt found for chapter ${chapterNumber}`,
      });
      return;
    } // Get the story context to retrieve graphicalStyle (not needed now but left for future use)
    const enhancedPrompt = chapter.chapterPhotoPrompt;

    // Note: Style guidelines are now handled in the OpenAI image service itself
    // via the graphicalStyle option, so we don't add them here anymore

    logger.debug('Internal API: Chapter prompt retrieved successfully', {
      runId,
      chapterNumber,
      promptLength: enhancedPrompt.length,
      originalLength: chapter.chapterPhotoPrompt.length,
    });

    // Return the enhanced prompt in the format expected by the workflow
    res.json(enhancedPrompt);
  } catch (error) {
    logger.error('Internal API: Failed to get chapter prompt', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
      chapterNumber: req.params.chapterNumber,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * POST /internal/runs/:runId/outline
 * Store generated outline
 */
router.post('/runs/:runId/outline', async (req, res) => {
  try {
    const runId = req.params.runId;
    const { outline } = StoreOutlineRequestSchema.parse(req.body);
    const run = await runsService.getRun(runId);
    if (run && (await hasPremiumStoryMarker(run.storyId))) {
      res.status(409).json({ error: 'Premium stories use their own storyboard' });
      return;
    }

    logger.info('Internal API: Storing outline', {
      runId,
      outlineKeys: Object.keys(outline),
    });

    await runsService.storeStepResult(runId, 'generate_outline', {
      status: 'completed',
      result: outline,
    });

    // Update progress percentage after storing outline
    try {
      await progressTracker.updateStoryProgress(runId);
    } catch (progressError) {
      logger.warn('Failed to update progress percentage after outline storage', {
        runId,
        error: progressError instanceof Error ? progressError.message : String(progressError),
      });
    }

    res.json({
      success: true,
      runId,
      step: 'generate_outline',
    });
  } catch (error) {
    logger.error('Internal API: Failed to store outline', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * POST /internal/runs/:runId/chapter/:chapterNumber
 * Store generated chapter
 */
router.post('/runs/:runId/chapter/:chapterNumber', async (req, res) => {
  try {
    const runId = req.params.runId;
    const chapterNumber = parseInt(req.params.chapterNumber);
    const { chapter, imagePrompts, chapterTitle } = StoreChapterRequestSchema.parse({
      ...req.body,
      chapterNumber,
    });

    logger.info('Internal API: Storing chapter', {
      runId,
      chapterNumber,
      chapterLength: chapter.length,
      imagePromptsCount: imagePrompts?.length || 0,
    });

    // Get the run to extract storyId and authorId
    const run = await runsService.getRun(runId);
    if (!run) {
      res.status(404).json({
        success: false,
        error: 'Run not found',
      });
      return;
    }

    // Get story to extract authorId
    const story = await storyService.getStory(run.storyId);
    if (!story) {
      res.status(404).json({
        success: false,
        error: 'Story not found',
      });
      return;
    }
    if (hasPremiumMarker(story.features)) {
      res.status(409).json({ error: 'Premium stories use illustrated pages' });
      return;
    }

    // Save chapter to the main database
    const savedChapter = await chaptersService.saveChapter({
      storyId: run.storyId,
      authorId: story.authorId,
      chapterNumber,
      title: chapterTitle || `Chapter ${chapterNumber}`,
      htmlContent: chapter,
    });

    // Still save to workflow database for backward compatibility and workflow tracking
    await runsService.storeStepResult(runId, `write_chapter_${chapterNumber}`, {
      status: 'completed',
      result: {
        chapterNumber,
        chapter,
        imagePrompts,
        chapterTitle,
        chapterId: savedChapter.id, // Store reference to main database
      },
    });

    // Update progress percentage after storing chapter
    try {
      await progressTracker.updateStoryProgress(runId);
    } catch (progressError) {
      logger.warn('Failed to update progress percentage after chapter storage', {
        runId,
        chapterNumber,
        error: progressError instanceof Error ? progressError.message : String(progressError),
      });
    }

    res.json({
      success: true,
      runId,
      chapterNumber,
      chapterId: savedChapter.id,
      version: savedChapter.version,
      step: `write_chapter_${chapterNumber}`,
    });
  } catch (error) {
    logger.error('Internal API: Failed to store chapter', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
      chapterNumber: req.params.chapterNumber,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * GET /internal/prompts/:runId/book-cover/:coverType
 * Get book cover prompt from outline
 */
router.get('/prompts/:runId/book-cover/:coverType', async (req, res) => {
  try {
    const runId = req.params.runId;
    const coverType = req.params.coverType;

    if (!['front', 'back'].includes(coverType)) {
      res.status(400).json({
        success: false,
        error: 'Cover type must be either "front" or "back"',
      });
      return;
    }

    logger.debug('Internal API: Getting book cover prompt', {
      runId,
      coverType,
    });

    // Get the outline step result
    const outlineStep = await runsService.getStepResult(runId, 'generate_outline');

    if (!outlineStep?.detailJson) {
      res.status(404).json({
        success: false,
        error: 'Outline not found for this run',
      });
      return;
    }

    const outline = outlineStep.detailJson as OutlineData;
    const promptField = coverType === 'front' ? 'bookCoverPrompt' : 'bookBackCoverPrompt';
    if (!outline[promptField]) {
      res.status(404).json({
        success: false,
        error: `No ${coverType} cover prompt found in outline`,
      });
      return;
    }

    // Get the story context to retrieve graphicalStyle (not needed now but left for future use)
    const enhancedPrompt = outline[promptField];

    // Note: Style guidelines are now handled in the OpenAI image service itself
    // via the graphicalStyle option, so we don't add them here anymore

    logger.debug('Internal API: Book cover prompt retrieved successfully', {
      runId,
      coverType,
      promptLength: enhancedPrompt.length,
      originalLength: outline[promptField].length,
    });

    // Return the enhanced prompt in the format expected by the workflow
    res.json(enhancedPrompt);
  } catch (error) {
    logger.error('Internal API: Failed to get book cover prompt', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
      coverType: req.params.coverType,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * POST /internal/runs/:runId/image
 * Store generated image result
 */
router.post('/runs/:runId/image', async (req, res) => {
  try {
    const runId = req.params.runId;
    const { chapterNumber, chapterId, chapterVersion, imageType, imageUrl, filename, metadata } =
      StoreImageRequestSchema.parse(req.body);

    logger.info('Internal API: Storing image result', {
      runId,
      chapterNumber,
      chapterId,
      chapterVersion,
      imageType,
      filename,
    });

    // Get the run to extract storyId
    const run = await runsService.getRun(runId);
    if (!run) {
      res.status(404).json({
        success: false,
        error: 'Run not found',
      });
      return;
    }
    if (await hasPremiumStoryMarker(run.storyId)) {
      res.status(409).json({ error: 'Premium stories publish artwork by revision' });
      return;
    }

    // Determine step name based on image type
    let stepName: string;
    let wordlessSha256: string | undefined;
    if (imageType === 'front_cover') {
      stepName = 'generate_front_cover';
      // Update story cover URI
      await storyService.updateStoryCoverUris(run.storyId, {
        coverUri: imageUrl,
      });
    } else if (imageType === 'back_cover') {
      stepName = 'generate_back_cover';
      // Update story back cover URI
      await storyService.updateStoryCoverUris(run.storyId, {
        backcoverUri: imageUrl,
      });
    } else if (imageType === 'chapter' && chapterNumber && chapterId && chapterVersion) {
      stepName = `generate_image_chapter_${chapterNumber}`;
      // Carry the server-side review receipt across the workflow callback (including older workflow revisions).
      const uploaded = (await runsService.getStepResult(runId, stepName))?.detailJson as
        Record<string, unknown> | undefined;
      if (
        uploaded?.imageUrl === imageUrl &&
        uploaded.chapterId === chapterId &&
        uploaded.chapterVersion === chapterVersion &&
        typeof uploaded.wordlessSha256 === 'string'
      )
        wordlessSha256 = uploaded.wordlessSha256;
      // Update chapter image URI
      await chaptersService.updateChapterImage(run.storyId, chapterNumber, imageUrl, {
        id: chapterId,
        version: chapterVersion,
      });
    } else {
      res.status(400).json({
        success: false,
        error: 'Invalid image type or missing chapter number for chapter image',
      });
      return;
    }

    // Still save to workflow database for backward compatibility and workflow tracking
    await runsService.storeStepResult(runId, stepName, {
      status: 'completed',
      result: {
        chapterNumber,
        chapterId,
        chapterVersion,
        imageType,
        imageUrl,
        filename,
        metadata,
        ...(wordlessSha256 && { wordlessSha256 }),
      },
    });

    // Update progress percentage after storing image result
    try {
      await progressTracker.updateStoryProgress(runId);
    } catch (progressError) {
      logger.warn('Failed to update progress percentage after image storage', {
        runId,
        stepName,
        error: progressError instanceof Error ? progressError.message : String(progressError),
      });
    }

    res.json({
      success: true,
      runId,
      step: stepName,
      imageType,
      chapterNumber,
    });
  } catch (error) {
    if (error instanceof ChapterNotPersistedError) {
      const failureRunId = req.params.runId;
      if (!failureRunId) {
        res.status(400).json({ success: false, error: 'Missing runId parameter' });
        return;
      }
      const telemetryResults = await Promise.allSettled([
        runsService.updateRun(failureRunId, {
          failureStage: 'persist_chapter_image',
          failureCode: 'chapter_persistence_race',
          errorMessage: error.message,
        }),
        runsService.storeStepResult(failureRunId, `generate_image_chapter_${error.chapterNumber}`, {
          status: 'failed',
          error: error.message,
          result: {
            storyId: error.storyId,
            chapterNumber: error.chapterNumber,
            chapterId: error.chapterId,
            chapterVersion: error.chapterVersion,
            imageUrl: req.body?.imageUrl,
            filename: req.body?.filename,
            failureStage: 'persist_chapter_image',
            failureCode: 'chapter_persistence_race',
          },
        }),
      ]);
      if (telemetryResults.some((result) => result.status === 'rejected')) {
        logger.error('Internal API: Failed to persist chapter image failure telemetry', {
          runId: req.params.runId,
          chapterNumber: error.chapterNumber,
        });
      }
      res.status(409).json({
        success: false,
        code: error.code,
        retryable: error.retryable,
        error: error.message,
        storyId: error.storyId,
        chapterNumber: error.chapterNumber,
      });
      return;
    }
    logger.error('Internal API: Failed to store image result', {
      error: error instanceof Error ? error.message : String(error),
      runId: req.params.runId,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * GET /internal/stories/:storyId
 * Get story details for validation
 */
router.get(
  '/stories/:storyId',
  async (req: Request<{ storyId: string }>, res: Response): Promise<void> => {
    try {
      const storyId = req.params.storyId;

      if (!storyId) {
        res.status(400).json({
          success: false,
          error: 'storyId parameter is required',
        });
        return;
      }

      logger.info('Internal API: Getting story details', { storyId });

      const story = await storyService.getStory(storyId);

      if (!story) {
        res.status(404).json({
          success: false,
          error: 'Story not found',
        });
        return;
      }

      res.json({
        success: true,
        title: story.title,
        storyLanguage: story.storyLanguage,
        features: story.features,
      });
    } catch (error) {
      logger.error('Internal API: Failed to get story details', {
        error: error instanceof Error ? error.message : String(error),
        storyId: req.params.storyId,
      });

      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },
);

/**
 * GET /internal/stories/:storyId/html
 * Get story details and chapter content from database for audiobook generation
 */
router.get(
  '/stories/:storyId/html',
  async (req: Request<{ storyId: string }>, res: Response): Promise<void> => {
    try {
      const storyId = req.params.storyId;

      if (!storyId) {
        res.status(400).json({
          success: false,
          error: 'storyId parameter is required',
        });
        return;
      }

      logger.info('Internal API: Getting story chapters for audiobook', { storyId });

      // Get story details from database
      const story = await storyService.getStory(storyId);

      if (!story) {
        res.status(404).json({
          success: false,
          error: 'Story not found',
        });
        return;
      }

      if (hasPremiumMarker(story.features)) {
        res.status(409).json({ success: false, error: 'Use the premium audiobook workflow' });
        return;
      }

      // Get chapters from database (latest versions only)
      const chaptersFromDb = await chaptersService.getStoryChapters(storyId);

      if (!chaptersFromDb || chaptersFromDb.length === 0) {
        res.status(404).json({
          success: false,
          error: 'No chapters found - story has not been generated yet',
        });
        return;
      }

      // Transform database chapters to the format expected by the workflow
      const chapters = chaptersFromDb.map((chapter) => ({
        title: chapter.title,
        content: chapter.htmlContent
          .replace(/<[^>]*>/g, '') // Remove HTML tags
          .replace(/&[^;]+;/g, ' ') // Replace HTML entities
          .trim(),
      }));

      const authorName =
        typeof story.customAuthor === 'string' && story.customAuthor.trim()
          ? story.customAuthor.trim()
          : story.author;

      logger.info('Internal API: Retrieved chapters from database', {
        storyId,
        chaptersFound: chapters.length,
        chapterTitles: chapters.map((ch) => ch.title),
      });

      res.json({
        success: true,
        storyId,
        chapters,
        title: story.title,
        author: authorName,
        dedicationMessage: story.dedicationMessage,
        storyLanguage: story.storyLanguage,
      });
    } catch (error) {
      logger.error('Internal API: Failed to get story HTML', {
        error: error instanceof Error ? error.message : String(error),
        storyId: req.params.storyId,
      });

      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },
);

/**
 * POST /internal/audiobook/chapter
 * Generate audio for a single chapter from HTML content
 */
router.post('/audiobook/chapter', async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      storyId,
      chapterNumber,
      chapterTitle,
      chapterContent,
      storyTitle,
      storyAuthor,
      dedicatoryMessage,
      voice,
      storyLanguage,
      isFirstChapter,
      includeBackgroundMusic,
    } = req.body;

    logger.info('Internal API: Generating chapter audio', {
      storyId,
      chapterNumber,
      requestedVoice: voice,
      storyLanguage,
      isFirstChapter,
      includeBackgroundMusic,
      hasTitle: !!chapterTitle,
      contentLength: chapterContent?.length || 0,
    });

    // Validate required parameters
    if (!storyId || !chapterNumber || !chapterContent) {
      res.status(400).json({
        success: false,
        error: 'Missing required parameters: storyId, chapterNumber, chapterContent',
      });
      return;
    }

    // Generate TTS using the existing TTS service with enhanced parameters
    const result = await ttsService.generateChapterAudioFromText(
      storyId,
      chapterNumber,
      chapterContent,
      storyTitle || 'Untitled Story',
      voice,
      'chapter',
      {
        storyAuthor,
        dedicatoryMessage,
        storyLanguage,
        isFirstChapter,
        chapterTitle,
        includeBackgroundMusic,
      },
    );

    logger.info('Internal API: Chapter audio generation completed', {
      storyId,
      chapterNumber,
      audioUrl: result.audioUrl,
      duration: result.duration,
      voice: result.voice,
      provider: result.provider,
    });

    res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    if (error instanceof PremiumBookError) {
      res.status(error.status).json({ success: false, error: error.message });
      return;
    }
    const httpError = getTTSHttpError(error);
    logger.error('Internal API: Failed to generate chapter audio', {
      error: error instanceof Error ? error.message : String(error),
      code: isTTSGenerationError(error) ? error.code : undefined,
      retryable: isTTSGenerationError(error) ? error.retryable : undefined,
      storyId: req.body.storyId,
      chapterNumber: req.body.chapterNumber,
      stack: error instanceof Error ? error.stack : undefined,
    });

    res.status(httpError.statusCode).json(httpError.body);
  }
});

/**
 * POST /internal/audiobook/finalize
 * Finalize audiobook generation and update story
 */
router.post('/audiobook/finalize', async (req: Request, res: Response): Promise<void> => {
  try {
    const { storyId, chapters: providedChapters } = req.body as {
      storyId?: string;
      chapters?: Array<{
        chapterNumber?: number;
        chapterTitle?: string;
        audioUrl?: string;
        duration?: number;
        imageUri?: string;
      }>;
    };

    logger.info('Internal API: Finalizing audiobook', { storyId });

    if (!storyId) {
      res.status(400).json({
        success: false,
        error: 'storyId is required to finalize audiobook',
      });
      return;
    }

    if (await hasPremiumStoryMarker(storyId)) {
      res.status(409).json({ success: false, error: 'Use the premium audiobook workflow' });
      return;
    }

    const chaptersFromDb = await chaptersService.getStoryChapters(storyId);
    const chapterMetaByNumber = new Map<number, { title: string; imageUri?: string | null }>();
    for (const chapter of chaptersFromDb) {
      chapterMetaByNumber.set(chapter.chapterNumber, {
        title: chapter.title,
        imageUri: chapter.imageUri,
      });
    }

    const audiobookChapters: Array<{
      chapterTitle: string;
      audioUri: string;
      duration: number;
      imageUri?: string | null;
    }> = [];

    if (Array.isArray(providedChapters) && providedChapters.length > 0) {
      for (const chapter of providedChapters) {
        if (!chapter?.audioUrl) continue;
        const chapterNumber = chapter.chapterNumber ?? audiobookChapters.length + 1;
        const meta = chapterMetaByNumber.get(chapterNumber);
        const duration =
          typeof chapter.duration === 'number' && chapter.duration > 0 ? chapter.duration : 0;
        audiobookChapters.push({
          chapterTitle: chapter.chapterTitle || meta?.title || `Chapter ${chapterNumber}`,
          audioUri: chapter.audioUrl,
          duration,
          imageUri: chapter.imageUri ?? meta?.imageUri ?? null,
        });
      }
    } else {
      for (const chapter of chaptersFromDb) {
        if (!chapter.audioUri) continue;
        audiobookChapters.push({
          chapterTitle: chapter.title || `Chapter ${chapter.chapterNumber}`,
          audioUri: chapter.audioUri,
          duration: 0,
          imageUri: chapter.imageUri ?? null,
        });
      }
    }

    const audioUrls: Record<number, string> = {};
    let totalDuration = 0;
    audiobookChapters.forEach((chapter, index) => {
      const key = index + 1;
      audioUrls[key] = chapter.audioUri;
      totalDuration += chapter.duration || 0;
    });

    await storyService.updateStoryUris(storyId, {
      hasAudio: audiobookChapters.length > 0,
      audiobookUri: audiobookChapters,
    });

    logger.info('Internal API: Audiobook finalization completed', {
      storyId,
      chaptersProcessed: audiobookChapters.length,
      totalDuration,
    });

    res.json({
      success: true,
      storyId,
      audioUrls,
      audiobookChapters,
      totalDuration,
      chaptersProcessed: audiobookChapters.length,
    });
  } catch (error) {
    logger.error('Internal API: Failed to finalize audiobook', {
      error: error instanceof Error ? error.message : String(error),
      storyId: req.body.storyId,
    });

    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// ============================================================================
// AUDIOBOOK STATUS MANAGEMENT
// ============================================================================

/**
 * PATCH /internal/stories/:storyId/audiobook-status
 * Update audiobook generation status for a story
 */
router.patch(
  '/stories/:storyId/audiobook-status',
  async (req: Request<{ storyId: string }>, res: Response) => {
    try {
      const { storyId } = req.params;
      const {
        status,
        runId,
        completedAt,
        failedAt,
        audioUrls,
        totalDuration,
        chapters,
        expectedChapters,
        generatedChapters,
        failureStage,
        error: workflowError,
      } = req.body;

      // Validate storyId
      if (!storyId) {
        res.status(400).json({
          success: false,
          error: 'Story ID is required',
        });
        return;
      }

      // Validate status
      const validStatuses = ['generating', 'completed', 'failed'];
      if (status && !validStatuses.includes(status)) {
        res.status(400).json({
          success: false,
          error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`,
        });
        return;
      }
      if (status && !z.string().uuid().safeParse(runId).success) {
        res.status(400).json({ success: false, error: 'A valid runId is required' });
        return;
      }
      if (await hasPremiumStoryMarker(storyId)) {
        res.status(409).json({ success: false, error: 'Use the premium audiobook workflow' });
        return;
      }

      logger.info('Internal API: Updating audiobook status', {
        storyId,
        status,
        completedAt,
        failedAt,
        hasAudioUrls: !!audioUrls,
        hasChapters: Array.isArray(chapters),
        totalDuration,
      });

      // Update story audiobook status
      const updateData: {
        audiobookStatus?: string;
        audiobookUri?: object;
      } = {};

      if (status) {
        updateData.audiobookStatus = status;
      }

      if (status === 'completed') {
        const normalizedChapters: Array<{
          chapterTitle: string;
          audioUri: string;
          duration: number;
        }> = [];

        if (Array.isArray(chapters)) {
          chapters.forEach((chapter, idx) => {
            if (!chapter?.audioUri) return;
            const chapterNumber = chapter.chapterNumber ?? idx + 1;
            const duration =
              typeof chapter.duration === 'number' && chapter.duration > 0 ? chapter.duration : 0;
            normalizedChapters.push({
              chapterTitle: chapter.chapterTitle || `Chapter ${chapterNumber}`,
              audioUri: chapter.audioUri,
              duration,
            });
          });
        } else if (audioUrls && typeof audioUrls === 'object') {
          Object.keys(audioUrls)
            .map((key) => parseInt(key, 10))
            .sort((a, b) => a - b)
            .forEach((chapterNumber) => {
              const audioUri = (audioUrls as Record<string, string>)[chapterNumber];
              if (!audioUri) return;
              normalizedChapters.push({
                chapterTitle: `Chapter ${chapterNumber}`,
                audioUri,
                duration: 0,
              });
            });
        }

        if (normalizedChapters.length > 0) {
          updateData.audiobookUri = normalizedChapters;
        }
      }

      if (status && runId) {
        const runStatus = status === 'generating' ? 'running' : status;
        const terminalTimestamp = status === 'completed' ? completedAt : failedAt;
        const updatedRun = await runsService.updateAudiobookRun(
          runId,
          storyId,
          {
            status: runStatus,
            currentStep:
              status === 'generating'
                ? 'audiobook_generation'
                : status === 'completed'
                  ? 'audiobook_completed'
                  : failureStage || 'audiobook_generation',
            ...(status === 'generating' && req.body.startedAt
              ? { startedAt: String(req.body.startedAt) }
              : {}),
            ...(terminalTimestamp ? { endedAt: String(terminalTimestamp) } : {}),
            ...(status === 'failed'
              ? {
                  failureStage: String(failureStage || 'audiobook_generation'),
                  errorMessage: String(workflowError || 'Audiobook generation failed'),
                }
              : {}),
            metadata: {
              actionType: 'audiobook_generation',
              ...(typeof expectedChapters === 'number' ? { expectedChapters } : {}),
              ...(typeof generatedChapters === 'number' ? { generatedChapters } : {}),
              ...(typeof totalDuration === 'number' ? { totalDuration } : {}),
            },
          },
          () => storyService.updateAudiobookStatus(storyId, updateData),
        );
        if (!updatedRun) {
          res.status(409).json({ success: false, error: 'Audiobook run does not match the story' });
          return;
        }
        if (updatedRun.status !== runStatus) {
          res.json({ success: true });
          return;
        }
        if (updatedRun.status === 'completed' || updatedRun.status === 'failed') {
          try {
            await analyticsReconciliationService.recordTerminalRun(updatedRun);
          } catch (analyticsError) {
            logger.warn('Audiobook terminal analytics will be repaired by reconciliation', {
              runRef: analyticsReference(runId),
              error:
                analyticsError instanceof Error ? analyticsError.message : String(analyticsError),
            });
          }
        }
      } else {
        await storyService.updateAudiobookStatus(storyId, updateData);
      }

      logger.info('Internal API: Audiobook status updated successfully', {
        storyId,
        status,
        updateData,
      });

      res.json({
        success: true,
        storyId,
        status,
        updatedAt: new Date().toISOString(),
        ...(audioUrls && { audioUrls }),
        ...(totalDuration && { totalDuration }),
      });
    } catch (error) {
      const serializedError = serializeError(error);
      logger.error('Internal API: Failed to update audiobook status', {
        error: serializedError.message,
        errorDetails: serializedError,
        storyId: req.params.storyId,
        requestBody: req.body,
      });

      res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  },
);

export { router as internalRouter };
