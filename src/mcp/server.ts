import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { config, ROOT } from '../core/config.js';
import { CircuitBreaker, type SubmitOutcome } from '../engine/service.js';
import { EvidenceStore } from '../evidence/store.js';
import { policy } from '../policy/policy.js';
import { LiveSource } from '../providers/live.js';
import type { EvidenceSource } from '../providers/types.js';

/** Same base58 (32-44 chars) mint check as POST /api/preflight in src/server/server.ts. */
const mintRe = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const EXECUTE_DISABLED_MESSAGE = 'execution disabled; set PFCB_MCP_ALLOW_EXECUTE=1';

const intentShape = {
  mint: z.string().regex(mintRe, 'mint must be a base58 Solana address (32-44 chars)').describe('SPL token mint address the agent wants to BUY with USDC'),
  symbol: z.string().min(1).max(32).describe('Ticker the agent believes it is buying. Checked against CoinGecko.'),
  usd_size: z.number().positive().max(10_000_000).describe('Order size in USD'),
  rwa_id: z
    .string()
    .regex(/^[a-z0-9-]{1,80}$/, 'rwa_id must be lowercase letters, digits and dashes')
    .optional()
    .describe('CoinGecko RWA id when the token is a tokenized stock (e.g. "tesla")'),
};

export interface McpServerOptions {
  /** Defaults to a CircuitBreaker over the default EvidenceStore with no signer (nothing can settle). */
  breaker?: CircuitBreaker;
  /** Factory so tests can inject a fake source. Defaults to LiveSource (CoinGecko + Jupiter). */
  sourceFactory?: () => EvidenceSource;
  /** Overrides env PFCB_MCP_ALLOW_EXECUTE. */
  allowExecute?: boolean;
}

/** Remove anything that looks like a secret or a key path from text that is about to leave the process. */
function scrub(text: string): string {
  let out = text;
  const secrets = [config.coingeckoKey, config.llmKey, config.adminToken, config.mainnetRpc, config.devnetRpc, config.signerPath, config.vaultPath, ROOT];
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  out = out.replace(/(api[-_]?key|x-cg-[a-z-]*key)=?[^\s&"']*/gi, '$1=[redacted]');
  return out.slice(0, 300);
}

function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function gateView(g: SubmitOutcome['gates'][number]) {
  return { gate: g.gate, status: g.status, reasons: g.reasons, explanation: g.explanation, metrics: g.metrics };
}

function verdictView(o: SubmitOutcome) {
  return {
    verdict_kind: o.verdict_kind,
    reasons: o.reasons,
    summary: o.summary,
    safe_max_usd_size: o.safe_max_usd_size,
    gates: o.gates.map(gateView),
    evidence_hash: o.evidence_hash,
    evidence_url: o.evidence_url,
    data_source: o.data_source,
  };
}

function headline(o: SubmitOutcome): string {
  const safe = o.safe_max_usd_size === null ? '' : ` Safe max size: $${o.safe_max_usd_size}.`;
  const reasons = o.reasons.length ? ` Reasons: ${o.reasons.join(', ')}.` : '';
  return `${o.verdict_kind}. ${o.summary}${reasons}${safe} Evidence: ${o.evidence_hash}`;
}

function result(text: string, structured: Record<string, unknown>): CallToolResult {
  // Text summary first, structured JSON second.
  return { content: [{ type: 'text', text }, { type: 'text', text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

export function createMcpServer(opts: McpServerOptions = {}): McpServer {
  const breaker = opts.breaker ?? new CircuitBreaker(new EvidenceStore(), null);
  const sourceFactory = opts.sourceFactory ?? (() => new LiveSource());
  const allowExecute = () => (opts.allowExecute !== undefined ? opts.allowExecute : process.env.PFCB_MCP_ALLOW_EXECUTE === '1');

  const server = new McpServer({ name: 'preflight-circuit-breaker', version: '0.1.0' });

  server.registerTool(
    'preflight_check',
    {
      title: 'Pre-flight check',
      description:
        'Run the deterministic Pre-Flight Circuit Breaker on a Solana token buy BEFORE trading. Pulls live CoinGecko and Jupiter data, runs identity, holder, liquidity and price gates, stores a hashed evidence bundle, and returns APPROVED, a refusal with safe_max_usd_size, or a veto. Never signs or sends anything. Do not trade if verdict_kind is not APPROVED.',
      inputSchema: intentShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ mint, symbol, usd_size, rwa_id }) => {
      try {
        const out = await breaker.submit({ mint, claimed_symbol: symbol, usd_size, rwa_id }, { source: sourceFactory(), allowSettlement: false });
        return result(headline(out), verdictView(out));
      } catch (e) {
        return errorResult(`preflight failed (fail closed, do not trade): ${scrub((e as Error).message ?? 'unknown error')}`);
      }
    },
  );

  server.registerTool(
    'execute_if_approved',
    {
      title: 'Execute if approved',
      description:
        'Run the same checks as preflight_check and, only if the verdict is APPROVED and the server caps allow it, let the server-side signer settle the trade. The agent never sees the private key. Disabled unless the server runs with PFCB_MCP_ALLOW_EXECUTE=1.',
      inputSchema: intentShape,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ mint, symbol, usd_size, rwa_id }) => {
      if (!allowExecute()) return errorResult(EXECUTE_DISABLED_MESSAGE);
      try {
        const out = await breaker.submit({ mint, claimed_symbol: symbol, usd_size, rwa_id }, { source: sourceFactory(), allowSettlement: true });
        const view: Record<string, unknown> = verdictView(out);
        let text = headline(out);
        if (out.settlement) {
          view.settlement = out.settlement;
          text += ` Settled: ${out.settlement.signature} (${out.settlement.cluster}, ${out.settlement.settlement_kind}).`;
        }
        if (out.settlement_note) {
          view.settlement_note = scrub(out.settlement_note);
          text += ` ${view.settlement_note}`;
        }
        return result(text, view);
      } catch (e) {
        return errorResult(`execution failed (fail closed): ${scrub((e as Error).message ?? 'unknown error')}`);
      }
    },
  );

  server.registerTool(
    'get_policy',
    {
      title: 'Get policy',
      description: 'Return the active policy (thresholds and version) the Circuit Breaker applies.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => result(`Policy ${policy.version}`, { policy }),
  );

  return server;
}
