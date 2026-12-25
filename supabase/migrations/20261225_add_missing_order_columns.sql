-- Ensure legacy escrow_orders tables have all required columns and relaxed legacy constraints
alter table public.escrow_orders
  add column if not exists vendor_address text,
  add column if not exists buyer_address text;

alter table public.escrow_orders
  alter column seller_phone drop not null;

-- Backfill vendor_address from legacy seller_wallet_address if that legacy column exists
do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'escrow_orders'
      and column_name = 'seller_wallet_address'
  ) then
    execute $sql$
      update public.escrow_orders
      set vendor_address = seller_wallet_address
      where vendor_address is null
        and seller_wallet_address is not null
    $sql$;
  end if;
end
$$;

-- Ensure escrow_orders status check constraint supports full escrow lifecycle
alter table public.escrow_orders
  drop constraint if exists escrow_orders_status_check;

alter table public.escrow_orders
  add constraint escrow_orders_status_check
  check (status in (
    'PENDING_PAYMENT',
    'HELD_IN_ESCROW',
    'DISPATCHED',
    'FUNDS_RELEASED',
    'DISPUTED',
    'EXPIRED',
    'REFUNDED'
  ));
