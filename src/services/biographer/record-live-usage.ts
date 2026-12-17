import { tokenUsageTrackingService } from '../token-usage-tracking.js';
import type { LiveUsage } from './live-usage.js';

export function recordLiveUsage(e: LiveUsage) {
  return tokenUsageTrackingService.recordUsage(
    {
      tokenUsageId: e.eventId,
      authorId: e.authorId,
      storyId: 'biographer:' + e.projectId,
      action: 'audio_generation',
      aiModel: e.model,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      audioInputTokens: e.audioInputTokens,
      audioOutputTokens: e.audioOutputTokens,
      imageInputTokens: e.imageInputTokens,
      cachedTextTokens: e.cachedTextTokens,
      cachedAudioTokens: e.cachedAudioTokens,
      cachedImageTokens: e.cachedImageTokens,
      inputPromptJson: {
        operation: e.operation,
        usageSource: e.estimated ? 'estimate' : 'api',
        thinkingTokens: e.thinkingTokens,
        audioInputTokens: e.audioInputTokens,
        audioOutputTokens: e.audioOutputTokens,
      },
    },
    true,
  );
}
