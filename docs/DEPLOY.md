# Deploy on this VM

The app runs under systemd and is published through a Cloudflare quick tunnel, which needs no inbound ports (the VM's security group only opens SSH).

```bash
npm install && npm run setup:keys
sudo ./deploy/install.sh        # installs pfcb.service + pfcb-tunnel.service, prints the https://*.trycloudflare.com URL
```

- App logs: `sudo journalctl -u pfcb -f`. Tunnel URL: `sudo journalctl -u pfcb-tunnel | grep trycloudflare`.
- A quick-tunnel URL changes when the tunnel restarts. For a stable URL, create a named tunnel on a Cloudflare-managed domain and replace the `ExecStart` in `deploy/pfcb-tunnel.service`.
- Alternative: open TCP 8080 in the instance's security group and set `HOST=0.0.0.0`. Without TLS, browsers treat the page as insecure; the re-hash button still works because `shared/canonical.js` has a pure-JS SHA-256 fallback.
- AWS: the instance role on this VM has no permissions for Lambda, API Gateway, CloudFront, S3, DynamoDB, EC2 security groups or IAM (all calls return AccessDenied), so an AWS-hosted proxy could not be created from here.
- Keys: `keys/signer.json` is chmod 600 and gitignored. Rotate the CoinGecko, Helius and LLM keys after the hackathon.
