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
for (const sol of [2, 1, 0.5]) {
  if (bal >= 1 * LAMPORTS_PER_SOL) break;
  for (const rpc of [config.devnetRpc, 'https://api.devnet.solana.com']) {
    try {
      const c = new Connection(rpc, 'confirmed');
      const sig = await c.requestAirdrop(signer.publicKey, sol * LAMPORTS_PER_SOL);
      await c.confirmTransaction(sig, 'confirmed');
      bal = await conn.getBalance(signer.publicKey);
      console.log(`airdropped ${sol} SOL via ${new URL(rpc).host}; balance`, bal / LAMPORTS_PER_SOL);
      break;
    } catch (e) {
      console.log(`airdrop ${sol} SOL via ${new URL(rpc).host} failed:`, (e as Error).message.slice(0, 120));
    }
  }
}
