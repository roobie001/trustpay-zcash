-- TrustPay Zcash Escrow Payment Lifecycle Migration
-- Idempotent migration adding per-order diversified Orchard addresses,
-- integer zatoshi tracking, normalized payment events ledger,
-- idempotent payout releases, observer checkpoints, audit logging,
-- buyer capability tokens, and tightened RLS policies.

alter table escrow_orders
  add column if not exists payment_status text not null default 'AWAITING_PAYMENT';

alter table escrow_orders
  drop constraint if exists escrow_orders_payment_status_check;

alter table escrow_orders
  add constraint escrow_orders_payment_status_check check (
    payment_status in (
      'AWAITING_PAYMENT',
      'PAYMENT_DETECTED',
      'MINED',
      'CONFIRMING',
      'CONFIRMED',
      'HELD_IN_ESCROW',
      'REORGED',
      'EXPIRED',
      'REFUNDED',
      'RELEASE_PENDING',
      'RELEASED',
      'RELEASE_FAILED'
    )
  );

alter table escrow_orders
  add column if not exists network text not null default 'testnet' check (network in ('testnet', 'mainnet')),
  add column if not exists receiving_address text,
  add column if not exists address_index integer,
  add column if not exists expected_amount_zatoshis bigint,
  add column if not exists verified_amount_zatoshis bigint not null default 0,
  add column if not exists required_confirmations integer not null default 1,
  add column if not exists payment_expires_at timestamptz,
  add column if not exists block_height bigint,
  add column if not exists reorg_count integer not null default 0,
  add column if not exists last_payment_event_at timestamptz,
  add column if not exists payout_lock_at timestamptz;

create unique index if not exists idx_escrow_orders_receiving_address
  on escrow_orders (receiving_address)
  where receiving_address is not null;

create index if not exists idx_escrow_orders_payment_status
  on escrow_orders (payment_status);

-- Safe idempotent backfill for pre-lifecycle rows
update escrow_orders
set network = 'mainnet'
where coalesce(network, 'testnet') = 'testnet'
  and (
    vendor_address ~ '^(u1|zs1|t1|t3)'
    or coalesce(escrow_vault_address, '') ~ '^(u1|zs1|t1|t3)'
  );

update escrow_orders
set payment_status = case
  when status = 'FUNDS_RELEASED' or release_txid is not null then 'RELEASED'
  when status in ('HELD_IN_ESCROW', 'DISPATCHED', 'DISPUTED') then 'HELD_IN_ESCROW'
  when status = 'EXPIRED' then 'EXPIRED'
  when status = 'REFUNDED' then 'REFUNDED'
  else payment_status
end
where payment_status = 'AWAITING_PAYMENT'
  and status <> 'PENDING_PAYMENT';

-- Buyer capability token hash and handover PIN columns stored alongside order secret (service_role only)
alter table escrow_order_secrets
  add column if not exists salt text,
  add column if not exists secret_hash text,
  add column if not exists buyer_token_hash text;

-- 1. Payment Requests (1:1 per escrow order with unique diversified Orchard receiving address)
create table if not exists payment_requests (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references escrow_orders(id) on delete cascade,
  network text not null check (network in ('testnet', 'mainnet')),
  receiving_address text not null unique,
  address_index integer,
  expected_amount_zatoshis bigint not null check (expected_amount_zatoshis > 0),
  received_amount_zatoshis bigint not null default 0,
  required_confirmations integer not null default 1,
  payment_status text not null default 'AWAITING_PAYMENT' check (
    payment_status in (
      'AWAITING_PAYMENT',
      'PAYMENT_DETECTED',
      'MINED',
      'CONFIRMING',
      'CONFIRMED',
      'HELD_IN_ESCROW',
      'REORGED',
      'EXPIRED',
      'REFUNDED',
      'RELEASE_PENDING',
      'RELEASED',
      'RELEASE_FAILED'
    )
  ),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_payment_requests_status
  on payment_requests (payment_status, network);

-- 2. Immutable / Idempotent Payment Events Ledger keyed by (network, txid, output_index)
create table if not exists payment_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references escrow_orders(id) on delete cascade,
  network text not null check (network in ('testnet', 'mainnet')),
  txid text not null,
  output_index integer not null default 0,
  receiving_address text,
  address_index integer,
  amount_zatoshis bigint not null default 0,
  confirmations integer not null default 0,
  block_height bigint,
  status text not null,
  source text not null default 'observer',
  raw_event jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (network, txid, output_index)
);

create index if not exists idx_payment_events_order_id
  on payment_events (order_id, updated_at desc);

create index if not exists idx_payment_events_txid
  on payment_events (txid);

-- 3. Idempotent Payout Releases (prevents duplicate broadcasts under retries/concurrency)
create table if not exists payout_releases (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references escrow_orders(id) on delete cascade,
  idempotency_key text not null unique,
  network text not null check (network in ('testnet', 'mainnet')),
  destination_address text not null,
  amount_zatoshis bigint not null check (amount_zatoshis > 0),
  status text not null default 'RELEASE_REQUESTED' check (
    status in (
      'RELEASE_REQUESTED',
      'PREPARED',
      'BROADCAST',
      'MINED',
      'CONFIRMED',
      'RELEASE_FAILED'
    )
  ),
  txid text,
  error_message text,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  confirmed_at timestamptz
);

-- 4. Durable Observer Checkpoints
create table if not exists observer_checkpoints (
  network text primary key check (network in ('testnet', 'mainnet')),
  checkpoint_epoch text,
  last_synced_height bigint,
  last_event_seq bigint not null default 0,
  reorg_count integer not null default 0,
  checkpoint_json jsonb,
  updated_at timestamptz not null default now()
);

alter table observer_checkpoints
  add column if not exists checkpoint_epoch text;

-- 5. Escrow Lifecycle Audit Log
create table if not exists escrow_audit_logs (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references escrow_orders(id) on delete cascade,
  actor_type text not null,
  actor_id text,
  action text not null,
  from_status text,
  to_status text,
  details jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_escrow_audit_logs_order_id
  on escrow_audit_logs (order_id, created_at desc);

-- 6. Transactional Order Creation RPC (escrow_orders + escrow_order_secrets + payment_requests + audit log)
create or replace function create_escrow_order_atomic(
  p_item_title text,
  p_amount numeric,
  p_delivery_fee numeric,
  p_seller_name text,
  p_seller_phone text,
  p_delivery_notes text,
  p_seller_id uuid,
  p_vendor_address text,
  p_receiving_address text,
  p_address_index integer,
  p_expected_amount_zatoshis bigint,
  p_required_confirmations integer,
  p_payment_expires_at timestamptz,
  p_network text,
  p_seller_secret_key text,
  p_buyer_token_hash text,
  p_secret_hash text,
  p_salt text,
  p_per_order_derived boolean default true
) returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order_id uuid;
begin
  insert into escrow_orders (
    item_title,
    amount,
    delivery_fee,
    seller_name,
    seller_phone,
    delivery_notes,
    seller_id,
    vendor_address,
    escrow_vault_address,
    network,
    receiving_address,
    address_index,
    expected_amount_zatoshis,
    verified_amount_zatoshis,
    required_confirmations,
    payment_status,
    payment_expires_at
  )
  values (
    p_item_title,
    p_amount,
    p_delivery_fee,
    p_seller_name,
    p_seller_phone,
    p_delivery_notes,
    p_seller_id,
    p_vendor_address,
    p_receiving_address,
    p_network,
    p_receiving_address,
    p_address_index,
    p_expected_amount_zatoshis,
    0,
    p_required_confirmations,
    'AWAITING_PAYMENT',
    p_payment_expires_at
  )
  returning id into v_order_id;

  insert into escrow_order_secrets (
    order_id,
    seller_secret_key,
    buyer_token_hash,
    secret_hash,
    salt
  )
  values (
    v_order_id,
    p_seller_secret_key,
    p_buyer_token_hash,
    p_secret_hash,
    p_salt
  );

  insert into payment_requests (
    order_id,
    network,
    receiving_address,
    address_index,
    expected_amount_zatoshis,
    received_amount_zatoshis,
    required_confirmations,
    payment_status,
    expires_at
  )
  values (
    v_order_id,
    p_network,
    p_receiving_address,
    p_address_index,
    p_expected_amount_zatoshis,
    0,
    p_required_confirmations,
    'AWAITING_PAYMENT',
    p_payment_expires_at
  );

  insert into escrow_audit_logs (
    order_id,
    actor_type,
    actor_id,
    action,
    to_status,
    details
  )
  values (
    v_order_id,
    'seller',
    p_seller_id::text,
    'order_created',
    'AWAITING_PAYMENT',
    jsonb_build_object(
      'network', p_network,
      'expectedAmountZatoshis', p_expected_amount_zatoshis,
      'addressIndex', p_address_index,
      'perOrderDerived', p_per_order_derived
    )
  );

  return v_order_id;
end;
$$;

revoke all on function public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean
) from public, anon, authenticated;

grant execute on function public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean
) to service_role;

-- Tighten RLS: remove permissive anonymous UPDATE on escrow_orders and lock down new tables
drop policy if exists "Anyone can update escrow orders except release" on escrow_orders;

alter table payment_requests enable row level security;
alter table payment_events enable row level security;
alter table payout_releases enable row level security;
alter table observer_checkpoints enable row level security;
alter table escrow_audit_logs enable row level security;
