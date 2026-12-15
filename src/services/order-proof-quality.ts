import { join } from 'node:path';
import { parse } from 'node-html-parser';
import { PDFDocument } from 'pdf-lib';
import { logger } from '@/config/logger.js';
import type { ChapterLayoutOverride, PrintQaIssue } from '@/types/print-quality.js';
import type { InteriorPrintVariantResult, PrintService } from './print.js';
import type { StoryService } from './story.js';
import type { DeterministicAnalysis } from './print-quality.js';
import { omitPageFolios, searchChapterLayouts } from './print-quality-rules.js';
import { PRINT_FRONT_MATTER_PAGE_COUNT } from './print-layout-constants.js';

export const correctionAlgorithm = 'chapter-spacing-v3';
const renderBudget = 12;
const searchableTimeMs = 120_000;
const sparseChapterEnding = 'chapter_sparse_last_page';
const minorTypography = new Set([
  sparseChapterEnding,
  'double_spaces_detected',
  'inline_font_size_override',
]);

type Story = NonNullable<Awaited<ReturnType<StoryService['getStoryForPrint']>>>;
type Overrides = Record<number, ChapterLayoutOverride>;
export type ProofFinding = Pick<
  PrintQaIssue,
  'code' | 'severity' | 'chapterNumber' | 'pageNumbers'
> & {
  nonEmptyLineCount?: number;
};
export type Correction = { available: boolean; attempts: string[]; algorithm: string };

export function proofQuality(
  qa: DeterministicAnalysis,
  assetIssues: string[],
  correction?: Correction,
) {
  const findings: ProofFinding[] = [...qa.criticalErrors, ...qa.warnings].map((issue) => ({
    code: issue.code,
    severity: issue.code === sparseChapterEnding ? 'warning' : issue.severity,
    ...(issue.chapterNumber === undefined ? {} : { chapterNumber: issue.chapterNumber }),
    ...(issue.pageNumbers ? { pageNumbers: issue.pageNumbers } : {}),
    ...(typeof issue.details?.nonEmptyLineCount === 'number'
      ? { nonEmptyLineCount: issue.details.nonEmptyLineCount }
      : {}),
  }));
  for (const code of new Set(assetIssues)) {
    findings.push({ code, severity: code === 'image_below_300_ppi' ? 'warning' : 'critical' });
  }
  return summarizeProofFindings(findings, correction);
}

export function summarizeProofFindings(findings: ProofFinding[], correction?: Correction) {
  const qaCriticalCount = findings.filter((issue) => issue.severity === 'critical').length;
  return {
    findings,
    ...(correction ? { correction } : {}),
    issues: [...new Set(findings.map(({ code }) => code))],
    qaPassed: !qaCriticalCount && !findings.some(({ code }) => minorTypography.has(code)),
    qaCriticalCount,
  };
}

const comparableText = (text: string) => text.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');

type ManuscriptPages = Pick<DeterministicAnalysis, 'chapterRanges' | 'pageTexts'>;

// A converted PDF can expose a separate row of accented glyphs at the bottom of
// the preceding page. Only consider that row redundant when the next line
// contains the very same accents, in order. Never skip any manuscript letters.
function withoutAccentEcho(text: string, next: string | undefined) {
  const echo = /\n([\p{Lu} \t]{2,23})\s*$/u.exec(text);
  if (!echo?.[1] || !next) return text;
  const letters = echo[1].replace(/\s/g, '');
  const accented = (c: string) => /\p{M}/u.test(c.normalize('NFD'));
  if (letters.length < 2 || ![...letters].every(accented)) return text;
  const line = (next.trimStart().split(/\r?\n/, 1)[0] ?? '').normalize('NFC');
  return [...line].filter(accented).join('') === letters ? text.slice(0, echo.index) : text;
}

function chapterText(analysis: ManuscriptPages, stripPageNumbers = false, removeEcho = false) {
  const source = stripPageNumbers ? omitPageFolios(analysis.pageTexts) : analysis.pageTexts;
  const pages = new Map(source.map(({ num, text }) => [num, text]));
  return analysis.chapterRanges.map(({ startPage, endPage }) => {
    const text = [];
    for (let page = startPage; page <= endPage; page += 1) {
      const current = pages.get(page) ?? '';
      text.push(
        removeEcho && page < endPage ? withoutAccentEcho(current, pages.get(page + 1)) : current,
      );
    }
    return comparableText(text.join(''));
  });
}

function countChapterIllustrations(analysis: DeterministicAnalysis) {
  return [...analysis.imagePages].filter((page) => page > PRINT_FRONT_MATTER_PAGE_COUNT).length;
}

export function verifyIllustrations(story: Story, analysis: DeterministicAnalysis): PrintQaIssue[] {
  return countChapterIllustrations(analysis) >=
    story.chapters.filter(({ imageUri }) => imageUri).length
    ? []
    : [
        {
          code: 'chapter_illustrations_missing',
          severity: 'critical',
          message: 'A chapter illustration is missing from the interior PDF.',
        },
      ];
}

export function verifyManuscript(
  story: Pick<Story, 'chapters'>,
  analysis: ManuscriptPages,
): PrintQaIssue[] {
  const contents = chapterText(analysis);
  const contentsWithPageNumbersRemoved = chapterText(analysis, true);
  const withoutEcho = chapterText(analysis, true, true);
  return analysis.chapterRanges.flatMap(({ chapterNumber, startPage, endPage }, index) => {
    const expected = comparableText(parse(story.chapters[chapterNumber - 1]?.content ?? '').text);
    if (
      expected &&
      (contents[index]?.includes(expected) ||
        contentsWithPageNumbersRemoved[index]?.includes(expected) ||
        withoutEcho[index]?.includes(expected))
    )
      return [];
    return [
      {
        code: 'chapter_content_missing',
        severity: 'critical',
        message: `Chapter ${chapterNumber} does not contain its complete manuscript in the PDF.`,
        chapterNumber,
        pageNumbers: startPage === endPage ? [startPage] : [startPage, endPage],
      },
    ];
  });
}

export async function inspectOrderPdf(
  bytes: Buffer,
  path: string,
  expected: { width: number; height: number; inset: number },
  part: 'interior' | 'cover',
  textSafety: (
    path: string,
    count: number,
    expectedSize: { width: number; height: number },
    inset: number,
  ) => Promise<number[]>,
): Promise<PrintQaIssue[]> {
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPages();
  const wrongGeometry = pages.flatMap((page, index) => {
    const { width, height } = page.getSize();
    return Math.abs(width - expected.width) > 1.2 || Math.abs(height - expected.height) > 1.2
      ? [index + 1]
      : [];
  });
  if (wrongGeometry.length || !pages.length || (part === 'cover' && pages.length !== 1)) {
    return [
      {
        code: `${part}_geometry_invalid`,
        severity: 'critical',
        message: `The ${part} PDF does not match the required page dimensions.`,
        pageNumbers: wrongGeometry,
      },
    ];
  }
  const unsafe = await textSafety(path, pages.length, expected, expected.inset);
  return unsafe.length
    ? [
        {
          code: `${part}_text_outside_safe_margins`,
          severity: 'critical',
          message: `The ${part} PDF has text outside the print-safe area.`,
          pageNumbers: unsafe,
        },
      ]
    : [];
}

export async function searchOrderProofInterior(input: {
  story: Story;
  print: PrintService;
  dir: string;
  analyze: (variant: InteriorPrintVariantResult) => Promise<DeterministicAnalysis>;
}) {
  const started = Date.now();
  const baseline = await input.print.generateInteriorVariant(
    input.story,
    join(input.dir, 'interior.pdf'),
  );
  const initial = await input.analyze(baseline);
  const originalText = JSON.stringify(chapterText(initial, true));
  const originalIllustrations = countChapterIllustrations(initial);
  const hasBlocker = initial.criticalErrors.some(({ code }) => code !== sparseChapterEnding);
  const { selected, attempted } = await searchChapterLayouts({
    baseline: { variant: baseline, analysis: initial, layoutOverrides: {} as Overrides },
    limit: hasBlocker ? 0 : renderBudget,
    minimumSafeMarginMM: 5,
    canStart: () => Date.now() - started < searchableTimeMs,
    issues: ({ analysis }) => analysis.criticalErrors,
    preserve: ({ analysis }) =>
      JSON.stringify(chapterText(analysis, true)) === originalText &&
      countChapterIllustrations(analysis) === originalIllustrations,
    render: async (candidate, index) => {
      // Small body-spacing cuts retain the original margins, including Lulu’s mirrored gutter.
      const layoutOverrides = Object.fromEntries(
        Object.entries(candidate.layoutOverrides).map(
          ([chapter, { lineHeightPt, paragraphSpacingPt }]) => [
            chapter,
            {
              ...(lineHeightPt === undefined ? {} : { lineHeightPt }),
              ...(paragraphSpacingPt === undefined ? {} : { paragraphSpacingPt }),
            },
          ],
        ),
      );
      try {
        const variant = await input.print.generateInteriorVariant(
          input.story,
          join(input.dir, `candidate-${index}.pdf`),
          { chapterLayoutOverrides: layoutOverrides },
        );
        return { variant, analysis: await input.analyze(variant), layoutOverrides };
      } catch {
        logger.warn('Paid proof spacing candidate could not be checked', {
          strategy: candidate.strategy,
        });
        return null;
      }
    },
  });
  return {
    ...selected,
    correction: { available: false, attempts: attempted, algorithm: correctionAlgorithm },
  };
}
