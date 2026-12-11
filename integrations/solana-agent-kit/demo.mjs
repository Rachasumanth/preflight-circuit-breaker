// Runs the plugin inside a real SolanaAgentKit instance, through Agent Kit's own plugin registry, action executor and tool factory.
// The wallet is a throwaway keypair with no funds, and the "swap" is a stub that records whether it was called.
import { Keypair } from '@solana/web3.js';
import { KeypairWallet, SolanaAgentKit, createOpenAITools, executeAction } from 'solana-agent-kit';
import PreflightPlugin, { preflightAction } from './plugin.mjs';

const RPC = 'https://api.devnet.solana.com';
const agent = new SolanaAgentKit(new KeypairWallet(Keypair.generate(), RPC), RPC, {}).use(PreflightPlugin);
console.log('SolanaAgentKit created; plugin registered. Actions:', agent.actions.map((a) => a.name).join(', '));
console.log('Methods on agent.methods:', Object.keys(agent.methods).join(', '));
const tools = createOpenAITools(agent, agent.actions);
console.log('As an OpenAI tool:', tools.map((t) => t.function?.name ?? t.name).join(', '), '\n');

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const XAUT = 'BqqwjLdgXzNErmpayZ3AahXNfAq9jGdcPLtjFLeNzVAK';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

console.log('1) executeAction(PREFLIGHT_CHECK) for XAUT $1000');
console.log(JSON.stringify(await executeAction(preflightAction, agent, { mint: XAUT, symbol: 'XAUT', usd_size: 1000 }), null, 2).slice(0, 700), '\n');

let calls = [];
const swap = async (usd) => { calls.push(usd); return { note: 'stub swap (no funds); would swap $' + usd }; };
for (const [label, p] of [['Bonk $1000', { mint: BONK, symbol: 'Bonk', usd_size: 1000 }], ['XAUT $1000', { mint: XAUT, symbol: 'XAUT', usd_size: 1000 }], ['WIF $40000', { mint: WIF, symbol: 'WIF', usd_size: 40000 }]]) {
  calls = [];
  const r = await agent.methods.guardedSwap(p, swap);
  console.log(`2) guardedSwap ${label}: executed=${r.executed} swap called with ${JSON.stringify(calls)} | final verdict ${r.verdict.verdict_kind} ${r.verdict.reasons.join(',')}`);
}
