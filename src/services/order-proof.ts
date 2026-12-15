import { Storage, type Bucket } from '@google-cloud/storage';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFParse } from 'pdf-parse';
import { buildChapterRanges, findChapterStartPages } from './print-quality-rules.js';
import { PRINT_FRONT_MATTER_PAGE_COUNT } from './print-layout-constants.js';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { z } from 'zod';
import { getEnvironment } from '@/config/environment.js';
import { logger } from '@/config/logger.js';
import { convertToAbsoluteImagePath } from '@/utils/imageUtils.js';
import { StoryService } from './story.js';
import {
  legacySquarePackage,
  publishedPremium,
  squarePackage,
  validatePremiumManifest,
  renderSquarePdf,
  assertSquareCasewrap,
} from './premium-order-proof.js';
import {
  PRINT_ASSET_BUCKET,
  PrintService,
  printLogoUrl,
  printQrUrl,
  type PrintArtwork,
} from './print.js';
import { PrintQualityService } from './print-quality.js';
import { CMYKConversionService } from './cmyk-conversion.js';
import {
  correctionAlgorithm,
  inspectOrderPdf,
  proofQuality,
  summarizeProofFindings,
  searchOrderProofInterior,
  verifyIllustrations,
  verifyManuscript,
  type Correction,
  type ProofFinding,
} from './order-proof-quality.js';
import type { ChapterLayoutOverride } from '@/types/print-quality.js';
import {
  finishLuluPdf,
  inspectLuluAssets,
  loadSrgbProfile,
  luluInterior,
  luluSpinePoints,
} from './lulu-print-profile.js';

import { getPremiumBucket, readPremiumObject } from './premium-book-storage.js';

async function removeProofFiles(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    logger.warn('Failed to remove temporary order proof files', { directory, error });
  }
}

export const OrderProofRequest = z
  .object({
    orderId: z.string().uuid(),
    runId: z.string().uuid(),
    previousRunId: z.string().uuid().optional(),
    recheckOnly: z.literal(true).optional(),
    storyId: z.string().uuid(),
    provider: z.enum(['manual', 'lulu']),
    binding: z.enum(['paperback', 'hardcover']),
    premiumBook: publishedPremium.optional(),
    premiumPageCount: z.union([z.literal(32), z.literal(33)]).optional(),
    podPackageId: z.enum([squarePackage, legacySquarePackage]).optional(),
    coverDimensions: z
      .object({ width: z.number().min(800).max(1500), height: z.number().min(600).max(900) })
      .optional(),
    coverPageCount: z.number().int().min(24).max(800).optional(),
  })
  .strict()
  .refine(
    (v) => !v.recheckOnly || (!v.premiumBook && (v.provider === 'manual' || !!v.coverDimensions)),
    { message: 'Recheck requires a completed standard proof' },
  )
  .refine(
    (value) => !value.previousRunId || (value.previousRunId !== value.runId && !value.premiumBook),
    {
      message: 'A spacing correction requires a previous standard proof run',
    },
  )
  .refine(
    (v) =>
      (!v.premiumBook && !v.podPackageId && !v.premiumPageCount) ||
      Boolean(
        v.premiumBook &&
        (v.provider === 'manual' || v.podPackageId) &&
        v.binding === 'hardcover' &&
        v.premiumBook.manifest.key ===
          v.storyId + '/premium/revisions/' + v.premiumBook.revision + '/manifest.json',
      ),
    {
      message:
        'Square orders require a published hardcover edition and, for Lulu, a square package',
    },
  )
  .refine((value) => value.provider === 'lulu' || !value.coverDimensions, {
    message: 'Manual print uses local cover dimensions',
  })
  .refine(
    (value) =>
      value.coverPageCount === undefined ||
      Boolean(
        value.provider === 'lulu' &&
        value.coverDimensions &&
        (!value.premiumBook ||
          value.coverPageCount === value.premiumPageCount ||
          (value.premiumPageCount === 33 && value.coverPageCount === 34)),
      ),
    {
      message: 'Lulu cover page count requires supplier dimensions and a supported interior count',
    },
  );
type Request = z.infer<typeof OrderProofRequest>;
type Artifact = {
  bucket: string;
  object: string;
  generation: string;
  size: number;
  sha256: string;
};
type Interior = { interior: Artifact; pageCount: number; imageIssues: string[] };
type CorrectedInterior = Interior & {
  correction?: Correction;
  layoutOverrides?: Record<number, ChapterLayoutOverride>;
};
type Result = {
  interior: Artifact;
  pageCount: number;
  cover?: Artifact;
  qaPassed?: boolean;
  qaCriticalCount?: number;
  issues?: string[];
  findings?: ProofFinding[];
  correction?: Correction;
  coverPageCount?: number;
};
type Story = NonNullable<Awaited<ReturnType<StoryService['getStoryForPrint']>>>;
type ArtworkReference = { artifact: Artifact; contentType: string };
type Source = { story: Story; artwork: Record<string, ArtworkReference>; previousRunId?: string };
type Dimensions = { width: number; height: number };
type CompleteResult = Required<Omit<Result, 'coverPageCount' | 'findings' | 'correction'>> &
  Pick<Result, 'findings' | 'correction'>;
type Final = {
  result: CompleteResult & Pick<Result, 'coverPageCount'>;
  dimensions: Dimensions | null;
};
const hasCode = (error: unknown, code: number) =>
  typeof error === 'object' && error !== null && 'code' in error && Number(error.code) === code;

async function readJson<T>(bucket: Bucket, name: string): Promise<T | undefined> {
  try {
    const [bytes] = await bucket.file(name).download();
    return JSON.parse(bytes.toString('utf8')) as T;
  } catch (error) {
    if (hasCode(error, 404)) return undefined;
    throw error;
  }
}

// The first completed write elects the version for every caller, including
// retries after timeouts. A competing render never overwrites the winner.
async function stage<T>(bucket: Bucket, name: string, generate: () => Promise<T>): Promise<T> {
  const prior = await readJson<T>(bucket, name);
  if (prior !== undefined) return prior;
  const result = await generate();
  try {
    await bucket.file(name).save(JSON.stringify(result), {
      contentType: 'application/json',
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
    });
    return result;
  } catch (error) {
    if (!hasCode(error, 412)) throw error;
    const winner = await readJson<T>(bucket, name);
    if (!winner) throw error;
    return winner;
  }
}

async function saveArtifact(
  bucket: Bucket,
  prefix: string,
  name: string,
  bytes: Buffer,
  contentType: string,
): Promise<Artifact> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const object = `${prefix}/${sha256}/${name}`;
  const file = bucket.file(object);
  try {
    await file.save(bytes, {
      contentType,
      metadata: { cacheControl: 'private,no-store' },
      preconditionOpts: { ifGenerationMatch: 0 },
    });
  } catch (error) {
    if (!hasCode(error, 412)) throw error;
  }
  const [metadata] = await file.getMetadata();
  if (!metadata.generation || Number(metadata.size) !== bytes.length)
    throw new Error('Proof object verification failed');
  return {
    bucket: bucket.name,
    object,
    generation: String(metadata.generation),
    size: bytes.length,
    sha256,
  };
}

async function readArtifact(bucket: Bucket, artifact: Artifact): Promise<Buffer> {
  const [bytes] = await bucket
    .file(artifact.object, { generation: artifact.generation })
    .download();
  if (
    bytes.length !== artifact.size ||
    createHash('sha256').update(bytes).digest('hex') !== artifact.sha256
  )
    throw new Error('Proof artifact failed integrity verification');
  return bytes;
}

function normalizeArtworkUrl(uri: string): string {
  const source = uri.startsWith('gs://')
    ? 'https://storage.googleapis.com/' + uri.slice('gs://'.length)
    : convertToAbsoluteImagePath(uri);
  const url = new URL(source);
  if (
    url.origin !== 'https://storage.googleapis.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[^/]+\/.+/.test(url.pathname)
  )
    throw new Error('Print artwork must be a Google Storage object');
  return url.href;
}

async function freezeSource(
  bucket: Bucket,
  prefix: string,
  storyId: string,
  loadArtwork: (url: string) => Promise<PrintArtwork>,
): Promise<Source> {
  const source = await new StoryService().getStoryForPrint(storyId);
  if (!source || !source.chapters.length) throw new Error('Story has no printable content');
  if (!source.coverUri) throw new Error('Story has no front cover');
  const story = {
    ...source,
    coverUri: normalizeArtworkUrl(source.coverUri),
    backcoverUri: source.backcoverUri ? normalizeArtworkUrl(source.backcoverUri) : null,
    chapters: source.chapters.map((chapter: Story['chapters'][number]) => ({
      ...chapter,
      imageUri: chapter.imageUri ? normalizeArtworkUrl(chapter.imageUri) : null,
    })),
  };
  const artwork: Source['artwork'] = {};
  const sources = new Set([
    story.coverUri,
    story.backcoverUri,
    printQrUrl,
    printLogoUrl(story.graphicalStyle),
    ...story.chapters.map((chapter: Story['chapters'][number]) => chapter.imageUri),
  ]);
  for (const url of sources) {
    if (!url) continue;
    const { bytes, contentType } = await loadArtwork(url);
    artwork[url] = {
      artifact: await saveArtifact(bucket, prefix, 'artwork', bytes, contentType),
      contentType,
    };
  }
  return { story, artwork };
}

export async function prepareOrderProof(request: Request): Promise<Result> {
  const env = getEnvironment();
  if (
    !env.PRINT_PROOF_BUCKET ||
    env.PRINT_PROOF_BUCKET === env.STORAGE_BUCKET_NAME ||
    env.PRINT_PROOF_BUCKET === PRINT_ASSET_BUCKET
  )
    throw new Error('Private proof storage must be configured');
  const storage = new Storage({ projectId: env.GOOGLE_CLOUD_PROJECT_ID });
  const allowedBuckets = new Set([env.STORAGE_BUCKET_NAME, PRINT_ASSET_BUCKET]);
  const premiumBucket = env.PREMIUM_BOOK_BUCKET;
  if (request.premiumBook && (!premiumBucket || allowedBuckets.has(premiumBucket)))
    throw new Error('Private premium storage must be configured');
  return renderOrderProof(
    storage.bucket(env.PRINT_PROOF_BUCKET),
    request,
    async (url) => {
      const [, bucket, ...path] = new URL(url).pathname.split('/');
      if (!bucket || !allowedBuckets.has(bucket) || !path.length)
        throw new Error('Unexpected print artwork bucket');
      const [bytes] = await storage
        .bucket(bucket)
        .file(decodeURIComponent(path.join('/')))
        .download();
      const { format } = await sharp(bytes).metadata();
      if (format !== 'jpeg' && format !== 'png' && format !== 'webp')
        throw new Error('Unsupported print artwork format');
      return { bytes, contentType: 'image/' + format };
    },
    request.premiumBook ? await getPremiumBucket() : undefined,
  );
}

// Read-only: never call stage(), render a replacement or consult the live story.
// Only the manuscript comparison is superseded. All other QA evidence survives.
async function recheckManuscript(
  bucket: Bucket,
  prefix: string,
  request: Request,
): Promise<Result> {
  const manifest = request.coverPageCount === undefined ? '/final.json' : '/lulu-final.json';
  const [source, final] = await Promise.all([
    readJson<Source>(bucket, prefix + '/source.json'),
    readJson<Final>(bucket, prefix + manifest),
  ]);
  if (
    !source ||
    !final ||
    final.dimensions?.width !== request.coverDimensions?.width ||
    final.dimensions?.height !== request.coverDimensions?.height ||
    final.result.coverPageCount !== request.coverPageCount
  )
    throw new Error('Missing or mismatched pinned proof');
  const { result } = final;
  const { findings } = result;
  if (
    !findings?.some((f) => f.code === 'chapter_content_missing' && f.severity === 'critical') ||
    findings.filter((f) => f.severity === 'critical').length !== result.qaCriticalCount ||
    result.issues.some((code) => !findings.some((f) => f.code === code))
  )
    throw new Error('Incomplete or ineligible manuscript review evidence');
  await readArtifact(bucket, result.cover);
  const parser = new PDFParse({ data: await readArtifact(bucket, result.interior) });
  try {
    const { pages, total } = await parser.getText();
    const starts = findChapterStartPages(
      pages,
      source.story.chapters.map((c) => c.title || ''),
      { minimumPageNumber: PRINT_FRONT_MATTER_PAGE_COUNT + 1 },
    );
    const chapterRanges = buildChapterRanges(starts, total);
    if (
      !chapterRanges.length ||
      chapterRanges.length !== source.story.chapters.length ||
      total !== result.pageCount
    )
      throw new Error('Could not verify all chapters of the pinned proof');
    const missing = verifyManuscript(source.story, { chapterRanges, pageTexts: pages });
    if (missing.length) return result;
    return {
      ...result,
      ...summarizeProofFindings(
        findings.filter((f) => f.code !== 'chapter_content_missing'),
        result.correction,
      ),
    };
  } finally {
    await parser.destroy();
  }
}

export async function renderOrderProof(
  bucket: Bucket,
  request: Request,
  loadArtwork: (url: string) => Promise<PrintArtwork>,
  premiumBucket?: Bucket,
): Promise<Result> {
  const orderRun = ['print-orders', request.orderId, request.runId].join('/');
  const prefix = [orderRun, request.provider, request.binding, request.storyId].join('/');
  if (request.recheckOnly) return recheckManuscript(bucket, prefix, request);
  const lulu = request.provider === 'lulu';
  if (request.premiumBook) {
    const pin = request.premiumBook;
    if (!premiumBucket) throw new Error('Missing premium storage');
    const prior = await stage(bucket, orderRun + '/premium-source.json', async () => {
      // Before the run-wide pin, square proofs stored the source under the Lulu profile.
      const priorLulu = await readJson<typeof pin>(
        bucket,
        `${orderRun}/lulu/hardcover/${request.storyId}/premium-source.json`,
      );
      return priorLulu ?? pin;
    });
    if (
      prior.revision !== pin.revision ||
      prior.manifest.sha256 !== pin.manifest.sha256 ||
      prior.manifest.generation !== pin.manifest.generation ||
      prior.manifest.key !== pin.manifest.key ||
      prior.manifest.bytes !== pin.manifest.bytes
    )
      throw new Error('Another edition is already pinned to this proof version');
    const manifest = validatePremiumManifest(
      JSON.parse((await readPremiumObject(premiumBucket, pin.manifest)).toString('utf8')),
      request.storyId,
      pin.revision,
    );
    if (manifest.readingProof)
      throw new Error('Reading proof editions are unavailable for print orders');
    const pageCount = manifest.format.pageCount;
    if (request.premiumPageCount !== undefined && request.premiumPageCount !== pageCount)
      throw new Error('Premium proof page count differs from the paid edition');
    const dir = await mkdtemp(join(tmpdir(), 'mythoria-square-proof-'));
    try {
      const coverPageCount = z.literal([32, 33, 34]).parse(request.coverPageCount ?? pageCount);
      if (request.coverDimensions) assertSquareCasewrap(request.coverDimensions, coverPageCount);
      const renderOptions =
        lulu && request.coverDimensions
          ? {
              coverDimensions: request.coverDimensions,
              lulu: true,
              ...(request.coverPageCount === undefined ? {} : { coverPageCount }),
            }
          : lulu
            ? { lulu: true }
            : undefined;
      const render = (part: 'interior' | 'cover') =>
        renderOptions
          ? renderSquarePdf(
              manifest,
              dir,
              part,
              (ref) => readPremiumObject(premiumBucket, ref),
              loadArtwork,
              renderOptions,
            )
          : renderSquarePdf(
              manifest,
              dir,
              part,
              (ref) => readPremiumObject(premiumBucket, ref),
              loadArtwork,
            );
      const interior = await stage<Interior>(bucket, prefix + '/square-interior.json', async () => {
        const { bytes, issues } = await render('interior');
        return {
          interior: await saveArtifact(bucket, prefix, 'interior.pdf', bytes, 'application/pdf'),
          pageCount,
          imageIssues: issues,
        };
      });
      if (interior.pageCount !== pageCount)
        throw new Error('Cached interior has a different page count');
      if (lulu && !request.coverDimensions) return { interior: interior.interior, pageCount };
      const normalizedSquareCover = request.coverPageCount !== undefined;
      if (normalizedSquareCover && request.coverDimensions) {
        const parameters = { dimensions: request.coverDimensions, pageCount: coverPageCount };
        const staged = await stage(
          bucket,
          prefix + '/square-lulu-cover-parameters.json',
          async () => parameters,
        );
        if (
          staged.pageCount !== parameters.pageCount ||
          staged.dimensions.width !== parameters.dimensions.width ||
          staged.dimensions.height !== parameters.dimensions.height
        )
          throw new Error('Existing proof uses different cover parameters');
      } else if (lulu && request.coverDimensions) {
        const requestedCover = request.coverDimensions;
        const stagedDims = await stage<Dimensions>(
          bucket,
          prefix + '/square-dimensions.json',
          async () => requestedCover,
        );
        if (
          stagedDims.width !== request.coverDimensions.width ||
          stagedDims.height !== request.coverDimensions.height
        ) {
          throw new Error('Existing proof uses different dimensions');
        }
      }
      const finalManifest = normalizedSquareCover
        ? '/square-lulu-final.json'
        : '/square-final.json';
      return await stage<CompleteResult & Pick<Result, 'coverPageCount'>>(
        bucket,
        prefix + finalManifest,
        async () => {
          const { bytes, issues: coverIssues } = await render('cover');
          const issues = [...new Set([...interior.imageIssues, ...coverIssues])];
          return {
            interior: interior.interior,
            cover: await saveArtifact(bucket, prefix, 'cover.pdf', bytes, 'application/pdf'),
            pageCount,
            qaPassed: issues.length === 0,
            qaCriticalCount: issues.length,
            issues,
            findings: issues.map((code) => ({ code, severity: 'critical' })),
            ...(normalizedSquareCover ? { coverPageCount } : {}),
          };
        },
      );
    } finally {
      await removeProofFiles(dir);
    }
  }
  const { previousRunId } = request;
  const previousPrefix =
    previousRunId &&
    [
      'print-orders',
      request.orderId,
      previousRunId,
      request.provider,
      request.binding,
      request.storyId,
    ].join('/');
  const source = await stage(bucket, prefix + '/source.json', async () => {
    if (!previousRunId || !previousPrefix)
      return freezeSource(bucket, prefix, request.storyId, loadArtwork);
    const previous = await readJson<Source>(bucket, previousPrefix + '/source.json');
    if (!previous) throw new Error('The previous proof has no pinned standard source');
    return { ...previous, previousRunId };
  });
  if (request.previousRunId && source.previousRunId !== request.previousRunId) {
    throw new Error('Another source is already pinned to this proof version');
  }
  const { story, artwork } = source;
  const print = new PrintService(lulu ? request.binding : undefined, async (url) => {
    const reference = artwork[url];
    if (!reference) return undefined;
    return {
      bytes: await readArtifact(bucket, reference.artifact),
      contentType: reference.contentType,
    };
  });
  const quality = new PrintQualityService();
  const cmyk = new CMYKConversionService();
  const textSafety = cmyk.findUnsafeTextPages.bind(cmyk);
  const toPoints = (millimeters: number) => (millimeters * 72) / 25.4;
  const safeInset = toPoints(5);
  const interiorSize = print.calculateDimensions(24);
  const interiorGeometry = {
    width: toPoints(interiorSize.pageWidthMM),
    height: toPoints(interiorSize.pageHeightMM),
    inset: safeInset + (lulu ? 9 : 0),
  };
  const dir = await mkdtemp(join(tmpdir(), 'mythoria-order-proof-'));
  try {
    const interior = await stage<CorrectedInterior>(bucket, prefix + '/interior.json', async () => {
      const sourceKey = createHash('sha256')
        .update(
          JSON.stringify([
            story,
            Object.entries(artwork)
              .map(([url, ref]) => [url, ref.artifact.sha256, ref.contentType])
              .sort(),
          ]),
        )
        .digest('hex');
      const cache = `print-orders/${request.orderId}/reflow/${request.provider}/${request.binding}/${request.storyId}/${correctionAlgorithm}/${sourceKey}`;
      const selected = await stage<CorrectedInterior>(
        bucket,
        cache + '/interior.json',
        async () => {
          const { variant, correction, layoutOverrides } = await searchOrderProofInterior({
            story,
            print,
            dir,
            analyze: async (candidate) => {
              const bytes = await readFile(candidate.interiorPdfPath);
              const qa = await quality.runDeterministicChecks(story, {
                interiorPdfBuffer: bytes,
                interiorHtml: candidate.interiorHtml,
              });
              qa.criticalErrors.push(
                ...verifyManuscript(story, qa),
                ...verifyIllustrations(story, qa),
                ...(await inspectOrderPdf(
                  bytes,
                  candidate.interiorPdfPath,
                  interiorGeometry,
                  'interior',
                  textSafety,
                )),
              );
              return qa;
            },
          });
          let bytes: Buffer;
          let imageIssues: string[] = [];
          if (lulu) {
            const flat = join(dir, 'interior-flat.pdf');
            await cmyk.flattenForLulu(variant.interiorPdfPath, flat);
            bytes = await finishLuluPdf(
              await readFile(flat),
              luluInterior,
              true,
              await loadSrgbProfile(),
            );
            const finalPath = join(dir, 'interior-final.pdf');
            await writeFile(finalPath, bytes);
            imageIssues = await inspectLuluAssets(finalPath);
          } else {
            const path = await print.convertInteriorToCMYK(
              variant.interiorPdfPath,
              story,
              variant.imagePageNumbers,
            );
            bytes = await readFile(path);
          }
          const pageCount = (await PDFDocument.load(bytes)).getPageCount();
          return {
            interior: await saveArtifact(bucket, cache, 'interior.pdf', bytes, 'application/pdf'),
            pageCount,
            imageIssues,
            correction,
            layoutOverrides,
          };
        },
      );
      return {
        ...selected,
        interior: await saveArtifact(
          bucket,
          prefix,
          'interior.pdf',
          await readArtifact(bucket, selected.interior),
          'application/pdf',
        ),
      };
    });
    const { pageCount } = interior;
    if (lulu && !request.coverDimensions) return { pageCount, interior: interior.interior };
    const requested = request.coverDimensions ?? null;
    const coverPageCount = request.coverPageCount ?? pageCount;
    if (coverPageCount !== pageCount && (pageCount % 2 !== 1 || coverPageCount !== pageCount + 1))
      throw new Error('Lulu cover page count does not match the pinned interior');
    const finalManifest = request.coverPageCount === undefined ? '/final.json' : '/lulu-final.json';
    const final = await stage<Final>(bucket, prefix + finalManifest, async () => {
      const dimensions = print.calculateDimensions(pageCount);
      if (lulu && requested) {
        const spine = luluSpinePoints(request.binding, coverPageCount, requested.width);
        if (request.binding === 'paperback' && Math.abs(requested.height - luluInterior.height) > 2)
          throw new Error('Unexpected paperback height');
        if (request.binding === 'hardcover' && requested.height < luluInterior.height + 72)
          throw new Error('Unexpected casewrap height');
        dimensions.coverSpreadWMM = (requested.width * 25.4) / 72;
        dimensions.coverSpreadHMM = (requested.height * 25.4) / 72;
        dimensions.spineWidthMM = (spine * 25.4) / 72;
      }
      const coverHtml = print.generateCoverHTML(story, dimensions);
      const coverPath = join(dir, 'cover.pdf');
      await print.renderPDF(coverHtml, {
        width: dimensions.coverSpreadWMM,
        height: dimensions.coverSpreadHMM,
        outputPath: coverPath,
      });
      let bytes: Buffer;
      let finalCoverPath: string;
      const issues = [...interior.imageIssues];
      if (lulu && requested) {
        const flat = join(dir, 'cover-flat.pdf');
        await cmyk.flattenForLulu(coverPath, flat);
        bytes = await finishLuluPdf(
          await readFile(flat),
          requested,
          false,
          await loadSrgbProfile(),
        );
        finalCoverPath = join(dir, 'cover-final.pdf');
        await writeFile(finalCoverPath, bytes);
        issues.push(...(await inspectLuluAssets(finalCoverPath)));
      } else {
        finalCoverPath = await cmyk.convertToCMYK({
          inputPath: coverPath,
          outputPath: join(dir, 'cover-cmyk.pdf'),
        });
        bytes = await readFile(finalCoverPath);
      }
      const frozen = interior.interior;
      const interiorPdfBuffer = await readArtifact(bucket, frozen);
      const finalInteriorPath = join(dir, 'committed-interior.pdf');
      await writeFile(finalInteriorPath, interiorPdfBuffer);
      const qa = await quality.runDeterministicChecks(story, {
        interiorPdfBuffer,
        interiorHtml: print.generateInteriorHTML(story, dimensions, {
          chapterLayoutOverrides: interior.layoutOverrides ?? {},
        }),
        coverHtml,
      });
      const expectedCover = {
        width: toPoints(dimensions.coverSpreadWMM),
        height: toPoints(dimensions.coverSpreadHMM),
        inset: safeInset + toPoints(lulu ? (request.binding === 'hardcover' ? 19.05 : 3.175) : 3),
      };
      // Both Ghostscript processes must finish before the temporary files can be removed.
      const [interiorCheck, coverCheck] = await Promise.allSettled([
        inspectOrderPdf(
          interiorPdfBuffer,
          finalInteriorPath,
          interiorGeometry,
          'interior',
          textSafety,
        ),
        inspectOrderPdf(bytes, finalCoverPath, expectedCover, 'cover', textSafety),
      ]);
      if (interiorCheck.status === 'rejected') throw interiorCheck.reason;
      if (coverCheck.status === 'rejected') throw coverCheck.reason;
      qa.criticalErrors.push(
        ...verifyManuscript(story, qa),
        ...verifyIllustrations(story, qa),
        ...interiorCheck.value,
        ...coverCheck.value,
      );
      return {
        dimensions: requested,
        result: {
          pageCount,
          interior: frozen,
          cover: await saveArtifact(bucket, prefix, 'cover.pdf', bytes, 'application/pdf'),
          ...proofQuality(qa, issues, interior.correction),
          ...(request.coverPageCount === undefined ? {} : { coverPageCount }),
        },
      };
    });
    if (
      final.dimensions?.width !== requested?.width ||
      final.dimensions?.height !== requested?.height ||
      final.result.coverPageCount !== request.coverPageCount
    )
      throw new Error('Existing proof uses different dimensions');
    return final.result;
  } finally {
    await removeProofFiles(dir);
  }
}
