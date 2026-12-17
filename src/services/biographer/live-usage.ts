import { randomUUID } from 'node:crypto';
import type { LiveServerMessage, UsageMetadata } from '@google/genai';
import { z } from 'zod';

const activeLiveModel = z.enum(['gemini-live-1', 'gemini-3.8-live']);
const liveUsageModel = activeLiveModel.or(z.literal('gemini-4-live'));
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
    cachedTextTokens: count.optional(),
    cachedAudioTokens: count.optional(),
    cachedImageTokens: count.optional(),
    thinkingTokens: count,
    estimated: z.boolean(),
  })
  .strict()
  .refine(
    (v) =>
      v.inputTokens >= v.audioInputTokens + v.imageInputTokens &&
      v.outputTokens >= v.audioOutputTokens + v.thinkingTokens &&
      (v.cachedTextTokens ?? 0) <= v.inputTokens - v.audioInputTokens - v.imageInputTokens &&
      (v.cachedAudioTokens ?? 0) <= v.audioInputTokens &&
      (v.cachedImageTokens ?? 0) <= v.imageInputTokens,
  );

export type LiveUsage = z.infer<typeof liveUsage>;
export type ActiveLiveModel = z.infer<typeof activeLiveModel>;

export function liveModel(): ActiveLiveModel {
  return activeLiveModel.parse(process.env.BIOGRAPHER_LIVE_MODEL ?? 'gemini-live-1');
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
    const audioInputTokens = tokens(u.promptTokensDetails, 'AUDIO');
    const imageInputTokens =
      tokens(u.promptTokensDetails, 'IMAGE') + tokens(u.promptTokensDetails, 'VIDEO');
    const cacheDetails = identity.model === 'gemini-live-1' ? u.cacheTokensDetails : undefined;
    const cachedTokens =
      identity.model === 'gemini-live-1' ? (u.cachedContentTokenCount ?? tokens(cacheDetails)) : 0;
    const cachedTextTokens = tokens(cacheDetails, 'TEXT');
    const cachedAudioTokens = tokens(cacheDetails, 'AUDIO');
    const cachedImageTokens = tokens(cacheDetails, 'IMAGE') + tokens(cacheDetails, 'VIDEO');
    const hasCacheSplit =
      cachedTokens === cachedTextTokens + cachedAudioTokens + cachedImageTokens &&
      cachedTokens === tokens(cacheDetails) &&
      cachedTextTokens <= inputTokens - audioInputTokens - imageInputTokens &&
      cachedAudioTokens <= audioInputTokens &&
      cachedImageTokens <= imageInputTokens;
    const event = liveUsage.safeParse({
      ...identity,
      eventId: randomUUID(),
      inputTokens,
      outputTokens,
      thinkingTokens,
      audioInputTokens,
      imageInputTokens,
      ...(cachedTokens > 0 &&
        hasCacheSplit && { cachedTextTokens, cachedAudioTokens, cachedImageTokens }),
      audioOutputTokens: tokens(u.responseTokensDetails, 'AUDIO'),
      estimated:
        tokens(u.promptTokensDetails) !== inputTokens ||
        tokens(u.responseTokensDetails) !== responseTokens ||
        !hasCacheSplit,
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
