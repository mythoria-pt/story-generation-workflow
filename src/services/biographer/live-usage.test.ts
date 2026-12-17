import type { LiveServerMessage, UsageMetadata } from '@google/genai';
import { liveMeter, liveUsage, type LiveUsage } from './live-usage.js';

const id = '22222222-2222-4222-8222-222222222222';

function receipt(cache: UsageMetadata, model: LiveUsage['model'] = 'gemini-live-1') {
  const emit = jest.fn();
  const meter = liveMeter({ authorId: id, projectId: id, model, operation: 'interview' }, emit);
  meter.observe({
    usageMetadata: {
      promptTokenCount: 30,
      promptTokensDetails: [
        { modality: 'TEXT', tokenCount: 10 },
        { modality: 'AUDIO', tokenCount: 11 },
        { modality: 'IMAGE', tokenCount: 9 },
      ],
      ...cache,
    },
    serverContent: { turnComplete: true },
  } as LiveServerMessage);
  expect(emit).toHaveBeenCalledTimes(1);
  return emit.mock.calls[0][0] as LiveUsage;
}

it('records exact Live 1 cached input by modality when totals agree', () => {
  const event = receipt({
    cachedContentTokenCount: 10,
    cacheTokensDetails: [
      { modality: 'TEXT', tokenCount: 3 },
      { modality: 'AUDIO', tokenCount: 4 },
      { modality: 'VIDEO', tokenCount: 2 },
      { modality: 'IMAGE', tokenCount: 1 },
    ],
  });
  expect(event).toMatchObject({
    cachedTextTokens: 3,
    cachedAudioTokens: 4,
    cachedImageTokens: 3,
    estimated: false,
  });
  expect(liveUsage.safeParse({ ...event, cachedTextTokens: 11 }).success).toBe(false);
  expect(liveUsage.safeParse({ ...event, cachedAudioTokens: 12 }).success).toBe(false);
  expect(liveUsage.safeParse({ ...event, cachedImageTokens: 10 }).success).toBe(false);
});

it('keeps an estimated receipt when cached modality counts are unavailable', () => {
  const event = receipt({ cachedContentTokenCount: 10 });
  expect(event.estimated).toBe(true);
  expect(event).not.toHaveProperty('cachedTextTokens');
});

it('accepts historical Gemini 4 receipts without applying Live 1 caching', () => {
  const event = receipt({ cachedContentTokenCount: 10 }, 'gemini-4-live');
  expect(event.estimated).toBe(false);
  expect(event).not.toHaveProperty('cachedTextTokens');
  expect(liveUsage.safeParse(event).success).toBe(true);
});
