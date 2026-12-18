import { z } from 'zod';
import { config } from 'dotenv';
import fs from 'fs';
import path from 'path';

// Load environment variables based on NODE_ENV
const nodeEnv = process.env.NODE_ENV || 'development';
const shouldQuietEnv = nodeEnv === 'test';

const loadEnvFile = (envPath: string): void => {
  config({ path: envPath, quiet: shouldQuietEnv });
};

// Load appropriate environment files only if they exist
if (nodeEnv === 'production') {
  // In production (Cloud Run), environment variables are set via deployment config
  // Only load .env.production if it exists locally
  if (fs.existsSync('.env.production')) {
    loadEnvFile('.env.production');
  }
} else if (nodeEnv === 'development') {
  if (fs.existsSync('.env.local')) {
    loadEnvFile('.env.local');
  }
  if (fs.existsSync('.env')) {
    loadEnvFile('.env');
  }
} else {
  if (fs.existsSync(`.env.${nodeEnv}`)) {
    loadEnvFile(`.env.${nodeEnv}`);
  }
  if (nodeEnv !== 'test' && fs.existsSync('.env')) {
    loadEnvFile('.env');
  }
}

// Environment schema based on .env.schema.json
/**
 * Boolean flag: case-insensitive, trimmed 'true'/'false'/'1'/'0'; empty or unset is false.
 * Mirrored by the pattern in .env.schema.json.
 */
export const booleanFlagSchema = z
  .string()
  .optional()
  .transform((v) => (v ?? '').trim().toLowerCase())
  .pipe(z.enum(['', 'true', 'false', '1', '0']))
  .transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  APP_BASE_URL: z.url().default('https://mythoria.pt'),
  BIOGRAPHER_ENABLED: booleanFlagSchema,
  BIOGRAPHER_LIVE_ENABLED: booleanFlagSchema,
  BIOGRAPHER_WEBAPP_URL: z.string().url().optional(),
  BIOGRAPHER_STORAGE_BUCKET: z.string().min(1).optional(),
  BIOGRAPHER_INTERNAL_API_KEY: z.string().optional(),
  BIOGRAPHER_ALLOWED_ORIGINS: z.string().optional(),
  BIOGRAPHER_LIVE_MODEL: z.enum(['gemini-3.8-live', 'gemini-live-1']).default('gemini-live-1'),
  BIOGRAPHER_GOOGLE_LOCATION: z.literal('eu').default('eu'),
  BIOGRAPHER_VOICE_NAME: z.string().default('Puck'),
  BIOGRAPHER_MAX_CONNECTIONS: z.coerce.number().int().positive().max(1000).default(20),
  // Added 'test' to support Jest and other test runners without failing validation
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']),
  PORT: z.string().default('8080').transform(Number),
  DB_HOST: z.string(),
  DB_PORT: z.string().transform(Number),
  DB_USER: z.string(),
  DB_PASSWORD: z.string(),
  DB_NAME: z.string(),
  /** Workflows metadata DB (see drizzle.workflows.config.ts, workflows-db.ts). */
  WORKFLOWS_DB: z.string().optional().default('workflows_db'),
  GOOGLE_CLOUD_PROJECT_ID: z.string(),
  GOOGLE_CLOUD_REGION: z.string(),
  GOOGLE_GENAI_CLOUD_REGION: z.string().optional().default('global'),
  STORAGE_BUCKET_NAME: z.string(),
  PRINT_PROOF_BUCKET: z.string().min(1).optional(),
  PREMIUM_BOOK_BUCKET: z.string().trim().min(1).optional(),
  PREMIUM_IMAGE_PROVIDER: z.literal('openai').default('openai'),
  PREMIUM_IMAGE_MODEL: z.string().trim().min(1).default('gpt-image-2.6-sunburst'),
  PREMIUM_IMAGE_QUALITY: z.enum(['low', 'medium', 'high', 'xhigh', 'max', 'auto']).default('max'),
  PREMIUM_IMAGE_SPREAD_SIZE: z.string().default('3840x1952'),
  PREMIUM_IMAGE_SQUARE_SIZE: z.string().default('1536x1536'),
  PREMIUM_TEXT_MODEL: z.enum(['gemini-4-neon', 'gemini-helium']).default('gemini-4-neon'),
  IMAGE_GENERATION_MODEL: z.string().optional(),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).optional().default('info'),
  DEBUG_AI_FULL_PROMPTS: z.string().optional().default('false'),
  DEBUG_AI_FULL_RESPONSES: z.string().optional().default('false'),
  DEBUG_PERSIST_PROMPTS: z.string().optional().default('false'),
  /** Required in production; middleware reads process.env directly. Empty allowed for some test contexts. */
  STORY_GENERATION_WORKFLOW_API_KEY: z.string().default(''),
  ANALYTICS_SCHEDULER_SERVICE_ACCOUNT: z.string().email().optional(),
  DEPLOY_GIT_SHA: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  DEPLOY_BUILD_ID: z.string().uuid().optional(),
  TEXT_PROVIDER: z.enum(['openai', 'google-genai']).optional().default('google-genai'),
  IMAGE_PROVIDER: z.enum(['openai', 'google-genai']).optional().default('google-genai'),
  IMAGE_ANALYZER_PROVIDER: z.enum(['openai', 'google-genai']).optional(),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_BASE_MODEL: z.string().optional().default('gpt-5.5'),
  OPENAI_TEXT_MODEL: z.string().optional(), // legacy alias for base model
  /** Legacy alias read in src/ai/gateway.ts; prefer OPENAI_BASE_MODEL. */
  OPENAI_MODEL: z.string().optional(),
  OPENAI_IMAGE_TOOL_MODEL: z.string().optional().default('gpt-image-2.5-flare'),
  OPENAI_IMAGE_QUALITY: z.enum(['low', 'standard', 'high']).optional().default('low'),

  // Temp directory configuration
  TEMP_DIR: z.string().optional(),
  GHOSTSCRIPT_BINARY: z.string().optional(),
  FFMPEG_BINARY: z.string().optional().default('ffmpeg'),
  FFPROBE_BINARY: z.string().optional().default('ffprobe'),

  // Google GenAI Configuration
  GOOGLE_GENAI_API_KEY: z.string().optional(),
  GOOGLE_GENAI_API_VERSION: z.literal('v1beta').default('v1beta'),
  STORY_TEXT_GENERATION_MODE: z.enum(['hybrid', 'chapter_by_chapter']).default('hybrid'),
  STORY_SEQUENTIAL_AUDIENCES: z
    .string()
    .default('young_adult_15-17,adult_18+')
    .refine(
      (value) =>
        value
          .split(',')
          .every((item) =>
            [
              'children_0-2',
              'children_3-6',
              'children_7-10',
              'children_11-14',
              'young_adult_15-17',
              'adult_18+',
              'all_ages',
            ].includes(item.trim()),
          ),
      'Invalid sequential audience list',
    ),
  STORY_SEQUENTIAL_MIN_CHAPTERS: z.coerce.number().int().positive().default(8),
  STORY_WHOLE_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(65537).max(1048576).default(262144),
  STORY_CHAPTER_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(65537).max(1048576).default(131072),

  GOOGLE_GENAI_THINKING_LEVEL: z
    .enum(['minimal', 'low', 'medium', 'high', 'xhigh'])
    .default('high'),
  GOOGLE_GENAI_MODEL: z.literal('gemini-helium').default('gemini-helium'),
  GOOGLE_GENAI_IMAGE_MODEL: z.string().optional().default('gemini-nano-banana-3'),
  /** If set to "true", use Vertex instead of API key (advanced). */
  GOOGLE_GENAI_USE_VERTEX: z.string().optional(),
  /** Debug: force REST transport for GenAI image client. */
  GOOGLE_GENAI_FORCE_REST: z.string().optional(),
  /** Debug: disable Imagen mapping in the image pipeline. */
  GOOGLE_GENAI_DISABLE_IMAGEN_MAPPING: z.string().optional(),

  // TTS Configuration
  // Supports OpenAI and Google Gemini TTS providers
  TTS_PROVIDER: z.enum(['openai', 'google-genai']).optional().default('google-genai'),
  TTS_MODEL: z.string().optional().default('gemini-3.8-flash-tts'),
  TTS_VOICE: z.string().optional().default('Charon'),
  TTS_SPEED: z.string().optional().default('1'),
  TTS_LANGUAGE: z.string().optional().default('en-US'),
  // Per-chunk narration direction (mood styles + sparse inline audio tags) via a text LLM.
  // Gemini TTS only; defaults off.
  TTS_EXPRESSIVE_DIRECTION_ENABLED: booleanFlagSchema,
  // Optional Gemini text model for narration direction; defaults to GOOGLE_GENAI_MODEL.
  TTS_DIRECTION_MODEL: z.literal('gemini-helium').optional(),

  // Background Music Configuration
  // Controls whether background music is mixed with narration audio
  BACKGROUND_MUSIC_ENABLED: z
    .string()
    .optional()
    .default('true')
    .transform((v) => v === 'true' || v === '1'),
  // Volume of background music relative to narration (0.0 to 1.0)
  BACKGROUND_MUSIC_VOLUME: z
    .string()
    .optional()
    .default('0.08')
    .transform((v) => {
      const n = v ? parseFloat(v) : 0.08;
      return Number.isNaN(n) ? 0.08 : Math.max(0, Math.min(1, n));
    }),
  // Volume of narrator voice (1.0 = original, >1.0 = louder)
  NARRATOR_VOLUME: z
    .string()
    .optional()
    .default('1.0')
    .transform((v) => {
      const n = v ? parseFloat(v) : 1.0;
      return Number.isNaN(n) ? 1.0 : Math.max(0.1, n);
    }),
  // Fade in duration in seconds for background music
  BACKGROUND_MUSIC_FADE_IN: z
    .string()
    .optional()
    .default('0.5')
    .transform((v) => {
      const n = v ? parseFloat(v) : 0.5;
      return Number.isNaN(n) ? 0.5 : Math.max(0, n);
    }),
  // Fade out duration in seconds for background music
  BACKGROUND_MUSIC_FADE_OUT: z
    .string()
    .optional()
    .default('0.5')
    .transform((v) => {
      const n = v ? parseFloat(v) : 0.5;
      return Number.isNaN(n) ? 0.5 : Math.max(0, n);
    }),

  // Notification Engine
  NOTIFICATION_ENGINE_URL: z.string().optional(),
  NOTIFICATION_ENGINE_API_KEY: z.string().optional(),

  // Mythoria Admin integration
  MYTHORIA_ADMIN_URL: z.string().url().optional(),
  MYTHORIA_ADMIN_API_KEY: z.string().optional(),

  // Webapp webhook for persisting async text edits
  WEBAPP_WEBHOOK_URL: z.string().url().optional(),
  WEBAPP_WEBHOOK_SECRET: z.string().optional(),

  // Image Size Configuration
  IMAGE_DEFAULT_WIDTH: z.string().optional().default('1024').transform(Number),
  IMAGE_DEFAULT_HEIGHT: z.string().optional().default('1536').transform(Number),
  IMAGE_CHAPTER_WIDTH: z.string().optional().default('1024').transform(Number),
  IMAGE_CHAPTER_HEIGHT: z.string().optional().default('1536').transform(Number),
  IMAGE_COVER_WIDTH: z.string().optional().default('1024').transform(Number),
  IMAGE_COVER_HEIGHT: z.string().optional().default('1536').transform(Number),
  // Story generation contextual memory cap (characters). Controls how much outline + summaries + last chapters we include.
  STORY_CONTEXT_MAX_CHARS: z
    .string()
    .optional()
    .transform((v) => {
      const n = v ? parseInt(v, 10) : 12000;
      return Number.isNaN(n) ? 12000 : n;
    }),
});

/** Stable list of variable names validated by Zod (for env parity tooling). */
export const zodEnvironmentVariableNames = Object.keys(envSchema.shape) as string[];

/** The only Gemini TTS model this service supports. */
export const SUPPORTED_GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';

// Cross-field rules. Kept separate so `envSchema.shape` stays available for parity tooling.
const validatedEnvSchema = envSchema.superRefine((env, ctx) => {
  for (const key of ['PREMIUM_IMAGE_SPREAD_SIZE', 'PREMIUM_IMAGE_SQUARE_SIZE'] as const) {
    const raw = env[key];
    const [width = 0, height = 0] = raw.split('x').map(Number);
    const ratio = key === 'PREMIUM_IMAGE_SPREAD_SIZE' ? 17.25 / 8.75 : 1;
    if (
      !/^\d+x\d+$/.test(raw) ||
      width <= 0 ||
      height <= 0 ||
      width < 768 ||
      height < 768 ||
      width > 3840 ||
      height > 3840 ||
      width % 16 ||
      height % 16 ||
      Math.abs(width / height - ratio) > 0.02 ||
      width * height > 8_294_400
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: 'Invalid premium OpenAI image dimensions',
      });
    }
  }
  if (
    env.PREMIUM_BOOK_BUCKET &&
    (env.PREMIUM_BOOK_BUCKET === env.STORAGE_BUCKET_NAME || !env.OPENAI_API_KEY?.trim())
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['PREMIUM_BOOK_BUCKET'],
      message: 'Premium generation requires a separate private bucket and OpenAI credentials',
    });
  }
  if (env.TTS_PROVIDER === 'google-genai' && env.TTS_MODEL !== SUPPORTED_GEMINI_TTS_MODEL) {
    ctx.addIssue({
      code: 'custom',
      path: ['TTS_MODEL'],
      message: `TTS_MODEL "${env.TTS_MODEL}" is not supported for google-genai. Only ${SUPPORTED_GEMINI_TTS_MODEL} is supported.`,
    });
  }
});

export type Environment = z.infer<typeof envSchema>;

let cachedEnv: Environment | null = null;

export function getEnvironment(): Environment {
  if (cachedEnv) {
    return cachedEnv;
  }

  try {
    // Ensure PORT is set (Cloud Run sets it automatically, but provide a fallback)
    const envVars = {
      ...process.env,
      PORT: process.env.PORT || '8080',
      // Ensure backward compatibility with GOOGLE_CLOUD_REGION
      GOOGLE_CLOUD_REGION: process.env.GOOGLE_CLOUD_REGION,
      GOOGLE_GENAI_CLOUD_REGION: process.env.GOOGLE_GENAI_CLOUD_REGION || 'global',
    };

    cachedEnv = validatedEnvSchema.parse(envVars);
    return cachedEnv;
  } catch (error) {
    console.error('Environment validation failed:', error);
    throw error;
  }
}

export function validateEnvironment(): void {
  const schemaPath = path.join(process.cwd(), '.env.schema.json');

  if (fs.existsSync(schemaPath)) {
    console.log('✅ Environment schema found');
  }
  try {
    const env = getEnvironment();
    console.log('✅ Environment variables validated successfully');
    console.log(`📍 Running in ${env.NODE_ENV} mode`);
    console.log(`🔌 Server will start on port ${env.PORT}`);
    console.log(`🏢 Google Cloud Project: ${env.GOOGLE_CLOUD_PROJECT_ID}`);
    console.log(`📦 Storage Bucket: ${env.STORAGE_BUCKET_NAME}`);
    console.log(`🎨 Image Provider: ${env.IMAGE_PROVIDER}`);
    if (env.IMAGE_PROVIDER === 'openai') {
      const baseModel = env.OPENAI_BASE_MODEL || env.OPENAI_TEXT_MODEL || 'gpt-5.5';
      const imageToolModel = env.OPENAI_IMAGE_TOOL_MODEL || 'gpt-image-2.5-flare';
      console.log(`🤖 OpenAI Base Model: ${baseModel}`);
      console.log(`🖼️ OpenAI Image Tool Model: ${imageToolModel}`);
    } else if (env.IMAGE_PROVIDER === 'google-genai') {
      console.log(`🖼️ Google Imagen Model: ${env.GOOGLE_GENAI_IMAGE_MODEL}`);
    }
  } catch (error) {
    console.error('❌ Environment validation failed');
    throw error;
  }
}

// Export individual config objects for easier imports
export const databaseConfig = {
  get: () => {
    const env = getEnvironment();
    return {
      host: env.DB_HOST,
      port: env.DB_PORT,
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      database: env.DB_NAME,
      ssl: false, // Always false as per requirement
    };
  },
};

export const googleCloudConfig = {
  get: () => {
    const env = getEnvironment();
    return {
      projectId: env.GOOGLE_CLOUD_PROJECT_ID,
      region: env.GOOGLE_CLOUD_REGION,
      storageBucket: env.STORAGE_BUCKET_NAME,
      workflows: {
        location: env.GOOGLE_CLOUD_REGION,
      },
    };
  },
};
