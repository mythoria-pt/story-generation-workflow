/**
 * Prompt Service
 * Handles loading and processing of AI prompts from JSON files
 */

import { readFile } from 'fs/promises';
import { posix as pathPosix } from 'path';
import { logger } from '@/config/logger.js';
import { getPromptsPath } from '../shared/path-utils.js';

export interface PromptTemplate {
  systemPrompt?: string;
  userPrompt: string;
  outputFormat?: string;
  templateVariables?: Record<string, string>;
}

export interface ImageStyleTemplate {
  systemPrompt: string;
  style: string;
}

export interface ImageStylesCollection {
  [styleName: string]: ImageStyleTemplate;
}

export interface ImageGenerationPromptParts {
  systemPrompt: string;
  userPrompt: string;
}

export interface ImageGenerationPromptVariables {
  bookTitle: string;
  promptText: string;
  customInstructions?: string;
}

export class PromptService {
  private static readonly PROMPTS_BASE_PATH = getPromptsPath();

  /**
   * Load a prompt template from JSON file
   */
  static async loadPrompt(locale: string, promptName: string): Promise<PromptTemplate> {
    try {
      const promptPath = pathPosix.join(this.PROMPTS_BASE_PATH, locale, `${promptName}.json`);
      const promptContent = await readFile(promptPath, 'utf-8');
      const promptTemplate = JSON.parse(promptContent) as PromptTemplate;

      logger.debug('Prompt template loaded successfully', {
        locale,
        promptName,
        promptPath,
      });

      return promptTemplate;
    } catch (error) {
      logger.error('Failed to load prompt template', {
        error: error instanceof Error ? error.message : String(error),
        locale,
        promptName,
      });
      throw new Error(`Failed to load prompt template: ${locale}/${promptName}`);
    }
  }

  /**
   * Load an image prompt template from JSON file
   * These are stored in src/prompts/images/
   */
  static async loadImagePrompt(imageType: string): Promise<PromptTemplate> {
    try {
      const promptPath = pathPosix.join(this.PROMPTS_BASE_PATH, 'images', `${imageType}.json`);
      const promptContent = await readFile(promptPath, 'utf-8');
      const promptTemplate = JSON.parse(promptContent) as PromptTemplate;

      logger.debug('Image prompt template loaded successfully', {
        imageType,
        promptPath,
      });

      return promptTemplate;
    } catch (error) {
      logger.error('Failed to load image prompt template', {
        error: error instanceof Error ? error.message : String(error),
        imageType,
      });
      throw new Error(`Failed to load image prompt template: images/${imageType}.json`);
    }
  }

  /**
   * Load a shared/root-level prompt template from JSON file
   * These are stored directly in src/prompts/ (not in a locale subfolder)
   */
  static async loadSharedPrompt(promptName: string): Promise<PromptTemplate> {
    try {
      const promptPath = pathPosix.join(this.PROMPTS_BASE_PATH, `${promptName}.json`);
      const promptContent = await readFile(promptPath, 'utf-8');
      const promptTemplate = JSON.parse(promptContent) as PromptTemplate;

      logger.debug('Shared prompt template loaded successfully', {
        promptName,
        promptPath,
      });

      return promptTemplate;
    } catch (error) {
      logger.error('Failed to load shared prompt template', {
        error: error instanceof Error ? error.message : String(error),
        promptName,
      });
      throw new Error(`Failed to load shared prompt template: ${promptName}.json`);
    }
  }

  /**
   * Process a prompt template by replacing variables
   */
  static processPrompt(template: string, variables: Record<string, unknown>): string {
    // Expand template structure before inserting data. Never re-evaluate author
    // text, including dollar signs, Handlebars or conditional-looking fragments.
    const expanded = template.replace(
      /\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g,
      (block: string, key: string, content: string) => {
        if (!Object.hasOwn(variables, key)) return block;
        return variables[key] && String(variables[key]).trim() ? content : '';
      },
    );
    return expanded.replace(/\{\{(\w+)\}\}/g, (placeholder: string, key: string) =>
      Object.hasOwn(variables, key) ? String(variables[key] ?? '') : placeholder,
    );
  }

  /**
   * Build separate system and user prompt parts with variables replaced
   */
  static buildParts(
    promptTemplate: PromptTemplate,
    variables: Record<string, unknown>,
  ): { systemInstruction?: string | undefined; userPrompt: string } {
    const systemInstruction = promptTemplate.systemPrompt
      ? this.processPrompt(promptTemplate.systemPrompt, variables)
      : undefined;

    const userPrompt = this.processPrompt(promptTemplate.userPrompt, variables);

    return { systemInstruction, userPrompt };
  }

  /**
   * Build a complete prompt with system and user messages
   */
  static buildPrompt(promptTemplate: PromptTemplate, variables: Record<string, unknown>): string {
    const { systemInstruction, userPrompt } = this.buildParts(promptTemplate, variables);

    // Combine system and user prompts
    if (systemInstruction) {
      return `${systemInstruction}\n\n${userPrompt}`;
    }

    return userPrompt;
  }

  /**
   * Load image styles configuration
   */
  static async loadImageStyles(): Promise<ImageStylesCollection> {
    try {
      const stylesPath = pathPosix.join(this.PROMPTS_BASE_PATH, 'imageStyles.json');
      const stylesContent = await readFile(stylesPath, 'utf-8');
      const imageStyles = JSON.parse(stylesContent) as ImageStylesCollection;

      logger.debug('Image styles loaded successfully', {
        stylesCount: Object.keys(imageStyles).length,
        stylesPath,
      });

      return imageStyles;
    } catch (error) {
      logger.error('Failed to load image styles', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new Error('Failed to load image styles configuration');
    }
  }

  /**
   * Get image style prompt for a specific style
   */
  static async getImageStylePrompt(styleName: string): Promise<ImageStyleTemplate> {
    const imageStyles = await this.loadImageStyles();
    if (!imageStyles[styleName]) {
      logger.warn('Image style not found, using default', { styleName });
      // Return a default style if the requested one doesn't exist
      return {
        systemPrompt: 'Create a high-quality image with attention to detail and composition.',
        style: 'high quality, detailed, well-composed',
      };
    }

    return imageStyles[styleName];
  }

  /**
   * Get all available image style names
   */
  static async getAvailableImageStyles(): Promise<string[]> {
    const imageStyles = await this.loadImageStyles();
    return Object.keys(imageStyles);
  }

  /**
   * Build the provider-neutral prompt used for new story illustrations.
   * Keeping template and style assembly here ensures every image provider and
   * every safety retry receives the same complete art direction.
   */
  static async buildImageGenerationPrompt(
    imageType: 'front_cover' | 'back_cover' | 'chapter',
    variables: ImageGenerationPromptVariables,
    graphicalStyle?: string | null,
  ): Promise<ImageGenerationPromptParts> {
    const promptTemplate = await this.loadImagePrompt(imageType);
    const { systemInstruction, userPrompt } = this.buildParts(promptTemplate, {
      ...variables,
      customInstructions: variables.customInstructions?.trim() ?? '',
    });

    const systemPromptParts = systemInstruction ? [systemInstruction] : [];
    if (graphicalStyle) {
      const styleConfig = await this.getImageStylePrompt(graphicalStyle);
      if (styleConfig.systemPrompt) {
        systemPromptParts.push(styleConfig.systemPrompt);
      }
    }

    return {
      systemPrompt: systemPromptParts.join('\n\n'),
      userPrompt,
    };
  }
}
