import type { Candidate } from '../core/types.js';
import { DEFAULT_UNIVERSE } from '../core/universe.js';
import type { CapturedSnapshot } from '../providers/replay.js';
import { ReplaySource } from '../providers/replay.js';
import type { EvidenceSource } from '../providers/types.js';
import { LiveSource } from '../providers/live.js';

/** What the agent can see of the market. Live reads CoinGecko now; replay reads captured snapshots only. */
export interface Market {
  readonly mode: 'live' | 'replay';
  listCandidates(): Promise<Candidate[]>;
  search(query: string): Promise<Candidate[]>;
  sourceFor(mint: string): EvidenceSource | null;
  /** Order sizes the evidence supports (replay only). */
  allowedSizes(mint: string): number[] | null;
}

const num = (x: unknown) => (x === undefined || x === null || x === '' || Number.isNaN(Number(x)) ? null : Number(x));

export class LiveMarket implements Market {
  readonly mode = 'live' as const;
  private src = new LiveSource();

  async listCandidates(): Promise<Candidate[]> {
    const mints = DEFAULT_UNIVERSE.map((u) => u.mint).join(',');
    const out: Candidate[] = [];
    const multi = await this.src.cg(`/onchain/networks/solana/tokens/multi/${mints}`);
    for (const t of ((multi.body as any).data ?? []) as any[]) {
      const a = t.attributes;
      const u = DEFAULT_UNIVERSE.find((x) => x.mint === a.address);
      out.push({ mint: a.address, symbol: a.symbol, name: a.name, rwa_id: u?.rwa_id, tvl_usd: num(a.total_reserve_in_usd), price_usd: num(a.price_usd), volume_24h_usd: num(a.volume_usd?.h24), note: u?.rwa_id ? 'tokenized stock' : 'established' });
    }
    const trending = await this.src.cg('/onchain/networks/solana/trending_pools', { include: 'base_token', page: '1' });
    const toks = new Map<string, any>((((trending.body as any).included ?? []) as any[]).map((t) => [t.id, t.attributes]));
    for (const p of ((trending.body as any).data ?? []) as any[]) {
      const id = p.relationships.base_token.data.id as string;
      const t = toks.get(id);
      const mint = id.replace(/^solana_/, '');
      if (!t || out.some((c) => c.mint === mint)) continue;
      out.push({ mint, symbol: t.symbol, name: t.name, tvl_usd: num(p.attributes.reserve_in_usd), price_usd: num(p.attributes.base_token_price_usd), volume_24h_usd: num(p.attributes.volume_usd?.h24), note: 'trending on CoinGecko' });
    }
    return out.slice(0, 24);
  }

  async search(query: string): Promise<Candidate[]> {
    const r = await this.src.cg('/onchain/search/pools', { query, network: 'solana', include: 'base_token' });
    const toks = new Map<string, any>((((r.body as any).included ?? []) as any[]).map((t) => [t.id, t.attributes]));
    const out: Candidate[] = [];
    for (const p of ((r.body as any).data ?? []) as any[]) {
      const id = p.relationships.base_token.data.id as string;
      const t = toks.get(id);
      const mint = id.replace(/^solana_/, '');
      if (!t || out.some((c) => c.mint === mint)) continue;
      out.push({ mint, symbol: t.symbol, name: t.name, tvl_usd: num(p.attributes.reserve_in_usd), price_usd: num(p.attributes.base_token_price_usd), volume_24h_usd: num(p.attributes.volume_usd?.h24), note: 'search result (advertised pool TVL)' });
      if (out.length >= 8) break;
    }
    return out;
  }

  sourceFor() {
    return this.src;
  }
  allowedSizes() {
    return null;
  }
}

export class ReplayMarket implements Market {
  readonly mode = 'replay' as const;
  constructor(private snaps: CapturedSnapshot[]) {}

  private cand(s: CapturedSnapshot): Candidate {
    const pools = (Object.entries(s.coingecko).find(([k]) => k.endsWith('/pools'))?.[1].body as any)?.data as any[] | undefined;
    const tvl = pools?.reduce((a, p) => a + Number(p.attributes?.reserve_in_usd ?? 0), 0) ?? null;
    const price = num(pools?.[0]?.attributes?.base_token_price_usd);
    return { mint: s.mint, symbol: s.symbol, name: s.title, rwa_id: s.rwa_id, tvl_usd: tvl, price_usd: price, volume_24h_usd: null, note: `Captured Real Snapshot - ${s.captured_at_utc}. Quoted order sizes (USD): ${s.intent_sizes_usd.join(', ')}` };
  }
  async listCandidates() {
    return this.snaps.map((s) => this.cand(s));
  }
  async search(query: string) {
    return this.snaps.filter((s) => s.symbol.toLowerCase().includes(query.toLowerCase())).map((s) => this.cand(s));
  }
  sourceFor(mint: string) {
    const s = this.snaps.find((x) => x.mint === mint);
    return s ? new ReplaySource(s) : null;
  }
  allowedSizes(mint: string) {
    return this.snaps.find((x) => x.mint === mint)?.intent_sizes_usd ?? null;
  }
}
