// Creates the signer + settlement-vault keypairs (gitignored, chmod 600) and tops up the signer from the devnet faucet.
import '../src/core/config.js';
import { Connection, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { config } from '../src/core/config.js';
import { ensureKeypair } from '../src/signer/keys.js';

const signer = ensureKeypair(config.signerPath);
const vault = ensureKeypair(config.vaultPath);
console.log('signer pubkey:', signer.publicKey.toBase58());
console.log('vault  pubkey:', vault.publicKey.toBase58());
const conn = new Connection(config.devnetRpc, 'confirmed');
let bal = await conn.getBalance(signer.publicKey);
console.log('devnet balance:', bal / LAMPORTS_PER_SOL, 'SOL');
// The public devnet faucet is closed, so try each endpoint once and then explain the manual route.
if (bal < 1 * LAMPORTS_PER_SOL) {
  let funded = false;
  for (const rpc of new Set([config.devnetRpc, 'https://api.devnet.solana.com'])) {
    try {
      const c = new Connection(rpc, 'confirmed');
      const sig = await c.requestAirdrop(signer.publicKey, 2 * LAMPORTS_PER_SOL);
      await c.confirmTransaction(sig, 'confirmed');
      bal = await conn.getBalance(signer.publicKey);
      console.log(`airdropped 2 SOL via ${new URL(rpc).host}; balance`, bal / LAMPORTS_PER_SOL);
      funded = true;
      break;
    } catch (e) {
      console.log(`airdrop via ${new URL(rpc).host} not available:`, (e as Error).message.slice(0, 90));
    }
  }
  if (!funded) {
    console.log('\nNo automatic airdrop worked (the public devnet faucet is closed). To settle trades on devnet, send devnet SOL to:');
    console.log('  ', signer.publicKey.toBase58(), '\n  via https://faucet.solana.com (GitHub login). Verdicts work without it; settlement is skipped.');
  }
}
