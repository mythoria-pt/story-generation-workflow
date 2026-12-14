import { z } from 'zod';
import { premiumAsset } from './premium-book-contract.js';
import {
  getPremiumBucket,
  premiumDigest,
  readPremiumCheckpoint,
  savePremiumObject,
  stagePremiumCheckpoint,
} from './premium-book-storage.js';
import { getStorageService } from './storage-singleton.js';
import type { PrintQaAssetUrls } from '@/types/print-quality.js';

export const standardPrintPrefix = (storyId: string, runId: string) =>
  `${storyId}/print/runs/${runId}`;

export async function standardPrintSource(
  storyId: string,
  runId: string,
  result: Pick<PrintQaAssetUrls, 'coverPdfUrl' | 'interiorPdfUrl'>,
) {
  const prefix = standardPrintPrefix(storyId, runId);
  if (
    !result.interiorPdfUrl.endsWith(`/${prefix}/interior.pdf`) ||
    !result.coverPdfUrl.endsWith(`/${prefix}/cover.pdf`)
  )
    return undefined;
  const storage = getStorageService();
  const [interior, cover] = await Promise.all([
    storage.getPublicUrl(`${prefix}/interior.pdf`),
    storage.getPublicUrl(`${prefix}/cover.pdf`),
  ]);
  return result.interiorPdfUrl === interior && result.coverPdfUrl === cover ? prefix : undefined;
}

const printPackage = z.object({ cover: premiumAsset, interior: premiumAsset, cmyk: z.boolean() });
const privatePrefix = (storyId: string, runId: string) => `${storyId}/self-print/${runId}`;
const pdfKey = (prefix: string, part: string, hash: string) => `${prefix}/${hash}/${part}.pdf`;

export async function archiveStandardSelfPrint(
  storyId: string,
  runId: string,
  result: Pick<PrintQaAssetUrls, 'coverPdfUrl' | 'interiorPdfUrl'> & {
    coverCmykPdfUrl?: string | null | undefined;
    interiorCmykPdfUrl?: string | null | undefined;
  },
) {
  const source = await standardPrintSource(storyId, runId, result);
  if (!source) return;
  const bucket = await getPremiumBucket();
  const prefix = privatePrefix(storyId, runId);
  const storage = getStorageService();
  return stagePremiumCheckpoint(bucket, `${prefix}/pdfs.json`, printPackage, async () => {
    const cmyk = Boolean(result.coverCmykPdfUrl && result.interiorCmykPdfUrl);
    const save = async (part: 'cover' | 'interior') => {
      const sourceKey = `${source}/${part}${cmyk ? '_cmyk' : ''}.pdf`;
      const bytes = await storage.downloadFileAsBuffer(sourceKey);
      return savePremiumObject(
        bucket,
        pdfKey(prefix, part, premiumDigest(bytes)),
        bytes,
        'application/pdf',
      );
    };
    const [cover, interior] = await Promise.all([save('cover'), save('interior')]);
    return { cover, interior, cmyk };
  });
}

export async function signStandardSelfPrint(
  storyId: string,
  runId: string,
  lifetime = 5 * 60 * 1000,
) {
  const bucket = await getPremiumBucket();
  const prefix = privatePrefix(storyId, runId);
  const pack = await readPremiumCheckpoint(bucket, `${prefix}/pdfs.json`, printPackage);
  if (!pack) return null;

  const files = await Promise.all(
    (['cover', 'interior'] as const).map(async (part) => {
      const asset = pack[part];
      const generation = Number(asset.generation);
      if (
        asset.key !== pdfKey(prefix, part, asset.sha256) ||
        !Number.isSafeInteger(generation) ||
        generation <= 0 ||
        String(generation) !== asset.generation
      )
        return null;
      const file = bucket.file(asset.key, { generation });
      const metadata = await file
        .getMetadata()
        .then(([value]) => value)
        .catch((error: unknown) => {
          if (error && typeof error === 'object' && 'code' in error && Number(error.code) === 404)
            return null;
          throw error;
        });
      if (
        !metadata ||
        String(metadata.generation) !== asset.generation ||
        Number(metadata.size) !== asset.bytes ||
        metadata.contentType !== 'application/pdf'
      )
        return null;
      const [href] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + lifetime,
        promptSaveAs: `${part}${pack.cmyk ? '-cmyk' : ''}.pdf`,
      });
      return { part, href };
    }),
  );
  return files.every((file) => file !== null) ? files : null;
}
