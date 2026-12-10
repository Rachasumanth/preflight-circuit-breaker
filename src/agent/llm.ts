import { config } from '../core/config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmReply {
  content: string | null;
  reasoning?: string | null;
  tool_calls: NonNullable<ChatMessage['tool_calls']>;
  /** Model that actually produced this reply (may differ from `Llm.model` after a fallback). */
  model?: string;
}

export class LlmUnavailable extends Error {}
/** The model emitted a malformed tool call (provider rejected it). Recoverable by nudging and retrying. */
export class LlmToolFormat extends Error {}

/** Progress report from inside `chat`, so the agent loop can surface it to the UI as a `note` event. */
export interface LlmNote {
  kind: 'retry' | 'switch';
  text: string;
  /** Model that was failing. */
  from: string;
  /** Model that will be used next (only for kind 'switch'). */
  to?: string;
}

export interface LlmChatOptions {
  onNote?: (note: LlmNote) => void;
}

export interface Llm {
  /** Model that the next call will try first. Reflects fallbacks and cooldowns. */
  readonly model: string;
  chat(messages: ChatMessage[], tools: ToolSpec[], opts?: LlmChatOptions): Promise<LlmReply>;
}

// ---------------------------------------------------------------------------------------------
// Retry helpers (exported for tests)
// ---------------------------------------------------------------------------------------------

export const DEFAULT_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

/** Parses Groq style durations: "7.66s", "2m59.56s", "1h2m3s", "250ms", or plain seconds "3". Returns ms or null. */
export function parseDurationMs(v: string | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = 0;
  for (const m of s.matchAll(re)) {
    matched += m[0].length;
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
  }
  return matched === s.length ? Math.round(total) : null;
}

/** Exponential backoff with full jitter: uniform in [0, min(cap, base * 2^(attempt-1))]. `attempt` starts at 1. */
export function backoffDelayMs(attempt: number, random: () => number, baseMs = 500, capMs = 8000): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}

export interface RateLimitInfo {
  kind: 'daily' | 'minute';
  /** Wait the provider asked for, if it said so (uncapped). */
  hintMs: number | null;
}

/** Tell a per-minute limit (short wait, retry) from a daily limit (retrying is pointless). */
export function classifyRateLimit(headers: { get(name: string): string | null }, bodyMessage: string): RateLimitInfo {
  const msg = bodyMessage.toLowerCase();
  const wantsTokens = /token/.test(msg) && !/requests per/.test(msg);
  const wantsRequests = /requests per|\(rp[dm]\)/.test(msg);
  const retryAfter = parseDurationMs(headers.get('retry-after'));
  const resetTokens = parseDurationMs(headers.get('x-ratelimit-reset-tokens'));
  const resetRequests = parseDurationMs(headers.get('x-ratelimit-reset-requests'));
  let hintMs = retryAfter;
  if (hintMs === null) {
    const pool = wantsRequests && !wantsTokens ? [resetRequests] : wantsTokens && !wantsRequests ? [resetTokens] : [resetTokens, resetRequests];
    const present = pool.filter((x): x is number => x !== null);
    hintMs = present.length ? Math.min(...present) : null;
  }
  const dailyByText = /per day|\((tpd|rpd)\)|daily/.test(msg);
  const minuteByText = /per minute|\((tpm|rpm)\)/.test(msg);
  // A per-minute window cannot take longer than a minute to reset; a longer hint means a bigger window.
  const dailyByHint = !minuteByText && hintMs !== null && hintMs > 120_000;
  return { kind: dailyByText || dailyByHint ? 'daily' : 'minute', hintMs };
}

function modelsFromEnv(): string[] {
  const raw = process.env.LLM_MODELS;
  const list = (raw !== undefined && raw.trim() ? raw.split(',') : [config.llmModel, ...DEFAULT_MODELS]).map((m) => m.trim()).filter(Boolean);
  return [...new Set(list)];
}

export interface OpenAiCompatOptions {
  /** Ordered fallback chain. Default: env LLM_MODELS, else LLM_MODEL then "openai/gpt-oss-120b,openai/gpt-oss-20b". */
  models?: string[];
  baseUrl?: string;
  apiKey?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Returns a number in [0, 1). */
  random?: () => number;
  now?: () => number;
  /** Attempts per model, including the first. Default 3. */
  maxAttempts?: number;
  /** Cap for any single wait. Default 8000 ms. */
  maxWaitMs?: number;
  backoffBaseMs?: number;
  /** Per HTTP attempt timeout. Default 30 s. */
  timeoutMs?: number;
  /** Total time budget for one chat call, including waits. Default 90 s. */
  totalBudgetMs?: number;
}

type ModelResult = { ok: true; reply: LlmReply } | { ok: false; reason: string; rateLimited: boolean; cooldownMs: number };

const RETRYABLE = (s: number) => s === 429 || s >= 500;
const fmtS = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

/** OpenAI-compatible chat completions client (Groq by default) with retries and a model fallback chain. */
export class OpenAiCompatLlm implements Llm {
  readonly models: string[];
  private readonly o: Required<Omit<OpenAiCompatOptions, 'models' | 'baseUrl' | 'apiKey' | 'fetch'>> & { baseUrl: string; apiKey: string; fetch: typeof fetch };
  /** Models that recently hit a limit, shared by every run using this instance. model -> epoch ms when usable again. */
  private cooldown = new Map<string, number>();

  constructor(opts: OpenAiCompatOptions = {}) {
    this.models = opts.models?.length ? [...opts.models] : modelsFromEnv();
    this.o = {
      baseUrl: opts.baseUrl ?? config.llmBase,
      apiKey: opts.apiKey ?? config.llmKey,
      fetch: opts.fetch ?? ((...a) => fetch(...a)),
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      random: opts.random ?? Math.random,
      now: opts.now ?? Date.now,
      maxAttempts: Math.max(1, opts.maxAttempts ?? 3),
      maxWaitMs: opts.maxWaitMs ?? 8000,
      backoffBaseMs: opts.backoffBaseMs ?? 500,
      timeoutMs: opts.timeoutMs ?? 30_000,
      totalBudgetMs: opts.totalBudgetMs ?? 90_000,
    };
  }

  /** First model that is not cooling down after a limit; falls back to the primary. */
  get model(): string {
    return this.available()[0] ?? this.models[0];
  }

  private available(): string[] {
    const t = this.o.now();
    return this.models.filter((m) => (this.cooldown.get(m) ?? 0) <= t);
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], opts: LlmChatOptions = {}): Promise<LlmReply> {
    if (!this.o.apiKey) throw new LlmUnavailable('LLM_API_KEY not configured');
    const note = (n: LlmNote) => {
      try {
        opts.onNote?.(n);
      } catch {
        /* a broken listener must not break the call */
      }
    };
    const deadline = this.o.now() + this.o.totalBudgetMs;
    let order = this.available();
    let attempts = this.o.maxAttempts;
    if (!order.length) {
      // Everything is cooling down: probe whichever recovers first, once, instead of failing blind.
      const soonest = [...this.models].sort((a, b) => (this.cooldown.get(a) ?? 0) - (this.cooldown.get(b) ?? 0))[0];
      order = [soonest];
      attempts = 1;
    }
    const failures: string[] = [];
    for (let i = 0; i < order.length; i++) {
      const model = order[i];
      const r = await this.tryModel(model, messages, tools, attempts, deadline, note);
      if (r.ok) return r.reply;
      failures.push(`${model}: ${r.reason}`);
      this.cooldown.set(model, this.o.now() + r.cooldownMs);
      const next = order[i + 1];
      if (next) note({ kind: 'switch', from: model, to: next, text: `${r.rateLimited ? `rate limited on ${model}` : `${model} failed`} (${r.reason}), switching to ${next}` });
    }
    throw new LlmUnavailable(`all models unavailable (${failures.join('; ')})`);
  }

  private async tryModel(model: string, messages: ChatMessage[], tools: ToolSpec[], maxAttempts: number, deadline: number, note: (n: LlmNote) => void): Promise<ModelResult> {
    const body = JSON.stringify({ model, messages, tools, tool_choice: 'auto', parallel_tool_calls: false, temperature: 0.2, max_completion_tokens: 1200, reasoning_effort: 'low' });
    for (let attempt = 1; ; attempt++) {
      let reason: string;
      let rateLimited = false;
      let hintMs: number | null = null;
      try {
        const res = await this.o.fetch(`${this.o.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.apiKey}` },
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs),
        });
        const text = await res.text();
        let j: any;
        try {
          j = text ? JSON.parse(text) : {};
        } catch {
          j = null;
        }
        if (res.ok && j) {
          const m = j.choices?.[0]?.message ?? {};
          return { ok: true, reply: { content: m.content ?? null, reasoning: m.reasoning ?? null, tool_calls: m.tool_calls ?? [], model } };
        }
        if (res.status === 400 && j?.error?.code === 'tool_use_failed') throw new LlmToolFormat(String(j.error.message ?? 'tool_use_failed'));
        if (res.status === 401) throw new LlmUnavailable('LLM authentication failed (401)');
        if (res.status === 403 || res.status === 404 || res.status === 413) {
          // This model cannot serve the request (blocked, unknown, or prompt over its limit). Another model might.
          return { ok: false, reason: `HTTP ${res.status}`, rateLimited: false, cooldownMs: 10 * 60_000 };
        }
        if (res.ok && !j) {
          reason = 'unreadable response';
        } else if (res.status === 429) {
          const info = classifyRateLimit(res.headers, String(j?.error?.message ?? ''));
          rateLimited = true;
          if (info.kind === 'daily') {
            // Waiting will not help. Skip this model for as long as the provider says (default 30 min, within 1 min to 6 h).
            return { ok: false, reason: 'daily limit', rateLimited: true, cooldownMs: Math.min(6 * 3_600_000, Math.max(60_000, info.hintMs ?? 30 * 60_000)) };
          }
          hintMs = info.hintMs;
          reason = 'per-minute limit';
        } else if (RETRYABLE(res.status)) {
          hintMs = parseDurationMs(res.headers.get('retry-after'));
          reason = `HTTP ${res.status}`;
        } else {
          throw new LlmUnavailable(`LLM error ${res.status}: ${JSON.stringify(j?.error ?? j).slice(0, 200)}`);
        }
      } catch (e) {
        if (e instanceof LlmToolFormat || e instanceof LlmUnavailable) throw e;
        const name = (e as Error)?.name;
        reason = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network error';
      }
      if (attempt >= maxAttempts) return { ok: false, reason: `${reason} after ${attempt} attempt${attempt > 1 ? 's' : ''}`, rateLimited, cooldownMs: rateLimited ? 60_000 : 20_000 };
      const jittered = backoffDelayMs(attempt, this.o.random, this.o.backoffBaseMs, this.o.maxWaitMs);
      const wait = Math.min(this.o.maxWaitMs, Math.max(jittered, hintMs ?? 0));
      if (this.o.now() + wait > deadline) return { ok: false, reason: `${reason}, retry budget used up`, rateLimited, cooldownMs: 20_000 };
      note({ kind: 'retry', from: model, text: `${rateLimited ? `rate limited on ${model} (${reason})` : `${model}: ${reason}`}, retrying in ${fmtS(wait)} (attempt ${attempt + 1}/${maxAttempts})` });
      await this.o.sleep(wait);
    }
  }
}
