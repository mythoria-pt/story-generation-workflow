import { readFileSync } from 'fs';
import { join } from 'path';
import puppeteer, { type Page } from 'puppeteer';
import { parse, NodeType } from 'node-html-parser';
import { logger } from '@/config/logger.js';
import { getTemplatesPath } from '@/shared/path-utils.js';
import { getPrintTranslations, formatPublishDate } from '@/utils/print-translations.js';
import { convertToAbsoluteImagePath } from '@/utils/imageUtils.js';
import {
  getPrintDocumentLanguage,
  hyphenatePrintChapterHtml,
  shouldApplyPrintHyphenation,
} from '@/utils/print-hyphenation.js';
import { CMYKConversionService } from './cmyk-conversion.js';
import { PDFPageProcessor } from './pdf-page-processor.js';
import type { ChapterLayoutOverride } from '@/types/print-quality.js';

interface PaperConfig {
  paperTypes: Record<
    string,
    {
      name: string;
      caliper: number;
      description: string;
    }
  >;
  defaultPaperType: string;
  bleedMM: {
    interior: number;
    cover: number;
  };
  safeZoneMM: number;
  trimSize: {
    width: number;
    height: number;
  };
}

interface PrintDimensions {
  pageWidthMM: number;
  pageHeightMM: number;
  spineWidthMM: number;
  coverSpreadWMM: number;
  coverSpreadHMM: number;
}

interface RenderOptions {
  checkTextFit?: boolean;
  width: number;
  height: number;
  outputPath: string;
}

export const PRINT_ASSET_BUCKET = 'mythoria-generated-stories';
const printAssetBase = `https://storage.googleapis.com/${PRINT_ASSET_BUCKET}`;
export const printQrUrl = `${printAssetBase}/qr-code.png`;
export const printLogoUrl = (style?: string | null) =>
  `${printAssetBase}/logo/${style || 'cartoon'}.jpg`;

export interface PrintArtwork {
  bytes: Buffer;
  contentType: string;
}

const luluInsideMarginMM = 29;
const luluOutsideMarginMM = 18;

interface PrintLayoutOptions {
  chapterLayoutOverrides?: Record<number, ChapterLayoutOverride>;
}

export interface PrintSetResult {
  interiorPdfPath: string;
  coverPdfPath: string;
  interiorPreProcessedPdfPath?: string;
  interiorPostProcessedPdfPath?: string;
  interiorCmykPdfPath?: string;
  coverCmykPdfPath?: string;
}

export interface InteriorPrintVariantResult {
  interiorPdfPath: string;
  interiorHtml: string;
  interiorPreProcessedPdfPath: string;
  interiorPostProcessedPdfPath: string;
  imagePageNumbers: number[];
}

export class PrintService {
  private paperConfig: PaperConfig;
  private cmykService: CMYKConversionService;
  private pageProcessor: PDFPageProcessor;

  constructor(
    private readonly luluBinding?: 'paperback' | 'hardcover',
    private readonly resolveArtwork?: (url: string) => Promise<PrintArtwork | undefined>,
  ) {
    const configPath =
      process.env.NODE_ENV === 'production'
        ? join(process.cwd(), 'dist', 'config', 'paper-caliper.json')
        : join(process.cwd(), 'src', 'config', 'paper-caliper.json');
    this.paperConfig = JSON.parse(readFileSync(configPath, 'utf-8'));
    if (luluBinding) {
      this.paperConfig.trimSize = { width: (419.528 * 25.4) / 72, height: (595.276 * 25.4) / 72 };
      this.paperConfig.bleedMM = {
        interior: 3.175,
        cover: luluBinding === 'hardcover' ? 19.05 : 3.175,
      };
      this.paperConfig.safeZoneMM = 12.7;
    }
    this.cmykService = new CMYKConversionService();
    this.pageProcessor = new PDFPageProcessor();
  }

  /**
   * Load a template file and replace variables
   */
  private loadTemplate(templateName: string, variables: Record<string, string>): string {
    const templatePath = join(getTemplatesPath(), templateName);
    const template = readFileSync(templatePath, 'utf-8');

    return template.replace(
      /{{(\w+)}}/g,
      (placeholder, key: string) => variables[key] ?? placeholder,
    );
  }

  /**
   * Generate table of contents HTML
   */
  private generateTableOfContents(chapters: any[]): string {
    return chapters
      .map((chapter: any) => {
        // Extract just the title after the colon, handling translated chapter prefixes
        let cleanTitle = chapter.title;

        // Look for colon and extract everything after it (trimmed)
        // If no colon is found, return the original title
        const colonIndex = cleanTitle.indexOf(':');
        if (colonIndex !== -1) {
          cleanTitle = cleanTitle.substring(colonIndex + 1).trim();
        }

        return `
      <div class="toc-item">
        <span class="toc-chapter-title">${cleanTitle}</span>
      </div>
    `;
      })
      .join('');
  }

  /**
   * Generate chapters HTML with two-page spread design
   */
  private generateChaptersHTML(
    chapters: any[],
    storyLanguage: string,
    targetAudience?: string,
    options: PrintLayoutOptions = {},
  ): string {
    let html = '';
    const chapterLayoutOverrides = options.chapterLayoutOverrides || {};

    // Map target audience to CSS class
    const getTargetAudienceClass = (audience?: string): string => {
      if (!audience) return '';

      const classMap: Record<string, string> = {
        'children_0-2': 'target-children-0-2',
        'children_3-6': 'target-children-3-6',
        'children_7-10': 'target-children-7-10',
        'children_11-14': 'target-children-11-14',
        'young_adult_15-17': 'target-young-adult-15-17',
        'adult_18+': 'target-adult-18-plus',
        all_ages: 'target-all-ages',
      };

      return classMap[audience] || '';
    };

    const audienceClass = getTargetAudienceClass(targetAudience);
    const documentLanguage = getPrintDocumentLanguage(storyLanguage);
    const hyphenationClass = shouldApplyPrintHyphenation(targetAudience)
      ? ' hyphenation-enabled'
      : '';

    // Generate HTML for each chapter
    chapters.forEach((chapter: any, chapterIndex: number) => {
      const chapterNumber = chapterIndex + 1;
      const layoutOverride = chapterLayoutOverrides[chapterNumber];
      const chapterPageClass =
        layoutOverride?.marginLeftMM !== undefined || layoutOverride?.marginRightMM !== undefined
          ? ` chapter-layout-${chapterNumber}`
          : '';
      const chapterStyleVariables = [
        layoutOverride?.lineHeightPt
          ? `--chapter-line-height-reduction: ${(15 - layoutOverride.lineHeightPt).toFixed(2)}pt;`
          : '',
        layoutOverride?.paragraphSpacingPt
          ? `--chapter-paragraph-spacing: ${layoutOverride.paragraphSpacingPt}pt;`
          : '',
      ]
        .filter(Boolean)
        .join(' ');

      // Convert relative image paths to absolute URLs
      let imageUrl = '';
      if (chapter.imageUri) {
        imageUrl = convertToAbsoluteImagePath(chapter.imageUri);
      }

      // Add chapter image (on even page)
      html += `
      <!-- Chapter ${chapterIndex + 1} Image Page (Even/Left) -->
      <div class="chapter-image-page">
        <div class="chapter-image">
          ${imageUrl ? `<img src="${imageUrl}" alt="Chapter ${chapterIndex + 1} illustration" />` : ''}
        </div>
      </div>
      `;

      // Add chapter content (starting on odd page)
      html += `
      <!-- Chapter ${chapterIndex + 1} Content Pages -->
      <div
        class="chapter-content-page${chapterPageClass}"
        data-chapter-number="${chapterNumber}"
        ${chapterStyleVariables ? `style="${chapterStyleVariables}"` : ''}
      >
        <div class="chapter-content-wrapper">
          <div class="chapter-title"><br/><br/>${chapter.title}</div>
          <div class="chapter-content ${audienceClass}${hyphenationClass}" lang="${documentLanguage}">
            ${this.formatChapterContent(chapter.content, storyLanguage, targetAudience)}
          </div>
        </div>
      </div>
      `;
    });

    return html;
  }

  /**
   * Calculate print dimensions based on page count
   */
  calculateDimensions(pageCount: number, paperType?: string): PrintDimensions {
    const paperTypeKey = paperType || this.paperConfig.defaultPaperType;
    const paper = this.paperConfig.paperTypes[paperTypeKey];

    if (!paper) {
      throw new Error(`Unknown paper type: ${paperTypeKey}`);
    }

    const { trimSize, bleedMM } = this.paperConfig;

    const pageWidthMM = trimSize.width + 2 * bleedMM.interior;
    const pageHeightMM = trimSize.height + 2 * bleedMM.interior;
    const spineWidthMM = Math.ceil((pageCount / 2) * paper.caliper * 10) / 10; // Round up to 0.1mm

    const coverSpreadWMM = 2 * trimSize.width + spineWidthMM + 2 * bleedMM.cover;
    const coverSpreadHMM = trimSize.height + 2 * bleedMM.cover;

    return {
      pageWidthMM,
      pageHeightMM,
      spineWidthMM,
      coverSpreadWMM,
      coverSpreadHMM,
    };
  }

  /**
   * Render HTML to PDF using Puppeteer
   */
  async renderPDF(html: string, options: RenderOptions): Promise<void> {
    logger.info('Starting PDF rendering', {
      width: options.width,
      height: options.height,
      outputPath: options.outputPath,
    });

    try {
      await this.withRenderedPage(html, options.checkTextFit ?? false, async (page) => {
        logger.debug('Generating PDF', { outputPath: options.outputPath });
        await page.pdf({
          path: options.outputPath,
          printBackground: true,
          width: `${options.width}mm`,
          height: `${options.height}mm`,
          margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
          preferCSSPageSize: true,
          displayHeaderFooter: false,
          omitBackground: false,
        });
      });
      logger.info(`PDF generated successfully: ${options.outputPath}`);
    } catch (error) {
      logger.error('PDF generation failed', {
        error: error instanceof Error ? error.message : String(error),
        outputPath: options.outputPath,
      });
      throw error;
    }
  }

  async renderPageImages(html: string, squarePixels: number): Promise<Buffer[]> {
    return this.withRenderedPage(
      html,
      true,
      async (page) => {
        const images = [];
        for (const section of await page.$$('section')) {
          images.push(Buffer.from(await section.screenshot({ type: 'png' })));
        }
        return images;
      },
      squarePixels,
    );
  }

  async findTextOverflow(html: string): Promise<string[]> {
    return this.withRenderedPage(html, false, (page) => this.findOverflowingTextAreas(page));
  }

  private async findOverflowingTextAreas(page: Page): Promise<string[]> {
    return page.evaluate(async () => {
      await document.fonts.ready;
      const loadedFonts = new Set<string>();
      for (const font of document.fonts) {
        if (font.status === 'loaded') {
          loadedFonts.add(font.family.replace(/^['"]|['"]$/g, ''));
        }
      }
      return Array.from(document.querySelectorAll<HTMLElement>('.fit')).flatMap((element) => {
        const { fitId, fitFont } = element.dataset;
        if (fitFont && !loadedFonts.has(fitFont)) {
          throw new Error('Premium typesetting font is unavailable');
        }
        const maxHeight = Number.parseFloat(getComputedStyle(element).maxHeight);
        const allowedHeight = Number.isFinite(maxHeight)
          ? Math.max(element.clientHeight, maxHeight)
          : element.clientHeight;
        return element.scrollHeight > allowedHeight + 1 ||
          element.scrollWidth > element.clientWidth + 1
          ? [fitId ?? '']
          : [];
      });
    });
  }

  private async withRenderedPage<T>(
    html: string,
    checkTextFit: boolean,
    action: (page: Page) => Promise<T>,
    squarePixels?: number,
  ): Promise<T> {
    const launchOptions: any = {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        ...(this.luluBinding
          ? ['--force-color-profile=srgb']
          : ['--disable-color-correct-rendering']),
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-features=TranslateUI',
        '--disable-crash-reporter',
        '--disable-breakpad',
      ],
    };

    // In production, use system Chrome
    if (process.env.NODE_ENV === 'production') {
      launchOptions.executablePath = '/usr/bin/google-chrome-stable';
    }

    const browser = await puppeteer.launch(launchOptions);

    try {
      const page = await browser.newPage();
      if (squarePixels) {
        await page.setViewport({ width: squarePixels, height: squarePixels, deviceScaleFactor: 1 });
      }

      let failedArtwork = false;
      if (this.resolveArtwork) {
        await page.setRequestInterception(true);
        await page.setJavaScriptEnabled(false);
        page.on('request', async (request) => {
          if (
            request.resourceType() === 'font' &&
            request.url().startsWith('data:font/woff2;base64,')
          ) {
            await request.continue();
            return;
          }
          if (request.resourceType() !== 'image') {
            await request.abort();
            return;
          }
          try {
            const artwork = await this.resolveArtwork?.(request.url());
            if (artwork) {
              await request.respond({
                status: 200,
                contentType: artwork.contentType,
                body: artwork.bytes,
              });
              return;
            }
          } catch {
            failedArtwork = true;
          }
          await request.abort();
        });
        page.on('requestfailed', (request) => {
          if (request.resourceType() === 'image') failedArtwork = true;
        });
        html = html.replace(
          '<head>',
          `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https://storage.googleapis.com; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">`,
        );
      }
      await page.setContent(html, { waitUntil: 'load' });
      await page.waitForNetworkIdle({ concurrency: 0, idleTime: 500 });

      if (
        this.resolveArtwork &&
        (failedArtwork ||
          !(await page.evaluate(() =>
            Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
          )))
      ) {
        throw new Error('Unable to render all print artwork');
      }

      if (checkTextFit && (await this.findOverflowingTextAreas(page)).length > 0)
        throw new Error('Premium text exceeds its safe area');

      return await action(page);
    } finally {
      await browser.close();
    }
  }

  /**
   * Generate interior PDF HTML
   *
   * Margin Strategy:
   * - Chapter images: Full bleed to page edges (0mm margin)
   * - Text content: Within safe zone with additional 1cm top margin
   */
  generateInteriorHTML(
    storyData: any,
    dimensions: PrintDimensions,
    options: PrintLayoutOptions = {},
  ): string {
    const { pageWidthMM, pageHeightMM } = dimensions;
    const { bleedMM, safeZoneMM } = this.paperConfig;

    // Get translations for the story language
    const storyLanguage = storyData.storyLanguage || 'en-US';
    const translations = getPrintTranslations(storyLanguage);

    // Calculate chapter margins with additional 1cm (10mm) top margin
    const chapterTopMarginMM = safeZoneMM + 10; // Add 1cm to standard safe zone
    const chapterFirstPageTopMarginMM = 40 + 10; // Add 1cm to existing 40mm

    const chapterLayoutOverrides = {
      ...(options.chapterLayoutOverrides || {}),
    } as Record<number, ChapterLayoutOverride>;

    const chapterLayoutStyles = this.generateChapterLayoutStyles(
      chapterLayoutOverrides,
      dimensions,
      chapterTopMarginMM,
      20,
      chapterFirstPageTopMarginMM,
    );

    const variables = {
      title: storyData.title || '',
      pageWidthMM: pageWidthMM.toString(),
      pageHeightMM: pageHeightMM.toString(),
      interiorBleedMM: bleedMM.interior.toString(),
      colourProfile: this.luluBinding ? 'sRGB' : 'CMYK',
      cssBleed: this.luluBinding ? '0' : '3mm',
      printerMarks: this.luluBinding ? 'none' : 'crop cross',
      // Legacy variables (for backward compatibility with existing templates)
      safeZoneMM: safeZoneMM.toString(),
      totalMarginMM: ((bleedMM.interior + safeZoneMM) * 2).toString(),
      // New semantic variables for different content types
      imageMarginMM: '0', // Images bleed to edges - no margin
      textSafeZoneMM: safeZoneMM.toString(), // Text stays within 1cm safe zone
      textTotalMarginMM: (safeZoneMM * 2).toString(), // Total margin for text content
      defaultChapterMarginLeftMM: '21',
      defaultChapterMarginRightMM: '21',
      // Chapter-specific margins
      chapterTopMarginMM: chapterTopMarginMM.toString(),
      chapterBottomMarginMM: '20',
      chapterFirstPageTopMarginMM: chapterFirstPageTopMarginMM.toString(),
      chapterLayoutStyles:
        chapterLayoutStyles +
        (this.luluBinding
          ? `
        @page chapter:right { margin-left: ${luluInsideMarginMM}mm; margin-right: ${luluOutsideMarginMM}mm; }
        @page chapter:left { margin-right: ${luluInsideMarginMM}mm; margin-left: ${luluOutsideMarginMM}mm; }
      `
          : ''),
      dedicationMessage: storyData.dedicationMessage || '',
      customAuthor: storyData.customAuthor || 'Anonymous',
      publishDate: formatPublishDate(storyData.createdAt, storyLanguage),
      synopsis: storyData.synopsis || '',
      qrCodeImage: printQrUrl,
      typekitStyles: this.resolveArtwork
        ? ''
        : '<link rel="stylesheet" href="https://use.typekit.net/lda8yth.css" />',
      tableOfContents: this.generateTableOfContents(storyData.chapters),
      chapters: this.generateChaptersHTML(
        storyData.chapters,
        storyLanguage,
        storyData.targetAudience,
        options,
      ),
      // Translation variables
      titleLabel: translations.titleLabel,
      authorLabel: translations.authorLabel,
      publishDateLabel: translations.publishDateLabel,
      editingCompanyLabel: translations.editingCompanyLabel,
      websiteLabel: translations.websiteLabel,
      copyrightLabel: translations.copyrightLabel,
      copyrightText: translations.copyrightText,
      promotionText: translations.promotionText,
      synopsisTitle: translations.synopsisTitle,
      tocTitle: translations.tocTitle,
      documentLanguage: getPrintDocumentLanguage(storyLanguage),
    };

    return this.loadTemplate('interior-default.html', variables);
  }

  /**
   * Generate cover spread PDF HTML
   */
  generateCoverHTML(storyData: any, dimensions: PrintDimensions): string {
    const { coverSpreadWMM, coverSpreadHMM, spineWidthMM } = dimensions;
    const { bleedMM } = this.paperConfig;

    const frontArt = storyData.coverUri
      ? `url("${convertToAbsoluteImagePath(storyData.coverUri)}")`
      : 'none';
    const outerInset = this.luluBinding === 'hardcover' ? 38.1 : 15.875;
    // The paperback artwork fills the bleed, with any vertical crop taken from
    // the bottom to give the title more room. Casewrap keeps its hinge clearance.
    const paperbackLogoInset = outerInset + 0.5; // Allow for PDF rounding at the safe edge.
    const coverStyles =
      this.luluBinding === 'paperback'
        ? `
        .front-cover { background-size: cover; background-position: center top; }
        .info-rectangle { left: 0; justify-content: flex-start; padding-left: ${paperbackLogoInset}mm; }
        .logo-img { margin-left: 0; }
      `
        : `
        .front-cover { position: relative; background: #333; }
        .front-cover::before { content: ''; position: absolute;
          inset: ${outerInset}mm ${outerInset}mm ${outerInset}mm 25.4mm;
          background: ${frontArt} center / contain no-repeat; }
      `;
    const variables = {
      title: storyData.title || '',
      colourProfile: this.luluBinding ? 'sRGB' : 'CMYK',
      cssBleed: this.luluBinding ? '0' : `${bleedMM.cover}mm`,
      bindingStyles: this.luluBinding
        ? `
        ${coverStyles}
        .back-cover { background-size: cover; }
        .info-rectangle { bottom: ${outerInset}mm; width: 46%; }
      `
        : '',
      coverSpreadWMM: coverSpreadWMM.toString(),
      coverSpreadHMM: coverSpreadHMM.toString(),
      coverBleedMM: bleedMM.cover.toString(),
      spineWidthMM: spineWidthMM.toString(),
      coverInfoInsetMM: this.luluBinding
        ? String(bleedMM.cover + (this.luluBinding === 'hardcover' ? 19.05 : 12.7))
        : String(-bleedMM.cover),
      backcoverBackground: storyData.backcoverUri
        ? `url("${convertToAbsoluteImagePath(storyData.backcoverUri)}")`
        : '#f5f5f5',
      frontcoverBackground: storyData.coverUri
        ? `url("${convertToAbsoluteImagePath(storyData.coverUri)}")`
        : '#e0e0e0',
      logoImage: printLogoUrl(storyData.graphicalStyle),
      qrCodeImage: printQrUrl,
    };

    return this.loadTemplate('cover-default.html', variables);
  }

  private formatChapterContent(
    content: string,
    storyLanguage: string,
    targetAudience?: string,
  ): string {
    const root = parse(content, { comment: true });
    let removedAlignment = false;
    for (const paragraph of root.querySelectorAll('p')) {
      if (paragraph.hasAttribute('align')) {
        paragraph.removeAttribute('align');
        removedAlignment = true;
      }

      const style = paragraph.getAttribute('style');
      const correctedStyle = style?.replace(/(?:^|;)\s*text-align(?:-last)?\s*:[^;]*(?=;|$)/gi, '');
      if (correctedStyle !== undefined && correctedStyle !== style) {
        const remainingStyle = correctedStyle.replace(/^[;\s]+/, '');
        if (remainingStyle)
          paragraph.setAttribute('style', remainingStyle.replaceAll('&', '&amp;'));
        else paragraph.removeAttribute('style');
        removedAlignment = true;
      }

      if (!this.resolveArtwork) continue;
      if (paragraph.getAttribute('style')?.includes('white-space')) continue;
      for (const node of paragraph.childNodes) {
        if (node.nodeType === NodeType.TEXT_NODE)
          node.rawText = node.rawText.replace(/[ \t]{2,}/g, ' ');
      }
    }
    if (!this.resolveArtwork)
      return hyphenatePrintChapterHtml(
        removedAlignment ? root.toString() : content,
        storyLanguage,
        targetAudience,
      );

    for (const styled of root.querySelectorAll('[style]')) {
      const style = styled.getAttribute('style') ?? '';
      const corrected = style.replace(
        /(?:^|;)\s*font-size:\s*(?:inherit|100%|1em)\s*(?=;|$)/gi,
        '',
      );
      if (corrected !== style) styled.setAttribute('style', corrected);
    }
    return hyphenatePrintChapterHtml(root.toString(), storyLanguage, targetAudience);
  }

  private generateChapterLayoutStyles(
    chapterLayoutOverrides: Record<number, ChapterLayoutOverride>,
    dimensions: PrintDimensions,
    chapterTopMarginMM: number,
    chapterBottomMarginMM: number,
    chapterFirstPageTopMarginMM: number,
  ): string {
    const cssBlocks: string[] = [];

    for (const [chapterNumberText, override] of Object.entries(chapterLayoutOverrides)) {
      const chapterNumber = parseInt(chapterNumberText, 10);
      if (
        !Number.isFinite(chapterNumber) ||
        (override?.marginLeftMM === undefined && override?.marginRightMM === undefined)
      ) {
        continue;
      }

      const marginLeft = override.marginLeftMM ?? 21;
      const marginRight = override.marginRightMM ?? 21;
      const pageName = `chapter-${chapterNumber}`;

      cssBlocks.push(`
      @page ${pageName} {
        size: ${dimensions.pageWidthMM}mm ${dimensions.pageHeightMM}mm;
        margin-top: ${chapterTopMarginMM}mm;
        margin-bottom: ${chapterBottomMarginMM}mm;
        margin-left: ${marginLeft}mm;
        margin-right: ${marginRight}mm;
        @top-center {
          content: none;
        }
      }

      @page ${pageName}:first {
        margin-top: ${chapterFirstPageTopMarginMM}mm;
      }

      .chapter-content-page.chapter-layout-${chapterNumber} {
        page: ${pageName};
      }
      `);
    }

    return cssBlocks.join('\n');
  }

  /**
   * Process PDF to ensure proper page layout
   */
  async processPageLayout(inputPath: string, outputPath: string) {
    logger.info('Processing PDF page layout', {
      input: inputPath,
      output: outputPath,
    });

    const movedTextPageOffsetPt = this.luluBinding
      ? ((luluInsideMarginMM - luluOutsideMarginMM) * 72) / 25.4
      : 0;
    const result = await this.pageProcessor.processPages(
      inputPath,
      outputPath,
      movedTextPageOffsetPt,
    );

    logger.info('PDF page processing completed', {
      originalPages: result.originalPageCount,
      finalPages: result.finalPageCount,
      pagesDeleted: result.pagesDeleted,
      deletedPageNumbers: result.deletedPageNumbers,
    });

    return result;
  }

  /**
   * Convert RGB PDFs to CMYK/PDF-X format
   */
  async convertToCMYK(
    interiorPdfPath: string,
    coverPdfPath: string,
    storyData: any,
    imagePageNumbers: number[],
  ): Promise<{ interiorCmykPath: string; coverCmykPath: string }> {
    logger.info('Starting CMYK conversion for print files', {
      interior: interiorPdfPath,
      cover: coverPdfPath,
      storyId: storyData.id,
    });

    try {
      const metadata = {
        title: storyData.title || 'Mythoria Story',
        author: storyData.customAuthor || 'Mythoria',
        subject: 'Print-ready story book',
        creator: 'Mythoria Print Service',
      };

      const result = await this.cmykService.convertPrintSetToCMYK(
        interiorPdfPath,
        coverPdfPath,
        metadata,
        imagePageNumbers,
      );

      logger.info('CMYK conversion completed successfully', {
        interiorCmyk: result.interiorCMYK,
        coverCmyk: result.coverCMYK,
        storyId: storyData.id,
      });

      return {
        interiorCmykPath: result.interiorCMYK,
        coverCmykPath: result.coverCMYK,
      };
    } catch (error) {
      logger.error('CMYK conversion failed', {
        error: error instanceof Error ? error.message : String(error),
        storyId: storyData.id,
      });
      throw error;
    }
  }

  /**
   * Convert only the interior RGB PDF to CMYK/PDF-X format.
   */
  async convertInteriorToCMYK(
    interiorPdfPath: string,
    storyData: any,
    imagePageNumbers: number[],
  ): Promise<string> {
    logger.info('Starting CMYK conversion for interior print file', {
      interior: interiorPdfPath,
      storyId: storyData.id,
    });

    try {
      const metadata = {
        title: storyData.title || 'Mythoria Story',
        author: storyData.customAuthor || 'Mythoria',
        subject: 'Print-ready story book',
        creator: 'Mythoria Print Service',
      };

      const interiorCmykPath = await this.cmykService.convertInteriorToCMYK(
        interiorPdfPath,
        metadata,
        imagePageNumbers,
      );

      logger.info('Interior CMYK conversion completed successfully', {
        interiorCmyk: interiorCmykPath,
        storyId: storyData.id,
      });

      return interiorCmykPath;
    } catch (error) {
      logger.error('Interior CMYK conversion failed', {
        error: error instanceof Error ? error.message : String(error),
        storyId: storyData.id,
      });
      throw error;
    }
  }

  /**
   * Generate only the interior RGB PDF plus page-processing output for QA attempts.
   */
  async generateInteriorVariant(
    storyData: any,
    interiorOutputPath: string,
    options: { chapterLayoutOverrides?: Record<number, ChapterLayoutOverride> } = {},
  ): Promise<InteriorPrintVariantResult> {
    const pageCount = storyData.chapters?.length * 4 + 8; // Rough estimate
    const dimensions = this.calculateDimensions(pageCount);
    const interiorHTML = this.generateInteriorHTML(
      storyData,
      dimensions,
      options.chapterLayoutOverrides
        ? { chapterLayoutOverrides: options.chapterLayoutOverrides }
        : {},
    );

    const interiorPreProcessedPath = interiorOutputPath.replace('.pdf', '_pre-page-processing.pdf');
    const interiorPostProcessedPath = interiorOutputPath.replace(
      '.pdf',
      '_post-page-processing.pdf',
    );

    await this.renderPDF(interiorHTML, {
      width: dimensions.pageWidthMM,
      height: dimensions.pageHeightMM,
      outputPath: interiorPreProcessedPath,
    });

    const processingResult = await this.processPageLayout(
      interiorPreProcessedPath,
      interiorPostProcessedPath,
    );

    return {
      interiorPdfPath: interiorPostProcessedPath,
      interiorHtml: interiorHTML,
      interiorPreProcessedPdfPath: interiorPreProcessedPath,
      interiorPostProcessedPdfPath: interiorPostProcessedPath,
      imagePageNumbers: processingResult.imagePagesDetected,
    };
  }

  /**
   * Generate complete print set with both RGB and CMYK versions
   */
  async generatePrintSet(
    storyData: any,
    interiorOutputPath: string,
    coverOutputPath: string,
    options: {
      generateCMYK?: boolean;
      chapterLayoutOverrides?: Record<number, ChapterLayoutOverride>;
      onStage?: (stage: string) => Promise<void>;
    } = {},
  ): Promise<PrintSetResult> {
    const pageCount = storyData.chapters?.length * 4 + 8; // Rough estimate
    const dimensions = this.calculateDimensions(pageCount);
    const coverHTML = this.generateCoverHTML(storyData, dimensions);
    await options.onStage?.('rgb_interior_started');
    const interiorResult = await this.generateInteriorVariant(
      storyData,
      interiorOutputPath,
      options.chapterLayoutOverrides
        ? { chapterLayoutOverrides: options.chapterLayoutOverrides }
        : {},
    );
    await options.onStage?.('rgb_cover_started');
    await this.renderPDF(coverHTML, {
      width: dimensions.coverSpreadWMM,
      height: dimensions.coverSpreadHMM,
      outputPath: coverOutputPath,
    });

    const result: PrintSetResult = {
      interiorPdfPath: interiorResult.interiorPdfPath,
      coverPdfPath: coverOutputPath,
      interiorPreProcessedPdfPath: interiorResult.interiorPreProcessedPdfPath,
      interiorPostProcessedPdfPath: interiorResult.interiorPostProcessedPdfPath,
    };

    // Generate CMYK versions if requested (using post-processed PDF)
    if (options.generateCMYK !== false) {
      try {
        await options.onStage?.('cmyk_started');
        const cmykResult = await this.convertToCMYK(
          interiorResult.interiorPdfPath,
          coverOutputPath,
          storyData,
          interiorResult.imagePageNumbers,
        );

        result.interiorCmykPdfPath = cmykResult.interiorCmykPath;
        result.coverCmykPdfPath = cmykResult.coverCmykPath;
      } catch (error) {
        logger.warn('CMYK conversion failed, continuing with RGB only', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return result;
  }
}
