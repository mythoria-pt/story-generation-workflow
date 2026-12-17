import { GoogleGenAI } from '@google/genai';
import { connectLive } from './live-connection.js';

const mockConnect = jest.fn();
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ live: { connect: mockConnect } })),
}));

function options() {
  return {
    project: 'example',
    config: {},
    cancelled: jest.fn(() => false),
    onFallback: jest.fn(),
    callbacks: jest.fn(() => ({ onmessage: jest.fn(), onclose: jest.fn(), onerror: jest.fn() })),
  };
}
beforeEach(() => {
  jest.clearAllMocks();
  mockConnect.mockReset();
  jest.replaceProperty(process, 'env', { GOOGLE_GENAI_API_KEY: 'fixture' });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('uses the global Live API and never replays an established session', async () => {
  const opts = options();
  mockConnect.mockResolvedValueOnce({ close: jest.fn() });
  await connectLive(opts);
  expect(GoogleGenAI).toHaveBeenCalledWith({
    vertexai: false,
    apiVersion: 'v1beta',
    apiKey: 'fixture',
  });
  expect(mockConnect.mock.calls[0][0].model).toBe('gemini-live-1');
  mockConnect.mock.calls[0][0].callbacks.onclose({});
  expect(opts.callbacks.mock.results[0]!.value.onclose).toHaveBeenCalled();
  expect(mockConnect).toHaveBeenCalledTimes(1);
});
it('isolates failed sockets and selects Vertex EU exactly once', async () => {
  const opts = options();
  mockConnect
    .mockImplementationOnce(async ({ callbacks }) => {
      callbacks.onerror({});
      throw new Error('failed');
    })
    .mockResolvedValueOnce({});
  await connectLive(opts);
  expect(GoogleGenAI).toHaveBeenLastCalledWith({
    vertexai: true,
    apiVersion: 'v1beta1',
    project: 'example',
    location: 'eu',
  });
  expect(opts.callbacks).toHaveBeenLastCalledWith('gemini-3.8-live');
  expect(mockConnect.mock.calls.map(([request]) => request.model)).toEqual([
    'gemini-live-1',
    'gemini-3.8-live',
  ]);
  const stale = mockConnect.mock.calls[0][0].callbacks;
  stale.onclose({});
  stale.onmessage({});
  expect(opts.callbacks.mock.results[0]!.value.onmessage).not.toHaveBeenCalled();
  expect(opts.callbacks.mock.results[0]!.value.onclose).not.toHaveBeenCalled();
  expect(opts.onFallback).toHaveBeenCalledTimes(1);
});

it('uses only Vertex EU when Gemini 3.8 is selected', async () => {
  process.env.BIOGRAPHER_LIVE_MODEL = 'gemini-3.8-live';
  const opts = options();
  mockConnect.mockResolvedValueOnce({ close: jest.fn() });
  await connectLive(opts);
  expect(mockConnect.mock.calls.map(([request]) => request.model)).toEqual(['gemini-3.8-live']);
  expect(opts.onFallback).not.toHaveBeenCalled();
});
it('closes a late primary after setup timeout', async () => {
  jest.useFakeTimers();
  const close = jest.fn();
  mockConnect
    .mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve({ close }), 11000)),
    )
    .mockResolvedValueOnce({});
  const session = connectLive(options());
  await jest.advanceTimersByTimeAsync(10000);
  await session;
  await jest.advanceTimersByTimeAsync(1000);
  expect(close).toHaveBeenCalledTimes(1);
  expect(mockConnect).toHaveBeenCalledTimes(2);
});
it('does not retry after cancellation', async () => {
  const opts = options();
  opts.cancelled.mockReturnValue(true);
  mockConnect.mockRejectedValueOnce(new Error('failed'));
  await expect(connectLive(opts)).rejects.toThrow('LIVE_CANCELLED');
  expect(mockConnect).toHaveBeenCalledTimes(1);
});
it('stops after the single EU fallback', async () => {
  mockConnect.mockRejectedValue(new Error('offline'));
  await expect(connectLive(options())).rejects.toThrow('offline');
  expect(mockConnect).toHaveBeenCalledTimes(2);
});
