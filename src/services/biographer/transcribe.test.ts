import type { LiveServerMessage } from '@google/genai';
const mockConnect = jest.fn();
const mockReceipt = jest.fn().mockResolvedValue(undefined);
jest.mock('./record-live-usage.js', () => ({
  recordLiveUsage: (event: unknown) => mockReceipt(event),
}));
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ live: { connect: mockConnect } })),
  Modality: { AUDIO: 'AUDIO' },
}));
import { transcribeRecording, transcriptionRequest } from './transcribe.js';
describe('archived audio transcription', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-3.8-live';
    process.env.GOOGLE_CLOUD_PROJECT_ID = 'test-project';
  });
  it('keeps interim clauses until the submitted recording finishes', async () => {
    let receive: (message: LiveServerMessage) => void = () => undefined;
    const close = jest.fn();
    const send = jest.fn((message) => {
      if (message.audio)
        receive({
          serverContent: { inputTranscription: { text: 'The map was wrong. ', finished: true } },
        } as LiveServerMessage);
      if (message.activityEnd)
        receive({
          serverContent: {
            inputTranscription: { text: 'We found a café.', finished: true },
            turnComplete: true,
          },
        } as LiveServerMessage);
    });
    mockConnect.mockImplementation(async ({ callbacks }) => {
      receive = callbacks.onmessage;
      return { sendRealtimeInput: send, close };
    });
    await expect(
      transcribeRecording({
        locale: 'en-US',
        audioPcmBase64: Buffer.alloc(3200).toString('base64'),
      }),
    ).resolves.toEqual({ text: 'The map was wrong. We found a café.' });
    expect(send.mock.calls[0]?.[0]).toEqual({ activityStart: {} });
    expect(close).toHaveBeenCalled();
    expect(mockConnect.mock.calls[0]?.[0].model).toBe('gemini-3.8-live');
    expect(mockConnect.mock.calls[0]?.[0].config.responseModalities).toEqual(['AUDIO']);
  });
  it('uses the selected 4 Live model and reports only usage for attributed dictation', async () => {
    const replacement = jest.replaceProperty(process, 'env', {
      ...process.env,
      BIOGRAPHER_LIVE_MODEL: 'gemini-4-live',
      GOOGLE_GENAI_API_KEY: 'test-key',
    });
    const id = '22222222-2222-4222-8222-222222222222';
    try {
      mockConnect.mockImplementation(async ({ callbacks }) => ({
        close: jest.fn(),
        sendRealtimeInput: (part: { activityEnd?: object }) => {
          if (part.activityEnd)
            callbacks.onmessage({
              serverContent: { inputTranscription: { text: 'private words' }, turnComplete: true },
              usageMetadata: { promptTokenCount: 99, responseTokenCount: 8 },
            });
        },
      }));
      await expect(
        transcribeRecording({
          locale: 'pt-PT',
          audioPcmBase64: 'AAA=',
          attribution: { authorId: id, projectId: id },
        }),
      ).resolves.toEqual({ text: 'private words' });
      expect(mockConnect.mock.calls[0][0].model).toBe('gemini-4-live');
      expect(mockReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'dictation',
          model: 'gemini-4-live',
          estimated: true,
          inputTokens: 99,
          outputTokens: 8,
        }),
      );
      expect(JSON.stringify(mockReceipt.mock.calls)).not.toContain('private words');
    } finally {
      replacement.restore();
    }
  });
  it('meters only Vertex EU when the global setup closes before dictation', async () => {
    process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-4-live';
    process.env.GOOGLE_GENAI_API_KEY = 'test-key';
    const id = '22222222-2222-4222-8222-222222222222';
    const send = jest.fn();
    mockConnect
      .mockImplementationOnce(async ({ callbacks }) => {
        callbacks.onclose({});
        return { close: jest.fn(), sendRealtimeInput: send };
      })
      .mockImplementationOnce(async ({ callbacks }) => ({
        close: jest.fn(),
        sendRealtimeInput: (part: { activityEnd?: object }) => {
          if (part.activityEnd)
            callbacks.onmessage({
              serverContent: { inputTranscription: { text: 'Hello' }, turnComplete: true },
              usageMetadata: { promptTokenCount: 11, responseTokenCount: 2 },
            });
        },
      }));
    await expect(
      transcribeRecording({
        locale: 'en-US',
        audioPcmBase64: 'AAA=',
        attribution: { authorId: id, projectId: id },
      }),
    ).resolves.toEqual({ text: 'Hello' });
    expect(send).not.toHaveBeenCalled();
    expect(mockReceipt).toHaveBeenCalledTimes(1);
    expect(mockReceipt).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-3.8-live' }));
  });

  it('does not turn a closed incomplete recording into a completed answer', async () => {
    mockConnect.mockImplementation(async ({ callbacks }) => {
      callbacks.onclose();
      return { close: jest.fn(), sendRealtimeInput: jest.fn() };
    });
    await expect(transcribeRecording({ locale: 'pt-PT', audioPcmBase64: 'AAA=' })).rejects.toThrow(
      'TRANSCRIPTION_INCOMPLETE',
    );
  });
  it('rejects malformed and oversized source data', async () => {
    expect(
      transcriptionRequest.safeParse({ locale: 'en-US', audioPcmBase64: 'not base64' }).success,
    ).toBe(false);
    await expect(transcribeRecording({ locale: 'en-US', audioPcmBase64: 'AA==' })).rejects.toThrow(
      'INVALID_PCM_RECORDING',
    );
  });
});
