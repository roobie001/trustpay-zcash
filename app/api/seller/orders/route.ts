import { NextRequest, NextResponse } from "next/server";
import { syncRecentPendingOrders } from "@/lib/payment-verifier";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function sanitizeOrFilterValue(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value.replace(/[,()*\\"'`\r\n]/g, "").trim().slice(0, 180);
}

function looksLikeMainnetAddress(value: string): boolean {
  return /^(u1|zs1|t1|t3)[0-9a-zA-Z]{20,}$/.test(value);
}

export async function GET(req: NextRequest) {
  try {
    const params = req.nextUrl.searchParams;
    const term = sanitizeOrFilterValue(params.get("lookup"));
    const payoutAddressParam = sanitizeOrFilterValue(params.get("payoutAddress"));
    const phoneParam = sanitizeOrFilterValue(params.get("phone"));
    const sellerToken = req.headers.get("x-seller-token")?.trim() || "";

    const admin = getSupabaseAdmin();
    let sellerPayoutAddress = payoutAddressParam;

    if (!sellerPayoutAddress && /^[a-f0-9]{64}$/i.test(sellerToken)) {
      const { data: sellerRow } = await admin
        .from("sellers")
        .select("payout_address")
        .eq("seller_secret_token", sellerToken)
        .maybeSingle();
      if (sellerRow?.payout_address) {
        sellerPayoutAddress = sanitizeOrFilterValue(sellerRow.payout_address);
      }
    }

    if (!term && !sellerPayoutAddress && !phoneParam) {
      return NextResponse.json({ success: true, orders: [] });
    }

    // Reconcile recent observer events and any pending TXID hints before returning seller orders
    const syncTasks: Promise<unknown>[] = [
      syncRecentPendingOrders("testnet", admin).catch(() => null),
    ];
    if (looksLikeMainnetAddress(term) || looksLikeMainnetAddress(sellerPayoutAddress)) {
      syncTasks.push(syncRecentPendingOrders("mainnet", admin).catch(() => null));
    }
    await Promise.all(syncTasks);

    let query = admin.from("escrow_orders").select("*");
    if (term) {
      query = query.or(
        `seller_phone.ilike.%${term}%,vendor_address.ilike.%${term}%,seller_name.ilike.%${term}%`
      );
    } else if (sellerPayoutAddress && phoneParam) {
      query = query.or(
        `vendor_address.eq.${sellerPayoutAddress},seller_phone.eq.${phoneParam}`
      );
    } else if (sellerPayoutAddress) {
      query = query.eq("vendor_address", sellerPayoutAddress);
    } else if (phoneParam) {
      query = query.eq("seller_phone", phoneParam);
    }

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .limit(100);

    if (error) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      orders: data || [],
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
