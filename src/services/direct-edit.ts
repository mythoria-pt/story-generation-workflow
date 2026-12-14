import { getEnvironment } from '@/config/environment.js';
import { logger } from '@/config/logger.js';

export async function notifyDirectEdit(event: {
  jobId: string;
  status: 'completed' | 'failed';
  result?: unknown;
}): Promise<void> {
  const { WEBAPP_WEBHOOK_URL: origin, WEBAPP_WEBHOOK_SECRET: secret } = getEnvironment();
  if (origin && secret) {
    for (const delay of [0, 500, 2000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const response = await fetch(new URL('/api/sgw-webhooks/direct-edit', origin), {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(10000),
          headers: { 'Content-Type': 'application/json', 'x-sgw-signature': secret },
          body: JSON.stringify(event),
        });
        if (response.ok) return;
        if ([400, 401, 403].includes(response.status)) break;
      } catch {
        // The WebApp also reconciles results received from its authenticated polling route.
      }
    }
  }
  logger.error('Direct edit callback requires reconciliation', {
    jobId: event.jobId,
    status: event.status,
  });
}
