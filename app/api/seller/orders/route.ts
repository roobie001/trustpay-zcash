import { NextRequest, NextResponse } from "next/server";
import { hashCapabilityToken, timingSafeStringMatch } from "@/lib/escrow-store";
import { syncRecentPendingOrders } from "@/lib/payment-verifier";
import { mergeOrderMetadata, parseOrderMetadata } from "@/lib/storage";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function looksLikeMainnetAddress(value: string): boolean {
  return /^(u1|zs1|t1|t3)[0-9a-zA-Z]{20,}$/.test(value);
}

const SAFE_SELLER_ORDER_COLUMNS =
  "id, item_title, amount, delivery_fee, status, payment_status, network, created_at, deposit_txid, fund_txid, release_txid, escrow_vault_address, vendor_address, delivery_notes";

export async function GET(req: NextRequest) {
  try {
    const sellerToken = req.headers.get("x-seller-token")?.trim() || "";
    if (!/^[a-f0-9]{64}$/i.test(sellerToken)) {
      return NextResponse.json(
        { success: false, error: "Seller authentication token is required." },
        { status: 401 }
      );
    }

    const admin = getSupabaseAdmin();
    const tokenHash = hashCapabilityToken(sellerToken.toLowerCase());
    const { data: sellerRow, error: sellerErr } = await admin
      .from("sellers")
      .select("id, payout_address, seller_token_hash")
      .eq("seller_token_hash", tokenHash)
      .maybeSingle();

    if (
      sellerErr ||
      !sellerRow ||
      !sellerRow.seller_token_hash ||
      !timingSafeStringMatch(tokenHash, sellerRow.seller_token_hash)
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid seller authentication token." },
        { status: 401 }
      );
    }

    // Reconcile recent observer events and any pending TXID hints before returning seller orders
    const syncTasks: Promise<unknown>[] = [
      syncRecentPendingOrders("testnet", admin).catch(() => null),
    ];
    if (looksLikeMainnetAddress(sellerRow.payout_address || "")) {
      syncTasks.push(syncRecentPendingOrders("mainnet", admin).catch(() => null));
    }
    await Promise.all(syncTasks);

    const { data, error } = await admin
      .from("escrow_orders")
      .select(SAFE_SELLER_ORDER_COLUMNS)
      .eq("seller_id", sellerRow.id)
      .order("created_at", { ascending: false })
      .limit(100);

    if (error) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: 500 }
      );
    }

    const term = (req.nextUrl.searchParams.get("lookup") || "").trim().toLowerCase();

    const minimalOrders = (data || [])
      .filter((row) => {
        if (!term) return true;
        return (
          String(row.item_title || "").toLowerCase().includes(term) ||
          String(row.id || "").toLowerCase().includes(term) ||
          String(row.status || "").toLowerCase().includes(term)
        );
      })
      .map((row) => {
        const { metadata } = parseOrderMetadata(row.delivery_notes);
        const safeNotes = mergeOrderMetadata(null, {
          network: metadata.network ?? (row.network === "mainnet" ? "mainnet" : "testnet"),
          payout_status: metadata.payout_status,
          payout_explorer_url: metadata.payout_explorer_url,
        });

        return {
          id: row.id,
          item_title: row.item_title,
          amount: row.amount,
          delivery_fee: row.delivery_fee,
          status: row.status,
          payment_status: row.payment_status ?? null,
          network: row.network ?? null,
          created_at: row.created_at,
          deposit_txid: row.deposit_txid ?? null,
          fund_txid: row.fund_txid ?? null,
          release_txid: row.release_txid ?? null,
          escrow_vault_address: row.escrow_vault_address,
          vendor_address: row.vendor_address,
          delivery_notes: safeNotes,
        };
      });

    return NextResponse.json({
      success: true,
      orders: minimalOrders,
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Failed to load seller orders.",
      },
      { status: 500 }
    );
  }
}
