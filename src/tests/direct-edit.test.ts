import { jobManager } from '@/services/job-manager.js';

jest.mock('@/config/environment.js', () => ({
  getEnvironment: () => ({
    WEBAPP_WEBHOOK_URL: 'https://example.test/legacy',
    WEBAPP_WEBHOOK_SECRET: 'fixture',
  }),
}));
jest.mock('@/config/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const original = global.fetch;
afterAll(() => {
  global.fetch = original;
  jobManager.destroy();
});
it('delivers just the first terminal result for a direct job and leaves legacy jobs untouched', () => {
  const send = jest.fn().mockResolvedValue({ ok: true });
  global.fetch = send;
  const id = '00000000-0000-4000-8000-000000000001';
  const meta = { storyId: 'test', operationType: 'story' };
  expect(jobManager.createJob('text_translate', meta, 60000, id)).toBe(id);
  expect(() => jobManager.createJob('text_translate', meta, 60000, id)).toThrow('Duplicate');
  jobManager.updateJobStatus(id, 'completed', { successfulTranslations: 2 });
  jobManager.updateJobStatus(id, 'failed');
  const old = jobManager.createJob('text_edit', meta, 60000);
  jobManager.updateJobStatus(old, 'failed');
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].pathname).toBe('/api/sgw-webhooks/direct-edit');
  expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
    jobId: id,
    status: 'completed',
    result: { successfulTranslations: 2 },
  });
  expect(send.mock.calls[0][1].headers['x-sgw-signature']).toBe('fixture');
});
