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

  settledToday(): number {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    return (this.db.prepare('SELECT COUNT(*) c FROM evidence WHERE tx_signature IS NOT NULL AND created_at > ?').get(since) as { c: number }).c;
  }
}
