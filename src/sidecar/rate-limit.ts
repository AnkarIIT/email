/**
 * Tiny zero-dependency, in-process, fixed-window rate limiter.
 *
 * Free by design: no Redis, no extra npm package, no signup. Good enough to
 * stop a single-IP flood on one sidecar process; for multi-instance limits
 * put your own limiter (or a gateway) in front.
 */
export interface RateLimitOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Maximum requests per key (client IP) per window. */
  max: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Requests left in the current window (0 when blocked). */
  remaining: number;
  /** Seconds until the window resets (0 when allowed). */
  retryAfterSeconds: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private lastPrune = 0;

  constructor(private readonly options: RateLimitOptions) {
    if (!Number.isFinite(options.windowMs) || options.windowMs <= 0) {
      throw new Error(`[mailkey] RateLimiter windowMs must be a positive number, got ${options.windowMs}.`);
    }
    if (!Number.isInteger(options.max) || options.max < 1) {
      throw new Error(`[mailkey] RateLimiter max must be a positive integer, got ${options.max}.`);
    }
  }

  /** Count one request for `key` at `now` (injectable for tests). */
  check(key: string, now: number = Date.now()): RateLimitDecision {
    this.prune(now);
    let window = this.windows.get(key);
    if (!window || now >= window.resetAt) {
      window = { count: 0, resetAt: now + this.options.windowMs };
      this.windows.set(key, window);
    }
    if (window.count >= this.options.max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - now) / 1000)),
      };
    }
    window.count += 1;
    return { allowed: true, remaining: this.options.max - window.count, retryAfterSeconds: 0 };
  }

  /** Drop expired windows so memory stays bounded by active clients. */
  private prune(now: number): void {
    if (now - this.lastPrune < this.options.windowMs && this.windows.size < 10_000) return;
    this.lastPrune = now;
    for (const [key, window] of this.windows) {
      if (now >= window.resetAt) this.windows.delete(key);
    }
  }
}
