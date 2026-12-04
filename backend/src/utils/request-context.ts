import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestPerfContext {
  requestId: string;
  startedAt: number;
  dbDurationMs: number;
  dbQueryCount: number;
}

export const requestContextStorage = new AsyncLocalStorage<RequestPerfContext>();

export function getRequestPerfContext(): RequestPerfContext | undefined {
  return requestContextStorage.getStore();
}

export function recordDbTiming(durationMs: number): void {
  const ctx = requestContextStorage.getStore();
  if (!ctx) return;
  ctx.dbDurationMs += durationMs;
  ctx.dbQueryCount += 1;
}
