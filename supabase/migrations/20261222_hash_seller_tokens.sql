-- Migration: Store SHA-256 hashes of seller tokens in sellers.seller_token_hash,
-- backfill existing plaintext seller_secret_token rows, and clear plaintext tokens.
-- MUST be run in Supabase SQL Editor BEFORE deploying Fix 3 application code.

create extension if not exists "pgcrypto";

alter table if exists public.sellers
  add column if not exists seller_token_hash text;

update public.sellers
set seller_token_hash = 'sha256:' || encode(digest(lower(trim(seller_secret_token)), 'sha256'), 'hex')
where seller_token_hash is null
  and seller_secret_token is not null
  and length(trim(seller_secret_token)) > 0;

alter table if exists public.sellers
  alter column seller_secret_token drop not null;

update public.sellers
set seller_secret_token = null
where seller_token_hash is not null;

create unique index if not exists idx_sellers_token_hash
  on public.sellers (seller_token_hash)
  where seller_token_hash is not null;
