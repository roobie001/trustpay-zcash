import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error(
    "Missing Supabase env vars: set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY (or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) in .env.local"
  );
}

export const supabase = createClient(supabaseUrl, supabaseKey);

export type Seller = {
  id: string;
  seller_secret_token: string;
  store_name: string;
  social_handle: string | null;
  payout_address: string;
  created_at: string;
  updated_at: string;
};

// Shielded escrow state is verified by the backend against lightwalletd. The
// browser only stores the transaction ids and public order metadata.
export type EscrowOrder = {
  id: string;
  item_title: string;
  amount: number; // ZEC
  delivery_fee: number; // ZEC
  delivery_notes: string | null;
  network?: "testnet" | "mainnet" | null;
  seller_name: string;
  seller_phone: string;
  seller_id: string | null;
  vendor_address: string;
  escrow_vault_address: string;
  buyer_address: string | null;
  buyer_name: string | null;
  buyer_phone: string | null;
  fund_txid: string | null;
  deposit_txid?: string | null;
  release_txid: string | null;
  paid_at?: string | null;
  funded_at?: string | null;
  confirmations?: number | null;
  status: "PENDING_PAYMENT" | "HELD_IN_ESCROW" | "DISPATCHED" | "FUNDS_RELEASED" | "DISPUTED";
  payment_status?: string | null;
  receiving_address?: string | null;
  address_index?: number | null;
  expected_amount_zatoshis?: number | null;
  verified_amount_zatoshis?: number | null;
  required_confirmations?: number | null;
  payment_expires_at?: string | null;
  block_height?: number | null;
  reorg_count?: number | null;
  last_payment_event_at?: string | null;
  created_at: string;
};
