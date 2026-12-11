import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalize, memoFor } from '../../shared/canonical.js';
import { config } from '../core/config.js';
import type { EvidenceBundle } from '../core/types.js';

/** Strip undefined / non-JSON values so the hashed form equals what a browser re-parses. */
export function normalize<T>(x: T): T {
  return JSON.parse(JSON.stringify(x)) as T;
}

export function hashBundle(bundle: EvidenceBundle): { canonical: string; hash: string; memo: string } {
  const canonical = canonicalize(normalize(bundle));
  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { canonical, hash, memo: memoFor(hash) };
}

export interface EvidenceRow {
  hash: string;
  created_at: string;
  mode: string;
  verdict_kind: string;
  symbol: string;
  mint: string;
  usd_size: number;
  tx_signature: string | null;
  cluster: string | null;
  run_id: string | null;
  canonical: string;
}

export interface AutoRunTrade {
  symbol: string;
  mint: string;
  usd_size: number;
  verdict: string;
  reasons: string[];
  caveats: string[];
  safe_max_usd_size: number | null;
  evidence_hash: string;
  tx_signature: string | null;
  explorer_url: string | null;
  settlement_note: string | null;
  /** CoinGecko's advertised TVL and 24h volume for the token when it was checked: the cheap signal for "did its data change". */
  listing_tvl_usd?: number | null;
  listing_volume_24h_usd?: number | null;
}
export interface AutoRunRow {
  id: string;
  started_at: string;
  finished_at: string | null;
  /** 'llm' or 'scripted-fallback': stated on the public feed so a scripted run is never presented as LLM-driven. */
  planner: string;
  model: string | null;
  status: 'running' | 'ok' | 'failed' | 'skipped';
  error: string | null;
  calls: Record<string, number> | null;
  trades: AutoRunTrade[];
  notes: string[];
  lamports_spent: number;
}

export class EvidenceStore {
  private db: DatabaseSync;
  constructor(path = config.dbPath) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS evidence (
        hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        mode TEXT NOT NULL,
        verdict_kind TEXT NOT NULL,
        symbol TEXT NOT NULL,
        mint TEXT NOT NULL,
        usd_size REAL NOT NULL,
        tx_signature TEXT,
        cluster TEXT,
        run_id TEXT,
        canonical TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evidence_tx ON evidence(tx_signature);
      CREATE INDEX IF NOT EXISTS evidence_created ON evidence(created_at DESC);
      CREATE TABLE IF NOT EXISTS auto_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        planner TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL,
        error TEXT,
        calls_json TEXT,
        trades_json TEXT NOT NULL,
        notes_json TEXT NOT NULL,
        lamports_spent INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS auto_runs_started ON auto_runs(started_at DESC);
    `);
  }

  put(bundle: EvidenceBundle, runId: string | null = null): { hash: string; memo: string } {
    const { canonical, hash, memo } = hashBundle(bundle);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO evidence (hash, created_at, mode, verdict_kind, symbol, mint, usd_size, run_id, canonical)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(hash, bundle.timestamp_utc, bundle.verdict.data_source.mode, bundle.verdict.kind, bundle.agent_intent.claimed_symbol, bundle.agent_intent.mint, bundle.agent_intent.usd_size, runId, canonical);
    return { hash, memo };
  }

  linkTx(hash: string, signature: string, cluster: string) {
    this.db.prepare('UPDATE evidence SET tx_signature=?, cluster=? WHERE hash=?').run(signature, cluster, hash);
  }

  get(hash: string): EvidenceRow | null {
    return (this.db.prepare('SELECT * FROM evidence WHERE hash=?').get(hash) as unknown as EvidenceRow) ?? null;
  }

  byTx(sig: string): EvidenceRow | null {
    return (this.db.prepare('SELECT * FROM evidence WHERE tx_signature=?').get(sig) as unknown as EvidenceRow) ?? null;
  }

  recent(limit = 30, settledOnly = false): Omit<EvidenceRow, 'canonical'>[] {
    const where = settledOnly ? 'WHERE tx_signature IS NOT NULL' : '';
    return this.db
      .prepare(`SELECT hash, created_at, mode, verdict_kind, symbol, mint, usd_size, tx_signature, cluster, run_id FROM evidence ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as unknown as Omit<EvidenceRow, 'canonical'>[];
  }

  // ---- autonomous watcher run log
  putAutoRun(r: AutoRunRow) {
    this.db
      .prepare(`INSERT OR REPLACE INTO auto_runs (id, started_at, finished_at, planner, model, status, error, calls_json, trades_json, notes_json, lamports_spent) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(r.id, r.started_at, r.finished_at, r.planner, r.model, r.status, r.error, JSON.stringify(r.calls), JSON.stringify(r.trades), JSON.stringify(r.notes), r.lamports_spent);
  }
  listAutoRuns(limit = 20): AutoRunRow[] {
    const rows = this.db.prepare('SELECT * FROM auto_runs ORDER BY started_at DESC LIMIT ?').all(limit) as unknown as Array<Record<string, any>>;
    return rows.map((x) => ({ ...x, calls: JSON.parse(x.calls_json ?? 'null'), trades: JSON.parse(x.trades_json), notes: JSON.parse(x.notes_json) }) as AutoRunRow);
  }
  /** Start time of the newest run (any status), or null. */
  lastAutoRunStart(): string | null {
    return ((this.db.prepare('SELECT started_at s FROM auto_runs ORDER BY started_at DESC LIMIT 1').get() as { s: string } | undefined)?.s) ?? null;
  }
  autoStats(sinceIso: string): { runs: number; settled: number; lamports: number; consecutiveFailures: number } {
    const agg = this.db.prepare(`SELECT COUNT(*) runs, COALESCE(SUM(lamports_spent),0) lam FROM auto_runs WHERE started_at > ?`).get(sinceIso) as { runs: number; lam: number };
    const total = this.db.prepare(`SELECT COALESCE(SUM(lamports_spent),0) lam FROM auto_runs`).get() as { lam: number };
    const settled = (this.db.prepare(`SELECT COUNT(*) c FROM evidence e WHERE e.tx_signature IS NOT NULL AND e.run_id IN (SELECT id FROM auto_runs WHERE started_at > ?)`).get(sinceIso) as { c: number }).c;
    const recent = this.db.prepare(`SELECT status FROM auto_runs ORDER BY started_at DESC LIMIT 6`).all() as Array<{ status: string }>;
    let fails = 0;
    for (const r of recent) { if (r.status === 'failed') fails++; else break; }
    void total;
    return { runs: agg.runs, settled, lamports: agg.lam, consecutiveFailures: fails };
  }
  totalAutoLamports(): number {
    return (this.db.prepare('SELECT COALESCE(SUM(lamports_spent),0) lam FROM auto_runs').get() as { lam: number }).lam;
  }

  settledToday(): number {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    return (this.db.prepare('SELECT COUNT(*) c FROM evidence WHERE tx_signature IS NOT NULL AND created_at > ?').get(since) as { c: number }).c;
  }
}
