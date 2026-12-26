import type { NextRequest } from "next/server";
import type { getSupabaseAdmin } from "@/lib/supabase-admin";
import { authorizeOrderActor, verifyOrderSellerKey } from "@/lib/escrow-store";
import { mergeOrderMetadata, parseOrderMetadata, type OrderMetadata } from "@/lib/storage";
import type { EscrowOrder } from "@/lib/supabase";

export function sanitizeDeliveryNotesForRole(
  rawNotes: string | null | undefined,
  role: "buyer" | "seller" | "public",
  orderStatus: string
): string | null {
  const { userNotes, metadata } = parseOrderMetadata(rawNotes);
  const hideBuyerPii = role === "public" || (role === "seller" && orderStatus === "PENDING_PAYMENT");
  if (!hideBuyerPii) {
    return rawNotes ?? null;
  }

  const sanitizedMeta: OrderMetadata = { ...metadata };
  delete sanitizedMeta.doorstep_address;
  delete sanitizedMeta.landmark;
  if (role === "public") {
    delete sanitizedMeta.dispute_thread;
    delete sanitizedMeta.submitted_txid;
    delete sanitizedMeta.submitted_txid_at;
    delete sanitizedMeta.verified_amount_zatoshis;
    delete sanitizedMeta.payout_txid;
    delete sanitizedMeta.payout_explorer_url;
  }
  return mergeOrderMetadata(userNotes || null, sanitizedMeta);
}

export async function checkOrderReadAuth(
  request: NextRequest,
  order: EscrowOrder,
  admin: ReturnType<typeof getSupabaseAdmin>
): Promise<"buyer" | "seller" | "public"> {
  const buyerToken = request.headers.get("x-buyer-token")?.trim() || null;
  const sellerToken =
    request.headers.get("x-seller-token")?.trim() ||
    request.headers.get("x-seller-key")?.trim() ||
    request.nextUrl.searchParams.get("key")?.trim() ||
    null;

  const actor = await authorizeOrderActor(order, { buyerToken, sellerToken }, admin);
  if (actor.authorized && (actor.role === "buyer" || actor.role === "seller")) {
    return actor.role;
  }

  if (sellerToken && (await verifyOrderSellerKey(order.id, sellerToken, admin))) {
    return "seller";
  }

  return "public";
}
