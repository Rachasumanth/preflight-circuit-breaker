#!/usr/bin/env bash
# Runs the on-chain settlement tests against a throwaway local validator, then stops it.
# Needs solana-test-validator (Agave). Override the binary with SOLANA_TEST_VALIDATOR=/path/to/solana-test-validator.
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="${SOLANA_TEST_VALIDATOR:-$(command -v solana-test-validator || echo "$HOME/dev-tools/agave/solana-release/bin/solana-test-validator")}"
[ -x "$BIN" ] || { echo "solana-test-validator not found. Install Agave tools or set SOLANA_TEST_VALIDATOR." >&2; exit 2; }
PORT="${LOCAL_VALIDATOR_PORT:-8899}"
if curl -s -m 1 -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "http://127.0.0.1:$PORT" | grep -q '"ok"'; then
  echo "a validator is already listening on $PORT; refusing to reuse or stop it." >&2; exit 3
fi
LEDGER="$(mktemp -d /tmp/pfcb-ledger.XXXXXX)"
"$BIN" --reset --ledger "$LEDGER" --rpc-port "$PORT" --bind-address 127.0.0.1 --quiet >"$LEDGER/validator.log" 2>&1 &
VPID=$!
cleanup() { kill "$VPID" 2>/dev/null || true; wait "$VPID" 2>/dev/null || true; rm -rf "$LEDGER"; }
trap cleanup EXIT
for i in $(seq 1 60); do
  curl -s -m 1 -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' "http://127.0.0.1:$PORT" | grep -q '"ok"' && break
  kill -0 "$VPID" 2>/dev/null || { echo "validator exited early:"; tail -5 "$LEDGER/validator.log"; exit 4; }
  sleep 1
done
LOCAL_VALIDATOR_URL="http://127.0.0.1:$PORT" npx vitest run tests/settlement.test.ts --reporter=verbose --testTimeout="${CHAIN_TEST_TIMEOUT_MS:-60000}"
