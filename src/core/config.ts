import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '..', '..');

/** Minimal .env loader (no dependency). Real environment variables win. */
export function loadEnv(file = resolve(ROOT, '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

loadEnv();

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

const cluster = (process.env.SETTLEMENT_CLUSTER ?? 'devnet') as 'devnet' | 'mainnet';

export const config = {
  coingeckoKey: process.env.COINGECKO_API_KEY ?? '',
  coingeckoBase: process.env.COINGECKO_BASE_URL ?? 'https://pro-api.coingecko.com/api/v3',
  jupiterBase: process.env.JUPITER_BASE_URL ?? 'https://lite-api.jup.ag/swap/v1',
  mainnetRpc: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
  devnetRpc: process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com',
  cluster,
  signerPath: resolve(ROOT, process.env.SIGNER_KEYPAIR_PATH ?? './keys/signer.json'),
  vaultPath: resolve(ROOT, process.env.VAULT_KEYPAIR_PATH ?? './keys/vault.json'),
  llmBase: process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1',
  llmKey: process.env.LLM_API_KEY ?? '',
  llmModel: process.env.LLM_MODEL || 'openai/gpt-oss-120b',
  port: num(process.env.PORT, 8080),
  host: process.env.HOST ?? '127.0.0.1',
  dbPath: resolve(ROOT, process.env.DB_PATH ?? './.data/evidence.db'),
  /** Devnet demo notional: lamports transferred per USD of approved order. */
  lamportsPerUsd: num(process.env.DEMO_LAMPORTS_PER_USD, 100),
  /** Hard caps protecting the public arena. */
  // Mainnet default is deliberately tiny: a public arena must not be able to size a real swap.
  // Devnet: the transfer is a demo notional to our own vault, so the cap only has to cover the engine's $50k ladder top.
  maxSettlementUsd: num(process.env.MAX_SETTLEMENT_USD, cluster === 'mainnet' ? 2 : 50000),
  /** If set, /api/preflight may settle only when the caller sends this value in x-pfcb-admin. */
  adminToken: process.env.PFCB_ADMIN_TOKEN ?? '',
  dailySettlementCap: num(process.env.DAILY_SETTLEMENT_CAP, 200),
  llmRunsPerIpPerMin: num(process.env.LLM_RUNS_PER_IP_PER_MIN, 2),
  llmRunsPerDay: num(process.env.LLM_RUNS_PER_DAY, 300),
  maxConcurrentRuns: num(process.env.MAX_CONCURRENT_RUNS, 2),
  apiReqPerIpPerMin: num(process.env.API_REQ_PER_IP_PER_MIN, 120),
  cgRps: num(process.env.CG_RPS, 6),
  trustProxy: process.env.TRUST_PROXY === '1',
};

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
