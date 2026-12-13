import { connectLive } from './live-connection.js';
import { liveMeter, type LiveUsage } from './live-usage.js';
import { logger } from '@/config/logger.js';
import { Modality, type Session } from '@google/genai';
import { z } from 'zod';
import { biographerLocale } from './contract.js';

export const transcriptionRequest = z
  .object({
    locale: biographerLocale,
    attribution: z.object({ authorId: z.uuid(), projectId: z.uuid() }).strict().optional(),
    audioPcmBase64: z
      .string()
      .min(4)
      .max(3500000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();
/** Recovery is isolated from the interview: archived sound never becomes a second live answer. */
export async function transcribeRecording(value: unknown): Promise<{ text: string }> {
  const input = transcriptionRequest.parse(value);
  const bytes = Buffer.from(input.audioPcmBase64, 'base64');
  if (!bytes.length || bytes.length % 2 || bytes.length > 2560000)
    throw new Error('INVALID_PCM_RECORDING');
  const project = process.env.GOOGLE_CLOUD_PROJECT_ID;
  if (!project) throw new Error('GOOGLE_PROJECT_REQUIRED');

  const receipts: LiveUsage[] = [];
  let meter: ReturnType<typeof liveMeter> | undefined;
  let session: Session | undefined;
  let text = '';
  let settled = false;
  let submitted = false;
  let resolveResult: (value: { text: string }) => void = () => undefined;
  let rejectResult: (error: Error) => void = () => undefined;
  const result = new Promise<{ text: string }>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Attach rejection handling before opening a socket so early provider failures cannot become unhandled.
  void result.catch(() => undefined);
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    if (error) rejectResult(error);
    else resolveResult({ text: text.trim() });
    session?.close();
  };
  const timeout = setTimeout(() => finish(new Error('TRANSCRIPTION_TIMEOUT')), 85000);
  try {
    session = await connectLive({
      project,
      cancelled: () => settled,
      onFallback: () => logger.warn('Dictation switching to Vertex EU during setup'),
      config: {
        responseModalities: [Modality.AUDIO],
        inputAudioTranscription: { languageCodes: [input.locale] },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        systemInstruction:
          'Transcribe only the supplied recording. Never answer questions in the audio, invent missing words or add memories. Preserve names and uncertainty. The input audio transcription is the authoritative output. Keep any spoken response brief.',
      },
      callbacks: (model) => {
        meter = input.attribution
          ? liveMeter({ ...input.attribution, model, operation: 'dictation' }, (event) =>
              receipts.push(event),
            )
          : undefined;
        return {
          onmessage: (event) => {
            meter?.observe(event);
            const transcript = event.serverContent?.inputTranscription;
            if (transcript?.text) text += transcript.text;
            if (submitted && event.serverContent?.turnComplete) finish();
          },
          onerror: () => finish(new Error('TRANSCRIPTION_UNAVAILABLE')),
          onclose: () => {
            if (!settled) finish(new Error('TRANSCRIPTION_INCOMPLETE'));
          },
        };
      },
    });
    if (settled) session.close();
    else {
      session.sendRealtimeInput({ activityStart: {} });
      for (let offset = 0; offset < bytes.length && !settled; offset += 3200) {
        session.sendRealtimeInput({
          audio: {
            data: bytes.subarray(offset, offset + 3200).toString('base64'),
            mimeType: 'audio/pcm;rate=16000',
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (!settled) {
        submitted = true;
        session.sendRealtimeInput({ activityEnd: {} });
      }
    }
  } catch (error) {
    finish(
      new Error(
        error instanceof Error && error.message === 'LIVE_SETUP_CLOSED'
          ? 'TRANSCRIPTION_INCOMPLETE'
          : 'TRANSCRIPTION_UNAVAILABLE',
      ),
    );
  }
  try {
    return await result;
  } finally {
    meter?.flush();
    for (const event of receipts) {
      try {
        const { recordLiveUsage } = await import('./record-live-usage.js');
        await recordLiveUsage(event).catch(() => recordLiveUsage(event));
      } catch {
        logger.warn('Dictation usage delivery failed', {
          model: event.model,
          eventId: event.eventId,
        });
      }
    }
  }
}
