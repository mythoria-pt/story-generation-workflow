import { describe, expect, it, jest } from '@jest/globals';

jest.mock('@/config/environment.js', () => ({
  getEnvironment: () => ({ APP_BASE_URL: 'https://example.test' }),
}));
jest.mock('@/db/connection.js', () => ({ getDatabase: jest.fn() }));
jest.mock('../services/story.js', () => ({ StoryService: jest.fn() }));
jest.mock('../services/notification-client.js', () => ({ sendStoryFeedbackEmail: jest.fn() }));

import { getDatabase } from '@/db/connection.js';
import { StoryService } from '../services/story.js';
import { sendStoryFeedbackEmail } from '../services/notification-client.js';
import { submitStoryFeedback } from '../services/story-feedback.js';

describe('story feedback names', () => {
  it.each([null, '', '   '])(
    'omits absent names and retains the CC recipient for %p',
    async (name) => {
      (StoryService as jest.Mock).mockImplementation(() => ({
        getStory: async () => ({
          storyId: 's1',
          isPublic: true,
          authorId: 'a1',
          authorEmail: 'author@example.test',
          author: name,
          storyLanguage: 'en-US',
          title: 'Story',
        }),
      }));
      (getDatabase as jest.Mock).mockReturnValue({
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [{ email: 'sender@example.test', name, locale: 'en-US' }],
            }),
          }),
        }),
      });
      (sendStoryFeedbackEmail as jest.Mock<any>).mockResolvedValue(true);
      await submitStoryFeedback({
        storyId: 's1',
        senderAuthorId: 'a2',
        subject: 'Hello',
        message: 'Message',
      });
      expect(sendStoryFeedbackEmail).toHaveBeenLastCalledWith(
        expect.objectContaining({
          recipients: [{ email: 'author@example.test', language: 'en-US' }],
          cc: [{ email: 'sender@example.test', language: 'en-US' }],
          variables: expect.objectContaining({ authorName: undefined, senderName: undefined }),
        }),
      );
    },
  );
});
