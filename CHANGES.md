# TrustPay Security Fixes (`security-fixes` branch)

Branch: `security-fixes` (`main` untouched).
Protected Zcash files (`lib/zcash-verifier.ts`, `lib/zcash-payout.ts`, `lib/zcash-config.ts`, `lib/zcash.ts`, `zcash-shielded-relayer/adapter/src/main.rs`) and `.env` files were **not** modified.

---

## Summary of Commits & Fixes (Applied in Order)

### Fix 1 — Commit `e992387`: Require `x-seller-token` & minimal fields on `GET /api/seller/orders`
- **What changed:**
  - `GET /api/seller/orders` now strictly requires a 64-hex `x-seller-token` header (`401` if missing or invalid), returns only orders belonging to `seller_id`, and selects minimal non-PII fields (`id`, `item_title`, `amount`, `delivery_fee`, `status`, `payment_status`, `network`, `created_at`, `deposit_txid`, `fund_txid`, `release_txid`, `escrow_vault_address`, `vendor_address`, plus sanitized `delivery_notes` containing only `network`, `payout_status`, and `payout_explorer_url`).
  - Updated `components/SellerDashboard.tsx` to remove unauthenticated phone/address ledger lookup and direct browser Supabase fallback, adding an `"Unlock Seller Ledger"` Device Sync Link / token prompt when no local token is stored.
- **Files changed:**
  - `app/api/seller/orders/route.ts`
  - `components/SellerDashboard.tsx`
- **How to test:**
  - `curl -i https://<your-app>/api/seller/orders?lookup=test` -> expects `401 Unauthorized`.
  - `curl -i -H "x-seller-token: <64-hex-seller-token>" https://<your-app>/api/seller/orders` -> expects `200` with only that seller's orders and zero `buyer_name`, `buyer_phone`, `buyer_address`, or `seller_phone`.

### Fix 2 — Commit `0cabd95`: Remove `anon` RLS policies & route all browser Supabase access through server APIs
- **What changed:**
  - Added `GET /api/orders/[id]` (`app/api/orders/[id]/route.ts`) and shared server redaction helper (`lib/order-read-auth.ts`) using `getSupabaseAdmin()` (`SUPABASE_SERVICE_ROLE_KEY`). Public/unauthenticated reads strip `buyer_name`, `buyer_phone`, `buyer_address`, `seller_phone`, `doorstep_address`, `landmark`, `dispute_thread`, and `submitted_txid`; authorized seller reads keep buyer PII masked while `status === "PENDING_PAYMENT"`.
  - Updated `GET /api/orders/[id]/status` (`app/api/orders/[id]/status/route.ts`) and `GET/POST /api/orders/[id]/verify-payment` (`app/api/orders/[id]/verify-payment/route.ts`) to strip PII from unauthenticated responses.
  - Updated `app/pay/[id]/page.tsx` to use `getSupabaseAdmin()` only (removed public `supabase` fallback) and pass redacted initial order props.
  - Removed all runtime `supabase` client queries and Postgres Realtime subscriptions from `app/order/[id]/page.tsx`, `app/pay/[id]/pay-client.tsx`, `components/SellerDashboard.tsx`, and `components/RecentDeals.tsx` (SSE `/api/orders/[id]/events` and API polling continue handling real-time updates).
  - Updated `"Sync from Another Device"` (`components/RecentDeals.tsx`) to restore deals via Seller Device Sync Link / token or Buyer Release / Order Link instead of unauthenticated phone/Zcash-address queries.
  - Removed `anon SELECT` / `UPDATE` policies in `supabase/schema.sql` and created standalone migration `supabase/migrations/20261222_remove_anon_rls.sql`.
- **Files changed:**
  - `lib/order-read-auth.ts` *(new)*
  - `app/api/orders/[id]/route.ts` *(new)*
  - `app/api/orders/[id]/status/route.ts`
  - `app/api/orders/[id]/verify-payment/route.ts`
  - `app/order/[id]/page.tsx`
  - `app/pay/[id]/page.tsx`
  - `app/pay/[id]/pay-client.tsx`
  - `components/RecentDeals.tsx`
  - `components/SellerDashboard.tsx`
  - `supabase/schema.sql`
  - `supabase/migrations/20261222_remove_anon_rls.sql` *(new)*
- **How to test:**
  - Query `<NEXT_PUBLIC_SUPABASE_URL>/rest/v1/sellers?select=*` and `/rest/v1/escrow_orders?select=*` using `apikey: <NEXT_PUBLIC_SUPABASE_ANON_KEY>` after applying the migration -> both return `[]` (empty due to RLS).
  - Load `/pay/[id]` and `/order/[id]` in browser Network tab -> zero requests to `*.supabase.co`; all order data loads from `/api/orders/[id]`.

### Fix 3 — Commit `532c97b`: Store and compare SHA-256 hashes (`seller_token_hash`) & never return `seller_secret_token`
- **What changed:**
  - `POST /api/seller` (when creating a new seller profile) generates a random 64-hex token server-side, stores only `seller_token_hash` (`sha256:<hex>`), sets `seller_secret_token: null`, and returns the raw token once as top-level `issuedToken`.
  - `POST /api/seller` (profile update) and `GET /api/seller?token=...` hash the presented token and compare with `timingSafeEqual` against `seller_token_hash`, returning only public seller columns (never `seller_secret_token` or `seller_token_hash`).
  - Updated `app/api/orders/route.ts`, `app/api/seller/orders/route.ts`, `app/api/orders/[id]/verify-seller/route.ts`, and `authorizeOrderActor` in `lib/escrow-store.ts` to compare hashed tokens strictly (`seller_token_hash`).
  - Updated `Seller` type in `lib/supabase.ts` and client token handling in `components/create-escrow-modal.tsx`.
  - Created standalone SQL migration `supabase/migrations/20261222_hash_seller_tokens.sql` to add `seller_token_hash`, backfill hashes from existing `seller_secret_token` rows, drop `NOT NULL`, and null out plaintext `seller_secret_token`.
- **Files changed:**
  - `app/api/seller/route.ts`
  - `app/api/seller/orders/route.ts`
  - `app/api/orders/route.ts`
  - `app/api/orders/[id]/verify-seller/route.ts`
  - `lib/escrow-store.ts`
  - `lib/supabase.ts`
  - `components/create-escrow-modal.tsx`
  - `supabase/schema.sql`
  - `supabase/migrations/20261222_hash_seller_tokens.sql` *(new)*
- **How to test:**
  - Create a seller profile -> inspect Network response for `POST /api/seller` (`issuedToken` present once; `seller` object has no `seller_secret_token` or `seller_token_hash`).
  - Call `GET /api/seller?token=<token>` -> response `seller` object has no secret token fields.

### Fix 4 — Commit `ee5661e`: Delete unused unauthenticated relayer proxy `app/api/relayer/[...path]`
- **What changed:**
  - Confirmed zero callers anywhere in `app/`, `components/`, or `lib/`, then deleted `app/api/relayer/[...path]/route.ts`.
- **Files changed:**
  - `app/api/relayer/[...path]/route.ts` *(deleted)*
- **How to test:**
  - `POST https://<your-app>/api/relayer/payout` -> returns `404`.

### Fix 5 — Commit `5687520`: Per-order `#claim=` secret on `/buyer` (allowing legacy `NULL` orders)
- **What changed:**
  - `POST /api/orders` generates a 256-bit `claimSecret` on seller-created orders, stores `buyer_claim_hash` (`sha256:<hex>`) in `escrow_order_secrets`, and returns `claimSecret`.
  - `components/create-escrow-modal.tsx` appends `#claim=<claimSecret>` to both the Buyer Pay Link and WhatsApp Share Link.
  - `app/pay/[id]/pay-client.tsx` extracts `#claim=` into `sessionStorage`, scrubs it from the address bar via `window.history.replaceState`, and sends it in `x-claim-secret` / JSON `claimSecret` to `POST /api/orders/[id]/buyer`.
  - `claimBuyerOrderToken()` (`lib/escrow-store.ts`) & `app/api/orders/[id]/buyer/route.ts` require a matching `claimSecret` whenever `buyer_claim_hash` is set on the order (`403` otherwise), while allowing legacy pre-migration orders (`buyer_claim_hash IS NULL`) to complete checkout.
  - Updated `supabase/schema.sql` (`create_escrow_order_atomic` + `buyer_claim_hash`) and created `supabase/migrations/20261222_buyer_claim_secret.sql`.
- **Files changed:**
  - `lib/escrow-store.ts`
  - `app/api/orders/route.ts`
  - `app/api/orders/[id]/buyer/route.ts`
  - `components/create-escrow-modal.tsx`
  - `app/pay/[id]/pay-client.tsx`
  - `supabase/schema.sql`
  - `supabase/migrations/20261222_buyer_claim_secret.sql` *(new)*
- **How to test:**
  - Create a new order -> copy Pay Link -> confirm URL ends with `#claim=<64-hex>`.
  - Open `/pay/<id>` **without** `#claim=...` and submit buyer form -> expects `403` (`"A valid per-order buyer claim link is required..."`).
  - Open `/pay/<id>#claim=<secret>` and submit -> expects `200` with `buyerToken`.

### Fix 6 — Commit `478b8c0`: Relayer `/api/release` hardening (`orderId`, DB verification flag, rate limiting, network isolation docs)
- **What changed:**
  - `handleRelease` (`POST /api/release` and `POST /release`) now strictly requires non-empty `orderId` (`400` if omitted) and positive integer `amountZatoshis`.
  - Added `verifyReleaseAgainstDatabase()` gated behind `ZCASH_RELAYER_VERIFY_DB=true`: queries Supabase REST (`escrow_orders` + `payout_releases`) using `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`) and `SUPABASE_SERVICE_ROLE_KEY`, failing closed (`503`) if credentials are missing when enabled, and verifying the order exists, `status === "DISPATCHED"`, `!release_txid`, `network` matches, `vendor_address === toAddress`, and exact integer `amountZatoshis` matches `expected_amount_zatoshis`.
  - Added zero-dependency per-IP rate limiting middleware (`healthRateLimit`: `120/min`; `generalApiRateLimit`: `180/min` via `ZCASH_RELAYER_RATE_LIMIT_MAX`; `releaseRateLimit`: `20/min` via `ZCASH_RELAYER_RELEASE_RATE_LIMIT_MAX`) returning `429` with `Retry-After`.
  - Wallet, scanning, viewing-key, and spending logic in `zcash-shielded-relayer/server.js` and `zcash-shielded-relayer/adapter/src/main.rs` were **not** modified.
  - Documented relayer DB env vars and network restriction patterns (Railway Private Networking, Cloudflare Zero Trust / IP allowlisting) in `zcash-shielded-relayer/README.md`.
- **Files changed:**
  - `zcash-shielded-relayer/server.js`
  - `zcash-shielded-relayer/README.md`
- **How to test:**
  - Calling `POST /api/release` with Bearer auth and missing `orderId` -> `400`.
  - Sending >20 `POST /api/release` requests within 60s -> `429`.
  - With `ZCASH_RELAYER_VERIFY_DB=true`, calling `/api/release` with wrong `amountZatoshis`, wrong `toAddress`, or non-`DISPATCHED` order -> `403`/`409`.

---

## Automated Verification Run on `security-fixes`

After the final commit (`478b8c0`), the following passed with exit code `0`:
- `npm run lint` (`eslint`)
- `npm run build` (`next build --webpack`)
- `node --check zcash-shielded-relayer/server.js`
- `test-relayer-phase1.mjs` (mock CLI & lifecycle Phase 1 / 1.1 / 1.2 / 1.3 / 1.5.1 / 1.5.2)
- `test-escrow-e2e.mjs` (R1–R6, D1–D4, T1–T9 against mocked CLI/relayer/in-memory DB)

---

## Exact Manual Deployment & Migration Order (Follow Strictly!)

### Step 1: Run SQL Migrations in Supabase SQL Editor FIRST (before deploying code!)
Run these migration files in Supabase **in order**:
1. `supabase/migrations/20261222_remove_anon_rls.sql`
   *(Removes public `anon` `SELECT` / `UPDATE` policies on `escrow_orders` and `sellers`.)*
2. `supabase/migrations/20261222_hash_seller_tokens.sql`
   *(Adds `sellers.seller_token_hash`, backfills SHA-256 hashes for existing sellers, and clears plaintext `seller_secret_token`.)*
3. `supabase/migrations/20261222_buyer_claim_secret.sql`
   *(Adds `escrow_order_secrets.buyer_claim_hash` and updates `create_escrow_order_atomic` RPC.)*
4. `supabase/migrations/20261225_add_missing_order_columns.sql`
   *(Adds missing `vendor_address` and `buyer_address` columns on legacy `escrow_orders` tables, drops `NOT NULL` on `seller_phone`, and updates `escrow_orders_status_check`.)*

*(Also confirm you already ran `supabase/migrations/20261204_escrow_payment_lifecycle.sql` earlier so `payout_lock_at` and `payment_requests` exist.)*

### Step 2: Add Railway Environment Variables for Relayer DB Verification
In your **Railway** `zcash-shielded-relayer` service **Variables** (leave `ZCASH_RELAYER_VERIFY_DB` off until Supabase URL + key are saved, or set all 3 together before deploying `security-fixes`):
1. `SUPABASE_URL` = your active `https://<project-ref>.supabase.co` URL
2. `SUPABASE_SERVICE_ROLE_KEY` = your Supabase `service_role` secret key
3. `ZCASH_RELAYER_VERIFY_DB` = `true`
4. Optional rate-limit overrides:
   - `ZCASH_RELAYER_RATE_LIMIT_WINDOW_MS=60000`
   - `ZCASH_RELAYER_RATE_LIMIT_MAX=180`
   - `ZCASH_RELAYER_RELEASE_RATE_LIMIT_MAX=20`

### Step 3: Merge & Deploy Code (`security-fixes` -> Railway & Vercel)
1. Review `git diff main..security-fixes`, merge `security-fixes` into `main` (or deploy `security-fixes` preview first), and push to GitHub so both **Railway** and **Vercel** build and deploy.
2. Verify Vercel has `ZCASH_DEMO_MODE` unset or `"false"` and `ZCASH_ALLOW_UNCONFIRMED_UTXOS` unset or `"false"`.

### Step 4: Rotate Exposed / Shared Secrets (Recommended Right After Deploy)
1. **Rotate `ZCASH_SHIELDED_RELAYER_TOKEN`** (`openssl rand -hex 32`):
   - Update in **both** Railway (`ZCASH_SHIELDED_RELAYER_TOKEN`) and Vercel (`ZCASH_SHIELDED_RELAYER_TOKEN`).
   - Also set a **separate** `TRUSTPAY_WEBHOOK_SECRET` on both Railway and Vercel, and set `TRUSTPAY_CAPABILITY_SECRET` on Vercel so relayer/webhook/DB secrets are not shared.
2. **Rotate existing `seller_secret_token` values:**
   - Because previous `sellers` rows were exposed under the old `anon SELECT` policy before Step 1, either:
     - **Soft reset (recommended for existing vendors):** In Supabase SQL Editor after users migrate, delete or expire untrusted test seller rows, or have active vendors click `"Edit Profile"` / create a fresh profile in the UI so they receive a brand-new server-generated `issuedToken` (and update their `?sellerToken=` bookmark), **or**
     - Issue fresh tokens cleanly if migrating to a fresh Supabase project (note your earlier `ENOTFOUND yhmpfqtrfxtjqqwkixjn.supabase.co` DNS error—if creating a fresh Supabase project, all new sellers automatically receive fresh hashed tokens).
3. *(Optional, for Mainnet/production hardening)* Restrict Railway ingress as described in `zcash-shielded-relayer/README.md`.

---

## Manual Testnet Verification Checklist (Run After Deploying)

1. **Confirm Supabase & RLS lock-down:**
   - With `NEXT_PUBLIC_SUPABASE_ANON_KEY`, request `<SUPABASE_URL>/rest/v1/sellers?select=*` and `.../escrow_orders?select=*` -> verify empty `[]` responses.
   - Verify no errors in Vercel logs when opening `/` and `/dashboard`.
2. **Create Seller Profile & Verify Hashed Token:**
   - Open the app on `/` -> `"Create Escrow Link"` -> save a Testnet (`utest1...`) seller profile.
   - Confirm Seller Profile saves cleanly (`POST /api/seller` returns `200`, `issuedToken` stored locally, `GET /api/seller` never returns plaintext token).
   - Copy the `"Device Sync Link"` (`/?sellerToken=...`) and open it in an **incognito/second browser** -> confirm seller profile loads cleanly and `"Seller Dashboard"` unlocks orders (`GET /api/seller/orders` works with `x-seller-token`, fails with `401` without it).
3. **Create Order & Verify `#claim=` Link + Unclaimed Protection:**
   - Create a small Testnet order (e.g., `0.0001 TAZ`).
   - Confirm the copied Buyer Pay Link and WhatsApp Share Link contain `#claim=<64-hex>`.
   - **Negative test:** Open `/pay/<orderId>` in an incognito window **without** `#claim=...`, fill the form, and submit -> confirm it fails with `403` (`"A valid per-order buyer claim link is required..."`).
4. **Claim Checkout & Shielded Payment Detection:**
   - Open the full `/pay/<orderId>#claim=<secret>` link in incognito -> notice `#claim=` is scrubbed from the address bar -> submit buyer details -> confirm checkout QR / diversified `utest1...` Orchard address loads (`POST /api/orders/[id]/buyer` returns `200` and `buyerToken`).
   - Send exact `0.0001 TAZ` from Zingo/YWallet/shielded wallet to the displayed diversified Orchard address.
   - Confirm UI detects the deposit on-chain (`PENDING_PAYMENT` -> `HELD_IN_ESCROW`) and redirects/links to `/order/<orderId>#buyer=<buyerToken>`.
5. **Seller Dispatch:**
   - Open the Seller Tracking Link (`/order/<orderId>?key=<sellerKey>`) or click `"View Order"` from `"Seller Dashboard"`.
   - Confirm buyer contact details unlocked after deposit, mark order as Dispatched (enter rider phone or select Digital/Direct Pickup fulfillment) -> status updates to `DISPATCHED`.
6. **Release Escrow & Relayer DB Verification:**
   - In the buyer browser (`/order/<orderId>` with saved `buyerToken`, or after opening `#buyer=<buyerToken>` in another browser), click `"Confirm Delivery & Release"`.
   - Check Railway relayer logs: confirm `release DB verification: ENABLED (ZCASH_RELAYER_VERIFY_DB=true)` and `POST /api/release` broadcasts the real shielded payout TXID, transitioning the order to `FUNDS_RELEASED`.
   - Check block explorer link (`testnet.zcashexplorer.app`) to verify payout arrival.
7. **Sync from Another Device:**
   - On a clean browser, test `"Sync from Another Device"` in `RecentDeals` by pasting either your `?sellerToken=...` link or `/order/<id>#buyer=<token>` release link -> verify orders restore properly.
