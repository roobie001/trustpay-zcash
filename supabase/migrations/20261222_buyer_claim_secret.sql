-- Migration: Per-order buyer claim secret hash to prevent unauthenticated first-claim hijacking on /buyer.
-- Legacy orders with buyer_claim_hash IS NULL continue to allow checkout until expiry.

alter table if exists public.escrow_order_secrets
  add column if not exists buyer_claim_hash text;

drop function if exists public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean
);

create or replace function public.create_escrow_order_atomic(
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
  p_buyer_claim_hash text default null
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
    buyer_claim_hash,
    secret_hash,
    salt
  )
  values (
    v_order_id,
    p_seller_secret_key,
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
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean, text
) from public, anon, authenticated;

grant execute on function public.create_escrow_order_atomic(
  text, numeric, numeric, text, text, text, uuid, text, text, integer, bigint, integer, timestamptz, text, text, text, text, text, boolean, text
) to service_role;
