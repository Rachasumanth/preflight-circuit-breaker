import { randomUUID } from 'node:crypto';
import { config } from '../core/config.js';
import type { TradeIntent, Verdict } from '../core/types.js';
import { EvidenceStore } from '../evidence/store.js';
import type { EvidenceSource } from '../providers/types.js';
import { Signer, SigningRefused, type Settlement } from '../signer/signer.js';
import { preflight } from './preflight.js';

/** What an agent is allowed to see about a decision. No keys, no raw payloads. */
export interface SubmitOutcome {
  verdict_kind: Verdict['kind'];
  reasons: Verdict['reasons'];
  summary: string;
  safe_max_usd_size: number | null;
  /** Informational flags on an otherwise passing verdict, e.g. UNVERIFIABLE_REFERENCE. */
  caveats: Verdict['caveats'];
  gates: Array<{ gate: string; status: string; evidence: 'strong' | 'weak'; reasons: string[]; caveats: string[]; explanation: string; metrics: Record<string, unknown> }>;
  evidence_hash: string;
  evidence_url: string;
  data_source: Verdict['data_source'];
  settlement?: Settlement;
  settlement_note?: string;
}

export interface SubmitOptions {
  source: EvidenceSource;
  runId?: string | null;
  /** If false the verdict is produced and stored but nothing is signed. */
  allowSettlement?: boolean;
}

/**
 * The circuit breaker. Agents call submit(); they get a verdict (and, only if approved, a settlement
 * receipt). The Signer instance lives here and is never exposed to the agent layer.
 */
export class CircuitBreaker {
  constructor(
    readonly store: EvidenceStore,
    private signer: Signer | null,
  ) {}

  get signerPublicKey() {
    return this.signer?.publicKey ?? null;
  }

  async signerBalanceLamports(): Promise<number | null> {
    if (!this.signer) return null;
    try {
      return await this.signer.connection().getBalance(this.signer.keypair.publicKey);
    } catch {
      return null;
    }
  }

  async submit(intent: TradeIntent, opts: SubmitOptions): Promise<SubmitOutcome> {
    const result = await preflight(intent, opts.source);
    const { hash } = this.store.put(result.bundle, opts.runId ?? null);
    const v = result.verdict;
    const out: SubmitOutcome = {
      verdict_kind: v.kind,
      reasons: v.reasons,
      summary: v.summary,
      safe_max_usd_size: v.safe_max_usd_size,
      caveats: v.caveats,
      gates: v.gates.map((g) => ({ gate: g.gate, status: g.status, evidence: g.evidence ?? 'strong', reasons: g.reasons, caveats: g.caveats ?? [], explanation: g.explanation, metrics: g.metrics })),
      evidence_hash: hash,
      evidence_url: `/api/evidence/${hash}`,
      data_source: v.data_source,
    };
    if (!result.approved) return out;
    if (opts.allowSettlement === false) {
      out.settlement_note = 'Approved. Settlement disabled for this run.';
      return out;
    }
    if (!this.signer) {
      out.settlement_note = 'Approved, but no signer is configured on this server.';
      return out;
    }
    if (intent.usd_size > config.maxSettlementUsd) {
      out.settlement_note = `Approved, but above the public-arena settlement cap of $${config.maxSettlementUsd}.`;
      return out;
    }
    if (this.store.settledToday() >= config.dailySettlementCap) {
      out.settlement_note = 'Approved, but the daily settlement cap for the public arena is reached.';
      return out;
    }
    try {
      const s = await this.signer.settle(result);
      this.store.linkTx(hash, s.signature, s.cluster);
      out.settlement = s;
    } catch (e) {
      out.settlement_note = e instanceof SigningRefused ? `Signer refused: ${e.message}` : `Settlement failed: ${(e as Error).message.slice(0, 200)}`;
    }
    return out;
  }
}

export const newRunId = () => randomUUID();
