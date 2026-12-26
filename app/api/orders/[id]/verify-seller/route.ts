import { NextRequest, NextResponse } from "next/server";
import {
  hashCapabilityToken,
  timingSafeStringMatch,
  verifyOrderSellerKey,
} from "@/lib/escrow-store";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";

// Checks `x-seller-key` / `x-seller-token` headers (or legacy `key` / `token` query params during transition).
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const key =
    request.headers.get("x-seller-key")?.trim() ||
    request.nextUrl.searchParams.get("key")?.trim() ||
    null;
  const token =
    request.headers.get("x-seller-token")?.trim() ||
    request.nextUrl.searchParams.get("token")?.trim() ||
    null;

  if (!key && !token) {
    return NextResponse.json({ isSeller: false });
  }

  try {
    const admin = getSupabaseAdmin();

    // Check order-specific seller key (hashed seller_key_hash with legacy fallback)
    if (key && (await verifyOrderSellerKey(id, key, admin))) {
      return NextResponse.json({ isSeller: true, method: "key" });
    }

    // Check persistent seller profile token
    if (token) {
      const { data: order } = await admin
        .from("escrow_orders")
        .select("seller_id")
        .eq("id", id)
        .maybeSingle();

      if (order?.seller_id) {
        const { data: seller } = await admin
          .from("sellers")
          .select("seller_token_hash")
          .eq("id", order.seller_id)
          .maybeSingle();

        const tokenHash = hashCapabilityToken(token.trim().toLowerCase());
        if (
          seller?.seller_token_hash &&
          timingSafeStringMatch(tokenHash, seller.seller_token_hash)
        ) {
          return NextResponse.json({ isSeller: true, method: "token" });
        }
      }
    }

    return NextResponse.json({ isSeller: false });
  } catch (error) {
    console.error("[verify-seller] server error:", error);
    return NextResponse.json({ isSeller: false }, { status: 500 });
  }
}
