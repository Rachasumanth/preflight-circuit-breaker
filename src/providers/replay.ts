import type { JupiterQuoteRecord, RecordedCall } from '../core/types.js';
import { NoRecordedData, type EvidenceSource } from './types.js';

/** On-disk format of a captured real incident (raw, unmodified provider payloads). */
export interface CapturedSnapshot {
  id: string;
  title: string;
  captured_at_utc: string;
  scenario: string;
  mint: string;
  symbol: string;
  rwa_id?: string;
  /** keyed by `${path}${sorted query}` */
  coingecko: Record<string, RecordedCall>;
  /** keyed by usd size as string */
  jupiter: Record<string, JupiterQuoteRecord>;
  /** address -> owner program (null for none) */
  rpc_owners: Record<string, string | null>;
  /** What the engine returned when the capture was taken, for regression comparison. */
  observed_verdict?: { kind: string; reasons: string[]; safe_max_usd_size: number | null };
  /** The order size that produced observed_verdict. */
  observed_usd?: number;
  /** Intent sizes the capture exercised; the replay agent is offered exactly these. */
  intent_sizes_usd: number[];
}

export const cgKey = (path: string, query?: Record<string, string>) => {
  const k = query ? Object.keys(query).sort() : [];
  return path + (k.length ? '?' + k.map((x) => `${x}=${query![x]}`).join('&') : '');
};

/** Serves ONLY recorded payloads. A request with no recording throws NoRecordedData (engine fails closed). */
export class ReplaySource implements EvidenceSource {
  readonly mode = 'replay' as const;
  constructor(private snap: CapturedSnapshot) {}
  get capturedAtUtc() {
    return this.snap.captured_at_utc;
  }
  async cg(path: string, query?: Record<string, string>): Promise<RecordedCall> {
    const hit = this.snap.coingecko[cgKey(path, query)];
    if (!hit) throw new NoRecordedData(cgKey(path, query));
    return structuredClone(hit);
  }
  async quote(mint: string, usd: number): Promise<JupiterQuoteRecord> {
    if (mint !== this.snap.mint) throw new NoRecordedData(`jupiter:${mint}`);
    const hit = this.snap.jupiter[String(usd)];
    if (!hit) throw new NoRecordedData(`jupiter:${mint}:${usd}`);
    return structuredClone(hit);
  }
  async accountOwners(addresses: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    for (const a of addresses) {
      if (!(a in this.snap.rpc_owners)) throw new NoRecordedData(`rpc:${a}`);
      out[a] = this.snap.rpc_owners[a];
    }
    return out;
  }
}

/** Wraps a source and records every raw call, used by the capture script. */
export class RecordingSource implements EvidenceSource {
  readonly mode = 'live' as const;
  coingecko: Record<string, RecordedCall> = {};
  jupiter: Record<string, JupiterQuoteRecord> = {};
  rpc_owners: Record<string, string | null> = {};
  constructor(private inner: EvidenceSource) {}
  async cg(path: string, query?: Record<string, string>) {
    const r = await this.inner.cg(path, query);
    this.coingecko[cgKey(path, query)] = r;
    return r;
  }
  async quote(mint: string, usd: number) {
    const r = await this.inner.quote(mint, usd);
    this.jupiter[String(usd)] = r;
    return r;
  }
  async accountOwners(addresses: string[]) {
    const r = await this.inner.accountOwners(addresses);
    Object.assign(this.rpc_owners, r);
    return r;
  }
}
