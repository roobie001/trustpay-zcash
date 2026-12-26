# TrustPay Zcash Shielded Relayer (`zingo-cli`)

Dockerized HTTP microservice wrapping ZingoLabs' official Rust lightclient (`zingo-cli`) to verify incoming shielded deposits and broadcast real **Orchard / Sapling (`z-to-z`)** payouts for both **Zcash Testnet (`TAZ`)** and **Zcash Mainnet (`ZEC`)**.

## Why This Exists

Pure JavaScript / Node.js serverless runtimes (such as Vercel functions) cannot generate Zcash Halo 2 (Orchard) or Groth16 (Sapling) zero-knowledge proofs within stateless function memory/bundle limits. This service runs `zingo-cli` inside a persistent Docker container, connects to `lightwalletd`, and exposes authenticated HTTP endpoints to TrustPay's Next.js backend.

## Endpoints

- `GET /health` — Unauthenticated liveness & wallet configuration check.
- `GET /api/vault-info?network=testnet|mainnet` — Syncs and returns the Escrow Vault's Unified (`utest1...`/`u1...`), Sapling (`ztestsapling1...`/`zs1...`), and transparent addresses plus spendable balance in zatoshis.
- `POST /api/verify-deposit` — Syncs and inspects shielded notes/transactions to confirm an order deposit arrived at the vault.
- `POST /api/release` — Syncs, checks spendable shielded balance, builds Halo 2 / Sapling zero-knowledge proofs via `zingo-cli quicksend`, and broadcasts the real payout transaction to `toAddress` (`utest1...`, `u1...`, `ztestsapling1...`, `zs1...`, or transparent).

All `/api/*` endpoints require header:

```
Authorization: Bearer <ZCASH_SHIELDED_RELAYER_TOKEN>
```

---

### Security & Database Verification Variables

- `ZCASH_RELAYER_VERIFY_DB=true` — Enables mandatory server-side verification in `POST /api/release` against Supabase (`escrow_orders` must exist, be in `DISPATCHED` status with matching `vendor_address`, `network`, and exact `expected_amount_zatoshis`, and not already released). Requires:
  - `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`)
  - `SUPABASE_SERVICE_ROLE_KEY`
- Rate limiting (in-memory per-IP middleware):
  - `ZCASH_RELAYER_RATE_LIMIT_WINDOW_MS` (default `60000`)
  - `ZCASH_RELAYER_RATE_LIMIT_MAX` (default `180` req/window on general endpoints)
  - `ZCASH_RELAYER_RELEASE_RATE_LIMIT_MAX` (default `20` req/window on `/api/release`)

### Restricting Public Network Access to the Relayer

Because the relayer holds the hot `zingo-wallet.dat` spending keys, do **not** rely solely on Bearer auth in production:

1. **Same-platform Private Networking (if Next.js moves to Railway):** Disable the public Railway domain (`Settings → Networking → Remove Public Domain`) and connect via `<service>.railway.internal:7860` so `/api/*` is unreachable from the internet.
2. **Vercel -> Railway Hybrid Hosting:** Since Vercel serverless functions cannot reach `.railway.internal` without a mesh VPN:
   - Place Cloudflare Proxy / Cloudflare Zero Trust (or an edge firewall) in front of the relayer subdomain and require an upstream origin secret header (or mTLS client certificate) injected only by your Next.js server / proxy, **or**
   - Restrict Vercel outbound traffic through a static egress IP (Vercel Static IPs / Secure Compute) and allowlist only those egress IPs on your reverse proxy / firewall in front of Railway, leaving only `GET /health` accessible for Railway healthchecks.
3. **Secret Hygiene:** Rotate `ZCASH_SHIELDED_RELAYER_TOKEN` (`openssl rand -hex 32`), keep `TRUSTPAY_WEBHOOK_SECRET` distinct from `ZCASH_SHIELDED_RELAYER_TOKEN`, and never expose relayer URLs via `NEXT_PUBLIC_*`.

---

## Option A: Deploy to Hugging Face Spaces (Free Docker Hosting, 2 Minutes)

1. Go to [huggingface.co/new-space](https://huggingface.co/new-space).
2. Choose **Space SDK: Docker** (Blank template), **Hardware: CPU basic (16 GB RAM)**, and set Visibility to **Private** (or Public — endpoints are protected by your Bearer token).
3. Push the contents of `zcash-shielded-relayer/` (`Dockerfile`, `package.json`, `server.js`, `.dockerignore`) to your Space repo (`app_port: 7860` is already exposed by `Dockerfile`).
4. In **Space Settings → Variables and Secrets**, add **Secrets**:
   - `ZCASH_SHIELDED_RELAYER_TOKEN` — Strong random secret (`openssl rand -hex 32`)
   - `ZCASH_TESTNET_VAULT_SEED` — 24-word mnemonic phrase for Testnet Escrow Vault
   - `ZCASH_TESTNET_VAULT_BIRTHDAY` — Testnet block height when the vault wallet was created (speeds up initial sync!)
   - `ZCASH_MAINNET_VAULT_SEED` — 24-word mnemonic phrase for Mainnet Escrow Vault *(optional if only running Testnet first)*
   - `ZCASH_MAINNET_VAULT_BIRTHDAY` — Mainnet block height when the vault wallet was created
   - Optional overrides:
     - `ZCASH_TESTNET_LIGHTWALLETD_URL=https://testnet.zec.rocks:443`
     - `ZCASH_MAINNET_LIGHTWALLETD_URL=https://zec.rocks:443`
5. Wait for the Docker build to finish, then copy your Space direct URL (`https://<your-user>-<your-space>.hf.space`) into TrustPay's `.env.local` / Vercel env vars as `ZCASH_SHIELDED_RELAYER_URL`.
6. Fetch your vault's real Unified Address once deployed:
   ```bash
   curl -H "Authorization: Bearer YOUR_TOKEN" \
     "https://<your-space>.hf.space/api/vault-info?network=testnet"
   ```

---

## Option B: Run Locally with Docker

```bash
cd zcash-shielded-relayer
docker build -t trustpay-zcash-relayer .

docker run -d \
  --name trustpay-zcash-relayer \
  -p 7860:7860 \
  -v trustpay_zingo_data:/data \
  -e ZCASH_SHIELDED_RELAYER_TOKEN="replace_with_long_random_secret" \
  -e ZCASH_TESTNET_VAULT_SEED="your twenty four word testnet mnemonic phrase here" \
  -e ZCASH_TESTNET_VAULT_BIRTHDAY="3100000" \
  -e ZCASH_TESTNET_LIGHTWALLETD_URL="https://testnet.zec.rocks:443" \
  -e ZCASH_MAINNET_VAULT_SEED="your twenty four word mainnet mnemonic phrase here" \
  -e ZCASH_MAINNET_VAULT_BIRTHDAY="2700000" \
  -e ZCASH_MAINNET_LIGHTWALLETD_URL="https://zec.rocks:443" \
  trustpay-zcash-relayer
```

Verify health:

```bash
curl http://localhost:7860/health
```
