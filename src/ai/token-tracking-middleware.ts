/**
 * AI Token Usage Middleware
 * Intercepts AI calls and adds token usage tracking without modifying existing services
 */

import { HandledDeadline } from '@/ai/deadline.js';
import {
  ITextGenerationService,
  IImageGenerationService,
  TextGenerationOptions,
  ImageGenerationOptions,
  TextGenerationUsage,
} from '@/ai/interfaces.js';
import { tokenUsageTrackingService } from '@/services/token-usage-tracking.js';
import { logger } from '@/config/logger.js';
import type { GeminiImageUsage } from '@/ai/providers/google-genai/image.js';
import type { OpenAIImageMeta } from '@/ai/providers/openai/image.js';

export interface AICallContext {
  authorId: string;
  storyId: string;
  action:
    | 'story_structure'
    | 'story_outline'
    | 'chapter_writing'
    | 'image_generation'
    | 'story_review'
    | 'character_generation'
    | 'story_enhancement'
    | 'audio_generation'
    | 'content_validation'
    | 'image_edit'
    | 'prompt_rewrite'
    | 'blog_translation'
    | 'character_photo_analysis'
    | 'image_analysis'
    | 'email_asset_generation'
    | 'test';
  /**
   * Optional finer-grained label stored as `inputPromptJson.operation`. Lets a feature share
   * an existing `ai_action_type` enum value (e.g. narration direction under
   * 'audio_generation') without a workflows-DB migration.
   */
  operation?: string;
}

/**
 * Token Usage Middleware for Text Generation
 */
export class TextGenerationMiddleware implements ITextGenerationService {
  constructor(
    private baseService: ITextGenerationService,
    private context: AICallContext,
  ) {}

  async complete(prompt: string, options?: TextGenerationOptions): Promise<string> {
    const startTime = Date.now();
    let observedUsage: TextGenerationUsage | undefined;

    try {
      logger.info('Starting text generation with token tracking', {
        context: this.context,
        promptLength: prompt.length,
        model: options?.model,
      });

      const baseOptions: TextGenerationOptions = options ? { ...options } : {};

      const originalObserver = baseOptions.usageObserver;
      baseOptions.usageObserver = (usage) => {
        const add = (
          key: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'thinkingTokens',
        ) => (usage[key] == null ? observedUsage?.[key] : (observedUsage?.[key] ?? 0) + usage[key]);
        observedUsage = {
          ...usage,
          inputTokens: add('inputTokens'),
          outputTokens: add('outputTokens'),
          cachedInputTokens: add('cachedInputTokens'),
          thinkingTokens: add('thinkingTokens'),
        };
        try {
          originalObserver?.(usage);
        } catch (observerError) {
          logger.warn('Usage observer failed, continuing without interruption', {
            error: observerError instanceof Error ? observerError.message : String(observerError),
            context: this.context,
          });
        }
      };

      // Make the actual AI call
      const result = await this.baseService.complete(prompt, baseOptions);

      // Calculate processing time
      const processingTimeMs = Date.now() - startTime;

      const tokenUsage = this.resolveTokenUsage(prompt, result, observedUsage);

      // Record the usage asynchronously to avoid blocking the response
      const sanitizedOptions = this.sanitizeOptions(baseOptions);
      this.recordUsageAsync({
        authorId: this.context.authorId,
        storyId: this.context.storyId,
        action: this.context.action,
        aiModel: observedUsage?.model ?? this.determineModel(baseOptions),
        cachedInputTokens: observedUsage?.cachedInputTokens ?? 0,
        inputTokens: tokenUsage.inputTokens,
        outputTokens: tokenUsage.outputTokens,
        inputPromptJson: {
          ...(baseOptions.privateContent
            ? {
                operation:
                  this.context.operation ??
                  (this.context.action === 'story_structure' ? 'story_structure' : 'story_guide'),
                promptLength: prompt.length,
              }
            : {
                ...(this.context.operation ? { operation: this.context.operation } : {}),
                prompt,
              }),
          options: sanitizedOptions,
          timestamp: new Date().toISOString(),
          processingTimeMs,
          resultLength: result.length,
          usageSource: observedUsage?.inputTokens == null ? 'estimate' : 'api',
          thinkingTokens: observedUsage?.thinkingTokens ?? 0,
        },
      });

      return result;
    } catch (error) {
      if (observedUsage?.inputTokens != null && observedUsage.outputTokens != null) {
        this.recordUsageAsync({
          authorId: this.context.authorId,
          storyId: this.context.storyId,
          action: this.context.action,
          aiModel: observedUsage.model ?? this.determineModel(options),
          inputTokens: observedUsage.inputTokens,
          outputTokens: observedUsage.outputTokens,
          cachedInputTokens: observedUsage.cachedInputTokens ?? 0,
          inputPromptJson: {
            operation: this.context.operation ?? this.context.action,
            status: 'failed',
            usageSource: 'api',
            processingTimeMs: Date.now() - startTime,
            thinkingTokens: observedUsage.thinkingTokens ?? 0,
          },
        });
      }
      if (options?.privateContent) {
        if (!(options.signal?.reason instanceof HandledDeadline))
          logger.error('Private text generation failed with token tracking', {
            context: this.context,
            promptLength: prompt.length,
          });
        throw error;
      }
      const anyErr: any = error as any;
      const structured =
        anyErr && (anyErr.cause?.error || anyErr.response?.error || anyErr.error)
          ? {
              apiCode:
                anyErr.cause?.error?.code || anyErr.response?.error?.code || anyErr.error?.code,
              apiStatus:
                anyErr.cause?.error?.status ||
                anyErr.response?.error?.status ||
                anyErr.error?.status,
              apiMessage:
                anyErr.cause?.error?.message ||
                anyErr.response?.error?.message ||
                anyErr.error?.message,
            }
          : {};
      logger.error('Text generation failed with token tracking', {
        error: error instanceof Error ? error.message : String(error),
        ...structured,
        context: this.context,
        promptLength: prompt.length,
        processingTimeMs: Date.now() - startTime,
      });
      throw error;
    }
  }

  /**
   * Remove/condense large binary fields from options before storing/logging
   */
  private sanitizeOptions(options?: TextGenerationOptions): Record<string, unknown> {
    if (!options) return {};
    const { mediaParts, ...rest } = options as any;
    const sanitized: Record<string, unknown> = { ...rest };
    delete sanitized.usageObserver;
    delete sanitized.signal;
    if (options?.privateContent) {
      delete sanitized.systemInstruction;
      delete sanitized.contextId;
    }
    if (Array.isArray(mediaParts)) {
      sanitized.mediaParts = mediaParts.map((mp: any) => {
        const isString = typeof mp?.data === 'string';
        let sizeBytes = 0;
        if (isString) {
          // If data URL/base64 string, estimate decoded size
          const str: string = mp.data;
          const b64 = /^data:[^;]+;base64,(.*)$/.exec(str)?.[1] || str;
          try {
            sizeBytes = Buffer.byteLength(Buffer.from(b64, 'base64'));
          } catch {
            sizeBytes = b64.length;
          }
        } else if (mp?.data && typeof mp.data.length === 'number') {
          sizeBytes = mp.data.length;
        }
        return { mimeType: mp?.mimeType, sizeBytes };
      });
    }
    return sanitized;
  }

  async initializeContext?(
    contextId: string,
    systemPrompt: string,
    previousContent?: string[],
  ): Promise<void> {
    if (this.baseService.initializeContext) {
      return this.baseService.initializeContext(contextId, systemPrompt, previousContent);
    }
  }

  async clearContext?(contextId: string): Promise<void> {
    if (this.baseService.clearContext) {
      return this.baseService.clearContext(contextId);
    }
  }

  /**
   * Estimate token usage based on text length
   * This is a rough approximation: 1 token ≈ 4 characters for English text
   */
  private estimateTokenUsage(
    prompt: string,
    result: string,
  ): {
    inputTokens: number;
    outputTokens: number;
  } {
    return {
      inputTokens: Math.ceil(prompt.length / 4),
      outputTokens: Math.ceil(result.length / 4),
    };
  }

  private resolveTokenUsage(
    prompt: string,
    result: string,
    observedUsage?: TextGenerationUsage,
  ): {
    inputTokens: number;
    outputTokens: number;
  } {
    if (observedUsage) {
      const inputTokens = observedUsage.inputTokens ?? Math.ceil(prompt.length / 4);
      let outputTokens = observedUsage.outputTokens;

      if (outputTokens == null && observedUsage.totalTokens != null) {
        outputTokens = Math.max(observedUsage.totalTokens - (observedUsage.inputTokens ?? 0), 0);
      }

      if (outputTokens == null) {
        outputTokens = Math.ceil(result.length / 4);
      }

      return { inputTokens, outputTokens };
    }

    return this.estimateTokenUsage(prompt, result);
  }

  /**
   * Determine the AI model being used
   */
  private determineModel(options?: TextGenerationOptions): string {
    if (options?.model) {
      return options.model;
    }

    // Fallback to environment configuration
    const provider = process.env.TEXT_PROVIDER || 'google-genai';
    if (provider === 'openai') {
      return process.env.OPENAI_BASE_MODEL || process.env.OPENAI_TEXT_MODEL || 'gpt-5.5';
    } else if (provider === 'google-genai') {
      return process.env.GOOGLE_GENAI_MODEL || 'gemini-4-hydrogen';
    }

    return 'unknown';
  }

  /**
   * Record usage asynchronously to avoid blocking the response
   */
  private recordUsageAsync(
    usageData: Parameters<typeof tokenUsageTrackingService.recordUsage>[0],
  ): void {
    // Use setImmediate to record usage asynchronously
    setImmediate(async () => {
      try {
        await tokenUsageTrackingService.recordUsage(usageData);
      } catch (error) {
        logger.error('Failed to record token usage asynchronously', {
          error: error instanceof Error ? error.message : String(error),
          usageData: { ...usageData, inputPromptJson: 'REDACTED' },
        });
      }
    });
  }
}

/**
 * Token Usage Middleware for Image Generation
 */
export class ImageGenerationMiddleware implements IImageGenerationService {
  constructor(
    private baseService: IImageGenerationService,
    private context: AICallContext,
  ) {}

  /** True when the wrapped provider service really implements edit(). */
  public supportsEdit(): boolean {
    return typeof this.baseService.edit === 'function';
  }

  async generate(prompt: string, options?: ImageGenerationOptions): Promise<Buffer> {
    const startTime = Date.now();

    try {
      logger.info('Starting image generation with token tracking', {
        context: this.context,
        promptLength: prompt.length,
        model: options?.model,
      });

      // Make the actual AI call
      const result = await this.baseService.generate(prompt, options);

      // Calculate processing time
      const processingTimeMs = Date.now() - startTime;

      // Try to read real usage metadata attached by the OpenAI provider.
      // The provider augments the returned Buffer with __openaiUsage when available.
      const augmented = result as Buffer & {
        __openaiResponseId?: string;
        __openaiUsage?: {
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
        };
      };
      const realUsage = augmented.__openaiUsage;
      // Gemini Interactions usage attached by the Google provider
      const geminiUsage = (result as Buffer & { __geminiUsage?: GeminiImageUsage }).__geminiUsage;

      // Prefer real API usage; fall back to estimates when unavailable
      const inputTokens =
        realUsage?.input_tokens ??
        geminiUsage?.inputTokens ??
        Math.ceil((prompt.length + (options?.systemPrompt?.length ?? 0)) / 4);
      const outputTokens =
        realUsage?.output_tokens ??
        geminiUsage?.outputTokens ??
        (this.determineModel(options) === 'gemini-nano-banana-3' ? 1680 : 1000);
      const usageSource = realUsage || geminiUsage?.outputTokens !== undefined ? 'api' : 'estimate';

      // Sanitize options (remove raw buffers from reference images before persisting)
      const sanitizedOptions = this.sanitizeImageOptions(options);

      // Record the usage asynchronously with sanitized data only
      this.recordUsageAsync({
        authorId: this.context.authorId,
        storyId: this.context.storyId,
        action: this.context.action,
        aiModel: this.determineModel(options),
        inputTokens,
        outputTokens,
        ...this.openaiImageCostFields(result),
        ...(geminiUsage?.imageSize && { imageSize: geminiUsage.imageSize }),
        ...(geminiUsage?.imageOutputTokens !== undefined &&
          geminiUsage.outputTokens !== undefined && {
            imageOutputTokens: geminiUsage.imageOutputTokens,
          }),
        inputPromptJson: {
          ...(options?.privateContent ? { promptLength: prompt.length } : { prompt }),
          options: sanitizedOptions,
          usageSource,
          thinkingTokens: geminiUsage?.thinkingTokens ?? 0,
          timestamp: new Date().toISOString(),
          processingTimeMs,
          imageSizeBytes: result.length,
        },
      });

      logger.info('Image generation completed with token tracking', {
        context: this.context,
        promptLength: prompt.length,
        imageSizeBytes: result.length,
        processingTimeMs,
        inputTokens,
        outputTokens,
        usageSource,
        responseId: augmented.__openaiResponseId,
      });

      return result;
    } catch (error) {
      if (options?.privateContent) {
        logger.error('Private image generation failed with token tracking', {
          context: this.context,
          promptLength: prompt.length,
        });
        throw error;
      }
      const anyErr: any = error as any;
      const structured =
        anyErr && (anyErr.cause?.error || anyErr.response?.error || anyErr.error)
          ? {
              apiCode:
                anyErr.cause?.error?.code || anyErr.response?.error?.code || anyErr.error?.code,
              apiStatus:
                anyErr.cause?.error?.status ||
                anyErr.response?.error?.status ||
                anyErr.error?.status,
              apiMessage:
                anyErr.cause?.error?.message ||
                anyErr.response?.error?.message ||
                anyErr.error?.message,
            }
          : {};
      logger.error('Image generation failed with token tracking', {
        error: error instanceof Error ? error.message : String(error),
        ...structured,
        context: this.context,
        promptLength: prompt.length,
        processingTimeMs: Date.now() - startTime,
      });
      throw error;
    }
  }

  /**
   * Edit an existing image with token tracking
   */ async edit(
    prompt: string,
    originalImage: Buffer,
    options?: ImageGenerationOptions,
  ): Promise<Buffer> {
    const startTime = Date.now();

    try {
      logger.info('MIDDLEWARE: Starting image editing with token tracking', {
        context: this.context,
        promptLength: prompt.length,
        originalImageSize: originalImage.length,
        model: options?.model,
        hasEditMethod: typeof this.baseService.edit !== 'undefined',
      });

      // Check if the base service supports editing
      if (!this.baseService.edit) {
        throw new Error('Base image service does not support editing');
      }

      // Make the actual AI call
      const result = await this.baseService.edit(prompt, originalImage, options);

      // Calculate processing time
      const processingTimeMs = Date.now() - startTime;

      // Try to read real usage metadata attached by the OpenAI provider.
      const augmentedEdit = result as Buffer & {
        __openaiUsage?: {
          input_tokens?: number;
          output_tokens?: number;
          total_tokens?: number;
        };
      };
      const realEditUsage = augmentedEdit.__openaiUsage;
      const geminiUsage = (result as Buffer & { __geminiUsage?: GeminiImageUsage }).__geminiUsage;

      // Prefer real API usage; fall back to estimates when unavailable
      const inputTokens =
        realEditUsage?.input_tokens ??
        geminiUsage?.inputTokens ??
        Math.ceil((prompt.length + (options?.systemPrompt?.length ?? 0)) / 4) +
          Math.ceil(originalImage.length / 1000);
      const outputTokens =
        realEditUsage?.output_tokens ??
        geminiUsage?.outputTokens ??
        (this.determineModel(options) === 'gemini-nano-banana-3' ? 1680 : 1500);
      const editUsageSource =
        realEditUsage || geminiUsage?.outputTokens !== undefined ? 'api' : 'estimate';

      // Sanitize options (strip raw reference image buffers)
      const sanitizedOptions = this.sanitizeImageOptions(options);

      // Record the usage asynchronously
      this.recordUsageAsync({
        authorId: this.context.authorId,
        storyId: this.context.storyId,
        action: this.context.action,
        aiModel: this.determineModel(options),
        inputTokens,
        outputTokens,
        ...this.openaiImageCostFields(result),
        ...(geminiUsage?.imageSize && { imageSize: geminiUsage.imageSize }),
        ...(geminiUsage?.imageOutputTokens !== undefined &&
          geminiUsage.outputTokens !== undefined && {
            imageOutputTokens: geminiUsage.imageOutputTokens,
          }),
        inputPromptJson: {
          ...(options?.privateContent ? { promptLength: prompt.length } : { prompt }),
          options: sanitizedOptions,
          usageSource: editUsageSource,
          thinkingTokens: geminiUsage?.thinkingTokens ?? 0,
          originalImageSize: originalImage.length,
          timestamp: new Date().toISOString(),
          processingTimeMs,
          editedImageSizeBytes: result.length,
        },
      });

      logger.info('Image editing completed with token tracking', {
        context: this.context,
        promptLength: prompt.length,
        originalImageSize: originalImage.length,
        editedImageSizeBytes: result.length,
        processingTimeMs,
        inputTokens,
        outputTokens,
        usageSource: editUsageSource,
      });

      return result;
    } catch (error) {
      logger.error('Image editing failed with token tracking', {
        error: options?.privateContent
          ? '[omitted]'
          : error instanceof Error
            ? error.message
            : String(error),
        context: this.context,
        promptLength: prompt.length,
        originalImageSize: originalImage.length,
        processingTimeMs: Date.now() - startTime,
      });
      throw error;
    }
  }

  /**
   * Determine the AI model being used for image generation
   */
  private determineModel(options?: ImageGenerationOptions): string {
    if (options?.model) {
      return options.model;
    }

    // Fallback to environment configuration
    const provider = process.env.IMAGE_PROVIDER || 'google-genai';
    if (provider === 'openai') {
      return (
        process.env.OPENAI_IMAGE_TOOL_MODEL ||
        process.env.OPENAI_BASE_MODEL ||
        'gpt-image-2.5-flare'
      );
    } else if (provider === 'google-genai') {
      return process.env.GOOGLE_GENAI_IMAGE_MODEL || 'gemini-nano-banana-3';
    }

    return 'unknown';
  }

  /**
   * Record usage asynchronously to avoid blocking the response
   */
  private recordUsageAsync(
    usageData: Parameters<typeof tokenUsageTrackingService.recordUsage>[0],
  ): void {
    setImmediate(async () => {
      try {
        await tokenUsageTrackingService.recordUsage(usageData);
      } catch (error) {
        logger.error('Failed to record image generation usage asynchronously', {
          error: error instanceof Error ? error.message : String(error),
          usageData: { ...usageData, inputPromptJson: 'REDACTED' },
        });
      }
    });
  }

  /**
   * Sanitize ImageGenerationOptions by replacing referenceImages buffers with size metadata only.
   * Prevents large binary data from being logged or stored (privacy & storage efficiency).
   */
  /** Quality/size the OpenAI image tool actually used, for quality x size pricing. */
  private openaiImageCostFields(result: Buffer): {
    imageQuality?: 'low' | 'medium' | 'high' | 'auto';
    imageSize?: string;
  } {
    const meta = (result as Buffer & { __openaiImageMeta?: OpenAIImageMeta }).__openaiImageMeta;
    return meta ? { imageQuality: meta.quality, imageSize: meta.size } : {};
  }

  private sanitizeImageOptions(options?: ImageGenerationOptions): Record<string, unknown> {
    if (!options) return {};
    if (options.privateContent)
      return {
        privateContent: true,
        model: options.model,
        imageType: options.imageType,
        referenceImageCount: options.referenceImages?.length ?? 0,
      };
    const { referenceImages, ...rest } = options as any;
    const sanitized: Record<string, unknown> = { ...rest };
    if (Array.isArray(referenceImages)) {
      sanitized.referenceImages = referenceImages.map((ri: any) => ({
        mimeType: ri?.mimeType,
        source: ri?.source,
        sizeBytes: ri?.buffer ? ri.buffer.length || 0 : 0,
      }));
    }
    return sanitized;
  }
}

/**
 * Factory function to create AI services with token tracking middleware
 */
export function withTokenTracking<T extends ITextGenerationService | IImageGenerationService>(
  service: T,
  context: AICallContext,
): T {
  if ('complete' in service) {
    return new TextGenerationMiddleware(service as ITextGenerationService, context) as unknown as T;
  } else if ('generate' in service) {
    return new ImageGenerationMiddleware(
      service as IImageGenerationService,
      context,
    ) as unknown as T;
  }

  throw new Error('Unsupported service type for token tracking');
}
