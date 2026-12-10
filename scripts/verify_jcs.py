#!/usr/bin/env python3
"""Independent check of a Pre-Flight Circuit Breaker evidence record. No code from this repo is used.

  pip install jcs
  python3 scripts/verify_jcs.py <evidence-hash-or-tx-signature> [--base https://preflight.100-49-174-38.sslip.io] [--rpc URL]

1. Downloads the evidence bundle from the server.
2. Canonicalizes the bundle with RFC 8785 (JCS) using the third-party `jcs` package and takes SHA-256.
3. Compares that with the hash the server claims, and (if the bundle was settled) with the Memo stored in the
   Solana transaction, read from a public RPC you choose.
Exit code 0 only if every comparison that could be made matched.
"""
import argparse, hashlib, json, sys, urllib.request

try:
    import jcs
except ImportError:
    sys.exit("missing dependency: pip install jcs")

MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
PUBLIC_RPC = {"devnet": "https://api.devnet.solana.com", "mainnet": "https://api.mainnet-beta.solana.com"}


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "pfcb-verify"}), timeout=20) as r:
        return json.load(r)


def rpc(url, method, params):
    req = urllib.request.Request(url, data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode(), headers={"content-type": "application/json", "user-agent": "pfcb-verify"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def memos_of(tx):
    out = []
    for ix in tx["transaction"]["message"]["instructions"]:
        if ix.get("programId") == MEMO_PROGRAM or ix.get("program") == "spl-memo":
            out.append(ix["parsed"] if isinstance(ix.get("parsed"), str) else str(ix.get("parsed")))
    return out


def onchain_memos(rpc_url, sig):
    res = rpc(rpc_url, "getTransaction", [sig, {"encoding": "jsonParsed", "commitment": "confirmed", "maxSupportedTransactionVersion": 0}]).get("result")
    return None if res is None else memos_of(res)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("id", help="64-hex evidence hash or a transaction signature")
    ap.add_argument("--base", default="https://preflight.100-49-174-38.sslip.io")
    ap.add_argument("--rpc", help="Solana RPC URL (default: public RPC for the record's cluster)")
    a = ap.parse_args()

    ev = get(f"{a.base}/api/evidence/{a.id}")
    claimed = ev["hash"]
    recomputed = hashlib.sha256(jcs.canonicalize(ev["bundle"])).hexdigest()
    ok = recomputed == claimed
    print(f"server hash     : {claimed}\nJCS + SHA-256   : {recomputed}\nbundle matches  : {ok}")

    sig = ev.get("tx_signature")
    if not sig:
        print("not settled     : no transaction, nothing on chain to compare (hash check only)")
    else:
        url = a.rpc or PUBLIC_RPC[ev["cluster"]]
        memos = onchain_memos(url, sig)
        want = f"pfcb:v1:{recomputed}"
        print(f"transaction     : {sig} ({ev['cluster']})\nexplorer        : {ev['explorer_url']}")
        if memos is None:
            print("on-chain memo   : transaction not found on that RPC"); ok = False
        else:
            m = want in memos
            print(f"on-chain memo   : {memos}\nmemo matches    : {m}"); ok = ok and m
    print(("VERIFIED (hash only; not settled on chain)" if not sig else "VERIFIED (hash and on-chain memo)") if ok else "MISMATCH")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
