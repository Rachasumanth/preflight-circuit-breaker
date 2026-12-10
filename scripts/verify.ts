// CLI twin of the UI's "Re-Hash & Verify Against Onchain Memo" button.
// Usage: npm run verify -- <evidence-hash | tx-signature> [base-url]
import '../src/core/config.js';
import { canonicalize, memoFor, sha256Hex } from '../shared/canonical.js';
import { fetchMemo } from '../src/evidence/chain.js';

const [id, base = process.env.PFCB_URL ?? 'http://127.0.0.1:8080'] = process.argv.slice(2);
if (!id) {
  console.error('usage: npm run verify -- <evidence-hash | tx-signature> [base-url]');
  process.exit(2);
}
const ev = (await (await fetch(`${base}/api/evidence/${id}`)).json()) as any;
if (!ev.bundle) {
  console.error('evidence not found');
  process.exit(2);
}
const local = await sha256Hex(canonicalize(ev.bundle));
console.log('bundle hash recomputed locally :', local);
console.log('expected memo                  :', memoFor(local));
let ok = local === ev.hash;
if (ev.tx_signature) {
  const m = await fetchMemo(ev.tx_signature, ev.cluster); // talks to Solana RPC directly, not through the server
  console.log('onchain memo(s)                :', m.found ? m.memos : 'tx not found');
  ok = ok && m.found && m.memos.includes(memoFor(local));
} else console.log('no transaction linked (verdict did not settle)');
console.log(ok ? 'VERIFIED' : 'MISMATCH');
process.exit(ok ? 0 : 1);
