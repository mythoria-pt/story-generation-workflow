import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import { z } from 'zod';

const action = new AsyncLocalStorage<string>();
export const usageCorrelationId = () => action.getStore();

// A request-local identifier survives background promises, unlike a global "current job" field.
// Only a UUID is copied. Pricing and customer identity are never derived from this value.
export const attachUsageContext: RequestHandler = (req, _res, next) => {
  const parsed = z
    .string()
    .uuid()
    .safeParse(req.body?.directJobId ?? req.body?.runId);
  if (parsed.success) action.run(parsed.data, () => next());
  else next();
};
