-- Migration: Remove anonymous/public RLS SELECT and write policies on sellers and escrow_orders.
-- All client reads and mutations now flow exclusively through Next.js API routes and Server Components
-- using SUPABASE_SERVICE_ROLE_KEY (which bypasses RLS).

alter table if exists public.escrow_orders enable row level security;
alter table if exists public.sellers enable row level security;

drop policy if exists "Anyone can read escrow orders" on public.escrow_orders;
drop policy if exists "Anyone can update escrow orders except release" on public.escrow_orders;
drop policy if exists "Anyone can create escrow orders" on public.escrow_orders;

drop policy if exists "Sellers can read their profile by token" on public.sellers;
drop policy if exists "Anyone can create sellers" on public.sellers;
drop policy if exists "Anyone can update sellers" on public.sellers;
