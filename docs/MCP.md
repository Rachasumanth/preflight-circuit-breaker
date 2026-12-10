# MCP server

## What it is

`src/mcp/main.ts` runs the Pre-Flight Circuit Breaker as a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio. Any MCP client (Claude Code, Claude Desktop, Cursor, or your own agent) can call it before a Solana token buy. The server runs the same engine as `POST /api/preflight`: CoinGecko and Jupiter data, the identity, holder, liquidity and price gates, and a hashed evidence bundle stored in the local SQLite evidence store.

- `preflight_check` never signs anything.
- `execute_if_approved` can settle through the key-holding signer, but only when you start the server with `PFCB_MCP_ALLOW_EXECUTE=1`. The existing caps in `CircuitBreaker.submit` still apply (`MAX_SETTLEMENT_USD`, `DAILY_SETTLEMENT_CAP`).
- The private key stays inside the server process. It is not in any tool input or output.

The server needs the same data credentials as the HTTP server (`COINGECKO_API_KEY`, `SOLANA_RPC_URL`), read from `.env` or the environment.

## Run it

```bash
npm install
npm run mcp          # speaks MCP on stdin/stdout; logs go to stderr
```

Claude Code:

```bash
claude mcp add preflight -- npx tsx /abs/path/to/preflight-circuit-breaker/src/mcp/main.ts
```

Claude Desktop (`claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "preflight": {
      "command": "npx",
      "args": ["tsx", "/abs/path/to/preflight-circuit-breaker/src/mcp/main.ts"]
    }
  }
}
```

To allow execution, add `"env": { "PFCB_MCP_ALLOW_EXECUTE": "1" }` to that entry (for Claude Code: `claude mcp add -e PFCB_MCP_ALLOW_EXECUTE=1 preflight -- npx tsx ...`). Leave it out to keep the server check-only.

The configs above are standard MCP client configs. In this repo, only the stdio smoke test below was run; none of these clients were run against it.

## Tools

| Tool | Input | Signs? | Output |
|---|---|---|---|
| `preflight_check` | `mint`, `symbol`, `usd_size`, `rwa_id?` | Never | A short text summary, then JSON: `verdict_kind`, `reasons`, `summary`, `safe_max_usd_size`, `gates[]` (`gate`, `status`, `reasons`, `explanation`, `metrics`), `evidence_hash`, `evidence_url`, `data_source` |
| `execute_if_approved` | same | Only if `PFCB_MCP_ALLOW_EXECUTE=1`, the verdict is `APPROVED`, a signer is configured and the caps allow it | Same fields, plus `settlement` (signature, cluster, explorer URL) or `settlement_note` explaining why nothing settled. When disabled it returns an error result: `execution disabled; set PFCB_MCP_ALLOW_EXECUTE=1` |
| `get_policy` | none | Never | `{ policy }`, the object from `src/policy/policy.ts` |

Input rules: `mint` must match `^[1-9A-HJ-NP-Za-km-z]{32,44}$`, `symbol` is 1-32 characters, `usd_size` is positive and at most 10,000,000, `rwa_id` matches `^[a-z0-9-]{1,80}$`. Invalid input and engine failures come back as MCP error results (`isError: true`) with a short message and no stack trace. The engine fails closed, so an error means "do not trade".

`evidence_url` is a path on the HTTP server (`/api/evidence/<hash>`). The MCP server itself does not serve it. Run `npm start` against the same `DB_PATH` to open it.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `PFCB_MCP_ALLOW_EXECUTE` | MCP server | `1` enables `execute_if_approved` and loads the signer. Anything else leaves it disabled. |
| `COINGECKO_API_KEY`, `COINGECKO_BASE_URL`, `JUPITER_BASE_URL`, `SOLANA_RPC_URL` | data providers | Same as the HTTP server. Never returned in tool output. |
| `DB_PATH` | evidence store | SQLite file for evidence bundles (default `./.data/evidence.db`). |
| `SETTLEMENT_CLUSTER`, `SIGNER_KEYPAIR_PATH`, `VAULT_KEYPAIR_PATH`, `SOLANA_DEVNET_RPC_URL` | signer | Only read when execution is enabled. |
| `MAX_SETTLEMENT_USD`, `DAILY_SETTLEMENT_CAP` | `CircuitBreaker.submit` | Settlement caps. Defaults: $1000 on devnet, $2 on mainnet; 200 per day. |

Error text is scrubbed of configured API keys, RPC URLs and key file paths before it is returned.

## Solana Agent Kit example

This is an illustrative integration example. It has not been run or tested against Solana Agent Kit. Adapt the names to the Agent Kit version you use. It uses the official MCP client SDK to call `preflight_check` and blocks a swap unless the verdict is `APPROVED`.

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const guard = new Client({ name: 'agent-kit-guard', version: '1.0.0' });
await guard.connect(
  new StdioClientTransport({
    command: 'npx',
    args: ['tsx', '/abs/path/to/preflight-circuit-breaker/src/mcp/main.ts'],
  }),
);

export async function guardedSwap(
  params: { mint: string; symbol: string; usdSize: number },
  swap: () => Promise<string>, // your existing Agent Kit swap action, returns a tx signature
) {
  const res = await guard.callTool({
    name: 'preflight_check',
    arguments: { mint: params.mint, symbol: params.symbol, usd_size: params.usdSize },
  });
  const verdict = res.structuredContent as { verdict_kind?: string; safe_max_usd_size?: number | null; summary?: string } | undefined;
  if (res.isError || verdict?.verdict_kind !== 'APPROVED') {
    return {
      executed: false,
      reason: verdict?.summary ?? 'preflight unavailable, failing closed',
      safe_max_usd_size: verdict?.safe_max_usd_size ?? null,
    };
  }
  return { executed: true, signature: await swap() };
}
```

Register `guardedSwap` as a custom tool or plugin action in your agent in place of the raw swap action. In this pattern the agent's own wallet signs the swap after approval. If you want the Circuit Breaker's signer to settle instead, call `execute_if_approved` with `PFCB_MCP_ALLOW_EXECUTE=1`. On devnet that is a demo transfer plus Memo, not a Jupiter swap (see the README's honest scope table).

## What was verified

- `tests/mcp.test.ts` (in-memory MCP transport, fake data source, stub signer): tool list, `get_policy`, an approved and a vetoed `preflight_check`, `execute_if_approved` disabled by default, enabled with a stub signer (`settle` called once for `APPROVED`, zero times for a veto), and rejection of a bad mint.
- One real stdio smoke test: spawned `npx tsx src/mcp/main.ts` with the SDK's `StdioClientTransport`, listed the three tools, called `get_policy`, confirmed `execute_if_approved` refuses by default, and closed the client. The child process exited.
- Not verified: a live `preflight_check` against CoinGecko and Jupiter through MCP, any real settlement through MCP, and any specific MCP client or Solana Agent Kit.
