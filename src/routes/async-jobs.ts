import {
  claimStructureJob,
  getDurableStructureJob,
  runDurableStructureJob,
  StructureRequestConflict,
} from '@/services/structure-jobs.js';
import { storyPreferencesSchema } from '@/services/story-guide-contract.js';
import {
  characterReferencesSchema,
  refineCharacterReferenceInput,
} from '@/services/character-reference.js';
/**
 * Async Job API Routes
 * RESTful endpoints for managing asynchronous AI editing jobs
 */

import { Router, type Response } from 'express';
import { hasPremiumMarker } from '@/services/premium-book-contract.js';
import { z } from 'zod';
import { logger } from '@/config/logger.js';
import { jobManager, getEstimatedDuration } from '@/services/job-manager.js';

// Import existing processing functions (we'll create these)
import { processTextEditJob } from '@/workers/text-edit-worker.js';
import { processImageEditJob } from '@/workers/image-edit-worker.js';
import { processTranslationJob } from '@/workers/translation-worker.js';
import { processEmailAssetJob } from '@/workers/email-asset-worker.js';
import { processStoryStructureJob } from '@/workers/structure-worker.js';
import { StoryService } from '@/services/story.js';
import { ChaptersService } from '@/services/chapters.js';

const router = Router();

// Request schemas
const TextEditJobSchema = z.object({
  directJobId: z.string().uuid().optional(),
  storyId: z.string().min(1),
  userRequest: z.string().min(1).max(2000),
  scope: z.enum(['chapter', 'story']).optional().default('chapter'),
  chapterNumber: z.number().int().min(1).optional(),
});

// Allow gs:// or https://storage.googleapis.com or generic https for imageUrl (existing images are stored in GCS public URL form)
const gcsOrHttpUrl = z.string().refine(
  (v) => {
    return v.startsWith('gs://') || v.startsWith('http://') || v.startsWith('https://');
  },
  { message: 'Must be a gs:// or http(s) URL' },
);

const ImageEditJobSchema = z
  .object({
    directJobId: z.string().uuid().optional(),
    storyId: z.string().min(1),
    imageUrl: gcsOrHttpUrl,
    imageType: z.enum(['cover', 'backcover', 'chapter']),
    userRequest: z.string().min(1).max(2000).optional(),
    chapterNumber: z.number().int().min(1).optional(),
    graphicalStyle: z.string().optional(),
    userImageUri: gcsOrHttpUrl.optional(), // reference image for conversion
    convertToStyle: z.boolean().optional().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.convertToStyle) {
      // For conversion we must have a userImageUri to restyle OR a userRequest to guide edit
      if (!data.userImageUri) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'userImageUri is required when convertToStyle is true',
        });
      }
      // userRequest optional during conversion (prompt may be auto-generated)
    } else {
      // Normal edit (without conversion toggle) still needs userRequest
      if (!data.userRequest || data.userRequest.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'userRequest is required unless convertToStyle is true',
        });
      }
    }
  });

const TranslationJobSchema = z.object({
  directJobId: z.string().uuid().optional(),
  storyId: z.string().min(1),
  targetLocale: z.enum([
    'en-US',
    'en-GB',
    'pt-PT',
    'pt-BR',
    'es-ES',
    'fr-FR',
    'it-IT',
    'de-DE',
    'nl-NL',
    'pl-PL',
  ]),
});

/**
 * Enhanced error response helper
 */
function sendErrorResponse(res: any, statusCode: number, message: string, details?: any) {
  logger.error(`Async job error: ${message}`, details);

  res.status(statusCode).json({
    success: false,
    error: message,
    ...(details && { details }),
  });
}

async function getChapterJobStory(storyId: string, res: Response) {
  const story = await new StoryService().getStory(storyId);
  if (!story) {
    res.status(404).json({ success: false, error: 'Story not found' });
    return null;
  }
  if (hasPremiumMarker(story.features)) {
    res
      .status(409)
      .json({ success: false, error: 'This operation requires a chapter-based story' });
    return null;
  }
  return story;
}

/**
 * POST /jobs/text-edit
 * Create an async text editing job
 */
router.post('/text-edit', async (req, res) => {
  try {
    const { directJobId, storyId, userRequest, scope, chapterNumber } = TextEditJobSchema.parse(
      req.body,
    );

    if (!(await getChapterJobStory(storyId, res))) return;

    logger.info('Text edit job request received', {
      storyId,
      scope,
      chapterNumber,
      userRequestLength: userRequest.length,
    });

    // Determine chapter count for estimation (we'll need to get this from the story)
    // For now, assume single chapter unless scope is 'story'
    let chapterCount = 1;
    if (scope === 'story') {
      // TODO: Get actual chapter count from database
      // For now, estimate 5 chapters as default
      chapterCount = 5;
    }

    // Calculate estimated duration
    const estimatedDuration = getEstimatedDuration('text_edit', {
      operationType: scope,
      chapterCount,
    });

    // Create job metadata without undefined values
    const metadata: any = {
      storyId,
      operationType: scope,
    };
    if (scope === 'story' && chapterCount > 1) {
      metadata.chapterCount = chapterCount;
    }
    if (chapterNumber) {
      metadata.chapterNumber = chapterNumber;
    }

    // Create job
    const existing = directJobId && jobManager.getJob(directJobId);
    if (existing) {
      if (
        existing.type !== 'text_edit' ||
        existing.metadata?.storyId !== storyId ||
        !existing.direct
      ) {
        return sendErrorResponse(res, 409, 'Operation already assigned');
      }
      res.json({
        success: true,
        jobId: existing.id,
        estimatedDuration: existing.estimatedDuration,
      });
      return;
    }
    const jobId = jobManager.createJob('text_edit', metadata, estimatedDuration, directJobId);

    // Start processing in background
    const jobParams: any = {
      storyId,
      userRequest,
      scope,
    };
    if (chapterNumber) {
      jobParams.chapterNumber = chapterNumber;
    }

    processTextEditJob(jobId, jobParams).catch((error: any) => {
      logger.error('Text edit job processing failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      jobManager.updateJobStatus(
        jobId,
        'failed',
        undefined,
        error instanceof Error ? error.message : 'Processing failed',
      );
    });

    // Return job ID immediately
    res.json({
      success: true,
      jobId,
      estimatedDuration,
      message: 'Text editing job created successfully',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendErrorResponse(res, 400, 'Invalid request parameters', {
        validationErrors: error.issues,
      });
    } else {
      sendErrorResponse(res, 500, 'Failed to create text edit job', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});

/**
 * POST /jobs/image-edit
 * Create an async image editing job
 */
router.post('/image-edit', async (req, res) => {
  try {
    const {
      directJobId,
      storyId,
      imageUrl,
      imageType,
      userRequest,
      chapterNumber,
      graphicalStyle,
      userImageUri,
      convertToStyle,
    } = ImageEditJobSchema.parse(req.body);

    if (!(await getChapterJobStory(storyId, res))) return;

    logger.info('Image edit job request received', {
      storyId,
      imageType,
      chapterNumber,
      userRequestLength: userRequest ? userRequest.length : 0,
      hasGraphicalStyle: !!graphicalStyle,
      hasUserImageUri: !!userImageUri,
      convertToStyle,
    });

    // Calculate estimated duration (always 90 seconds for images)
    const estimatedDuration = getEstimatedDuration('image_edit', {});

    // Create job metadata without undefined values
    const metadata: any = {
      storyId,
      operationType: 'image_edit',
      imageType,
      ...(userImageUri ? { hasUserImageUri: true } : {}),
      ...(convertToStyle ? { convertToStyle: true } : {}),
    };
    if (chapterNumber) {
      metadata.chapterNumber = chapterNumber;
    }

    // Create job
    const existing = directJobId && jobManager.getJob(directJobId);
    if (existing) {
      if (
        existing.type !== 'image_edit' ||
        existing.metadata?.storyId !== storyId ||
        !existing.direct
      ) {
        return sendErrorResponse(res, 409, 'Operation already assigned');
      }
      res.json({
        success: true,
        jobId: existing.id,
        estimatedDuration: existing.estimatedDuration,
      });
      return;
    }
    const jobId = jobManager.createJob('image_edit', metadata, estimatedDuration, directJobId);

    // Start processing in background
    const jobParams: any = {
      storyId,
      imageUrl,
      imageType,
      userRequest,
      userImageUri,
      convertToStyle,
      graphicalStyle,
    };
    if (chapterNumber) jobParams.chapterNumber = chapterNumber;

    processImageEditJob(jobId, jobParams).catch((error: any) => {
      logger.error('Image edit job processing failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      jobManager.updateJobStatus(
        jobId,
        'failed',
        undefined,
        error instanceof Error ? error.message : 'Processing failed',
      );
    });

    // Return job ID immediately
    res.json({
      success: true,
      jobId,
      estimatedDuration,
      message: 'Image editing job created successfully',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendErrorResponse(res, 400, 'Invalid request parameters', {
        validationErrors: error.issues,
      });
    } else {
      sendErrorResponse(res, 500, 'Failed to create image edit job', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});

/**
 * POST /jobs/translate-text
 * Create an async full story translation job
 */
router.post('/translate-text', async (req, res) => {
  try {
    const { directJobId, storyId, targetLocale } = TranslationJobSchema.parse(req.body);

    const story = await getChapterJobStory(storyId, res);
    if (!story) return;
    if (story.storyLanguage === targetLocale) {
      sendErrorResponse(res, 400, 'Target locale matches current storyLanguage', {
        storyLanguage: story.storyLanguage,
        targetLocale,
      });
      return;
    }

    // Determine chapter count for estimation
    const chapters = await new ChaptersService().getStoryChapters(storyId);
    const chapterCount = chapters.length || 1;

    // Estimate duration
    const estimatedDuration = getEstimatedDuration('text_translate', {
      chapterCount,
      operationType: 'story',
    });

    const metadata: any = {
      storyId,
      operationType: 'story',
      chapterCount,
      targetLocale,
    };

    const existing = directJobId && jobManager.getJob(directJobId);
    if (existing) {
      if (
        existing.type !== 'text_translate' ||
        existing.metadata?.storyId !== storyId ||
        !existing.direct
      ) {
        return sendErrorResponse(res, 409, 'Operation already assigned');
      }
      res.json({
        success: true,
        jobId: existing.id,
        estimatedDuration: existing.estimatedDuration,
      });
      return;
    }
    const jobId = jobManager.createJob('text_translate', metadata, estimatedDuration, directJobId);

    // Start background processing
    processTranslationJob(jobId, { storyId, targetLocale }).catch((error: any) => {
      logger.error('Translation job processing failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      jobManager.updateJobStatus(
        jobId,
        'failed',
        undefined,
        error instanceof Error ? error.message : 'Processing failed',
      );
    });

    res.json({
      success: true,
      jobId,
      estimatedDuration,
      message: 'Translation job created successfully',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendErrorResponse(res, 400, 'Invalid request parameters', { validationErrors: error.issues });
    } else {
      sendErrorResponse(res, 500, 'Failed to create translation job', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Email asset generation
// ---------------------------------------------------------------------------

const EmailAssetJobSchema = z.object({
  sourceLocale: z.enum(['en-US', 'pt-PT', 'es-ES', 'fr-FR', 'de-DE']),
  subject: z.string().min(1).max(500),
  bodyDescription: z.string().min(1).max(5000),
  templateHtml: z.string().min(1),
  campaignId: z.string().min(1),
  targetLocales: z
    .array(z.enum(['en-US', 'pt-PT', 'es-ES', 'fr-FR', 'de-DE']))
    .min(1)
    .optional(),
});

/**
 * POST /jobs/generate-email-assets
 * Create an async email asset generation job.
 * Generates HTML email templates for all supported locales using AI.
 */
router.post('/generate-email-assets', async (req, res) => {
  try {
    const params = EmailAssetJobSchema.parse(req.body);

    logger.info('Email asset generation job request received', {
      campaignId: params.campaignId,
      sourceLocale: params.sourceLocale,
      subjectLength: params.subject.length,
      bodyDescriptionLength: params.bodyDescription.length,
    });

    const estimatedDuration = getEstimatedDuration('email_asset_generation', {});

    const metadata: any = {
      storyId: params.campaignId,
      operationType: 'email_asset_generation',
    };

    const jobId = jobManager.createJob('email_asset_generation', metadata, estimatedDuration);

    processEmailAssetJob(jobId, params).catch((error: any) => {
      logger.error('Email asset generation job processing failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      jobManager.updateJobStatus(
        jobId,
        'failed',
        undefined,
        error instanceof Error ? error.message : 'Processing failed',
      );
    });

    res.json({
      success: true,
      jobId,
      estimatedDuration,
      message: 'Email asset generation job created successfully',
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      sendErrorResponse(res, 400, 'Invalid request parameters', {
        validationErrors: error.issues,
      });
    } else {
      sendErrorResponse(res, 500, 'Failed to create email asset generation job', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Story structure generation
// ---------------------------------------------------------------------------

const StoryStructureJobSchema = z
  .object({
    storyId: z.string().uuid(),
    structureRequestId: z.string().uuid().optional(),
    storyWhisperer: z.literal(true).optional(),
    userDescription: z.string().optional(),
    imageObjectPaths: z.array(z.string()).optional(),
    audioObjectPath: z.string().optional(),
    characterIds: z.array(z.string().uuid()).optional(),
    locale: z.string().min(2).max(10).optional(),
    storyPreferences: storyPreferencesSchema.optional(),
    factuality: z.literal('memory').optional(),
    characterReferences: characterReferencesSchema.optional(),
  })
  .superRefine(refineCharacterReferenceInput);

/**
 * POST /jobs/story-structure
 * Create an async job that turns author input (text + audio + analysed image
 * metadata) into a structured story (story fields, characters, cropped photos,
 * cover references). Poll GET /jobs/:jobId for the result.
 */
router.post('/story-structure', async (req, res) => {
  try {
    const params = StoryStructureJobSchema.parse(req.body);

    const imageCount = params.imageObjectPaths?.length ?? 0;
    const estimatedDuration = getEstimatedDuration('story_structure', { imageCount });

    const metadata: any = {
      storyId: params.storyId,
      operationType: 'story_structure',
    };

    // Build worker params, omitting undefined keys
    const jobParams: any = {
      storyId: params.storyId,
      imageObjectPaths: params.imageObjectPaths ?? [],
    };
    if (params.storyWhisperer) {
      jobParams.storyWhisperer = true;
      jobParams.structureRequestId = params.structureRequestId;
    }
    if (params.userDescription !== undefined) jobParams.userDescription = params.userDescription;
    if (params.audioObjectPath !== undefined) jobParams.audioObjectPath = params.audioObjectPath;
    if (params.characterIds !== undefined) jobParams.characterIds = params.characterIds;
    if (params.locale !== undefined) jobParams.locale = params.locale;
    if (params.storyPreferences) jobParams.storyPreferences = params.storyPreferences;
    if (params.factuality) jobParams.factuality = params.factuality;
    if (params.characterReferences !== undefined)
      jobParams.characterReferences = params.characterReferences;

    if (params.structureRequestId) {
      if (jobManager.getJob(params.structureRequestId))
        throw new StructureRequestConflict('Request ID already used');
      const claim = await claimStructureJob(
        params.structureRequestId,
        jobParams,
        estimatedDuration,
      );
      if (claim.created) {
        void runDurableStructureJob(claim.id, jobParams).catch(() => {
          logger.error('Durable structure worker could not persist status', { jobId: claim.id });
        });
      }
      res.json({ success: true, jobId: claim.id, estimatedDuration, duplicate: !claim.created });
      return;
    }
    const jobId = jobManager.createJob('story_structure', metadata, estimatedDuration);
    processStoryStructureJob(jobId, jobParams).catch((error: any) => {
      logger.error('Story structure job processing failed', {
        jobId,
        error: error instanceof Error ? error.message : String(error),
      });
      jobManager.updateJobStatus(
        jobId,
        'failed',
        undefined,
        error instanceof Error ? error.message : 'Processing failed',
      );
    });

    res.json({
      success: true,
      jobId,
      estimatedDuration,
      message: 'Story structure job created successfully',
    });
  } catch (error) {
    if (error instanceof StructureRequestConflict) {
      sendErrorResponse(res, 409, 'Structure request conflict');
    } else if (error instanceof z.ZodError) {
      sendErrorResponse(res, 400, 'Invalid request parameters', { validationErrors: error.issues });
    } else {
      sendErrorResponse(res, 500, 'Failed to create story structure job', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
});

/**
 * GET /jobs/:jobId
 * Get job status and progress
 */
router.get('/:jobId', async (req, res) => {
  try {
    const jobId = req.params.jobId;

    if (!jobId) {
      sendErrorResponse(res, 400, 'Job ID is required');
      return;
    }

    const job = jobManager.getJob(jobId) ?? (await getDurableStructureJob(jobId));

    if (!job) {
      sendErrorResponse(res, 404, 'Job not found', { jobId });
      return;
    }

    // Calculate elapsed time and estimated remaining time
    const elapsedTime = Date.now() - job.startTime.getTime();
    const remainingTime = Math.max(0, job.estimatedDuration - elapsedTime);

    res.json({
      success: true,
      job: {
        id: job.id,
        type: job.type,
        ...(job.direct && { direct: true }),
        status: job.status,
        progress: job.progress,
        elapsedTime,
        remainingTime,
        estimatedDuration: job.estimatedDuration,
        metadata: job.metadata,
        ...(job.result && { result: job.result }),
        ...(job.error && { error: job.error }),
      },
    });
  } catch (error) {
    sendErrorResponse(res, 500, 'Failed to get job status', {
      jobId: req.params?.jobId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

export { router as asyncJobRouter };
