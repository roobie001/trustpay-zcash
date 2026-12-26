-- Enable UUID extension
create extension if not exists "pgcrypto";

-- Sellers / Merchants Table
create table if not exists sellers (
  id uuid primary key default gen_random_uuid(),
  seller_secret_token text,
  seller_token_hash text unique,
  store_name text not null,
  social_handle text,
  payout_address text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table sellers add column if not exists seller_token_hash text;
alter table sellers alter column seller_secret_token drop not null;
create unique index if not exists idx_sellers_token_hash
  on sellers (seller_token_hash)
  where seller_token_hash is not null;

-- Escrow Orders Table
create table if not exists escrow_orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  seller_name text not null,
  seller_phone text,
  vendor_address text not null,
  seller_id uuid references sellers(id) on delete set null,
  item_title text not null,
  amount numeric(18, 8) not null,
  delivery_fee numeric(18, 8) not null default 0,
  network text not null default 'testnet' check (network in ('testnet', 'mainnet')),
  status text not null default 'PENDING_PAYMENT'
    check (status in ('PENDING_PAYMENT', 'HELD_IN_ESCROW', 'DISPATCHED', 'FUNDS_RELEASED', 'DISPUTED')),
  payment_status text not null default 'AWAITING_PAYMENT'
    check (payment_status in (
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
    )),
  receiving_address text,
  address_index integer,
  expected_amount_zatoshis bigint,
  verified_amount_zatoshis bigint not null default 0,
  required_confirmations integer not null default 1,
  payment_expires_at timestamptz,
  block_height bigint,
  reorg_count integer not null default 0,
  last_payment_event_at timestamptz,
  escrow_vault_address text not null,
  buyer_address text,
  buyer_name text,
  buyer_phone text,
  delivery_notes text,
  fund_txid text,
  deposit_txid text,
  release_txid text,
  paid_at timestamptz,
  funded_at timestamptz,
  confirmations integer,
  payout_lock_at timestamptz
);

create index if not exists idx_escrow_orders_created_at on escrow_orders (created_at desc);
create index if not exists idx_escrow_orders_status on escrow_orders (status);

-- Migration safety for existing databases (add columns BEFORE creating indexes on them)
alter table escrow_orders add column if not exists vendor_address text;
alter table escrow_orders add column if not exists buyer_address text;
alter table escrow_orders alter column seller_phone drop not null;
alter table escrow_orders add column if not exists seller_id uuid references sellers(id) on delete set null;
alter table escrow_orders add column if not exists deposit_txid text;
alter table escrow_orders add column if not exists payout_lock_at timestamptz;
alter table escrow_orders add column if not exists escrow_vault_address text;
alter table escrow_orders add column if not exists delivery_notes text;
alter table escrow_orders add column if not exists fund_txid text;
alter table escrow_orders add column if not exists release_txid text;
alter table escrow_orders add column if not exists paid_at timestamptz;
alter table escrow_orders add column if not exists funded_at timestamptz;
alter table escrow_orders add column if not exists confirmations integer;
alter table escrow_orders add column if not exists network text not null default 'testnet' check (network in ('testnet', 'mainnet'));
alter table escrow_orders add column if not exists payment_status text not null default 'AWAITING_PAYMENT';
alter table escrow_orders add column if not exists receiving_address text;
alter table escrow_orders add column if not exists address_index integer;
alter table escrow_orders add column if not exists expected_amount_zatoshis bigint;
alter table escrow_orders add column if not exists verified_amount_zatoshis bigint not null default 0;
alter table escrow_orders add column if not exists required_confirmations integer not null default 1;
alter table escrow_orders add column if not exists payment_expires_at timestamptz;
alter table escrow_orders add column if not exists block_height bigint;
alter table escrow_orders add column if not exists reorg_count integer not null default 0;
alter table escrow_orders add column if not exists last_payment_event_at timestamptz;

create index if not exists idx_escrow_orders_payment_status on escrow_orders (payment_status);
create index if not exists idx_escrow_orders_seller_id on escrow_orders (seller_id);
create index if not exists idx_escrow_orders_deposit_txid on escrow_orders (deposit_txid);
create unique index if not exists idx_escrow_orders_receiving_address
  on escrow_orders (receiving_address)
  where receiving_address is not null;

-- Server-side order secrets & buyer capability token hashes (not readable via public anon key)
create table if not exists escrow_order_secrets (
  order_id uuid primary key references escrow_orders (id) on delete cascade,
  seller_secret_key text,
  seller_key_hash text,
  secret_hash text,
  salt text,
  buyer_token_hash text,
  buyer_claim_hash text,
  created_at timestamptz not null default now()
);
alter table escrow_order_secrets add column if not exists seller_key_hash text;
alter table escrow_order_secrets alter column seller_secret_key drop not null;
alter table escrow_order_secrets add column if not exists secret_hash text;
alter table escrow_order_secrets add column if not exists salt text;
alter table escrow_order_secrets add column if not exists buyer_token_hash text;
alter table escrow_order_secrets add column if not exists buyer_claim_hash text;

-- Payment Requests (per-order diversified Orchard addresses & invoice amounts)
create table if not exists payment_requests (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references escrow_orders(id) on delete cascade,
  network text not null check (network in ('testnet', 'mainnet')),
  receiving_address text not null unique,
  address_index integer,
  expected_amount_zatoshis bigint not null check (expected_amount_zatoshis > 0),
  received_amount_zatoshis bigint not null default 0,
  required_confirmations integer not null default 1,
  payment_status text not null default 'AWAITING_PAYMENT',
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Idempotent Payment Events Ledger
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

-- Idempotent Payout Releases
create table if not exists payout_releases (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references escrow_orders(id) on delete cascade,
  idempotency_key text not null unique,
  network text not null check (network in ('testnet', 'mainnet')),
  destination_address text not null,
  amount_zatoshis bigint not null check (amount_zatoshis > 0),
  status text not null default 'RELEASE_REQUESTED'
    check (status in ('RELEASE_REQUESTED', 'PREPARED', 'BROADCAST', 'MINED', 'CONFIRMED', 'RELEASE_FAILED')),
  txid text,
  error_message text,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  confirmed_at timestamptz
);

-- Observer Checkpoints
create table if not exists observer_checkpoints (
  network text primary key check (network in ('testnet', 'mainnet')),
  checkpoint_epoch text,
  last_synced_height bigint,
  last_event_seq bigint not null default 0,
  reorg_count integer not null default 0,
  checkpoint_json jsonb,
  updated_at timestamptz not null default now()
);

-- Escrow Audit Logs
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

-- RLS Policies
alter table escrow_orders enable row level security;
alter table escrow_order_secrets enable row level security;
alter table sellers enable row level security;
alter table payment_requests enable row level security;
alter table payment_events enable row level security;
alter table payout_releases enable row level security;
alter table observer_checkpoints enable row level security;
alter table escrow_audit_logs enable row level security;

-- Drop permissive public/anon policies; all reads and writes happen strictly via server service_role
drop policy if exists "Anyone can read escrow orders" on escrow_orders;
drop policy if exists "Sellers can read their profile by token" on sellers;
drop policy if exists "Anyone can update escrow orders except release" on escrow_orders;
drop policy if exists "Anyone can create escrow orders" on escrow_orders;
drop policy if exists "Anyone can create sellers" on sellers;

-- Transactional Order Creation RPC (escrow_orders + escrow_order_secrets + payment_requests + audit log)
drop function if exists public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean, text
);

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
  p_per_order_derived boolean default true,
  p_buyer_claim_hash text default null,
  p_seller_key_hash text default null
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
    seller_key_hash,
    buyer_token_hash,
    buyer_claim_hash,
    secret_hash,
    salt
  )
  values (
    v_order_id,
    null,
    coalesce(
      nullif(trim(p_seller_key_hash), ''),
      case
        when p_seller_secret_key is not null and length(trim(p_seller_secret_key)) > 0
          then 'sha256:' || encode(digest(trim(p_seller_secret_key), 'sha256'), 'hex')
        else null
      end
    ),
    p_buyer_token_hash,
    p_buyer_claim_hash,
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
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean, text, text
) from public, anon, authenticated;

grant execute on function public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean, text, text
) to service_role;
