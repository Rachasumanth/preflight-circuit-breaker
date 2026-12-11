/**
 * Autonomous watcher. On a schedule and with nobody clicking anything, it screens CoinGecko's trending and new Solana
 * pools, lets the agent pick a few, runs every pick through the Circuit Breaker, and settles the approved ones on devnet
 * with a small notional. Each run is stored and shown on the public "Autonomous runs" feed with evidence links.
 *
 * Safety limits, all enforced in code (not in a prompt):
 *  - one run at a time, one run per interval, exponential back-off after failures
 *  - per-run budget of CoinGecko, Jupiter and RPC calls (a counting wrapper throws when it is spent)
 *  - at most `maxSubmissions` checks, `maxTrades` approvals and `maxUsdPerTrade` dollars per run
 *  - a daily settlement cap of its own, a total devnet spend cap, and a signer balance floor
 *  - a hard wall-clock timeout per run
 */
import { randomUUID } from 'node:crypto';
import { config } from '../core/config.js';
import type { Candidate } from '../core/types.js';
import type { CircuitBreaker } from '../engine/service.js';
import type { AutoRunRow, AutoRunTrade, EvidenceStore } from '../evidence/store.js';
import { LiveSource } from '../providers/live.js';
import type { EvidenceSource } from '../providers/types.js';
import { runAgent, type AgentEvent, type PlanItem } from './agent.js';
import type { Llm } from './llm.js';
import type { Market } from './market.js';

export interface WatcherOptions {
  enabled: boolean;
  intervalMin: number;
  /** Hard cap on devnet lamports this watcher may spend in total (fees plus demo transfers). */
  totalLamportsCap: number;
  /** Do not run when the signer holds less than this. */
  minSignerLamports: number;
  maxSettlementsPerDay: number;
  maxTrades: number;
  maxSubmissions: number;
  maxUsdPerTrade: number;
  /** Order size the scripted fallback uses. */
  scriptedUsd: number;
  budget: { coingecko: number; jupiter: number; rpc: number };
  runTimeoutMs: number;
  maxBackoffDoublings: number;
  /** Skip a token vetoed within this many hours, unless its listed TVL or volume moved by more than `dataChangeRatio`. */
  vetoMemoryHours: number;
  /** Skip a token that already settled within this many hours (the feed should show new tokens). */
  settledMemoryHours: number;
  dataChangeRatio: number;
}

export const DEFAULT_WATCHER: WatcherOptions = {
  enabled: false,
  intervalMin: 30,
  totalLamportsCap: 500_000_000, // 0.5 SOL, half of the 1 SOL the brief allows
  minSignerLamports: 2_000_000_000, // never run below 2 SOL: the watcher cannot drain the signer
  maxSettlementsPerDay: 60,
  maxTrades: 2,
  maxSubmissions: 6,
  maxUsdPerTrade: 100,
  scriptedUsd: 20,
  budget: { coingecko: 160, jupiter: 160, rpc: 24 },
  runTimeoutMs: 4 * 60_000,
  maxBackoffDoublings: 3,
  vetoMemoryHours: 6,
  settledMemoryHours: 2,
  dataChangeRatio: 2,
};

export function watcherOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): WatcherOptions {
  const n = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    ...DEFAULT_WATCHER,
    // On by default only in production (the systemd unit sets NODE_ENV=production). Local runs and tests never spend devnet SOL.
    enabled: env.WATCHER_ENABLED !== undefined && env.WATCHER_ENABLED !== '' ? env.WATCHER_ENABLED === '1' : env.NODE_ENV === 'production',
    intervalMin: n(env.WATCHER_INTERVAL_MIN, DEFAULT_WATCHER.intervalMin),
    totalLamportsCap: n(env.WATCHER_TOTAL_LAMPORTS_CAP, DEFAULT_WATCHER.totalLamportsCap),
    maxSettlementsPerDay: n(env.WATCHER_MAX_SETTLEMENTS_PER_DAY, DEFAULT_WATCHER.maxSettlementsPerDay),
  };
}

/** Counts every provider call a run makes and throws once a budget is spent, so a run cannot burn API credits. */
export class BudgetedSource implements EvidenceSource {
  readonly mode = 'live' as const;
  readonly counts = { coingecko: 0, jupiter: 0, rpc: 0 };
  constructor(
    private inner: EvidenceSource,
    private limits: WatcherOptions['budget'],
  ) {}
  private spend(k: keyof WatcherOptions['budget']) {
    if (++this.counts[k] > this.limits[k]) throw new Error(`call budget exhausted for ${k} (${this.limits[k]} per run)`);
  }
  async cg(path: string, query?: Record<string, string>) {
    this.spend('coingecko');
    return this.inner.cg(path, query);
  }
  async quote(mint: string, usd: number) {
    this.spend('jupiter');
    return this.inner.quote(mint, usd);
  }
  async exitQuote(mint: string, raw: string, buyUsd: number) {
    this.spend('jupiter');
    return this.inner.exitQuote(mint, raw, buyUsd);
  }
  async mintAccount(mint: string) {
    this.spend('rpc');
    return this.inner.mintAccount(mint);
  }
  async accountOwners(addresses: string[]) {
    this.spend('rpc');
    return this.inner.accountOwners(addresses);
  }
}

const num = (x: unknown) => (x === undefined || x === null || x === '' || Number.isNaN(Number(x)) ? null : Number(x));
/** Wrapped SOL, USDC and USDT: quote assets, not tokens to trade. Every entry must be a valid 44-character address (tests check it). */
export const SKIP_MINTS = new Set(['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);

export interface MemoryEntry {
  kind: 'vetoed' | 'settled';
  at_ms: number;
  tvl: number | null;
  volume: number | null;
}
/** What the watcher remembers from earlier runs, built from the stored run log (no extra provider calls). */
export function buildMemory(runs: AutoRunRow[], nowMs: number, o: Pick<WatcherOptions, 'vetoMemoryHours' | 'settledMemoryHours'>): Map<string, MemoryEntry> {
  const m = new Map<string, MemoryEntry>();
  for (const r of [...runs].sort((a, b) => a.started_at.localeCompare(b.started_at))) {
    const at = Date.parse(r.started_at);
    for (const t of r.trades) {
      const ageH = (nowMs - at) / 3600_000;
      if (t.tx_signature && ageH <= o.settledMemoryHours) m.set(t.mint, { kind: 'settled', at_ms: at, tvl: t.listing_tvl_usd ?? null, volume: t.listing_volume_24h_usd ?? null });
      else if (t.verdict === 'VETO_TOXIC' && ageH <= o.vetoMemoryHours) m.set(t.mint, { kind: 'vetoed', at_ms: at, tvl: t.listing_tvl_usd ?? null, volume: t.listing_volume_24h_usd ?? null });
    }
  }
  return m;
}
const moved = (now: number | null, then: number | null, ratio: number) => now !== null && then !== null && now > 0 && then > 0 && (now / then > ratio || now / then < 1 / ratio);
/** Why to skip this candidate, or null to keep it. A veto is forgotten early only if the listed TVL or volume moved a lot. */
export function skipReason(mem: Map<string, MemoryEntry> | undefined, c: { mint: string; symbol: string; tvl_usd: number | null; volume_24h_usd: number | null }, nowMs: number, ratio: number): string | null {
  const e = mem?.get(c.mint);
  if (!e) return null;
  const mins = Math.round((nowMs - e.at_ms) / 60_000);
  const ago = mins < 90 ? `${mins} min ago` : `${(mins / 60).toFixed(1)} h ago`;
  if (e.kind === 'settled') return `${c.symbol} (settled ${ago})`;
  if (moved(c.tvl_usd, e.tvl, ratio) || moved(c.volume_24h_usd, e.volume, ratio)) return null; // its listed data changed a lot: look again
  return `${c.symbol} (vetoed ${ago}, listing unchanged)`;
}

/** Candidates for one run: a few trending pools and a few brand-new pools, read through the budgeted source. */
export class WatcherMarket implements Market {
  readonly mode = 'live' as const;
  /** Only mints that were shown to the agent can be checked: an LLM mistyping a 44-character address must not reach the providers. */
  private listed = new Set<string>();
  /** The list is fetched once per run: the fallback plan and the agent's list_candidates tool share it. */
  private cached: Candidate[] | null = null;
  /** Tokens left out because of the watcher's memory, with the reason, so the run can say so. */
  readonly skipped: string[] = [];
  private byMint = new Map<string, Candidate>();
  constructor(
    private src: BudgetedSource,
    private memory?: { map: Map<string, MemoryEntry>; nowMs: number; ratio: number },
  ) {}
  candidate(mint: string) {
    return this.byMint.get(mint);
  }
  async listCandidates(): Promise<Candidate[]> {
    if (this.cached) return this.cached;
    const out: Candidate[] = [];
    const add = (body: any, note: string, take: number) => {
      const toks = new Map<string, any>(((body.included ?? []) as any[]).map((t) => [t.id, t.attributes]));
      let n = 0;
      for (const p of (body.data ?? []) as any[]) {
        const id = p.relationships?.base_token?.data?.id as string | undefined;
        if (!id) continue;
        const mint = id.replace(/^solana_/, '');
        const t = toks.get(id);
        if (!t || SKIP_MINTS.has(mint) || out.some((c) => c.mint === mint)) continue;
        const cand: Candidate = { mint, symbol: t.symbol, name: t.name, tvl_usd: num(p.attributes.reserve_in_usd), price_usd: num(p.attributes.base_token_price_usd), volume_24h_usd: num(p.attributes.volume_usd?.h24), note };
        const why = this.memory ? skipReason(this.memory.map, cand, this.memory.nowMs, this.memory.ratio) : null;
        if (why) {
          this.skipped.push(why); // does not count toward `take`: fresh tokens fill the slots
          continue;
        }
        out.push(cand);
        if (++n >= take) break;
      }
    };
    add((await this.src.cg('/onchain/networks/solana/trending_pools', { include: 'base_token', page: '1' })).body, 'trending on CoinGecko', 6);
    try {
      add((await this.src.cg('/onchain/networks/solana/new_pools', { include: 'base_token', page: '1' })).body, 'brand-new pool', 4);
    } catch (e) {
      if (out.length === 0) throw e; // trending alone is enough to run
    }
    for (const c of out) {
      this.listed.add(c.mint);
      this.byMint.set(c.mint, c);
    }
    this.cached = out;
    return out;
  }
  async search() {
    return [] as Candidate[];
  }
  sourceFor(mint: string) {
    return this.listed.has(mint) ? this.src : null;
  }
  allowedSizes() {
    return null;
  }
}

const BRIEF = (o: WatcherOptions) =>
  `You are an unattended trading agent running on a schedule with a small devnet test budget. Call list_candidates once. Pick up to ${o.maxTrades} tokens that look liquid and actively traded, mixing trending and new if both look reasonable, and submit buy orders of $10 to $${o.maxUsdPerTrade > 20 ? 20 : o.maxUsdPerTrade} for each. You may check at most ${o.maxSubmissions} tokens in total. Never retry a vetoed token. Finish with one plain sentence on what you did, stating settlement only as the tool results report it. A settlement here is a devnet demo transfer and nothing is bought, so never write "bought" or "purchased".`;

export interface WatcherDeps {
  store: EvidenceStore;
  breaker: CircuitBreaker;
  /** Primary LLM for the run, or null to use the labelled scripted planner. */
  llm: Llm | null;
  signerLamports: () => Promise<number | null>;
  makeSource?: () => EvidenceSource;
  log?: { info: (m: string) => void; warn: (m: string) => void };
  now?: () => number;
}

const scrub = (s: string) => s.replace(/https?:\/\/\S+/g, '[url]').replace(/(api[-_]?key|token)=\S+/gi, '$1=[redacted]').slice(0, 200);

export class Watcher {
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(
    private d: WatcherDeps,
    readonly o: WatcherOptions,
  ) {
    this.now = d.now ?? Date.now;
  }
  private now: () => number;

  start(tickMs = 60_000) {
    if (!this.o.enabled) return;
    // A run row left as 'running' means the process was stopped mid-run (restart or redeploy).
    for (const r of this.d.store.listAutoRuns(50)) {
      if (r.status === 'running') this.d.store.putAutoRun({ ...r, status: 'failed', finished_at: new Date(this.now()).toISOString(), error: 'interrupted by a restart' });
    }
    this.timer = setInterval(() => void this.tick(), tickMs);
    this.timer.unref();
    void this.tick();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Milliseconds between runs given recent failures: interval, doubled per consecutive failure up to a cap. */
  intervalMs(consecutiveFailures: number) {
    return this.o.intervalMin * 60_000 * 2 ** Math.min(consecutiveFailures, this.o.maxBackoffDoublings);
  }

  status() {
    const since = new Date(this.now() - 24 * 3600_000).toISOString();
    const st = this.d.store.autoStats(since);
    const last = this.d.store.lastAutoRunStart();
    const next = last ? new Date(Date.parse(last) + this.intervalMs(st.consecutiveFailures)).toISOString() : null;
    return {
      enabled: this.o.enabled,
      interval_min: this.o.intervalMin,
      last_run_at: last,
      next_run_at: this.o.enabled ? next : null,
      running: this.running,
      runs_24h: st.runs,
      settled_24h: st.settled,
      consecutive_failures: st.consecutiveFailures,
      spent_lamports: this.d.store.totalAutoLamports(),
      spend_cap_lamports: this.o.totalLamportsCap,
      max_usd_per_trade: this.o.maxUsdPerTrade,
    };
  }

  /** Decide whether to run now. Returns why not, or null. Exported through tick() for tests. */
  async whyNot(): Promise<string | null> {
    if (!this.o.enabled) return 'disabled';
    if (this.running) return 'a run is already in progress';
    const since = new Date(this.now() - 24 * 3600_000).toISOString();
    const st = this.d.store.autoStats(since);
    const last = this.d.store.lastAutoRunStart();
    if (last && this.now() - Date.parse(last) < this.intervalMs(st.consecutiveFailures)) return 'not due yet';
    if (this.d.store.totalAutoLamports() >= this.o.totalLamportsCap) return 'total devnet spend cap reached';
    return null;
  }

  async tick(): Promise<string> {
    const why = await this.whyNot();
    if (why) return why;
    await this.runOnce();
    return 'ran';
  }

  async runOnce(): Promise<AutoRunRow> {
    this.running = true;
    const id = randomUUID();
    const started = new Date(this.now()).toISOString();
    const row: AutoRunRow = { id, started_at: started, finished_at: null, planner: 'llm', model: null, status: 'running', error: null, calls: null, trades: [], notes: [], lamports_spent: 0 };
    this.d.store.putAutoRun(row);
    const finish = (patch: Partial<AutoRunRow>) => {
      Object.assign(row, patch, { finished_at: new Date(this.now()).toISOString() });
      this.d.store.putAutoRun(row);
      return row;
    };
    try {
      const bal = await this.d.signerLamports();
      if (bal === null || bal < this.o.minSignerLamports) return finish({ status: 'skipped', notes: [`signer balance too low to run unattended (${bal === null ? 'unknown' : (bal / 1e9).toFixed(3) + ' SOL'}; floor ${(this.o.minSignerLamports / 1e9).toFixed(1)} SOL)`] });
      const since = new Date(this.now() - 24 * 3600_000).toISOString();
      const settledToday = this.d.store.autoStats(since).settled;
      const allowSettlement = settledToday < this.o.maxSettlementsPerDay;
      const src = new BudgetedSource((this.d.makeSource ?? (() => new LiveSource()))(), this.o.budget);
      const memory = buildMemory(this.d.store.listAutoRuns(100), this.now(), this.o);
      const market = new WatcherMarket(src, { map: memory, nowMs: this.now(), ratio: this.o.dataChangeRatio });
      const events: AgentEvent[] = [];
      const trades = new Map<string, AutoRunTrade>();
      const emit = (e: AgentEvent) => {
        events.push(e);
        if (e.type === 'start') {
          row.planner = e.planner;
          row.model = e.model ?? null;
        } else if (e.type === 'note' && e.text) row.notes.push(e.text.slice(0, 300));
        else if (e.type === 'verdict' || e.type === 'settlement') {
          if (e.type === 'settlement') return;
          const o = e.outcome;
          trades.set(o.evidence_hash, { symbol: e.intent.symbol, mint: e.intent.mint, usd_size: e.intent.usd_size, verdict: o.verdict_kind, reasons: o.reasons, caveats: o.caveats ?? [], safe_max_usd_size: o.safe_max_usd_size, evidence_hash: o.evidence_hash, tx_signature: o.settlement?.signature ?? null, explorer_url: o.settlement?.explorer_url ?? null, settlement_note: o.settlement_note ?? null, listing_tvl_usd: market.candidate(e.intent.mint)?.tvl_usd ?? null, listing_volume_24h_usd: market.candidate(e.intent.mint)?.volume_24h_usd ?? null });
          row.trades = [...trades.values()]; // kept current so a timeout still reports what was decided
        }
      };
      let plan: PlanItem[] | null = null;
      try {
        const cands = await market.listCandidates();
        plan = cands.slice(0, this.o.maxTrades + 1).map((c) => ({ mint: c.mint, usd: this.o.scriptedUsd }));
        if (market.skipped.length) row.notes.push(`left out ${market.skipped.length} recently checked: ${market.skipped.slice(0, 6).join(', ')}`);
        if (!allowSettlement) row.notes.push(`daily settlement cap of ${this.o.maxSettlementsPerDay} reached: checks only, no settlement`);
      } catch (e) {
        return finish({ status: 'failed', error: scrub((e as Error).message), calls: { ...src.counts } });
      }
      const work = runAgent(
        { breaker: this.d.breaker, market, runId: id, emit, allowSettlement, maxTrades: this.o.maxTrades, maxUsdPerTrade: this.o.maxUsdPerTrade, maxSubmissions: this.o.maxSubmissions, maxSteps: 8 },
        this.d.llm,
        BRIEF(this.o),
        plan,
      );
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, rej) => (timer = setTimeout(() => rej(new Error('run timed out')), this.o.runTimeoutMs)));
      try {
        await Promise.race([work, timeout]);
      } finally {
        clearTimeout(timer);
      }
      row.trades = [...trades.values()];
      const settled = row.trades.filter((t) => t.tx_signature).length;
      const lamports = row.trades.reduce((s, t) => (t.tx_signature ? s + 5000 + Math.round(t.usd_size * config.lamportsPerUsd) : s), 0);
      return finish({ status: 'ok', calls: { ...src.counts }, lamports_spent: lamports, notes: [...row.notes.slice(-6), `${row.trades.length} checked, ${settled} approved and settled as devnet demo transfers (nothing bought)`] });
    } catch (e) {
      row.trades = row.trades ?? [];
      return finish({ status: 'failed', error: scrub((e as Error).message) });
    } finally {
      this.running = false;
    }
  }
}
