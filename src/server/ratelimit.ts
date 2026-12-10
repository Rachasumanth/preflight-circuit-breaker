/** Sliding-window per-key limiter. In-memory; fine for a single-process deployment. */
export class SlidingLimiter {
  private hits = new Map<string, number[]>();
  constructor(
    private limit: number,
    private windowMs: number,
  ) {}
  /** Returns 0 if allowed, otherwise ms until the caller may retry. */
  take(key: string, now = Date.now()): number {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return this.windowMs - (now - arr[0]);
    }
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 5000) this.gc(now);
    return 0;
  }
  private gc(now: number) {
    for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
  }
}

/** Counts events per UTC day (global quota, e.g. LLM runs per day). */
export class DailyQuota {
  private day = '';
  private n = 0;
  constructor(private max: number) {}
  take(now = new Date()): boolean {
    const d = now.toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.n = 0;
    }
    if (this.n >= this.max) return false;
    this.n++;
    return true;
  }
  get used() {
    return this.n;
  }
}
