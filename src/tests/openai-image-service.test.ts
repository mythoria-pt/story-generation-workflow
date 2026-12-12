import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockResponsesCreate = jest.fn();

jest.mock('openai', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    responses: {
      create: mockResponsesCreate,
    },
  })),
}));

import { OpenAIImageService } from '@/ai/providers/openai/image.js';

const successfulImageResponse = () => ({
  id: 'resp_test',
  output: [
    {
      type: 'image_generation_call',
      status: 'completed',
      result: {
        b64_json: Buffer.from('image-bytes').toString('base64'),
      },
    },
  ],
  usage: {
    input_tokens: 10,
    output_tokens: 20,
    total_tokens: 30,
  },
});

describe('OpenAIImageService', () => {
  beforeEach(() => {
    mockResponsesCreate.mockReset();
    mockResponsesCreate.mockResolvedValue(successfulImageResponse());
  });

  it('never carries an earlier cover into a chapter, even on a reused provider', async () => {
    const service = new OpenAIImageService({
      apiKey: 'test-key',
      model: 'gpt-5.5',
      imageModel: 'gpt-image-2.5-flare',
    });
    await service.generate('Yellow Lantern', {
      imageType: 'front_cover',
      bookTitle: 'Yellow Lantern',
    });
    await service.generate('A quiet forest', { imageType: 'chapter', privateContent: true });
    expect(mockResponsesCreate).toHaveBeenCalledTimes(2);
    for (const [request] of mockResponsesCreate.mock.calls) {
      expect(request).not.toHaveProperty('previous_response_id');
      expect(request).toHaveProperty('store', false);
    }
    expect(JSON.stringify(mockResponsesCreate.mock.calls[1])).not.toContain('Yellow Lantern');
  });

  it('omits unsupported input_fidelity for gpt-image-2.5-flare image generation tool requests', async () => {
    const service = new OpenAIImageService({
      apiKey: 'test-key',
      model: 'gpt-5.5',
      imageModel: 'gpt-image-2.5-flare',
    });

    await service.generate('Generate a chapter illustration.', {
      systemPrompt: 'Generate story art.',
      width: 1024,
      height: 1536,
    });

    const request = mockResponsesCreate.mock.calls[0]?.[0] as any;
    expect(request.tools[0]).toMatchObject({
      type: 'image_generation',
      model: 'gpt-image-2.5-flare',
    });
    expect(request.tools[0]).not.toHaveProperty('input_fidelity');
  });

  it('does not send top_p for image generation responses requests', async () => {
    const service = new OpenAIImageService({
      apiKey: 'test-key',
      model: 'gpt-5.5',
      imageModel: 'gpt-image-2.5-flare',
    });

    await service.generate('Generate a chapter illustration.', {
      systemPrompt: 'Generate story art.',
      width: 1024,
      height: 1536,
    });

    const request = mockResponsesCreate.mock.calls[0]?.[0] as any;
    expect(request).not.toHaveProperty('top_p');
  });

  it('does not send top_p for image edit responses requests', async () => {
    const service = new OpenAIImageService({
      apiKey: 'test-key',
      model: 'gpt-5.5',
      imageModel: 'gpt-image-2.5-flare',
    });

    await service.edit('Make the moon brighter.', Buffer.from('original-image'), {
      width: 1024,
      height: 1536,
    });

    const request = mockResponsesCreate.mock.calls[0]?.[0] as any;
    expect(request).not.toHaveProperty('top_p');
    expect(request.tools[0]).toMatchObject({
      type: 'image_generation',
      model: 'gpt-image-2.5-flare',
    });
  });

  it('omits input_fidelity for all image generation tool requests', async () => {
    const service = new OpenAIImageService({
      apiKey: 'test-key',
      model: 'gpt-5.5',
      imageModel: 'gpt-image-1.5',
    });

    await service.generate('Generate a chapter illustration.', {
      systemPrompt: 'Generate story art.',
      width: 1024,
      height: 1536,
    });

    const request = mockResponsesCreate.mock.calls[0]?.[0] as any;
    expect(request.tools[0]).toMatchObject({
      type: 'image_generation',
      model: 'gpt-image-1.5',
    });
    expect(request.tools[0]).not.toHaveProperty('input_fidelity');
  });
});
