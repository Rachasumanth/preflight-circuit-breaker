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

The configs above are standard MCP client configs. The official MCP Inspector CLI and `kiro-cli` were run against this server (see "What was verified" below, with transcripts); Claude Code, Claude Desktop and Cursor were not.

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
| `MAX_SETTLEMENT_USD`, `DAILY_SETTLEMENT_CAP` | `CircuitBreaker.submit` | Settlement caps. Defaults: $50,000 on devnet (the transfer is a demo notional to our own vault), $2 on mainnet; 200 per day. |

Error text is scrubbed of configured API keys, RPC URLs and key file paths before it is returned.

## Solana Agent Kit plugin (run, with one stub)

`integrations/solana-agent-kit/` is a real plugin for [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) 2.0.10, written against the installed package's `Plugin` and `Action` types (`{ name, methods, actions, initialize }`, zod schema, handler). It calls the Circuit Breaker's read-only HTTP API (`POST /api/preflight`), so it needs no key. It adds:

- an action `PREFLIGHT_CHECK` that Agent Kit exposes to LLM agents (also as an OpenAI-style tool through `createOpenAITools`), and
- a method `guardedSwap(params, swap)`: your swap function is called only when the verdict is `APPROVED`; a `REFUSED_OVERSIZE` result is retried once at `safe_max_usd_size`; a veto, an unverifiable result or an error means the swap is never called.

```js
import { SolanaAgentKit, KeypairWallet } from 'solana-agent-kit';
import PreflightPlugin from './plugin.mjs';

const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(PreflightPlugin);
const r = await agent.methods.guardedSwap({ mint, symbol: 'Bonk', usd_size: 1000 }, (usd) => yourExistingSwap(usd));
```

**What was run** (`docs/transcripts/solana-agent-kit-plugin.txt`, `cd integrations/solana-agent-kit && npm i && node demo.mjs`): a real `SolanaAgentKit` instance, the plugin registered through `.use()`, `executeAction` and `createOpenAITools` called, against the deployed Circuit Breaker. XAUT was vetoed (`DORMANT_POOL`, `NO_EXIT_ROUTE`) and the swap function was never called; Bonk was approved and called; a $40,000 WIF order was cut to a safe size (about $31k, varies with the market) before the swap was called.

**What was not run:** the swap in that demo is a stub that records its input, because no wallet here holds mainnet funds. A real Agent Kit swap action (`trade`) was not wired in or executed. The plugin was not run inside an LLM-driven Agent Kit agent loop; an LLM agent driving the same checks is shown through MCP below.

## What was verified

| Client | What ran | Record |
|---|---|---|
| Official MCP Inspector CLI (`@modelcontextprotocol/inspector` 2.18.0) | `tools/list`, a live `preflight_check` (Bonk approved), a live `preflight_check` (XAUT vetoed), and `execute_if_approved` refusing because execution is disabled | `docs/transcripts/mcp-inspector-cli.txt` |
| `kiro-cli` 3.10.2, an AI agent | Asked to check XAUT and Bonk before trading, it called `preflight_check` twice, reported XAUT as not safe (`DORMANT_POOL`, `NO_EXIT_ROUTE`, "you could buy it but not leave") and Bonk as approved with its caveat, and used no other tool | `docs/transcripts/mcp-kiro-cli.txt`, config in `mcp-kiro-cli.config.json` |
| `tests/mcp.test.ts` | 11 tests with fake data sources | `npm test` |

Both live runs used the working-tree server against live CoinGecko and Jupiter data.

Not verified: `execute_if_approved` signing through MCP with the flag on (only a stub signer in tests), Claude Code, Claude Desktop and Cursor (the config snippets above follow their documented format but were not run), and any mainnet settlement.
