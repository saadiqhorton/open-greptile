/**
 * API-73: the rate-limit headers for v1 responses. Counting is a fixed window per API key, held in
 * this process's memory and reset when the process restarts. Each window is one second long and
 * aligned to the Unix epoch, so the window that contains a request starts at `floor(now / 1000)` seconds.
 *
 * The allowance is the documented "All API v1 endpoints" figure of 150 requests per second. Requests
 * over it are still answered: refusing them with 429 is API-51, which is not built yet, so the
 * remaining count reads 0 and the request goes through.
 */
export const rateLimitWindowMs = 1_000;
export const rateLimitAllowance = 150;

export type RateLimitHeaders = {
  'x-ratelimit-limit': string;
  'x-ratelimit-remaining': string;
  /** Unix timestamp in seconds when the current window ends. */
  'x-ratelimit-reset': string;
};

type Window = { start: number; count: number };

const windows = new Map<string, Window>();

/** Drops windows that ended before `now`, so a long-running process does not keep one entry per key forever. */
function pruneEnded(now: number) {
  for (const [keyId, window] of windows) {
    if (window.start + rateLimitWindowMs <= now) windows.delete(keyId);
  }
}

/** Counts one request for `keyId` in its current window and returns the headers that count implies. */
export function consumeRateLimit(keyId: string, now: number = Date.now()): RateLimitHeaders {
  const start = Math.floor(now / rateLimitWindowMs) * rateLimitWindowMs;
  let window = windows.get(keyId);
  if (!window || window.start !== start) {
    if (windows.size > 1_000) pruneEnded(now);
    window = { start, count: 0 };
    windows.set(keyId, window);
  }
  window.count += 1;
  const remaining = Math.max(0, rateLimitAllowance - window.count);
  return {
    'x-ratelimit-limit': String(rateLimitAllowance),
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(Math.ceil((start + rateLimitWindowMs) / 1000)),
  };
}

/** Forgets every window. Tests use it so one test's requests do not count against the next. */
export function resetRateLimits() {
  windows.clear();
}
