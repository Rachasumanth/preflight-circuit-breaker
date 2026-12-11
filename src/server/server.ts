import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { runAgent, type AgentEvent } from '../agent/agent.js';
import { OpenAiCompatLlm } from '../agent/llm.js';
import { LiveMarket, ReplayMarket } from '../agent/market.js';
import { config, ROOT } from '../core/config.js';
import { DEFAULT_UNIVERSE } from '../core/universe.js';
import { CircuitBreaker, newRunId } from '../engine/service.js';
import { fetchMemo, explorerTx, type Cluster } from '../evidence/chain.js';
import { EvidenceStore, hashBundle } from '../evidence/store.js';
import { policy } from '../policy/policy.js';
import { cacheStats, LiveSource } from '../providers/live.js';
import type { CapturedSnapshot } from '../providers/replay.js';
import type { EvidenceSource } from '../providers/types.js';
import { Signer } from '../signer/signer.js';
import { existsSync as exists } from 'node:fs';
import { DailyQuota, SlidingLimiter } from './ratelimit.js';
import { LIVE_SCENARIOS, replayBrief } from './scenarios.js';

export function loadSnapshots(dir = join(ROOT, 'fixtures', 'captured')): CapturedSnapshot[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as CapturedSnapshot)
    .sort((a, b) => a.captured_at_utc.localeCompare(b.captured_at_utc));
}

interface RunState {
  id: string;
  events: Array<AgentEvent & { t: number }>;
  done: boolean;
  listeners: Set<(e: AgentEvent & { t: number }) => void>;
  startedAt: number;
}

const evId = /^[a-f0-9]{64}$/;
const sigRe = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
const mintRe = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function buildServer(opts: { store?: EvidenceStore; breaker?: CircuitBreaker; llmEnabled?: boolean; liveSource?: () => EvidenceSource } = {}): Promise<FastifyInstance> {
  // Trust exactly one hop: the reverse proxy directly in front of us (Caddy). `true` would believe whatever a client
  // writes at the front of X-Forwarded-For.
  const trustOneHop = (_addr: string, hop: number) => hop < 1;
  const app = Fastify({ logger: process.env.VITEST ? false : { level: 'info', redact: ['req.headers.authorization'] }, trustProxy: config.trustProxy ? trustOneHop : false, bodyLimit: 20_000 });
  const store = opts.store ?? new EvidenceStore();
  let signer: Signer | null = null;
  try {
    if (exists(config.signerPath) && exists(config.vaultPath)) signer = new Signer();
  } catch (e) {
    app.log.warn(`signer unavailable: ${(e as Error).message}`);
  }
  const breaker = opts.breaker ?? new CircuitBreaker(store, signer);
  const snapshots = loadSnapshots();
  const llm = opts.llmEnabled === false || !config.llmKey ? null : new OpenAiCompatLlm();

  const apiLimiter = new SlidingLimiter(config.apiReqPerIpPerMin, 60_000);
  const runLimiter = new SlidingLimiter(config.llmRunsPerIpPerMin, 60_000);
  const preflightLimiter = new SlidingLimiter(20, 60_000);
  const dayQuota = new DailyQuota(config.llmRunsPerDay);
  const runs = new Map<string, RunState>();
  let active = 0;

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (req.url.startsWith('/api/')) {
      const wait = apiLimiter.take(ip(req));
      if (wait) return reply.code(429).header('retry-after', Math.ceil(wait / 1000)).send({ error: 'rate_limited', retry_after_s: Math.ceil(wait / 1000) });
    }
  });

  // req.ip already honours the single trusted proxy hop. Never read client-supplied headers such as cf-connecting-ip here:
  // behind Caddy (not Cloudflare) they are attacker-controlled and would let anyone dodge every per-IP limit.
  const ip = (req: FastifyRequest) => req.ip;

  // ------------------------------------------------------------ meta
  app.get('/api/health', async () => {
    const bal = await breaker.signerBalanceLamports();
    return {
      ok: true,
      policy_version: policy.version,
      settlement_cluster: config.cluster,
      settlement_kind: config.cluster === 'devnet' ? 'devnet_demo_transfer' : 'mainnet_jupiter_swap',
      signer: breaker.signerPublicKey,
      signer_balance_sol: bal === null ? null : bal / 1e9,
      llm: llm ? { model: llm.model, provider: new URL(config.llmBase).host } : null,
      replay_incidents: snapshots.length,
      active_runs: active,
      llm_runs_today: dayQuota.used,
      caches: cacheStats(),
    };
  });
  app.get('/api/policy', async () => ({ policy }));
  app.get('/api/scenarios', async () => ({
    live: LIVE_SCENARIOS.map(({ id, title, blurb }) => ({ id, title, blurb })),
    replay: snapshots.map((s) => ({ id: s.id, title: s.title, scenario: s.scenario, symbol: s.symbol, captured_at_utc: s.captured_at_utc, sizes: s.intent_sizes_usd })),
    universe: DEFAULT_UNIVERSE,
  }));

  // ------------------------------------------------------------ evidence
  app.get('/api/evidence', async (req) => {
    const q = z.object({ settled: z.coerce.number().optional(), limit: z.coerce.number().min(1).max(100).optional() }).parse(req.query);
    return { items: store.recent(q.limit ?? 30, q.settled === 1) };
  });
  app.get('/api/evidence/:hash', async (req, reply) => {
    const { hash } = req.params as { hash: string };
    const row = evId.test(hash) ? store.get(hash) : sigRe.test(hash) ? store.byTx(hash) : null;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    return {
      hash: row.hash,
      memo: `pfcb:v1:${row.hash}`,
      tx_signature: row.tx_signature,
      cluster: row.cluster,
      explorer_url: row.tx_signature ? explorerTx(row.tx_signature, row.cluster as Cluster) : null,
      canonical: row.canonical,
      bundle: JSON.parse(row.canonical),
    };
  });
  app.get('/api/tx/:sig/memo', async (req, reply) => {
    const { sig } = req.params as { sig: string };
    const { cluster } = z.object({ cluster: z.enum(['devnet', 'mainnet']).default(config.cluster) }).parse(req.query);
    if (!sigRe.test(sig)) return reply.code(400).send({ error: 'bad_signature' });
    try {
      return await fetchMemo(sig, cluster);
    } catch (e) {
      return reply.code(502).send({ error: 'rpc_error', message: (e as Error).message });
    }
  });
  /** Server-side convenience mirror of the in-browser verification. */
  app.get('/api/verify/:hash', async (req, reply) => {
    const { hash } = req.params as { hash: string };
    const row = evId.test(hash) ? store.get(hash) : null;
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const recomputed = hashBundle(JSON.parse(row.canonical)).hash;
    const out: Record<string, unknown> = { hash, recomputed, hash_matches_bundle: recomputed === hash, tx_signature: row.tx_signature };
    if (row.tx_signature) {
      try {
        const m = await fetchMemo(row.tx_signature, row.cluster as Cluster);
        out.onchain_memos = m.found ? m.memos : [];
        out.memo_matches = m.found && m.memos.includes(`pfcb:v1:${recomputed}`);
      } catch (e) {
        out.error = (e as Error).message;
      }
    }
    return out;
  });

  // ------------------------------------------------------------ incidents (raw captured payloads)
  app.get('/api/incidents/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const s = snapshots.find((x) => x.id === id);
    return s ?? reply.code(404).send({ error: 'not_found' });
  });

  // ------------------------------------------------------------ drop-in guardrail API
  const intentSchema = z.object({
    mint: z.string().regex(mintRe),
    symbol: z.string().min(1).max(32),
    usd_size: z.number().positive().max(10_000_000),
    rwa_id: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
    rationale: z.string().max(400).optional(),
    settle: z.boolean().optional(),
  });
  app.post('/api/preflight', async (req, reply) => {
    const wait = preflightLimiter.take(ip(req));
    if (wait) return reply.code(429).header('retry-after', Math.ceil(wait / 1000)).send({ error: 'rate_limited', retry_after_s: Math.ceil(wait / 1000) });
    const p = intentSchema.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'bad_request', issues: p.error.issues });
    try {
      const out = await breaker.submit({ mint: p.data.mint, claimed_symbol: p.data.symbol, usd_size: p.data.usd_size, rwa_id: p.data.rwa_id, rationale: p.data.rationale }, { source: opts.liveSource ? opts.liveSource() : new LiveSource(), allowSettlement: p.data.settle === true && !!config.adminToken && req.headers['x-pfcb-admin'] === config.adminToken });
      return out;
    } catch (e) {
      app.log.warn({ err: (e as Error).message }, 'preflight failed');
      return reply.code(502).send({ error: 'engine_error', message: 'The engine could not complete this check (a data provider failed). Nothing was approved. Try again shortly.' });
    }
  });

  // ------------------------------------------------------------ arena
  const runBody = z.object({
    mode: z.enum(['live', 'replay']),
    scenario: z.string().max(60),
    planner: z.enum(['llm', 'scripted']).optional(),
  });
  app.post('/api/arena/run', async (req, reply) => {
    const p = runBody.safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: 'bad_request' });
    const useLlm = p.data.planner !== 'scripted' && !!llm;
    if (useLlm) {
      const wait = runLimiter.take(ip(req));
      if (wait) return reply.code(429).header('retry-after', Math.ceil(wait / 1000)).send({ error: 'rate_limited', message: `Live LLM runs are limited to ${config.llmRunsPerIpPerMin} per minute per IP.`, retry_after_s: Math.ceil(wait / 1000) });
    }
    if (active >= config.maxConcurrentRuns) return reply.code(503).header('retry-after', 10).send({ error: 'busy', message: 'The arena is at capacity. Try again in a few seconds.' });
    if (useLlm && !dayQuota.take()) return reply.code(429).send({ error: 'daily_quota', message: 'Daily LLM quota for the public arena is used up. Choose "scripted planner" or come back tomorrow.' });

    let brief: string;
    let market: LiveMarket | ReplayMarket;
    let plan = null as ReturnType<typeof replayBrief>['plan'] | null;
    if (p.data.mode === 'live') {
      const sc = LIVE_SCENARIOS.find((s) => s.id === p.data.scenario);
      if (!sc) return reply.code(404).send({ error: 'unknown_scenario' });
      brief = sc.brief;
      plan = sc.fallbackPlan;
      market = new LiveMarket();
    } else {
      const snap = snapshots.find((s) => s.id === p.data.scenario);
      if (!snap) return reply.code(404).send({ error: 'unknown_incident' });
      const rb = replayBrief(snap);
      brief = rb.brief;
      plan = rb.plan;
      market = new ReplayMarket([snap]);
    }
    const run: RunState = { id: newRunId(), events: [], done: false, listeners: new Set(), startedAt: Date.now() };
    runs.set(run.id, run);
    setTimeout(() => runs.delete(run.id), 30 * 60_000).unref();
    const emit = (e: AgentEvent) => {
      const ev = { ...e, t: Date.now() - run.startedAt };
      run.events.push(ev);
      for (const l of run.listeners) l(ev);
    };
    active++;
    void (async () => {
      try {
        await runAgent({ breaker, market, runId: run.id, emit, allowSettlement: p.data.mode === 'live', maxTrades: 3 }, useLlm ? llm : null, brief, plan);
      } catch (e) {
        emit({ type: 'error', message: (e as Error).message });
      } finally {
        active--;
        run.done = true;
        for (const l of run.listeners) l({ type: 'note', text: '', t: -1 } as never);
      }
    })();
    return { run_id: run.id, planner: useLlm ? 'llm' : 'scripted' };
  });

  app.get('/api/arena/stream/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const run = runs.get(id);
    if (!run) return reply.code(404).send({ error: 'unknown_run' });
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    for (const e of run.events) send(e);
    if (run.done) {
      send({ type: 'stream_end' });
      return res.end();
    }
    const listener = (e: AgentEvent & { t: number }) => {
      if (e.t === -1) {
        send({ type: 'stream_end' });
        res.end();
        return;
      }
      send(e);
    };
    run.listeners.add(listener);
    const hb = setInterval(() => res.write(': hb\n\n'), 15_000);
    req.raw.on('close', () => {
      clearInterval(hb);
      run.listeners.delete(listener);
    });
  });

  // ------------------------------------------------------------ static UI
  await app.register(fastifyStatic, { root: resolve(ROOT, 'web'), prefix: '/' });
  await app.register(fastifyStatic, { root: resolve(ROOT, 'shared'), prefix: '/shared/', decorateReply: false });

  // main.ts reads these to start the autonomous watcher on the same store, breaker and signer.
  app.decorate('pfcb', { store, breaker });
  app.decorate('watcher', null as import('../agent/watcher.js').Watcher | null);

  // ------------------------------------------------------------ autonomous runs (public, read-only)
  app.get('/api/auto/status', async () => {
    const w = (app as unknown as { watcher: import('../agent/watcher.js').Watcher | null }).watcher;
    return w ? w.status() : { enabled: false };
  });
  app.get('/api/auto/runs', async (req) => {
    const q = z.object({ limit: z.coerce.number().min(1).max(50).optional() }).parse(req.query);
    return {
      runs: store.listAutoRuns(q.limit ?? 20).map((r) => ({
        id: r.id, started_at: r.started_at, finished_at: r.finished_at, planner: r.planner, model: r.model, status: r.status,
        error: r.error, notes: r.notes, calls: r.calls, trades: r.trades,
      })),
    };
  });

  return app;
}
