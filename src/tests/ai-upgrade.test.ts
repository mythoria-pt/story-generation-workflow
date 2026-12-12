import type { LiveServerMessage } from '@google/genai';
import { liveMeter, liveModel, liveUsage } from '@/services/biographer/live-usage.js';
import { PromptService } from '@/services/prompt.js';
import { chapterHistory } from '@/services/story-text-policy.js';
import { refineImagePrompt } from '@/services/image-prompt-utils.js';
import { buildTranslatePrompt } from '@/services/translation.js';
import { readFileSync } from 'node:fs';
const id = '22222222-2222-4222-8222-222222222222';
it('uses the last periodic snapshot per turn and retains billed history on the next', () => {
  const emit = jest.fn();
  const meter = liveMeter(
    { authorId: id, projectId: id, model: 'gemini-4-live', operation: 'interview' },
    emit,
  );
  const snapshot = (n: number) =>
    ({
      usageMetadata: {
        promptTokenCount: n,
        responseTokenCount: 13,
        thoughtsTokenCount: 2,
        promptTokensDetails: [
          { modality: 'AUDIO', tokenCount: n - 5 },
          { modality: 'TEXT', tokenCount: 5 },
        ],
        responseTokensDetails: [
          { modality: 'AUDIO', tokenCount: 10 },
          { modality: 'TEXT', tokenCount: 3 },
        ],
      },
    }) as LiveServerMessage;
  meter.observe(snapshot(10));
  meter.observe(snapshot(20));
  meter.observe({ serverContent: { turnComplete: true } } as LiveServerMessage);
  meter.observe(snapshot(36));
  meter.flush();
  meter.flush();
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit.mock.calls[0][0]).toMatchObject({
    inputTokens: 20,
    outputTokens: 15,
    audioInputTokens: 15,
    audioOutputTokens: 10,
    estimated: false,
  });
  expect(emit.mock.calls[1][0].inputTokens).toBe(36);
  expect(emit.mock.calls[1][0].eventId).not.toBe(emit.mock.calls[0][0].eventId);
  expect(liveUsage.safeParse({ ...emit.mock.calls[0][0], text: 'sensitive' }).success).toBe(false);
});
it('accepts 4 Live but rejects unintended models', () => {
  const replacement = jest.replaceProperty(process, 'env', {
    ...process.env,
    BIOGRAPHER_LIVE_MODEL: 'gemini-4-live',
  });
  try {
    expect(liveModel()).toBe('gemini-4-live');
    process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-4-live-translate';
    expect(() => liveModel()).toThrow();
  } finally {
    replacement.restore();
  }
});
it('keeps earlier checkpoints verbatim, compacts only older long prose', () => {
  const drafts = [1, 2, 3].map((chapterNumber) => ({
    chapterNumber,
    htmlContent: '<p>First. ' + 'old text '.repeat(400) + 'End.</p>',
  }));
  const old = chapterHistory(drafts, false),
    current = chapterHistory(drafts);
  expect(current.length).toBeLessThan(old.length);
  expect(current).toContain('First.');
  expect(current).toContain('End.');
  expect(current.slice(current.indexOf('Chapter 2'))).toEqual(old.slice(old.indexOf('Chapter 2')));
});
it('renders data exactly once and preserves the end of long scene descriptions', () => {
  const source = '{{other}} $& {{#other}}literal{{/other}}';
  expect(PromptService.processPrompt('{{source}}', { source, other: 'X' })).toBe(source);
  expect(
    refineImagePrompt('A wide scene. ' + 'beautiful '.repeat(69) + 'Maya holds a red lantern.'),
  ).toContain('Maya holds a red lantern.');
});
it.each(['en-US', 'pt-PT', 'es-ES', 'fr-FR', 'de-DE', 'pt-BR', 'en-GB', 'it-IT', 'pl-PL', 'nl-NL'])(
  'protects template syntax and locale assets for %s',
  async (locale) => {
    const source = '<p>{{name}} $& <em>Rui</em></p>';
    const p = await buildTranslatePrompt(locale, { contentType: 'html', originalText: source });
    expect(p).toContain(source);
    expect(p).toContain('Handlebars');
    expect(JSON.parse(readFileSync('src/prompts/audio/' + locale + '.json', 'utf8')).language).toBe(
      locale,
    );
  },
);
