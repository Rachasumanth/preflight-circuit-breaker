# Demo script (target about 2:30, limit 3:00)

The submitted video is rendered from `scenes.json` (kept with the handover files): browser scenes recorded from the deployed site, a title card, a page showing the settlement transaction as returned by the public devnet RPC, and the recorded `kiro-cli` MCP session rendered from `docs/transcripts/mcp-kiro-cli.txt`. Every number on screen comes from the live site or a recorded transcript. The narration is an AI voice (AWS Polly).

URL for every browser scene: **https://preflight.100-49-174-38.sslip.io**

## Before recording
1. `curl -s https://preflight.100-49-174-38.sslip.io/api/health` shows `ok:true`, an `llm`, `replay_incidents: 8`, and `signer_balance_sol` above 0.
2. The live-agent scene uses the market and an LLM, so wording and the safe size change on every run. Check the output frames each time.
3. Keep `.env` and `keys/` off screen.

## Scenes
| # | On screen | Narration (summary) |
|---|---|---|
| 1 | Title card: one-line pitch, who it is for | What it is and who it is for, in the first 8 seconds. |
| 2 | Replay: **XAUT** (Tether Gold). Highlight "$889,747,044", "18 trades" and "You could buy it but not leave." | The failure mode: huge advertised TVL, almost no trading, no way to sell. The Circuit Breaker vetoes it. |
| 3 | Replay: **TSLAx** approved. Highlight the issuer-authority note and the Jupiter vs CoinGecko price | It approves what is safe, and says what it noticed. |
| 4 | Live data: **Oversized order**, LLM agent running | A live agent is told to buy $40,000 of WIF. |
| 5 | The full `REFUSED_OVERSIZE` card, `safe_max_usd_size` and "a lower bound, within N% of the true limit" highlighted | The refusal and the safe size, labelled as a lower bound. |
| 6 | The re-plan, approval and "Settled ... on devnet" line | The agent re-plans, is approved, and the Circuit Breaker settles; the model never holds the key. |
| 7 | The settlement as returned by `getTransaction` on the devnet RPC: Memo and transfer in one transaction, `err: null` highlighted | One atomic transaction; the memo carries the evidence hash. Solana Explorer blocks automated browsers, so the page shows the raw RPC response; the Explorer link is in the arena. |
| 8 | Evidence for that same transaction, **Re-Hash & Verify** | The browser recomputes the hash and matches the on-chain memo. |
| 9 | **Autonomous runs** feed | The agent runs by itself every 30 minutes; each run shows whether the LLM or the scripted fallback decided. |
| 10 | Recorded `kiro-cli` session using the MCP tool, "not safe to trade" and "You could buy it but not leave." highlighted | Any agent can use it as a guardrail through MCP. |
| 11 | End card with URLs and attribution | CoinGecko attribution; settlement is a devnet demo transfer. |

## Rules for the narration
- No venue counts ("76 venues" was an overclaim; the TSLAx data has 100 tickers from 56 markets).
- Say "devnet demo transfer", not "swap".
- Do not say "partnered with" or "official data partner" about CoinGecko.
- If the live scene shows the scripted fallback, say so; do not call it an LLM run.
