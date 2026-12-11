# Demo script (final video, 2:02)

Voice: ElevenLabs "Eric" (`eleven_multilingual_v2`). Narration is 1676 characters in total (budget 2300) and was synthesized once; clips are cached by text. Captions are burned in. Browser scenes are recorded from the deployed site (https://preflight.100-49-174-38.sslip.io); the hook uses numbers read from the captured XAUT snapshot, so every number spoken is on screen.

Source of truth: `docs/video/script.json` (narration) and `docs/video/scenes.final.json` (what is on screen and when). Renderer: `docs/video/final.mjs`.

| # | Narration | On screen |
|---|---|---|
| 1 | Nearly nine hundred million dollars of liquidity. Twenty trades in a day. And no way to sell. | Full-screen facts appear one by one: the token's advertised liquidity, its trade count and traders, and "0 routes to sell". Numbers come from the captured XAUT snapshot. |
| 2 | This is a real token, captured earlier today. The ticker matches. The holders are spread out. An unguarded agent would buy it, and then be stuck holding it, because Jupiter has no route out. A price check will not catch that. Only a test of the exit will. | Replay of the same token in the arena. Highlighted as spoken: the matching ticker, the spread-out holders, then "no route to sell" and "You could buy it but not leave." |
| 3 | Pre-Flight Circuit Breaker sits between an AI agent and its wallet. It holds the key, not the agent. Before any trade it checks live CoinGecko and Jupiter data, then signs or refuses. | The live page header: "key-holding guardrail" and "The agent never holds the key" highlighted. |
| 4 | Here a live agent is told to buy forty thousand dollars of dogwifhat. The Circuit Breaker refuses, and returns the largest size it can verify. That number is a lower bound, and the card says how tight it is. | Live data, LLM agent: the full REFUSED_OVERSIZE card with the safe size and the "lower bound, within N% of the true limit" highlighted. |
| 5 | The agent re-plans to that size and is approved. The Circuit Breaker signs and settles on Solana devnet. It is a demo transfer, so no tokens change hands. | The re-plan, the approval, the "Settled ... on devnet" line and the agent's sentence "devnet demo transfer settled (nothing bought)". |
| 6 | The settlement is one atomic transaction. A memo carries the hash of the exact data that cleared the trade. | The settlement as returned by the public devnet RPC: memo with the evidence hash and the transfer in one transaction, `"err": null` highlighted. |
| 7 | This button recomputes that hash in your browser and compares it with the memo on chain. A separate Python script gets the same answer. | Evidence page for that same transaction; Re-Hash & Verify turns green: "bundle hash equals the onchain Memo". |
| 8 | Now try it yourself. Paste any Solana token. | The direct check form on the live page; the gold token's address and ticker are typed in and Check is pressed. |
| 9 | The same gold token, checked live a few hours later. Still blocked, with the reason. | The live result for that token: VETO_TOXIC, with the TVL-to-volume ratio and "no route to sell" highlighted. |
| 10 | It also works on its own. Every thirty minutes an agent screens trending and new pools, and settles what is safe. Each run is listed with its evidence. | The "Autonomous runs" feed: scheduled runs, planner labels, verdicts, devnet transaction and evidence links. |
| 11 | And any agent can call it through MCP. Here an AI agent in kiro-cli calls it, and reports that same token as not safe. | The recorded kiro-cli session: the agent calls preflight_check and reports the token as not safe. |
| 12 | Agents will move real money. They need a gate that cannot be talked out of a veto. Try it at the address on screen. The code is public on GitHub. | End card: the live URL and the GitHub repository, with CoinGecko attribution and the demo-transfer disclosure. |

## Rules
- Every number spoken is on screen and comes from the live site or a captured real snapshot. The live scene's safe size changes on each run, so it is highlighted but never spoken.
- Say "devnet demo transfer", never "swap" or "bought". No hype words.
- If the live scene shows the scripted fallback, the render warns and the scene must be redone; it is never called an LLM run.
- Solana Explorer blocks automated browsers, so the transaction scene shows the raw devnet RPC response.
