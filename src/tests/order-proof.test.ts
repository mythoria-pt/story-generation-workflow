import type { Bucket } from '@google-cloud/storage';
import { PDFParse } from 'pdf-parse';
import { PDFDocument } from 'pdf-lib';
import { writeFile, readFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { PrintService } from '@/services/print.js';
import { PrintQualityService } from '@/services/print-quality.js';
import { StoryService } from '@/services/story.js';
import { CMYKConversionService } from '@/services/cmyk-conversion.js';
import { renderOrderProof, OrderProofRequest } from '@/services/order-proof.js';
import { premiumInvitationManifestFixture } from './fixtures/premium-book.js';
import { squarePackage } from '@/services/premium-order-proof.js';
import * as squareProof from '@/services/premium-order-proof.js';
import * as luluPrintProfile from '@/services/lulu-print-profile.js';

function storageFixture() {
  const objects = new Map<string, Buffer>();
  const bucket = {
    name: 'private-test-proofs',
    file: (key: string) => ({
      download: async () => {
        if (!objects.has(key)) throw Object.assign(new Error(), { code: 404 });
        return [objects.get(key)];
      },
      save: async (
        content: string | Buffer,
        options: { preconditionOpts: { ifGenerationMatch: number } },
      ) => {
        expect(options.preconditionOpts.ifGenerationMatch).toBe(0);
        if (objects.has(key)) throw Object.assign(new Error(), { code: 412 });
        objects.set(key, Buffer.from(content));
      },
      getMetadata: async () => [{ generation: '123', size: objects.get(key)?.length }],
    }),
  } as unknown as Bucket;
  return { objects, bucket };
}
const ids = () => ({
  storyId: randomUUID(),
  orderId: randomUUID(),
  runId: randomUUID(),
  provider: 'manual' as const,
  binding: 'paperback' as const,
});
const loadArtwork = jest.fn(async (url: string) => ({
  bytes: Buffer.from(url),
  contentType: 'image/png',
}));
afterEach(() => jest.restoreAllMocks());
describe('paid order PDF generations', () => {
  it('rechecks the pinned PDFs without rendering, waiving other findings or changing the manifest', async () => {
    const { bucket, objects } = storageFixture();
    const request = { ...ids(), recheckOnly: true as const };
    const prefix = [
      'print-orders',
      request.orderId,
      request.runId,
      request.provider,
      request.binding,
      request.storyId,
    ].join('/');
    jest.spyOn(PDFParse.prototype, 'getText').mockResolvedValue({
      total: 8,
      pages: [
        { num: 7, text: 'The crossing\nFirst words.\nÁ Á Á' },
        { num: 8, text: 'CLÁ-CLÁ-CLÁ!\nLast words.' },
      ],
    } as never);
    const artifact = (key: string, bytes: Buffer) => {
      const object = prefix + '/' + key;
      objects.set(object, bytes);
      return {
        object,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        generation: '123',
        bucket: bucket.name,
      };
    };
    const findings = [
      { code: 'chapter_content_missing', severity: 'critical', chapterNumber: 1 },
      { code: 'inline_font_size_override', severity: 'warning' },
    ];
    const result = {
      pageCount: 8,
      interior: artifact('interior.pdf', Buffer.from('interior')),
      cover: artifact('cover.pdf', Buffer.from('cover')),
      qaPassed: false,
      qaCriticalCount: 1,
      issues: findings.map((f) => f.code),
      findings,
    };
    objects.set(prefix + '/final.json', Buffer.from(JSON.stringify({ result, dimensions: null })));
    const source = (content: string) =>
      objects.set(
        prefix + '/source.json',
        Buffer.from(JSON.stringify({ story: { chapters: [{ title: 'The crossing', content }] } })),
      );
    source('First words. CLÁ-CLÁ-CLÁ! Last words.');
    const original = new Map(objects);
    const recheck = () => renderOrderProof(bucket, request, loadArtwork);
    await expect(recheck()).resolves.toEqual({
      ...result,
      findings: findings.slice(1),
      qaCriticalCount: 0,
      issues: ['inline_font_size_override'],
    });
    expect(objects).toEqual(original);
    expect(loadArtwork).not.toHaveBeenCalled();
    for (const extra of ['a lost paragraph', 'CLÁ', 'ÁÁÁÁ']) {
      source('First words. ' + extra + ' CLÁ-CLÁ-CLÁ! Last words.');
      await expect(recheck()).resolves.toEqual(result);
    }
    objects.set(result.cover.object, Buffer.from('other'));
    await expect(recheck()).rejects.toThrow('integrity');
    objects.delete(prefix + '/source.json');
    await expect(recheck()).rejects.toThrow('pinned proof');
  });

  it('returns the whole square manual proof in one call and reuses it on retry', async () => {
    const manifest = premiumInvitationManifestFixture();
    const premium = storageFixture();
    const proofs = storageFixture();
    const key = `${manifest.storyId}/premium/revisions/${manifest.revision}/manifest.json`;
    const bytes = Buffer.from(JSON.stringify(manifest));
    premium.objects.set(key, bytes);
    const request = OrderProofRequest.parse({
      ...ids(),
      storyId: manifest.storyId,
      binding: 'hardcover',
      premiumPageCount: 33,
      premiumBook: {
        version: 1,
        type: 'premium_children',
        state: 'published',
        revision: manifest.revision,
        manifest: {
          key,
          generation: '123',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      },
    });
    const square = jest
      .spyOn(squareProof, 'renderSquarePdf')
      .mockImplementation(async (_book, _dir, part) => ({
        bytes: Buffer.from(part),
        issues: [],
      }));
    const result = await renderOrderProof(proofs.bucket, request, loadArtwork, premium.bucket);
    expect(result).toMatchObject({
      qaPassed: true,
      pageCount: 33,
      interior: { object: expect.stringContaining('/manual/hardcover/') },
      cover: { object: expect.stringContaining('/manual/hardcover/') },
    });
    expect(await renderOrderProof(proofs.bucket, request, loadArtwork, premium.bucket)).toEqual(
      result,
    );
    const otherRevision = randomUUID();
    const changed = OrderProofRequest.parse({
      ...request,
      provider: 'lulu',
      podPackageId: squarePackage,
      premiumBook: {
        ...request.premiumBook,
        revision: otherRevision,
        manifest: {
          ...request.premiumBook?.manifest,
          key: key.replace(manifest.revision, otherRevision),
        },
      },
    });
    await expect(
      renderOrderProof(proofs.bucket, changed, loadArtwork, premium.bucket),
    ).rejects.toThrow('already pinned');
    const historical = storageFixture();
    historical.objects.set(
      `print-orders/${request.orderId}/${request.runId}/lulu/hardcover/${request.storyId}/premium-source.json`,
      Buffer.from(JSON.stringify(request.premiumBook)),
    );
    const changedManual = OrderProofRequest.parse({
      ...changed,
      provider: 'manual',
      podPackageId: undefined,
    });
    await expect(
      renderOrderProof(historical.bucket, changedManual, loadArtwork, premium.bucket),
    ).rejects.toThrow('already pinned');
    expect(square.mock.calls.map((call) => call[2])).toEqual(['interior', 'cover']);
  });

  it('reuses the pinned 33-page interior and renders the square cover using Lulu’s accepted 34 pages', async () => {
    const manifest = premiumInvitationManifestFixture();
    const premium = storageFixture();
    const proofs = storageFixture();
    const key = `${manifest.storyId}/premium/revisions/${manifest.revision}/manifest.json`;
    const bytes = Buffer.from(JSON.stringify(manifest));
    premium.objects.set(key, bytes);
    const request = OrderProofRequest.parse({
      ...ids(),
      storyId: manifest.storyId,
      provider: 'lulu',
      binding: 'hardcover',
      podPackageId: squarePackage,
      premiumPageCount: 33,
      premiumBook: {
        version: 1,
        type: 'premium_children',
        state: 'published',
        revision: manifest.revision,
        manifest: {
          key,
          generation: '123',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      },
    });
    const square = jest
      .spyOn(squareProof, 'renderSquarePdf')
      .mockImplementation(async (_book, _dir, part) => ({
        bytes: Buffer.from(part),
        issues: [],
      }));
    const preliminary = await renderOrderProof(proofs.bucket, request, loadArtwork, premium.bucket);
    const legacyRequest = { ...request, coverDimensions: { width: 1368, height: 738 } };
    const legacy = await renderOrderProof(
      proofs.bucket,
      legacyRequest,
      loadArtwork,
      premium.bucket,
    );
    const finalRequest = {
      ...request,
      coverDimensions: { width: 1368.2, height: 738 },
      coverPageCount: 34 as const,
    };
    const result = await renderOrderProof(proofs.bucket, finalRequest, loadArtwork, premium.bucket);
    expect(result).toMatchObject({
      qaPassed: true,
      pageCount: 33,
      coverPageCount: 34,
      interior: preliminary.interior,
    });
    expect(square).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.any(String),
      'interior',
      expect.any(Function),
      loadArtwork,
      { lulu: true },
    );
    expect(square).toHaveBeenNthCalledWith(
      3,
      expect.anything(),
      expect.any(String),
      'cover',
      expect.any(Function),
      loadArtwork,
      { coverDimensions: { width: 1368.2, height: 738 }, coverPageCount: 34, lulu: true },
    );
    await expect(
      renderOrderProof(proofs.bucket, finalRequest, loadArtwork, premium.bucket),
    ).resolves.toEqual(result);
    await expect(
      renderOrderProof(proofs.bucket, legacyRequest, loadArtwork, premium.bucket),
    ).resolves.toEqual(legacy);
    await expect(
      renderOrderProof(
        proofs.bucket,
        { ...finalRequest, coverDimensions: { width: 1370, height: 738 } },
        loadArtwork,
        premium.bucket,
      ),
    ).rejects.toThrow('different cover parameters');
    await expect(
      renderOrderProof(
        proofs.bucket,
        { ...finalRequest, coverPageCount: 33 },
        loadArtwork,
        premium.bucket,
      ),
    ).rejects.toThrow('different cover parameters');
    expect(square.mock.calls.map((call) => call[2])).toEqual(['interior', 'cover', 'cover']);
  });

  it('stops before rendering if the pinned premium edition differs from the paid interior count', async () => {
    const manifest = premiumInvitationManifestFixture();
    const premium = storageFixture();
    const proofs = storageFixture();
    const key = `${manifest.storyId}/premium/revisions/${manifest.revision}/manifest.json`;
    const bytes = Buffer.from(JSON.stringify(manifest));
    premium.objects.set(key, bytes);
    const request = OrderProofRequest.parse({
      ...ids(),
      storyId: manifest.storyId,
      provider: 'lulu',
      binding: 'hardcover',
      podPackageId: squarePackage,
      premiumPageCount: 32,
      premiumBook: {
        version: 1,
        type: 'premium_children',
        state: 'published',
        revision: manifest.revision,
        manifest: {
          key,
          generation: '123',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      },
    });
    await expect(
      renderOrderProof(proofs.bucket, request, loadArtwork, premium.bucket),
    ).rejects.toThrow('page count differs from the paid edition');
    expect([...proofs.objects.keys()].every((object) => !object.endsWith('.pdf'))).toBe(true);
  });
  it('rejects arbitrary storage paths or a caller-supplied PDF URL', () => {
    expect(OrderProofRequest.safeParse({ ...ids(), storyId: '../shared' }).success).toBe(false);
    expect(OrderProofRequest.safeParse({ ...ids(), pdfUrl: 'https://example.org' }).success).toBe(
      false,
    );
    expect(
      OrderProofRequest.safeParse({ ...ids(), coverDimensions: { width: 900, height: 620 } })
        .success,
    ).toBe(false);
  });
  it('uses the accepted A5 hardcover spine band while reusing the 799-page source', async () => {
    const { bucket } = storageFixture();
    const request = OrderProofRequest.parse({ ...ids(), provider: 'lulu', binding: 'hardcover' });
    const interior = await PDFDocument.create();
    for (let page = 0; page < 799; page++) interior.addPage([437.528, 613.276]);
    const interiorBytes = await interior.save();
    jest.spyOn(StoryService.prototype, 'getStoryForPrint').mockResolvedValue({
      storyId: request.storyId,
      chapters: [{ title: 'Start' }],
      title: 'Test',
      coverUri: 'test.png',
    } as never);
    const renderInterior = jest
      .spyOn(PrintService.prototype, 'generateInteriorVariant')
      .mockImplementation(async (_story, path) => {
        await writeFile(path, interiorBytes);
        return {
          interiorPdfPath: path,
          interiorHtml: '',
          interiorPreProcessedPdfPath: path,
          interiorPostProcessedPdfPath: path,
          imagePageNumbers: [],
        };
      });
    const renderCover = jest.spyOn(PrintService.prototype, 'generateCoverHTML').mockReturnValue('');
    jest.spyOn(PrintService.prototype, 'generateInteriorHTML').mockReturnValue('');
    jest.spyOn(PrintService.prototype, 'renderPDF').mockImplementation(async (_html, options) => {
      const cover = await PDFDocument.create();
      cover.addPage([(options.width * 72) / 25.4, (options.height * 72) / 25.4]);
      await writeFile(options.outputPath, await cover.save());
    });
    jest
      .spyOn(CMYKConversionService.prototype, 'flattenForLulu')
      .mockImplementation(async (src, dest) => {
        await writeFile(dest, await readFile(src));
        return dest;
      });
    jest.spyOn(luluPrintProfile, 'loadSrgbProfile').mockResolvedValue(Buffer.from('mock profile'));
    jest.spyOn(luluPrintProfile, 'finishLuluPdf').mockImplementation(async (bytes) => bytes);
    jest.spyOn(luluPrintProfile, 'inspectLuluAssets').mockResolvedValue([]);
    jest.spyOn(CMYKConversionService.prototype, 'findUnsafeTextPages').mockResolvedValue([]);
    jest.spyOn(PrintQualityService.prototype, 'runDeterministicChecks').mockImplementation(
      async () =>
        ({
          criticalErrors: [],
          warnings: [],
          pageTexts: [],
          chapterRanges: [],
          imagePages: new Set(),
        }) as never,
    );

    const preliminary = await renderOrderProof(bucket, request, loadArtwork);
    const coverDimensions = { width: 1300, height: 700 };
    const finalRequest = OrderProofRequest.parse({
      ...request,
      coverDimensions,
      coverPageCount: 800,
    });
    const result = await renderOrderProof(bucket, finalRequest, loadArtwork);
    expect(result).toMatchObject({
      interior: preliminary.interior,
      pageCount: 799,
      coverPageCount: 800,
    });
    expect(renderCover).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        spineWidthMM:
          (luluPrintProfile.luluSpinePoints('hardcover', 800, coverDimensions.width) * 25.4) / 72,
      }),
    );
    await expect(renderOrderProof(bucket, finalRequest, loadArtwork)).resolves.toEqual(result);
    await expect(
      renderOrderProof(bucket, { ...finalRequest, coverPageCount: 798 }, loadArtwork),
    ).rejects.toThrow('does not match the pinned interior');
    expect(renderInterior).toHaveBeenCalledTimes(1);
    expect(renderCover).toHaveBeenCalledTimes(1);
  });

  it('elects the same final pair for concurrent and repeated prepares, isolating later revisions', async () => {
    const { objects, bucket } = storageFixture();
    const request = ids();
    const fixture = await PDFDocument.create();
    fixture.addPage([(148 * 72) / 25.4, (210 * 72) / 25.4]);
    fixture.addPage([(148 * 72) / 25.4, (210 * 72) / 25.4]);
    const source = {
      storyId: request.storyId,
      chapters: [{ title: 'Start' }],
      title: 'Test',
      coverUri: 'test.png',
    };
    const getStory = jest
      .spyOn(StoryService.prototype, 'getStoryForPrint')
      .mockResolvedValue(source as never);
    const renderInterior = jest
      .spyOn(PrintService.prototype, 'generateInteriorVariant')
      .mockImplementation(async (_story, path) => {
        await writeFile(path, await fixture.save());
        return {
          interiorPdfPath: path,
          interiorHtml: '',
          interiorPreProcessedPdfPath: path,
          interiorPostProcessedPdfPath: path,
          imagePageNumbers: [],
        };
      });
    jest
      .spyOn(PrintService.prototype, 'convertInteriorToCMYK')
      .mockImplementation(async (path) => path);
    jest.spyOn(PrintService.prototype, 'generateInteriorHTML').mockReturnValue('');
    jest.spyOn(PrintService.prototype, 'generateCoverHTML').mockReturnValue('');
    jest.spyOn(PrintService.prototype, 'renderPDF').mockImplementation(async (_html, options) => {
      const cover = await PDFDocument.create();
      cover.setTitle(randomUUID());
      cover.addPage([(options.width * 72) / 25.4, (options.height * 72) / 25.4]);
      await writeFile(options.outputPath, await cover.save());
    });
    jest
      .spyOn(CMYKConversionService.prototype, 'convertToCMYK')
      .mockImplementation(async (options) => {
        await writeFile(options.outputPath, await readFile(options.inputPath));
        return options.outputPath;
      });
    jest.spyOn(CMYKConversionService.prototype, 'findUnsafeTextPages').mockResolvedValue([]);
    const qa = jest
      .spyOn(PrintQualityService.prototype, 'runDeterministicChecks')
      .mockImplementation(
        async () =>
          ({
            criticalErrors: [],
            warnings: [],
            pageTexts: [],
            chapterRanges: [],
            imagePages: new Set(),
          }) as never,
      );
    const [a, b] = await Promise.all([
      renderOrderProof(bucket, request, loadArtwork),
      renderOrderProof(bucket, request, loadArtwork),
    ]);
    expect(a).toEqual(b);
    expect(a.qaPassed).toBe(true);
    expect(a.pageCount).toBe(2);
    const cover = a.cover!;
    expect(createHash('sha256').update(objects.get(cover.object)!).digest('hex')).toBe(
      cover.sha256,
    );
    getStory.mockClear();
    qa.mockClear();
    loadArtwork.mockClear();
    expect(await renderOrderProof(bucket, request, loadArtwork)).toEqual(a);
    expect(getStory).not.toHaveBeenCalled();
    expect(qa).not.toHaveBeenCalled();
    expect(loadArtwork).not.toHaveBeenCalled();
    expect(renderInterior).toHaveBeenCalled();
    renderInterior.mockClear();
    qa.mockImplementation(
      async () =>
        ({
          criticalErrors: [{ code: 'unexpected_blank_page', severity: 'critical' }],
          warnings: [],
          pageTexts: [],
          chapterRanges: [],
          imagePages: new Set(),
        }) as never,
    );
    const revised = await renderOrderProof(
      bucket,
      { ...request, runId: randomUUID(), previousRunId: request.runId },
      loadArtwork,
    );
    expect(revised.qaPassed).toBe(false);
    expect(revised.qaCriticalCount).toBe(1);
    expect(revised.findings).toEqual([{ code: 'unexpected_blank_page', severity: 'critical' }]);
    expect(revised.cover?.object).not.toBe(cover.object);
    expect(getStory).not.toHaveBeenCalled();
    expect(renderInterior).not.toHaveBeenCalled();
    expect(await renderOrderProof(bucket, request, loadArtwork)).toEqual(a);
  });
});
