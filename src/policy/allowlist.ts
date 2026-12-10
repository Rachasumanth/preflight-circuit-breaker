/**
 * Holders that are exempt from the concentration count. Every entry needs a cited source.
 *
 * Why an address-level exemption is safe against abuse: it exempts one specific address that the token's deployer
 * does not control. An attacker who names this address as an authority on a scam mint exempts nothing of theirs,
 * because the attacker's own wallet is still counted. Tokens sent to this address are controlled by the issuer.
 */
export interface AllowlistEntry {
  address: string;
  kind: 'tokenized_stock_issuer';
  label: string;
  sources: string[];
  /** Honest note on how strong the identification is. */
  confidence: string;
}

export const HOLDER_ALLOWLIST: AllowlistEntry[] = [
  {
    address: 'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS',
    kind: 'tokenized_stock_issuer',
    label: 'xStocks minter / issuer inventory',
    sources: [
      'Dune query "xStock Holder" (dune.com/queries/5444323) labels this address "xStock Minter" and excludes it from holder analysis.',
      'On-chain (getAccountInfo, 2026-12-10): it is the scaledUiAmountConfig authority of the TSLAx (XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB) and AAPLx (XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp) Token-2022 mints.',
      'On-chain (getTokenAccountsByOwner, 2026-12-10): it owns 4,495 Token-2022 accounts across many xStocks mints.',
      'xStocks developer docs (docs.xstocks.fi/developers) confirm Solana xStocks are Token-2022 with the Scaled UI extension.',
    ],
    confidence: 'Community-labelled (Dune) and corroborated on-chain. Not listed in the xStocks docs themselves.',
  },
];

/** Addresses that can never be spent from (burn sinks). Counting them as holders would veto any token with burned supply. */
export const BURN_SINKS: Record<string, string> = {
  '1nc1nerator11111111111111111111111111111111': 'Solana incinerator (tokens sent here are destroyed)',
};
