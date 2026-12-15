import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Bucket } from '@google-cloud/storage';
import { PDFDocument } from 'pdf-lib';
import { PDFParse } from 'pdf-parse';
import sharp from 'sharp';

const paragraph =
  '<p>A Leonor entrou na floresta devagar. Entre os ramos, uma luz dourada iluminava a terra. Ao longe, ouviu os passos de uma raposa e chamou o seu amigo.</p>';

async function renderPage(pdf: Buffer, pageNumber: number) {
  const parser = new PDFParse({ data: new Uint8Array(pdf) });
  try {
    const result = await parser.getScreenshot({ partial: [pageNumber], imageDataUrl: false });
    const page = result.pages[0];
    assert.ok(page?.data.length);
    return Buffer.from(page.data);
  } finally {
    await parser.destroy();
  }
}

async function checkPagination() {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DB_HOST: 'localhost',
    DB_PORT: '5432',
    DB_USER: 'print-fixture',
    DB_PASSWORD: 'print-fixture',
    DB_NAME: 'print-fixture',
    WORKFLOWS_DB: 'print-fixture',
    GOOGLE_CLOUD_PROJECT_ID: 'test-project',
    GOOGLE_CLOUD_REGION: 'us-central1',
    STORAGE_BUCKET_NAME: 'test-bucket',
    STORY_GENERATION_WORKFLOW_API_KEY: 'test-key',
    TEXT_PROVIDER: 'google-genai',
    IMAGE_PROVIDER: 'google-genai',
    GOOGLE_GENAI_API_KEY: 'test-key',
    LOG_LEVEL: 'error',
  });
  const { PrintService } = await import('../src/services/print.js');
  const { PrintQualityService } = await import('../src/services/print-quality.js');
  const { detectInlineFontSizeOverrides } = await import('../src/services/print-quality-rules.js');
  const { inspectOrderPdf, proofQuality, verifyManuscript } =
    await import('../src/services/order-proof-quality.js');
  const { CMYKConversionService } = await import('../src/services/cmyk-conversion.js');
  const { OrderProofRequest, renderOrderProof } = await import('../src/services/order-proof.js');
  const { luluInterior } = await import('../src/services/lulu-print-profile.js');
  const { findPrintImagePages } = await import('../src/services/pdf-page-processor.js');
  const { PRINT_FRONT_MATTER_PAGE_COUNT } =
    await import('../src/services/print-layout-constants.js');
  const { StoryService } = await import('../src/services/story.js');
  const directory = await mkdtemp(join(tmpdir(), 'mythoria-proof-fixture-'));
  try {
    const bytes = await sharp({
      create: { width: 40, height: 56, channels: 3, background: '#96b5a9' },
    })
      .png()
      .toBuffer();
    const print = new PrintService(undefined, async () => ({ bytes, contentType: 'image/png' }));
    const quality = new PrintQualityService();
    const storyId = randomUUID();
    const firstChapter =
      paragraph.repeat(19) +
      paragraph.replace('</p>', ' Ao fundo ouviu a água. Ao fundo ouviu a água.</p>') +
      '<p>A Leonor entrou na floresta devagar. Entre os ramos, uma luz dourada iluminava a terra.</p>';
    const story = {
      id: storyId,
      title: 'A floresta e a raposa',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      storyLanguage: 'pt-PT',
      targetAudience: 'all_ages',
      coverUri: 'https://storage.googleapis.com/test-bucket/cover.png',
      chapters: Array.from({ length: 9 }, (_, index) => ({
        title: ['Uma luz dourada', 'O caminho da raposa'][index] ?? 'Viagem à clareira ' + index,
        imageUri: 'https://storage.googleapis.com/test-bucket/forest.png',
        content: index === 0 ? firstChapter : paragraph.repeat(8),
      })),
    };
    const variant = await print.generateInteriorVariant(story, join(directory, 'fixture.pdf'));
    const rawInterior = await readFile(variant.interiorPdfPath);
    const baseline = await quality.runDeterministicChecks(story, {
      interiorHtml: variant.interiorHtml,
      interiorPdfBuffer: rawInterior,
    });
    assert.equal(baseline.totalInteriorPages, 34);
    assert.equal(baseline.chapterRanges[1]?.startPage, 11);
    assert.deepEqual(verifyManuscript(story as never, baseline), []);
    // Compare the actual printed lines, not just the presence of a stylesheet rule.
    const firstPage = baseline.chapterRanges[0]!.startPage;
    const pasted = await print.generateInteriorVariant(
      {
        ...story,
        chapters: story.chapters.map((chapter, index) =>
          index === 0
            ? {
                ...chapter,
                content: chapter.content.replaceAll(
                  '<p>',
                  '<p style="text-align: start !important;">',
                ),
              }
            : chapter,
        ),
      },
      join(directory, 'pasted.pdf'),
    );
    const expected = await renderPage(rawInterior, firstPage);
    const actual = await renderPage(await readFile(pasted.interiorPdfPath), firstPage);
    assert.ok(actual.equals(expected), 'Pasted alignment changed the printed chapter');
    assert.deepEqual(
      verifyManuscript(story as never, {
        ...baseline,
        pageTexts: baseline.pageTexts.map(({ num, text }) => ({ num, text: text + '\n' + num })),
      }),
      [],
    );
    const numbered = await PDFDocument.load(rawInterior);
    for (const [index, page] of numbered.getPages().entries()) {
      if (index < 6 || baseline.imagePages.has(index + 1)) continue;
      page.drawText('– ' + (index - 5) + ' –', {
        x: page.getWidth() / 2 - 7,
        y: 22,
        size: 9,
      });
    }
    const numberedAnalysis = await quality.runDeterministicChecks(story, {
      interiorHtml: variant.interiorHtml,
      interiorPdfBuffer: Buffer.from(await numbered.save()),
    });
    assert.deepEqual(verifyManuscript(story as never, numberedAnalysis), []);
    assert.deepEqual(
      proofQuality(numberedAnalysis, []).findings,
      proofQuality(baseline, []).findings,
    );
    const changedStory = {
      ...story,
      chapters: story.chapters.map((chapter, index) =>
        index === 0
          ? {
              ...chapter,
              content: chapter.content + '<p>Os amigos regressaram à aldeia antes da chuva.</p>',
            }
          : chapter,
      ),
    };
    assert.equal(
      verifyManuscript(changedStory as never, numberedAnalysis)[0]?.code,
      'chapter_content_missing',
    );
    const held = proofQuality(baseline, []);
    assert.equal(held.qaPassed, false);
    assert.equal(held.qaCriticalCount, 0);
    assert.deepEqual(held.findings, [
      {
        code: 'chapter_sparse_last_page',
        severity: 'warning',
        chapterNumber: 1,
        pageNumbers: [10],
        nonEmptyLineCount: 2,
      },
    ]);
    const cleanup = {
      ...story,
      chapters: [
        {
          ...story.chapters[0],
          content:
            '<p>Uma  luz <span style="font-size: 1em">dourada</span><em style="font-size: 16pt"> brilhou.</em> <span style="font-size: 1.2em;"><em>CLÁ-CLÁ-CLÁ!</em></span></p>',
        },
      ],
    };
    const cleanupHtml = print.generateInteriorHTML(cleanup, print.calculateDimensions(34));
    assert.ok(cleanupHtml.includes('Uma luz'));
    assert.ok(!cleanupHtml.includes('font-size: 1em'));
    assert.ok(cleanupHtml.includes('font-size: 16pt'));
    assert.ok(cleanupHtml.includes('font-size: 1.2em'));
    assert.deepEqual(
      detectInlineFontSizeOverrides(cleanupHtml).map(({ textPreview }) => textPreview),
      ['brilhou.'],
    );

    const objects = new Map<string, Buffer>();
    const missing = () => Object.assign(new Error('Fixture object not found'), { code: 404 });
    const bucket = {
      name: 'fixture-proofs',
      file: (key: string) => ({
        download: async () => [
          objects.get(key) ??
            (() => {
              throw missing();
            })(),
        ],
        save: async (bytes: Buffer) => {
          if (objects.has(key))
            throw Object.assign(new Error('Fixture object exists'), { code: 412 });
          objects.set(key, Buffer.from(bytes));
        },
        getMetadata: async () => [{ generation: '1', size: objects.get(key)?.length }],
      }),
    } as unknown as Bucket;
    StoryService.prototype.getStoryForPrint = async () => story as never;
    const result = await renderOrderProof(
      bucket,
      OrderProofRequest.parse({
        storyId,
        orderId: randomUUID(),
        runId: randomUUID(),
        provider: 'manual',
        binding: 'paperback',
      }),
      async () => ({ bytes, contentType: 'image/png' }),
    );
    assert.ok(result.cover);
    assert.equal(result.pageCount, 33);
    assert.ok(result.correction?.attempts.length);
    assert.equal(result.correction?.available, false);
    assert.equal(result.qaPassed, true, JSON.stringify(result.findings));
    assert.deepEqual(result.findings, []);

    const luluArtwork = await sharp({
      create: { width: 1840, height: 2560, channels: 3, background: '#96b5a9' },
    })
      .jpeg({ quality: 92 })
      .toBuffer();
    for (const binding of ['paperback', 'hardcover'] as const) {
      const request = OrderProofRequest.parse({
        storyId,
        orderId: randomUUID(),
        runId: randomUUID(),
        provider: 'lulu',
        binding,
      });
      const loadArtwork = async () => ({ bytes: luluArtwork, contentType: 'image/jpeg' });
      const interior = await renderOrderProof(bucket, request, loadArtwork);
      assert.equal(interior.cover, undefined);
      const coverPageCount = interior.pageCount + (interior.pageCount % 2);
      const trimWidth = luluInterior.width - 18;
      const trimHeight = luluInterior.height - 18;
      const coverDimensions =
        binding === 'paperback'
          ? {
              width: 2 * trimWidth + 18 + 72 * (coverPageCount / 444 + 0.06),
              height: luluInterior.height,
            }
          : { width: 2 * trimWidth + 108 + 18, height: trimHeight + 108 };
      const final = await renderOrderProof(
        bucket,
        OrderProofRequest.parse({ ...request, coverPageCount, coverDimensions }),
        loadArtwork,
      );
      assert.deepEqual(final.interior, interior.interior);
      assert.equal(final.pageCount, interior.pageCount);
      assert.equal(final.coverPageCount, coverPageCount);
      assert.ok(final.cover);
      assert.equal(final.qaCriticalCount, 0, JSON.stringify({ binding, findings: final.findings }));
      assert.equal(final.qaPassed, true, JSON.stringify({ binding, findings: final.findings }));
      const finalInterior = await PDFDocument.load(objects.get(final.interior.object)!);
      assert.equal(finalInterior.getPageCount(), interior.pageCount);
      assert.deepEqual(finalInterior.getPage(0).getSize(), luluInterior);
      assert.deepEqual(finalInterior.getPage(0).getTrimBox(), {
        x: 9,
        y: 9,
        width: trimWidth,
        height: trimHeight,
      });
      assert.equal(
        [...findPrintImagePages(finalInterior)].filter(
          (page) => page > PRINT_FRONT_MATTER_PAGE_COUNT,
        ).length,
        story.chapters.length,
      );
      const finalCover = await PDFDocument.load(objects.get(final.cover.object)!);
      assert.deepEqual(finalCover.getPage(0).getSize(), coverDimensions);
      process.stdout.write(
        'The Lulu A5 ' +
          binding +
          ' elected a ' +
          final.pageCount +
          '-page interior and passed final cover QA.\n',
      );
    }

    const cmyk = new CMYKConversionService();
    const unsafe = await PDFDocument.create();
    const page = unsafe.addPage([420, 595]);
    page.drawText('Texto fora da margem', { x: 2, y: 30, size: 12 });
    const safePage = unsafe.addPage([420, 595]);
    safePage.drawText('Texto dentro da margem', { x: 15.3, y: 20, size: 12 });
    const unsafeBytes = Buffer.from(await unsafe.save());
    const badPath = join(directory, 'unsafe.pdf');
    await writeFile(badPath, unsafeBytes);
    const findings = await inspectOrderPdf(
      unsafeBytes,
      badPath,
      {
        width: 420,
        height: 595,
        inset: 14.17,
      },
      'interior',
      cmyk.findUnsafeTextPages.bind(cmyk),
    );
    assert.deepEqual(
      findings.map(({ code, severity, pageNumbers }) => ({ code, severity, pageNumbers })),
      [
        {
          code: 'interior_text_outside_safe_margins',
          severity: 'critical',
          pageNumbers: [1],
        },
      ],
    );
    process.stdout.write(
      'Chromium reproduced the 34-page sparse ending. The paid renderer elected a safe 33-page proof, and a real margin breach stayed critical.\n',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

void checkPagination().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
