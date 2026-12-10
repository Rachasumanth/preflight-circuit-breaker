/** Tiny TTL cache with in-flight de-duplication and stale-if-error support. */
export class TtlCache<T> {
  private store = new Map<string, { at: number; value: T }>();
  private inflight = new Map<string, Promise<T>>();
  hits = 0;
  misses = 0;
  staleServed = 0;

  constructor(private maxStaleMs = 10 * 60_000) {}

  async get(key: string, ttlMs: number, load: () => Promise<T>, now = Date.now()): Promise<T> {
    const hit = this.store.get(key);
    if (hit && now - hit.at < ttlMs) {
      this.hits++;
      return hit.value;
    }
    const running = this.inflight.get(key);
    if (running) return running;
    this.misses++;
    const p = load()
      .then((v) => {
        this.store.set(key, { at: Date.now(), value: v });
        return v;
      })
      .catch((err) => {
        if (hit && now - hit.at < this.maxStaleMs) {
          this.staleServed++;
          return hit.value;
        }
        throw err;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  stats() {
    return { size: this.store.size, hits: this.hits, misses: this.misses, staleServed: this.staleServed };
  }
}

/** Minimum-interval limiter so we never exceed N requests per second. */
export class RateGate {
  private next = 0;
  constructor(private rps: number) {}
  async wait() {
    const gap = 1000 / this.rps;
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + gap;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
}
