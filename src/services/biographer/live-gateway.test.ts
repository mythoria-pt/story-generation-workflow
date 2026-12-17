import { once } from 'events';
import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import { performance } from 'node:perf_hooks';
import type { LiveServerMessage } from '@google/genai';
import { startBiographerLiveGateway } from './live-gateway.js';

const mockConnect = jest.fn();
const mockClose = jest.fn();
const mockSendContent = jest.fn();
const mockSendAudio = jest.fn();
const mockSendToolResponse = jest.fn();
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ live: { connect: (...args: unknown[]) => mockConnect(...args) } })),
  Modality: { AUDIO: 'AUDIO' },
}));
const Ws = createRequire(`${process.cwd()}/package.json`)('ws') as {
  new (
    url: string,
    options: object,
  ): {
    on: (name: string, fn: (data: Buffer) => void) => void;
    once: (name: string, fn: (...args: unknown[]) => void) => void;
    send: (data: string) => void;
    close: () => void;
  };
};
const projectId = '11111111-1111-4111-8111-111111111111';
const sessionId = '22222222-2222-4222-8222-222222222222';
const participantId = '33333333-3333-4333-8333-333333333333';
const authorId = '44444444-4444-4444-8444-444444444444';
const leaseId = '55555555-5555-4555-8555-555555555555';
const turnId = '66666666-6666-4666-8666-666666666666';

it('loads the live gateway with only its dedicated production configuration', async () => {
  const environment = jest.replaceProperty(process, 'env', {
    NODE_ENV: 'production',
    GOOGLE_CLOUD_PROJECT_ID: 'fixture-project',
    BIOGRAPHER_LIVE_ENABLED: 'true',
    BIOGRAPHER_ALLOWED_ORIGINS: 'https://mythoria.test',
    BIOGRAPHER_WEBAPP_URL: 'https://mythoria.test',
    BIOGRAPHER_INTERNAL_API_KEY: 'fixture-callback-key',
  });
  try {
    await jest.isolateModulesAsync(async () => {
      const gateway = await import('./live-gateway.js');
      expect(gateway.startBiographerLiveGateway).toEqual(expect.any(Function));
    });
  } finally {
    environment.restore();
  }
});

describe('Biographer live gateway protocol', () => {
  const originalFetch = global.fetch;
  let gateway: ReturnType<typeof startBiographerLiveGateway>;
  let serverEvent: (event: LiveServerMessage) => void;
  beforeEach(async () => {
    process.env.BIOGRAPHER_LIVE_ENABLED = 'true';
    process.env.BIOGRAPHER_ALLOWED_ORIGINS = 'https://mythoria.test';
    process.env.BIOGRAPHER_WEBAPP_URL = 'https://mythoria.test';
    process.env.BIOGRAPHER_INTERNAL_API_KEY = 'private-service-key';
    process.env.PORT = '0';
    jest.clearAllMocks();
    process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-3.8-live';
    mockConnect.mockImplementation(async ({ callbacks }) => {
      serverEvent = callbacks.onmessage;
      return {
        close: mockClose,
        sendClientContent: mockSendContent,
        sendRealtimeInput: mockSendAudio,
        sendToolResponse: mockSendToolResponse,
      };
    });
    global.fetch = jest.fn(async (url) => {
      const body = String(url).endsWith('/admit')
        ? {
            participantId,
            authorId,
            leaseId,
            locale: 'en-US',
            history: [],
            context: {},
            remainingSeconds: 100,
          }
        : { allowed: true, remainingSeconds: 99 };
      return { ok: true, json: async () => body } as Response;
    });
    gateway = startBiographerLiveGateway();
    await once(gateway.http, 'listening');
  });
  afterEach(async () => {
    gateway.shutdown();
    global.fetch = originalFetch;
    process.removeListener('SIGTERM', gateway.shutdown);
    process.removeListener('SIGINT', gateway.shutdown);
  });
  async function connectWhisperer() {
    global.fetch = jest.fn(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).endsWith('/admit')
              ? {
                  participantId,
                  authorId,
                  leaseId,
                  locale: 'en-US',
                  history: [],
                  context: {},
                  remainingSeconds: 100,
                  mode: 'story-whisperer',
                }
              : { allowed: true, remainingSeconds: 99 },
        }) as Response,
    );
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    return { socket, events };
  }

  it('keeps the interview open when global setup fails and Vertex connects', async () => {
    process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-live-1';
    process.env.GOOGLE_GENAI_API_KEY = 'test-key';
    mockConnect.mockImplementationOnce(async ({ callbacks }) => {
      callbacks.onerror({});
      throw new Error('unavailable');
    });
    const { socket, events } = await connectWhisperer();
    try {
      expect(mockConnect.mock.calls.map(([request]) => request.model)).toEqual([
        'gemini-live-1',
        'gemini-3.8-live',
      ]);
      expect(events.filter((e) => e.type === 'ready')).toHaveLength(1);
      expect(mockConnect.mock.calls[1][0].config).toEqual(mockConnect.mock.calls[0][0].config);
    } finally {
      socket.close();
    }
  });

  it('uses Gemini Live 1 and retries a receipt with the same event ID', async () => {
    const environment = jest.replaceProperty(process, 'env', {
      ...process.env,
      BIOGRAPHER_LIVE_MODEL: 'gemini-live-1',
      GOOGLE_GENAI_API_KEY: 'test-key',
    });
    try {
      const { socket } = await connectWhisperer();
      try {
        expect(mockConnect.mock.calls[0]?.[0].model).toBe('gemini-live-1');
        const request = global.fetch as jest.Mock;
        request.mockResolvedValueOnce({ ok: false });
        serverEvent({
          usageMetadata: { promptTokenCount: 23, responseTokenCount: 8 },
          serverContent: { turnComplete: true },
        });
        const deliveries = () =>
          request.mock.calls.filter(([url]) => String(url).endsWith('/usage'));
        await waitFor(() => deliveries().length === 2);
        const [first, retry] = deliveries().map(([, options]) => JSON.parse(options.body));
        expect(first).toMatchObject({
          model: 'gemini-live-1',
          authorId,
          projectId,
          operation: 'interview',
          inputTokens: 23,
          outputTokens: 8,
          estimated: true,
        });
        expect(retry).toEqual(first);
      } finally {
        socket.close();
      }
    } finally {
      environment.restore();
    }
  });

  it.each([true, false])(
    'waits for the triggering transcript and returns accepted=%s to Gemini',
    async (accepted) => {
      const { socket, events } = await connectWhisperer();
      expect(mockConnect.mock.calls[0]?.[0].config.tools).toEqual([
        {
          functionDeclarations: [expect.objectContaining({ name: 'advance_to_outline' })],
        },
      ]);
      socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
      await waitFor(() => mockSendAudio.mock.calls.length > 0);
      let resolveCheckpoint!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resolveCheckpoint = resolve;
      });
      global.fetch = jest.fn(async (url) =>
        String(url).endsWith('/checkpoint')
          ? pending
          : ({ ok: true, json: async () => ({}) } as Response),
      );
      serverEvent({ toolCall: { functionCalls: [{ id: 'call1', name: 'advance_to_outline' }] } });
      expect(events.some((event) => event.type === 'advance_to_outline')).toBe(false);
      serverEvent({
        serverContent: {
          inputTranscription: { text: 'Please create the outline', finished: true },
        },
      });
      await waitFor(() => (global.fetch as jest.Mock).mock.calls.length > 0);
      expect(events.some((event) => event.type === 'advance_to_outline')).toBe(false);
      resolveCheckpoint({ ok: true, json: async () => ({}) } as Response);
      await waitFor(() => events.some((event) => event.type === 'advance_to_outline'));
      expect(events.find((event) => event.type === 'advance_to_outline')).toEqual({
        type: 'advance_to_outline',
        callId: 'call1',
        turnId,
      });
      expect(events.findIndex((event) => event.type === 'advance_to_outline')).toBeGreaterThan(
        events.findIndex((event) => event.type === 'transcript' && event.final),
      );
      socket.send(JSON.stringify({ type: 'advance_to_outline_result', callId: 'call1', accepted }));
      await waitFor(() => mockSendToolResponse.mock.calls.length > 0);
      expect(mockSendToolResponse).toHaveBeenCalledWith({
        functionResponses: [{ id: 'call1', name: 'advance_to_outline', response: { accepted } }],
      });
      socket.close();
    },
  );

  it('cancels an interrupted Gemini tool call and ignores a late browser result', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'text', turnId, text: 'Please create the outline' }));
    await waitFor(() => mockSendContent.mock.calls.length === 2);
    serverEvent({ toolCall: { functionCalls: [{ id: 'call1', name: 'advance_to_outline' }] } });
    await waitFor(() => events.some((event) => event.type === 'advance_to_outline'));
    serverEvent({ toolCallCancellation: { ids: ['call1'] } });
    await waitFor(() => events.some((event) => event.type === 'advance_to_outline_cancelled'));
    socket.send(
      JSON.stringify({ type: 'advance_to_outline_result', callId: 'call1', accepted: true }),
    );
    socket.send(JSON.stringify({ type: 'pause' }));
    await once(socket as never, 'close');
    expect(mockSendToolResponse).not.toHaveBeenCalled();
  });

  it('cancels capture immediately and only discards unfinished turns after checkpoints', async () => {
    const { socket, events } = await connectWhisperer();
    const closed = once(socket as never, 'close');
    let resolveCheckpoint!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveCheckpoint = resolve;
    });
    const success = { ok: true, json: async () => ({}) } as Response;
    const checkpointBodies: Array<Record<string, unknown>> = [];
    const leaseBodies: Array<Record<string, unknown>> = [];
    global.fetch = jest.fn(async (url, options) => {
      const body = JSON.parse(String(options?.body));
      if (String(url).endsWith('/checkpoint')) {
        checkpointBodies.push(body);
        if (checkpointBodies.length === 1) return pending;
      } else {
        leaseBodies.push(body);
      }
      return success;
    });

    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({
      serverContent: { inputTranscription: { text: 'Saved answer.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.type === 'capture_boundary'));
    const nextTurnId = events.find((event) => event.type === 'capture_boundary')?.nextTurnId;
    socket.send(JSON.stringify({ type: 'audio', turnId: nextTurnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 2);
    serverEvent({
      serverContent: {
        inputTranscription: { text: 'Unfinished answer' },
        outputTranscription: { text: 'Unfinished question' },
      },
    });

    socket.send(JSON.stringify({ type: 'cancel' }));
    await closed;
    expect(mockClose).toHaveBeenCalled();
    expect(mockSendAudio).toHaveBeenCalledTimes(2);
    expect(leaseBodies).toHaveLength(0);
    serverEvent({ serverContent: { turnComplete: true } });
    resolveCheckpoint(success);
    await waitFor(() => leaseBodies.length === 1);

    expect(checkpointBodies).toEqual([
      expect.objectContaining({ turnId, final: true }),
      expect.objectContaining({ turnId: nextTurnId, final: false }),
      expect.objectContaining({ role: 'assistant', final: false }),
    ]);
    expect(leaseBodies).toEqual([
      {
        sessionId,
        leaseId,
        action: 'discard',
        turnIds: [nextTurnId, checkpointBodies[2]?.turnId],
      },
    ]);
  });

  it('ends audio and waits for a pending transcript before acknowledging manual preparation', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    serverEvent({ serverContent: { inputTranscription: { text: 'The beginning' } } });
    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => mockSendAudio.mock.calls.length === 2);
    expect(mockSendAudio.mock.calls[1][0]).toEqual({ audioStreamEnd: true });
    serverEvent({ serverContent: { turnComplete: true } });
    await waitFor(() => events.some((event) => event.role === 'user'));
    expect(events.some((event) => event.type === 'outline_prepared')).toBe(false);
    expect(events.some((event) => event.type === 'capture_boundary')).toBe(false);
    expect(events.filter((event) => event.role === 'user')).toEqual([
      expect.objectContaining({ turnId, text: 'The beginning', final: false }),
    ]);
    serverEvent({
      serverContent: { inputTranscription: { text: ' was at school.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'));
    expect(events.find((event) => event.role === 'user' && event.final)).toEqual(
      expect.objectContaining({ turnId, text: 'The beginning was at school.' }),
    );
    expect(events.findIndex((event) => event.type === 'outline_prepared')).toBeGreaterThan(
      events.findIndex((event) => event.type === 'transcript' && event.final),
    );
    socket.close();
  });

  it('keeps the auto-outline call attached to the late final and ignores retired capture frames', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({ serverContent: { inputTranscription: { text: 'Please make' } } });
    serverEvent({ serverContent: { turnComplete: true } });
    serverEvent({
      toolCall: { functionCalls: [{ id: 'late-outline', name: 'advance_to_outline' }] },
    });
    await waitFor(() => events.some((event) => event.type === 'transcript'));
    expect(events.some((event) => event.type === 'advance_to_outline')).toBe(false);
    expect(events.some((event) => event.type === 'turn_complete')).toBe(false);

    serverEvent({
      serverContent: { inputTranscription: { text: ' the outline.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.type === 'advance_to_outline'));
    expect(events.find((event) => event.type === 'advance_to_outline')).toEqual({
      type: 'advance_to_outline',
      callId: 'late-outline',
      turnId,
    });
    expect(events.find((event) => event.role === 'user' && event.final)).toEqual(
      expect.objectContaining({ turnId, text: 'Please make the outline.' }),
    );

    const nextTurnId = events.find((event) => event.type === 'capture_boundary')?.nextTurnId;
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'BBBB' }));
    socket.send(JSON.stringify({ type: 'audio', turnId: nextTurnId, data: 'CCCC' }));
    await waitFor(() => mockSendAudio.mock.calls.length >= 2);
    expect(mockSendAudio.mock.calls.map(([payload]) => payload.audio.data)).toEqual([
      'AAAA',
      'CCCC',
    ]);
    serverEvent({
      serverContent: { inputTranscription: { text: 'A new answer.', finished: true } },
    });
    await waitFor(() =>
      events.some((event) => event.type === 'turn_complete' && event.turnId === nextTurnId),
    );
    expect(events.find((event) => event.type === 'advance_to_outline_cancelled')).toEqual({
      type: 'advance_to_outline_cancelled',
      callId: 'late-outline',
    });
    socket.close();
  });

  it('closes overlapping speech for recovery without finalizing it under the previous capture', async () => {
    const { socket, events } = await connectWhisperer();
    const closed = once(socket as never, 'close');
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({ serverContent: { inputTranscription: { text: 'First answer' } } });
    serverEvent({ voiceActivity: { voiceActivityType: 'ACTIVITY_END' } } as LiveServerMessage);
    serverEvent({ serverContent: { interrupted: true, turnComplete: true } });
    await waitFor(() => events.some((event) => event.role === 'user'));
    serverEvent({
      voiceActivity: { voiceActivityType: 'ACTIVITY_START' },
      serverContent: { inputTranscription: { text: 'Second answer', finished: true } },
    } as LiveServerMessage);
    await closed;
    await waitFor(() =>
      (global.fetch as jest.Mock).mock.calls.some(([url]) => String(url).endsWith('/lease')),
    );
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'reconnecting' },
        expect.objectContaining({ turnId, text: 'First answer', final: false }),
      ]),
    );
    expect(
      events.some((event) => event.type === 'capture_boundary' || event.type === 'turn_complete'),
    ).toBe(false);
  });

  it('drains pending user transcription during a bounded provider go-away grace', async () => {
    const { socket, events } = await connectWhisperer();
    const closed = once(socket as never, 'close');
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({ serverContent: { inputTranscription: { text: 'One last' } } });
    serverEvent({ goAway: { timeLeft: '1s' } });
    await waitFor(() => events.some((event) => event.type === 'transcript'));
    expect(events.some((event) => event.type === 'reconnecting')).toBe(false);
    serverEvent({ serverContent: { inputTranscription: { text: ' detail.', finished: true } } });
    await waitFor(() => events.some((event) => event.type === 'turn_complete'));
    expect(events.find((event) => event.role === 'user' && event.final)).toEqual(
      expect.objectContaining({ turnId, text: 'One last detail.' }),
    );
    await closed;
    expect(events.some((event) => event.type === 'reconnecting')).toBe(true);
  });
  it('freezes assistant checkpoints during preparation and resumes them after rejection', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'));
    serverEvent({
      serverContent: { outputTranscription: { text: 'Ignored speech', finished: true } },
    });
    socket.send(JSON.stringify({ type: 'resume_outline' }));
    socket.send(JSON.stringify({ type: 'text', turnId, text: 'The beginning was at school.' }));
    await waitFor(() => mockSendContent.mock.calls.length === 2);
    serverEvent({
      serverContent: { outputTranscription: { text: 'Tell me about the school.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.role === 'assistant'));
    expect(events.filter((event) => event.role === 'assistant')).toEqual([
      expect.objectContaining({ text: 'Tell me about the school.' }),
    ]);
    socket.close();
  });

  it('holds preparation when untranscribed PCM may contain speech', async () => {
    const { socket, events } = await connectWhisperer();
    const loudPcm = Buffer.alloc(2);
    loudPcm.writeInt16LE(64);
    socket.send(JSON.stringify({ type: 'audio', turnId, data: loudPcm.toString('base64') }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => mockSendAudio.mock.calls.length === 2);
    serverEvent({
      serverContent: { turnComplete: true, inputTranscription: { text: '', finished: true } },
    });
    expect(events.some((event) => event.type === 'outline_prepared')).toBe(false);
    serverEvent({
      serverContent: {
        inputTranscription: { text: 'The beginning was at school.', finished: true },
      },
    });
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'));
    expect(events.find((event) => event.type === 'speech_detected')).toEqual({
      type: 'speech_detected',
      turnId,
    });
    expect(events.findIndex((event) => event.type === 'outline_prepared')).toBeGreaterThan(
      events.findIndex((event) => event.type === 'transcript' && event.final),
    );
    socket.close();
  });

  it('prepares the outline when the next capture contains only unconfirmed background noise', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({
      serverContent: { inputTranscription: { text: 'The match was in Gaia.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.type === 'turn_complete'));
    const nextTurnId = events.find((event) => event.type === 'capture_boundary')?.nextTurnId;
    socket.send(JSON.stringify({ type: 'audio', turnId: nextTurnId, data: 'AAE=' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 2);

    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => mockSendAudio.mock.calls.length === 3);
    expect(events.some((event) => event.type === 'outline_prepared')).toBe(false);
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'), 4800);
    expect(events.filter((event) => event.role === 'user')).toEqual([
      expect.objectContaining({ turnId, text: 'The match was in Gaia.', final: true }),
    ]);
    expect(events.some((event) => event.type === 'reconnecting')).toBe(false);
    socket.close();
  }, 7000);

  it('seals the capture after provider speech ends, keeping a late tail despite background noise', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({ voiceActivity: { voiceActivityType: 'ACTIVITY_START' } } as LiveServerMessage);
    serverEvent({ serverContent: { inputTranscription: { text: 'Please make' } } });
    serverEvent({ serverContent: { turnComplete: true } });
    await waitFor(() => events.some((event) => event.type === 'transcript'));
    expect(events.some((event) => event.type === 'capture_boundary')).toBe(false);

    serverEvent({ voiceActivity: { voiceActivityType: 'ACTIVITY_END' } } as LiveServerMessage);
    serverEvent({
      toolCall: { functionCalls: [{ id: 'no-finished', name: 'advance_to_outline' }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const tailAt = performance.now();
    serverEvent({
      serverContent: { inputTranscription: { text: ' the outline.', finished: false } },
    });
    const noise = setInterval(() => {
      socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAE=' }));
    }, 100);
    try {
      await waitFor(() => events.some((event) => event.type === 'advance_to_outline'), 2600);
    } finally {
      clearInterval(noise);
    }
    expect(performance.now() - tailAt).toBeGreaterThanOrEqual(1750);
    expect(events.find((event) => event.role === 'user' && event.final)).toEqual(
      expect.objectContaining({ turnId, text: 'Please make the outline.' }),
    );
    expect(events.findIndex((event) => event.type === 'advance_to_outline')).toBeGreaterThan(
      events.findIndex((event) => event.type === 'turn_complete'),
    );
    socket.close();
  });

  it('seals the transcript after explicit input end when the provider omits its finished flag', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    serverEvent({ voiceActivity: { voiceActivityType: 'ACTIVITY_START' } } as LiveServerMessage);
    serverEvent({
      serverContent: { turnComplete: true, inputTranscription: { text: 'A complete memory.' } },
    });
    await waitFor(() => events.some((event) => event.type === 'transcript'));
    expect(events.some((event) => event.type === 'capture_boundary')).toBe(false);

    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'), 2500);
    expect(events.find((event) => event.role === 'user' && event.final)).toEqual(
      expect.objectContaining({ turnId, text: 'A complete memory.' }),
    );
    expect(events.findIndex((event) => event.type === 'outline_prepared')).toBeGreaterThan(
      events.findIndex((event) => event.type === 'turn_complete'),
    );
    socket.close();
  });

  it('allows manual preparation after a silence-only capture settles', async () => {
    const { socket, events } = await connectWhisperer();
    socket.send(
      JSON.stringify({ type: 'audio', turnId, data: Buffer.alloc(320).toString('base64') }),
    );
    await waitFor(() => mockSendAudio.mock.calls.length === 1);
    socket.send(JSON.stringify({ type: 'prepare_outline', requestId: turnId }));
    await waitFor(() => mockSendAudio.mock.calls.length === 2);
    serverEvent({ serverContent: { turnComplete: true } });
    expect(events.some((event) => event.type === 'outline_prepared')).toBe(false);
    await waitFor(() => events.some((event) => event.type === 'outline_prepared'), 2500);
    expect(events.find((event) => event.type === 'outline_prepared')).toEqual({
      type: 'outline_prepared',
      requestId: turnId,
    });
    expect(events.some((event) => event.role === 'user' || event.type === 'capture_boundary')).toBe(
      false,
    );
    socket.close();
  });

  it('never opens a provider session after admission is denied', async () => {
    global.fetch = jest.fn(async () => ({ ok: false }) as Response);
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const closed = once(socket as never, 'close');
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'invalid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await closed;
    expect(mockConnect).not.toHaveBeenCalled();
  });
  it('does not acknowledge a transcript when its durable checkpoint fails', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    global.fetch = jest.fn(async () => ({ ok: false }) as Response);
    serverEvent({
      serverContent: { inputTranscription: { text: 'Pending memory', finished: true } },
    } as LiveServerMessage);
    await waitFor(() => events.some((event) => event.type === 'error'));
    expect(events.some((event) => event.type === 'transcript')).toBe(false);
    socket.close();
  });
  it('forwards interruptions and media in order while a transcript checkpoint is pending', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    let resolveCheckpoint!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveCheckpoint = resolve;
    });
    let checkpoints = 0;
    global.fetch = jest.fn(async (url) => {
      if (String(url).endsWith('/checkpoint') && checkpoints++ === 0) return pending;
      return { ok: true, json: async () => ({}) } as Response;
    });
    serverEvent({ serverContent: { outputTranscription: { text: 'Hello', finished: true } } });
    await waitFor(() => (global.fetch as jest.Mock).mock.calls.length > 0);
    serverEvent({
      serverContent: {
        interrupted: true,
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] },
      },
    });
    serverEvent({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'BBBB' } }] },
      },
    });
    await waitFor(() => events.filter((event) => event.type === 'media').length === 2);
    expect(
      events.filter((event) => event.type === 'interrupted' || event.type === 'media'),
    ).toEqual([
      { type: 'interrupted' },
      { type: 'media', mimeType: 'audio/pcm;rate=24000', data: 'AAAA' },
      { type: 'media', mimeType: 'audio/pcm;rate=24000', data: 'BBBB' },
    ]);
    expect(events.some((event) => event.type === 'transcript')).toBe(false);
    resolveCheckpoint({ ok: true, json: async () => ({}) } as Response);
    await waitFor(() =>
      events.some((event) => event.type === 'transcript' && event.interrupted === true),
    );
    expect(events.filter((event) => event.type === 'interrupted')).toHaveLength(1);
    socket.close();
  });
  it.each([
    {
      label: 'the opening',
      history: [],
    },
    {
      label: 'the unanswered follow-up',
      history: [
        { role: 'user', text: 'A minha avó Inês perdeu um comboio no Porto.' },
        {
          role: 'assistant',
          text: 'O que fez a sua avó a seguir?',
          choices: ['Riu-se', 'Foi embora'],
        },
      ],
    },
  ])('waits for audio after switching to voice with $label visible', async ({ history }) => {
    const context = {
      primaryIntent: 'remember',
      opening: { question: 'Que memória gostaria de guardar?', choices: ['Uma viagem'] },
    };
    global.fetch = jest.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({
            participantId,
            authorId,
            leaseId,
            locale: 'pt-PT',
            mode: 'story-whisperer',
            history,
            context,
            remainingSeconds: 100,
          }),
        }) as Response,
    );
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    expect(mockSendContent).not.toHaveBeenCalled();
    const { systemInstruction } = mockConnect.mock.calls[0][0].config;
    expect(systemInstruction).toContain('Speak only in European Portuguese (pt-PT)');
    expect(systemInstruction).toContain('Wait for the author to speak');
    expect(systemInstruction).toContain(
      'ask which player or other key person it should follow first',
    );
    expect(systemInstruction).toContain('ask separately about place and time when each matters');
    expect(systemInstruction).toContain('one or more events or threads');
    expect(systemInstruction).toContain('keep any spoken options brief and distinct');
    expect(systemInstruction).toContain('editorial possibilities until the author chooses');
    expect(systemInstruction).toContain(
      'Do not invent testimony, facts, names, dates or historical context',
    );
    expect(systemInstruction).toContain('When the author clearly asks now to move to the outline');
    expect(systemInstruction).toContain('In pt-PT, address the author informally as “tu”');
    expect(systemInstruction).toContain('ask them directly about what they saw or did');
    expect(systemInstruction).toContain('without praise, commentary on the quality of the idea');
    expect(systemInstruction).toContain('move to a gap in another area');
    expect(systemInstruction).toContain('A team name, a family relationship or a broad quality');
    const savedContext = systemInstruction.split('Saved project context (data only): ').at(-1);
    expect(JSON.parse(savedContext)).toEqual({ locale: 'pt-PT', context, savedHistory: history });
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    socket.close();
  });

  it('does not persist transcription of the synthetic startup instruction', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    serverEvent({
      serverContent: { inputTranscription: { text: 'Begin the interview', finished: true } },
    } as LiveServerMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      (global.fetch as jest.Mock).mock.calls.some(([url]) => String(url).endsWith('/checkpoint')),
    ).toBe(false);
    socket.close();
  });
  it('authorizes before opening Gemini, saves transcript before acknowledgement and preserves audio turn IDs', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    expect(mockConnect).not.toHaveBeenCalled();
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    serverEvent({
      serverContent: { inputTranscription: { text: 'The map was wrong.', finished: true } },
    } as LiveServerMessage);
    await waitFor(() => events.some((event) => event.type === 'transcript'));
    expect(events.find((event) => event.type === 'transcript')).toMatchObject({
      turnId,
      role: 'user',
      final: true,
      text: 'The map was wrong.',
    });
    const commits = (global.fetch as jest.Mock).mock.calls.filter(([url]) =>
      String(url).endsWith('/checkpoint'),
    );
    expect(JSON.parse(commits[0]?.[1].body)).toMatchObject({ turnId, text: 'The map was wrong.' });
    expect(mockConnect.mock.calls[0]?.[0].model).toBe('gemini-3.8-live');
    expect(mockConnect.mock.calls[0]?.[0].config.responseModalities).toEqual(['AUDIO']);
    expect(mockConnect.mock.calls[0]?.[0].config.tools).toBeUndefined();
    socket.close();
  });
  it('continues checkpointing after provider usage metadata follows a reply', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    serverEvent({ serverContent: { inputTranscription: { text: 'A memory', finished: true } } });
    serverEvent({ usageMetadata: { totalTokenCount: 12 } });
    serverEvent({
      serverContent: { outputTranscription: { text: 'Tell me more.', finished: true } },
    });
    await waitFor(() => events.some((event) => event.role === 'assistant'));
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(
      (global.fetch as jest.Mock).mock.calls.some(
        ([url, options]) =>
          String(url).endsWith('/lease') && JSON.parse(options.body).action === 'heartbeat',
      ),
    ).toBe(false);
    socket.close();
  });
  it('rotates capture before checkpoint completion while preserving saved turn order', async () => {
    const port = (gateway.http.address() as AddressInfo).port;
    const socket = new Ws(`ws://127.0.0.1:${port}/live`, {
      headers: { Origin: 'https://mythoria.test' },
    });
    const events: Array<Record<string, unknown>> = [];
    socket.on('message', (raw) => events.push(JSON.parse(raw.toString())));
    await once(socket as never, 'open');
    socket.send(
      JSON.stringify({
        type: 'authenticate',
        ticket: 'a-valid-single-use-ticket',
        projectId,
        sessionId,
      }),
    );
    await waitFor(() => events.some((event) => event.type === 'ready'));
    let release!: (value: Response) => void;
    const firstCheckpoint = new Promise<Response>((resolve) => {
      release = resolve;
    });
    global.fetch = jest
      .fn()
      .mockImplementationOnce(() => firstCheckpoint)
      .mockResolvedValue({ ok: true, json: async () => ({}) });
    socket.send(JSON.stringify({ type: 'audio', turnId, data: 'AAAA' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 0);
    serverEvent({ serverContent: { inputTranscription: { text: 'First', finished: true } } });
    await waitFor(() => events.some((event) => event.type === 'capture_boundary'));
    const boundary = events.find((event) => event.type === 'capture_boundary')!;
    expect(boundary.turnId).toBe(turnId);
    expect(boundary.nextTurnId).not.toBe(turnId);
    expect(events.some((event) => event.type === 'transcript')).toBe(false);
    socket.send(JSON.stringify({ type: 'audio', turnId: boundary.nextTurnId, data: 'BBBB' }));
    await waitFor(() => mockSendAudio.mock.calls.length > 1);
    serverEvent({ serverContent: { inputTranscription: { text: 'Second', finished: true } } });
    release({ ok: true, json: async () => ({}) } as Response);
    await waitFor(() => events.filter((event) => event.type === 'transcript').length === 2);
    expect(events.filter((event) => event.type === 'transcript')).toEqual([
      expect.objectContaining({ turnId, text: 'First' }),
      expect.objectContaining({ turnId: boundary.nextTurnId, text: 'Second' }),
    ]);
    socket.close();
  });
});
async function waitFor(condition: () => boolean, timeoutMs = 1000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Condition did not complete');
}
