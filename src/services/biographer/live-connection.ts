import {
  GoogleGenAI,
  type LiveConnectConfig,
  type LiveCallbacks,
  type Session,
} from '@google/genai';
import { liveModel, type LiveUsage } from './live-usage.js';

type Model = LiveUsage['model'];

interface Options {
  project: string;
  config: LiveConnectConfig;
  callbacks: (model: Model) => LiveCallbacks;
  cancelled: () => boolean;
  onFallback: () => void;
}

async function open(model: Model, options: Options): Promise<Session> {
  const primary = model === 'gemini-4-live';
  const apiKey = process.env.GOOGLE_GENAI_API_KEY ?? '';
  const location = process.env.BIOGRAPHER_GOOGLE_LOCATION ?? 'eu';
  if (!primary && location !== 'eu') throw new Error('LIVE_EU_REQUIRED');
  if (primary && !apiKey) throw new Error('LIVE_KEY_UNAVAILABLE');
  const client = primary
    ? new GoogleGenAI({ vertexai: false, apiKey, apiVersion: 'v1beta' })
    : new GoogleGenAI({
        vertexai: true,
        apiVersion: 'v1beta1',
        project: options.project,
        location,
      });
  const callbacks = options.callbacks(model);
  let active = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectSetup: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectSetup = reject;
    timer = setTimeout(() => reject(new Error('LIVE_CONNECT_TIMEOUT')), primary ? 10000 : 18000);
  });
  // The SDK resolves connect after setupComplete. Never forward a failed or late
  // socket's close, transcript or usage into the session that replaced it.
  const connection = Promise.resolve().then(() =>
    client.live.connect({
      model,
      config: structuredClone(options.config),
      callbacks: {
        onmessage: (event) => {
          if (active) callbacks.onmessage(event);
        },
        onerror: (event) => {
          if (active) callbacks.onerror?.(event);
          else rejectSetup(new Error('LIVE_SETUP_ERROR'));
        },
        onclose: (event) => {
          if (active) callbacks.onclose?.(event);
          else rejectSetup(new Error('LIVE_SETUP_CLOSED'));
        },
      },
    }),
  );
  try {
    const session = await Promise.race([failure, connection]);
    if (options.cancelled()) throw new Error('LIVE_CANCELLED');
    active = true;
    return session;
  } catch (error) {
    void connection.then((late) => late.close()).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function connectLive(options: Options): Promise<Session> {
  if (liveModel() === 'gemini-4-live') {
    try {
      return await open('gemini-4-live', options);
    } catch {
      if (options.cancelled()) throw new Error('LIVE_CANCELLED');
      options.onFallback();
    }
  }
  return open('gemini-3.8-live', options);
}
