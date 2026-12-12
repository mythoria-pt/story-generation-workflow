import { randomUUID } from 'node:crypto';
import type { LiveServerMessage, UsageMetadata } from '@google/genai';
import { z } from 'zod';

const liveUsageModel = z.enum(['gemini-3.8-live', 'gemini-4-live']);
const count = z.number().int().min(0).max(10_000_000);
export const liveUsage = z
  .object({
    eventId: z.uuid(),
    authorId: z.uuid(),
    projectId: z.uuid(),
    model: liveUsageModel,
    operation: z.enum(['interview', 'dictation']),
    inputTokens: count,
    outputTokens: count,
    audioInputTokens: count,
    audioOutputTokens: count,
    imageInputTokens: count,
    thinkingTokens: count,
    estimated: z.boolean(),
  })
  .strict()
  .refine(
    (v) =>
      v.inputTokens >= v.audioInputTokens + v.imageInputTokens &&
      v.outputTokens >= v.audioOutputTokens + v.thinkingTokens,
  );

export type LiveUsage = z.infer<typeof liveUsage>;

export function liveModel() {
  return liveUsageModel.parse(process.env.BIOGRAPHER_LIVE_MODEL ?? 'gemini-3.8-live');
}

// The stream sends periodic snapshots. Charge the last snapshot for each turn,
// including its retained context. Never sum intermediate snapshots for the same turn.
export function liveMeter(
  identity: Pick<LiveUsage, 'authorId' | 'projectId' | 'model' | 'operation'>,
  emit: (event: LiveUsage) => void,
) {
  let pending: UsageMetadata | undefined;
  const flush = () => {
    if (!pending) return;
    const u = pending;
    pending = undefined;
    const tokens = (details: UsageMetadata['promptTokensDetails'], modality?: string) =>
      (details ?? []).reduce(
        (sum, d) =>
          sum + (!modality || d.modality?.toUpperCase() === modality ? (d.tokenCount ?? 0) : 0),
        0,
      );
    const inputTokens = u.promptTokenCount ?? tokens(u.promptTokensDetails);
    const thinkingTokens = u.thoughtsTokenCount ?? 0;
    const responseTokens = u.responseTokenCount ?? tokens(u.responseTokensDetails);
    const outputTokens = responseTokens + thinkingTokens;
    if (!inputTokens && !outputTokens) return;
    const event = liveUsage.safeParse({
      ...identity,
      eventId: randomUUID(),
      inputTokens,
      outputTokens,
      thinkingTokens,
      audioInputTokens: tokens(u.promptTokensDetails, 'AUDIO'),
      imageInputTokens:
        tokens(u.promptTokensDetails, 'IMAGE') + tokens(u.promptTokensDetails, 'VIDEO'),
      audioOutputTokens: tokens(u.responseTokensDetails, 'AUDIO'),
      estimated:
        tokens(u.promptTokensDetails) !== inputTokens ||
        tokens(u.responseTokensDetails) !== responseTokens,
    });
    if (event.success) emit(event.data);
  };
  return {
    observe(event: LiveServerMessage) {
      if (event.usageMetadata) pending = event.usageMetadata;
      if (event.serverContent?.turnComplete) flush();
    },
    flush,
  };
}
