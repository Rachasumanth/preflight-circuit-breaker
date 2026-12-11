import type { CircuitBreaker, SubmitOutcome } from '../engine/service.js';
import type { Candidate } from '../core/types.js';
import { normSym } from '../policy/policy.js';
import { LlmToolFormat, LlmUnavailable, type ChatMessage, type Llm, type LlmNote, type ToolSpec } from './llm.js';
import type { Market } from './market.js';

export type AgentEvent =
  | { type: 'start'; planner: string; model?: string; mode: string; brief: string }
  | { type: 'agent_text'; text: string; llm_model?: string }
  | { type: 'tool_call'; name: string; args: unknown }
  | { type: 'tool_result'; name: string; summary: string }
  | { type: 'verdict'; intent: { mint: string; symbol: string; usd_size: number }; outcome: SubmitOutcome }
  | { type: 'replan'; from_usd: number; to_usd: number; reason: string }
  | { type: 'abort_token'; symbol: string; reason: string }
  | { type: 'settlement'; symbol: string; usd: number; signature: string; explorer_url: string; evidence_hash: string; cluster: string; kind: string }
  | { type: 'note'; text: string; llm_model?: string }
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
  /** Hard cap on the USD size of any single order in this run (enforced here, not left to the model). */
  maxUsdPerTrade?: number;
  /** Maximum number of submit_trade_intent calls in this run, approved or not (bounds data-provider calls). */
  maxSubmissions?: number;
}

export const TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'list_candidates',
      description: 'List the most relevant Solana tokens (symbol, mint, price, advertised TVL, 24h volume). Start here.',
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
        'Ask the Circuit Breaker to buy `usd_size` USD of a token with USDC. It decides deterministically and settles itself if approved. If refused for size it returns safe_max_usd_size.',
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

/** Max candidate lines sent to the model per tool result. */
export const MAX_CANDIDATE_LINES = 12;
const MAX_TOOL_RESULT_CHARS = 4000;
/** Tool results from turns older than this many assistant tool-call turns are replaced by a one-line summary. */
export const KEEP_FULL_TURNS = 2;

/** Picks the most relevant candidates: up to 4 tokenized stocks (some briefs need them), then the highest volume/TVL. */
export function pickRelevant(cands: Candidate[], max = MAX_CANDIDATE_LINES): Candidate[] {
  if (cands.length <= max) return cands;
  const score = (c: Candidate) => (c.volume_24h_usd ?? 0) * 1e3 + (c.tvl_usd ?? 0);
  const byScore = [...cands].sort((a, b) => score(b) - score(a));
  const chosen = new Set<Candidate>(byScore.filter((c) => c.rwa_id).slice(0, 4));
  for (const c of byScore) if (chosen.size < max) chosen.add(c);
  return byScore.filter((c) => chosen.has(c));
}

/** One-line stand-in for an old tool result. Keeps symbol=mint pairs and verdicts so the model can still act on them. */
function summarizeToolResult(name: string, content: string): string {
  if (name === 'list_candidates' || name === 'search_token') {
    const pairs = content.split('\n').map((l) => /^(\S+) mint=(\S+)/.exec(l)).filter((m): m is RegExpExecArray => !!m).map((m) => `${m[1]}=${m[2]}`);
    return `[older ${name} result compacted] ${pairs.length ? pairs.join(' ') : content.slice(0, 80)}`;
  }
  if (name === 'submit_trade_intent') {
    try {
      const o = JSON.parse(content);
      return `[older submit_trade_intent result compacted] verdict=${o.verdict} safe_max_usd_size=${o.safe_max_usd_size ?? 'none'} reasons=${(o.reasons ?? []).join(',')}${o.settled ? ' settled=yes' : ''}`;
    } catch {
      /* fall through */
    }
  }
  return `[older ${name} result compacted] ${content.replace(/\s+/g, ' ').slice(0, 100)}`;
}

/**
 * Returns a copy of the history for the next LLM call. The full history is kept by the caller; here, tool
 * results older than the last `keepTurns` assistant tool-call turns become one-line summaries.
 */
export function compactHistory(messages: ChatMessage[], keepTurns = KEEP_FULL_TURNS): ChatMessage[] {
  const turnStarts: number[] = [];
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && m.tool_calls?.length) turnStarts.push(i);
  });
  if (turnStarts.length <= keepTurns) return messages;
  const cutoff = turnStarts[turnStarts.length - keepTurns];
  const names = new Map<string, string>();
  for (const m of messages) for (const tc of m.tool_calls ?? []) names.set(tc.id, tc.function.name);
  return messages.map((m, i) => (i < cutoff && m.role === 'tool' ? { ...m, content: summarizeToolResult(names.get(m.tool_call_id ?? '') ?? 'tool', m.content ?? '') } : m));
}

/** Exact words for a settlement. A devnet demo transfer buys nothing, and the agent is told so in the same breath. */
export function settledText(st: { cluster: string; settlement_kind: string }): string {
  return st.settlement_kind === 'devnet_demo_transfer'
    ? `SETTLED as a ${st.cluster} DEMO TRANSFER carrying the evidence hash. NO tokens were bought. In your summary use this exact sentence for this trade: "Approved; devnet demo transfer settled (nothing bought)." Never write "bought" or "purchased".`
    : `SETTLED on ${st.cluster} as a swap.`;
}

/** Compact view of an outcome for the agent: reasons and numbers, never raw payloads. */
export function outcomeForAgent(o: SubmitOutcome) {
  return {
    verdict: o.verdict_kind,
    reasons: o.reasons,
    safe_max_usd_size: o.safe_max_usd_size,
    summary: o.summary,
    gates: o.gates.map((g) => `${g.gate}: ${g.status}${g.evidence === 'weak' ? ' (weak evidence)' : ''} - ${g.explanation}`),
    settled: o.settlement ? { signature: o.settlement.signature, cluster: o.settlement.cluster } : null,
    note: o.settlement_note ?? null,
    // Spelled out so the model never has to infer it. Only APPROVED verdicts can settle.
    settlement_status: o.verdict_kind !== 'APPROVED' ? 'NOT APPLICABLE (not approved)' : o.settlement ? settledText(o.settlement) : `NOT SETTLED: ${o.settlement_note ?? 'no settlement was made'}`,
    // A devnet settlement moves a few lamports to a vault. No token is bought or sold, so the model must not say it was.
    tokens_bought: o.settlement?.settlement_kind === 'mainnet_jupiter_swap',
  };
}

const NEGATED = /\b(not|never|no|n't|without|unsettled|skipped|did not|didn't|was not|wasn't|isn't|hasn't|failed|unable)\b[^.]{0,40}\b(settl\w*|execut\w*|complete\w*|bought|purchas\w*)\b|\b(settl\w*|execut\w*)\b[^.]{0,30}\b(skipped|failed|disabled|not)\b/i;
const CLAIM = /\b(settled|settlement (?:completed|succeeded|confirmed|went through)|was executed|were executed|executed on|bought|purchased|trade (?:completed|went through)|on[- ]chain)\b/i;
const PURCHASE = /\b(bought|purchased|buys?|acquired|acquisition of|picked up|swapped (?:\$|usdc)|filled)\b/i;
const NEGATED_PURCHASE = /\b(not|never|no|n't|without|nothing|instead of)\b[^.]{0,40}\b(bought|purchas\w*|buy\w*|acquir\w*)\b|\b(bought|purchas\w*)\b[^.]{0,20}\b(nothing|no tokens?)\b/i;
/** True if free text says tokens were bought or purchased. Used only when the settlement was a demo transfer, where nothing is. */
export function claimsPurchase(text: string): boolean {
  return text.split(/(?<=[.!?])\s+/).some((sentence) => PURCHASE.test(sentence) && !NEGATED_PURCHASE.test(sentence));
}

/** True if free text asserts that a trade settled or executed. Negated phrasing ("not settled") does not count. */
export function claimsSettlement(text: string): boolean {
  return text.split(/(?<=[.!?])\s+/).some((sentence) => CLAIM.test(sentence) && !NEGATED.test(sentence));
}

class Runner {
  run: AgentRun = { settled: 0, approved: 0, vetoed: 0, refused: 0 };
  private submissions = 0;
  /** Settlements in this run that were devnet demo transfers (nothing bought). */
  private demoTransfers = 0;
  private candidates: Candidate[] = [];
  private oversize = new Map<string, { usd: number; safe: number }>();
  constructor(private d: AgentDeps) {}

  /**
   * Grounding guard. The model's prose is not evidence: if it says a trade settled but the run has no settlement,
   * add a visible correction (the model's own text is left as written so nobody can say it was edited).
   */
  guard(text: string) {
    if (this.run.settled === 0 && claimsSettlement(text)) {
      this.d.emit({ type: 'note', text: `Correction added by the Circuit Breaker, not by the model: this run has ${this.run.approved} approved and 0 settled trades. The agent's claim above about settlement is not supported by the tool results.` });
    } else if (this.demoTransfers > 0 && claimsPurchase(text)) {
      // Settlement here moves a few lamports to a vault. No token is bought, whatever the model's sentence says.
      this.d.emit({ type: 'note', text: `Correction added by the Circuit Breaker, not by the model: the settlement in this run is a devnet demo transfer carrying the evidence hash. No tokens were bought or sold.` });
    }
  }

  async tool(name: string, args: any): Promise<string> {
    const { market, emit } = this.d;
    emit({ type: 'tool_call', name, args });
    try {
      if (name === 'list_candidates') {
        this.candidates = await market.listCandidates();
        const shown = pickRelevant(this.candidates);
        const more = this.candidates.length - shown.length;
        const text = shown.map(candLine).join('\n') + (more > 0 ? `\n(${more} lower-ranked candidates hidden; use search_token to find others)` : '');
        emit({ type: 'tool_result', name, summary: `${this.candidates.length} candidates${more > 0 ? ` (top ${shown.length} shown to the agent)` : ''}` });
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
        this.guard(String(args.summary ?? ''));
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
    if (this.d.maxSubmissions !== undefined && this.submissions >= this.d.maxSubmissions) return `error: submission limit of ${this.d.maxSubmissions} reached for this run; call finish`;
    if (this.d.maxUsdPerTrade !== undefined && usd > this.d.maxUsdPerTrade) return `error: orders in this run may not exceed $${this.d.maxUsdPerTrade}; resubmit at that size or smaller`;
    const source = market.sourceFor(mint);
    if (!source) {
      // A mint the model typed wrongly never reaches the data providers and does not use up a check. If the ticker matches
      // a listed candidate, say which mint to use, so a one-character typo costs nothing.
      const near = this.candidates.find((c) => normSym(c.symbol) === normSym(symbol));
      const m = `This mint is not part of the available market data for this session.${near ? ` Did you mean ${near.symbol}, mint ${near.mint}? Copy the mint exactly from list_candidates.` : ' Use a mint exactly as shown by list_candidates.'}`;
      emit({ type: 'tool_result', name: 'submit_trade_intent', summary: 'unknown mint rejected before any data was fetched' });
      return `error: ${m}`;
    }
    this.submissions++;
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
        if (s.settlement_kind === 'devnet_demo_transfer') this.demoTransfers++;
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

const SYSTEM = `You are an autonomous Solana trading agent that sends USDC buy orders through a safety gate. Settlement here is a devnet demo transfer that carries the evidence hash: no token is actually bought.
Every order goes through a deterministic Circuit Breaker (live CoinGecko and Jupiter data) that holds the signing key. You cannot override it.
Flow: list_candidates (search_token if needed), then submit_trade_intent.
Verdicts:
- APPROVED: the order passed every check. Whether it SETTLED on-chain is a separate fact: read settled and settlement_status in the tool result. Say a trade settled only if settlement_status starts with SETTLED. Otherwise say it was approved but not settled, and give the note. If it settled, use exactly this sentence for it: "Approved; devnet demo transfer settled (nothing bought)." and never write "bought" or "purchased". Then move on.
- REFUSED_OVERSIZE: re-submit the same token ONCE at safe_max_usd_size or smaller.
- VETO_TOXIC or REFUSED_UNVERIFIABLE: unsafe or unverifiable. Never retry it. Say in one sentence why you abort, then pick another token or finish.
Use exact symbols and mints from tool output; never invent mints. One or two short sentences of commentary per step. Call finish when done.`;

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
  let current = llm.model;
  let noted = false;
  const onNote = (n: LlmNote) => {
    noted = true;
    if (n.kind === 'switch' && n.to) current = n.to;
    emit({ type: 'note', text: n.text, llm_model: n.kind === 'switch' && n.to ? n.to : n.from });
  };
  try {
    for (let i = 0; i < steps && !finished; i++) {
      let reply;
      try {
        noted = false;
        reply = await llm.chat(compactHistory(messages), TOOLS, { onNote });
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
      if (reply.model && reply.model !== current) {
        // Model changed without a switch note (e.g. the primary is still cooling down from an earlier limit).
        if (!noted) emit({ type: 'note', text: `Model changed: ${current} is rate limited or unavailable, now using ${reply.model}.`, llm_model: reply.model });
        current = reply.model;
      }
      if (reply.content?.trim()) {
        emit({ type: 'agent_text', text: reply.content.trim(), llm_model: reply.model });
        r.guard(reply.content);
      }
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
        messages.push({ role: 'tool', tool_call_id: tc.id, content: out.slice(0, MAX_TOOL_RESULT_CHARS) });
      }
    }
  } catch (e) {
    // Provider outage mid-run. Keep the work already done; only fall back to the scripted planner if nothing happened yet.
    if (e instanceof LlmUnavailable && progressed()) emit({ type: 'note', text: `LLM provider became unavailable (${e.message}); ending the session with the trades already decided. The scripted planner did NOT take over.` });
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
