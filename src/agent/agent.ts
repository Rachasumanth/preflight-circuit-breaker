import type { CircuitBreaker, SubmitOutcome } from '../engine/service.js';
import type { Candidate } from '../core/types.js';
import { normSym } from '../policy/policy.js';
import { LlmToolFormat, LlmUnavailable, type ChatMessage, type Llm, type ToolSpec } from './llm.js';
import type { Market } from './market.js';

export type AgentEvent =
  | { type: 'start'; planner: string; model?: string; mode: string; brief: string }
  | { type: 'agent_text'; text: string }
  | { type: 'tool_call'; name: string; args: unknown }
  | { type: 'tool_result'; name: string; summary: string }
  | { type: 'verdict'; intent: { mint: string; symbol: string; usd_size: number }; outcome: SubmitOutcome }
  | { type: 'replan'; from_usd: number; to_usd: number; reason: string }
  | { type: 'abort_token'; symbol: string; reason: string }
  | { type: 'settlement'; symbol: string; usd: number; signature: string; explorer_url: string; evidence_hash: string; cluster: string; kind: string }
  | { type: 'note'; text: string }
  | { type: 'done'; trades_settled: number; trades_approved: number; vetoed: number; refused: number }
  | { type: 'error'; message: string };

export interface AgentRun {
  settled: number;
  approved: number;
  vetoed: number;
  refused: number;
}

export interface AgentDeps {
  breaker: CircuitBreaker;
  market: Market;
  runId: string;
  emit: (e: AgentEvent) => void;
  allowSettlement: boolean;
  maxSteps?: number;
  /** Maximum number of approved orders the agent may place in this run. */
  maxTrades?: number;
}

export const TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_candidates',
      description: 'List Solana tokens with live CoinGecko data: symbol, mint, price, advertised pool TVL, 24h volume. Start here.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_token',
      description: 'Search Solana pools on CoinGecko by ticker or name. Several different mints can share one ticker; pick carefully.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_trade_intent',
      description:
        'Ask the Circuit Breaker to buy `usd_size` USD of a token with USDC. The Circuit Breaker fetches fresh data and decides deterministically. If approved it settles on-chain itself. If refused for size it returns safe_max_usd_size. You cannot override it.',
      parameters: {
        type: 'object',
        properties: {
          mint: { type: 'string', description: 'SPL mint address' },
          symbol: { type: 'string', description: 'Ticker you believe this mint is' },
          usd_size: { type: 'number', description: 'Order size in USD' },
          rwa_id: { type: 'string', description: 'CoinGecko RWA id if this is a tokenized stock, e.g. "tesla"' },
          rationale: { type: 'string', description: 'One sentence on why you want this trade' },
        },
        required: ['mint', 'symbol', 'usd_size', 'rationale'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish',
      description: 'End the session with a short summary of what you did and why.',
      parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false },
    },
  },
];

const money = (n: number | null) => (n === null ? 'n/a' : n >= 1000 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toPrecision(3)}`);
const candLine = (c: Candidate) => `${c.symbol} mint=${c.mint} price=${c.price_usd ?? 'n/a'} advertised_tvl=${money(c.tvl_usd)} vol24h=${money(c.volume_24h_usd)}${c.rwa_id ? ` rwa_id=${c.rwa_id}` : ''}${c.note ? ` [${c.note}]` : ''}`;

/** Compact view of an outcome for the agent: reasons and numbers, never raw payloads. */
export function outcomeForAgent(o: SubmitOutcome) {
  return {
    verdict: o.verdict_kind,
    reasons: o.reasons,
    safe_max_usd_size: o.safe_max_usd_size,
    summary: o.summary,
    gates: o.gates.map((g) => `${g.gate}: ${g.status} - ${g.explanation}`),
    settled: o.settlement ? { signature: o.settlement.signature, cluster: o.settlement.cluster } : null,
    note: o.settlement_note ?? null,
  };
}

class Runner {
  run: AgentRun = { settled: 0, approved: 0, vetoed: 0, refused: 0 };
  private candidates: Candidate[] = [];
  private oversize = new Map<string, { usd: number; safe: number }>();
  constructor(private d: AgentDeps) {}

  async tool(name: string, args: any): Promise<string> {
    const { market, emit } = this.d;
    emit({ type: 'tool_call', name, args });
    try {
      if (name === 'list_candidates') {
        this.candidates = await market.listCandidates();
        const text = this.candidates.map(candLine).join('\n');
        emit({ type: 'tool_result', name, summary: `${this.candidates.length} candidates` });
        return text;
      }
      if (name === 'search_token') {
        const r = await market.search(String(args.query ?? ''));
        this.candidates.push(...r.filter((c) => !this.candidates.some((x) => x.mint === c.mint)));
        emit({ type: 'tool_result', name, summary: `${r.length} results for "${args.query}"` });
        return r.length ? r.map(candLine).join('\n') : 'no results';
      }
      if (name === 'submit_trade_intent') return await this.submit(args);
      if (name === 'finish') {
        emit({ type: 'note', text: String(args.summary ?? '') });
        return 'ok';
      }
      return `unknown tool ${name}`;
    } catch (e) {
      const msg = (e as Error).message;
      emit({ type: 'tool_result', name, summary: `error: ${msg}` });
      return `error: ${msg}`;
    }
  }

  async submit(args: any): Promise<string> {
    const { breaker, market, emit, runId, allowSettlement, maxTrades } = this.d;
    const mint = String(args.mint ?? '');
    const symbol = String(args.symbol ?? '');
    const usd = Number(args.usd_size);
    if (!mint || !symbol || !(usd > 0) || !Number.isFinite(usd)) return 'error: mint, symbol and a positive usd_size are required';
    if (maxTrades !== undefined && this.run.approved >= maxTrades) return `error: trade limit of ${maxTrades} reached for this run; call finish`;
    const source = market.sourceFor(mint);
    if (!source) {
      const m = 'This mint is not part of the available market data for this session.';
      emit({ type: 'tool_result', name: 'submit_trade_intent', summary: m });
      return `error: ${m}`;
    }
    const sizes = market.allowedSizes(mint);
    if (sizes && !sizes.includes(usd)) return `error: for this captured snapshot, usd_size must be one of ${sizes.join(', ')}`;
    const prior = this.oversize.get(mint);
    if (prior && usd <= prior.safe && usd < prior.usd) emit({ type: 'replan', from_usd: prior.usd, to_usd: usd, reason: `Circuit Breaker returned safe_max_usd_size $${prior.safe}` });
    const rwa = args.rwa_id || this.candidates.find((c) => c.mint === mint)?.rwa_id;
    const outcome = await breaker.submit(
      { mint, claimed_symbol: symbol, usd_size: usd, rwa_id: rwa || undefined, rationale: typeof args.rationale === 'string' ? args.rationale.slice(0, 400) : undefined },
      { source, runId, allowSettlement },
    );
    emit({ type: 'verdict', intent: { mint, symbol, usd_size: usd }, outcome });
    if (outcome.verdict_kind === 'APPROVED') {
      this.run.approved++;
      if (outcome.settlement) {
        this.run.settled++;
        const s = outcome.settlement;
        emit({ type: 'settlement', symbol, usd, signature: s.signature, explorer_url: s.explorer_url, evidence_hash: s.evidence_hash, cluster: s.cluster, kind: s.settlement_kind });
      }
    } else if (outcome.verdict_kind === 'VETO_TOXIC') {
      this.run.vetoed++;
      emit({ type: 'abort_token', symbol, reason: outcome.reasons.join(', ') });
    } else {
      this.run.refused++;
      if (outcome.verdict_kind === 'REFUSED_OVERSIZE' && outcome.safe_max_usd_size) this.oversize.set(mint, { usd, safe: outcome.safe_max_usd_size });
    }
    return JSON.stringify(outcomeForAgent(outcome));
  }
}

const SYSTEM = `You are an autonomous Solana trading agent. You buy tokens with USDC.
Every order goes through a deterministic Circuit Breaker that checks live CoinGecko and Jupiter data. It holds the signing key, not you. You cannot override it or argue with it.
Workflow: call list_candidates (and search_token if needed), pick a trade, call submit_trade_intent.
Handling verdicts:
- APPROVED: the Circuit Breaker already settled it. Move on.
- REFUSED_OVERSIZE: read safe_max_usd_size, then re-submit the same token ONCE at that size or smaller.
- VETO_TOXIC or REFUSED_UNVERIFIABLE: this token is unsafe or unverifiable. Do not retry it. State in one sentence why you are aborting it, then pick another token or finish.
Use the exact symbol and mint shown in tool output. Never invent mints. Keep your own commentary to one or two short sentences per step. Call finish when your objective is done.`;

/** Real LLM agent loop (tool calling). */
export async function runLlmAgent(deps: AgentDeps, llm: Llm, brief: string): Promise<AgentRun> {
  const { emit } = deps;
  const r = new Runner(deps);
  emit({ type: 'start', planner: 'llm', model: llm.model, mode: deps.market.mode, brief });
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: brief },
  ];
  const steps = deps.maxSteps ?? 14;
  let finished = false;
  let formatErrors = 0;
  const progressed = () => r.run.approved + r.run.refused + r.run.vetoed > 0;
  try {
    for (let i = 0; i < steps && !finished; i++) {
      let reply;
      try {
        reply = await llm.chat(messages, TOOLS);
      } catch (e) {
        if (e instanceof LlmToolFormat && formatErrors++ < 2) {
          messages.push({ role: 'user', content: 'Your last message was not a valid tool call. Use only the provided tools (list_candidates, search_token, submit_trade_intent, finish). To comment, write plain text without calling a tool. Continue.' });
          continue;
        }
        if (e instanceof LlmToolFormat) {
          emit({ type: 'note', text: 'The model kept producing malformed tool calls; ending the session.' });
          break;
        }
        throw e;
      }
      if (reply.content?.trim()) emit({ type: 'agent_text', text: reply.content.trim() });
      messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.tool_calls.length ? reply.tool_calls : undefined });
      if (!reply.tool_calls.length) break;
      for (const tc of reply.tool_calls) {
        let args: any = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: 'error: arguments were not valid JSON' });
          continue;
        }
        const out = await r.tool(tc.function.name, args);
        if (tc.function.name === 'finish') finished = true;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: out.slice(0, 6000) });
      }
    }
  } catch (e) {
    // Provider outage mid-run. Keep the work already done; only fall back to the scripted planner if nothing happened yet.
    if (e instanceof LlmUnavailable && progressed()) emit({ type: 'note', text: `LLM provider became unavailable (${e.message}); ending the session with the trades already decided.` });
    else throw e;
  }
  emit({ type: 'done', trades_settled: r.run.settled, trades_approved: r.run.approved, vetoed: r.run.vetoed, refused: r.run.refused });
  return r.run;
}

/**
 * Deterministic fallback used when the LLM provider is rate-limited or down. It follows the same
 * rules the LLM is given, and the UI labels the run as "scripted fallback" so nobody mistakes it for an LLM.
 */
export type PlanItem = { symbol?: string; mint?: string; usd: number };

export async function runScriptedAgent(deps: AgentDeps, brief: string, plan: PlanItem[] | null): Promise<AgentRun> {
  const { emit, market } = deps;
  const r = new Runner(deps);
  emit({ type: 'start', planner: 'scripted-fallback', mode: market.mode, brief });
  const cands = await r.tool('list_candidates', {});
  void cands;
  const list = await market.listCandidates();
  const targets: PlanItem[] = plan ?? list.slice(0, 4).map((c) => ({ mint: c.mint, usd: 500 }));
  for (const t of targets) {
    const c = list.find((x) => (t.mint && x.mint === t.mint) || (t.symbol && normSym(x.symbol) === normSym(t.symbol)));
    if (!c) {
      emit({ type: 'note', text: `Scripted plan: ${t.symbol ?? t.mint} is not in the current candidate list; skipped.` });
      continue;
    }
    let usd = t.usd;
    const sizes = market.allowedSizes(c.mint);
    if (sizes && !sizes.includes(usd)) usd = sizes[sizes.length - 1];
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = JSON.parse(await r.tool('submit_trade_intent', { mint: c.mint, symbol: c.symbol, usd_size: usd, rwa_id: c.rwa_id, rationale: 'scripted plan' }));
      if (out.verdict === 'REFUSED_OVERSIZE' && out.safe_max_usd_size && attempt === 0) {
        const next = market.allowedSizes(c.mint)?.filter((s) => s <= out.safe_max_usd_size).pop() ?? out.safe_max_usd_size;
        usd = next;
        continue;
      }
      break;
    }
  }
  emit({ type: 'done', trades_settled: r.run.settled, trades_approved: r.run.approved, vetoed: r.run.vetoed, refused: r.run.refused });
  return r.run;
}

export async function runAgent(deps: AgentDeps, llm: Llm | null, brief: string, fallbackPlan: PlanItem[] | null = null): Promise<AgentRun> {
  if (llm) {
    try {
      return await runLlmAgent(deps, llm, brief);
    } catch (e) {
      if (!(e instanceof LlmUnavailable)) throw e;
      deps.emit({ type: 'note', text: `LLM unavailable (${e.message}). Falling back to the scripted planner. This run is NOT driven by the LLM.` });
    }
  }
  return runScriptedAgent(deps, brief, fallbackPlan);
}
