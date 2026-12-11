# Deployment

Public URL: **https://preflight.100-49-174-38.sslip.io** (AWS host, Caddy terminates HTTPS and proxies to `127.0.0.1:8080`, SSE flush on).

## How it runs
- systemd unit `preflight` on the host, working directory `/srv/preflight`, `EnvironmentFile=/etc/longtail/preflight.env` (mode 600), signer key at `/srv/preflight/keys/` (mode 600).
- `TRUST_PROXY=1`: the server trusts exactly one proxy hop (Caddy) to determine the client IP for rate limits. It does not read `cf-connecting-ip` or any other client-supplied header.
- The evidence database lives in `/srv/preflight/.data/` and is never overwritten by a deploy.

## Redeploy
```bash
~/manager/deploy/preflight.sh                 # rsync the tree, restart, wait for /api/health = 200
~/manager/deploy/preflight.sh --sync-secrets  # also re-copy .env and keys/ (only when they changed)
```

## Check it
```bash
curl -s https://preflight.100-49-174-38.sslip.io/api/health
```
Look at `signer_balance_sol`: when it is 0 the signer cannot pay fees and approved verdicts are stored without settlement.

## From scratch on another host
Node 22.13 or newer, `npm ci`, copy `.env` and `keys/` (see `.env.example`), run `npm start` behind any HTTPS reverse proxy that appends the client address to `X-Forwarded-For` and does not pass client-supplied values through, and set `TRUST_PROXY=1`. Without a proxy leave `TRUST_PROXY` unset.

## Settlement cap defaults
Devnet: $50,000 per order (the transfer is a demo notional to our own vault, `DEMO_LAMPORTS_PER_USD`=100). Mainnet: $2. Override with `MAX_SETTLEMENT_USD`. `/api/preflight` can settle only with `PFCB_ADMIN_TOKEN`.

## Autonomous watcher
Starts with the server when `NODE_ENV=production` (the systemd unit sets it); `WATCHER_ENABLED=0` turns it off, `WATCHER_INTERVAL_MIN` changes the interval. State is in the SQLite database (`auto_runs`), so a redeploy keeps the schedule. Status: `GET /api/auto/status`; runs: `GET /api/auto/runs`. Devnet spend is capped at 0.5 SOL and the watcher will not run if the signer holds under 2 SOL.
