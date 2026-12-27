// Counts per key in a fixed time window, in memory. Enough for one process; several would need a shared store.
export class RateLimiter {
  private windows = new Map<string, { count: number; endsAt: number }>();
  constructor(private now: () => number = Date.now) {}

  /** Returns 0 if allowed, otherwise how many seconds to wait. */
  hit(key: string, max: number, windowMs: number): number {
    const t = this.now();
    if (this.windows.size > 10_000) for (const [k, w] of this.windows) if (w.endsAt <= t) this.windows.delete(k);
    let w = this.windows.get(key);
    if (!w || w.endsAt <= t) this.windows.set(key, (w = { count: 0, endsAt: t + windowMs }));
    return ++w.count > max ? Math.ceil((w.endsAt - t) / 1000) : 0;
  }
}
