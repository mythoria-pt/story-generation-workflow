import { expect, it, jest } from '@jest/globals';
import { signStandardSelfPrint, standardPrintSource } from '@/services/standard-self-print.js';

const mockReadCheckpoint = jest.fn<() => Promise<unknown>>();
const mockGetMetadata = jest.fn<() => Promise<unknown[]>>();
const mockSign = jest.fn<() => Promise<string[]>>();
const mockFile = jest.fn(() => ({ getMetadata: mockGetMetadata, getSignedUrl: mockSign }));

jest.mock('@/services/premium-book-storage.js', () => ({
  getPremiumBucket: () => ({ file: mockFile }),
  readPremiumCheckpoint: () => mockReadCheckpoint(),
}));
jest.mock('@/services/storage-singleton.js', () => ({
  getStorageService: () => ({
    getPublicUrl: (path: string) => `https://storage.googleapis.com/print/${path}`,
  }),
}));

const storyId = 'c4a68897-582c-4c36-9336-fdc93564b143';
const runId = '05cbc66e-fa9f-45ac-b6d1-1b9be10f3a5b';
const hash = 'a'.repeat(64);
const asset = (part: 'cover' | 'interior') => ({
  key: `${storyId}/self-print/${runId}/${hash}/${part}.pdf`,
  generation: '42',
  bytes: 10,
  sha256: hash,
});

it('cannot recover a legacy mutable story-level pair through a run prefix', async () => {
  const root = `https://storage.googleapis.com/print/${storyId}/print`;
  await expect(
    standardPrintSource(storyId, runId, {
      coverPdfUrl: `${root}/cover.pdf`,
      interiorPdfUrl: `${root}/interior.pdf`,
    }),
  ).resolves.toBeUndefined();
  await expect(
    standardPrintSource(storyId, runId, {
      coverPdfUrl: `${root}/runs/${runId}/cover.pdf`,
      interiorPdfUrl: `${root}/runs/${runId}/interior.pdf`,
    }),
  ).resolves.toBe(`${storyId}/print/runs/${runId}`);
});

it('signs the saved pair by exact generation and rejects replacement generations', async () => {
  const cover = asset('cover');
  const interior = asset('interior');
  mockReadCheckpoint.mockResolvedValue({ cover, interior, cmyk: true });
  mockGetMetadata.mockResolvedValue([
    { size: 10, generation: '42', contentType: 'application/pdf' },
  ]);
  mockSign.mockResolvedValue(['https://storage.googleapis.com/print/signed']);
  await expect(signStandardSelfPrint(storyId, runId)).resolves.toEqual([
    { part: 'cover', href: 'https://storage.googleapis.com/print/signed' },
    { part: 'interior', href: 'https://storage.googleapis.com/print/signed' },
  ]);
  expect(mockFile).toHaveBeenCalledWith(cover.key, { generation: 42 });
  expect(mockFile).toHaveBeenCalledWith(interior.key, { generation: 42 });

  mockSign.mockClear();
  mockGetMetadata.mockResolvedValue([
    { size: 10, generation: '43', contentType: 'application/pdf' },
  ]);
  await expect(signStandardSelfPrint(storyId, runId)).resolves.toBeNull();
  expect(mockSign).not.toHaveBeenCalled();
});
