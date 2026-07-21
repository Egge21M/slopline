export interface Clock { now(): Date }
export const systemClock: Clock = { now: () => new Date() };

export interface BackoffPolicy { delayMs(attempt: number): number }

export class ExponentialBackoff implements BackoffPolicy {
  constructor(private readonly baseMs: number, private readonly maxMs: number, private readonly jitter = Math.random) {}

  delayMs(attempt: number): number {
    const capped = Math.min(this.maxMs, this.baseMs * 2 ** Math.max(0, attempt - 1));
    return Math.round(capped * (0.75 + this.jitter() * 0.5));
  }
}
