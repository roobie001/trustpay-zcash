import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mergeOrderMetadata, parseOrderMetadata, type OrderMetadata, type DisputeMessage } from "@/lib/storage";
import {
  authorizeOrderActor,
  recordEscrowAuditLog,
  timingSafeStringMatch,
} from "@/lib/escrow-store";
import type { EscrowOrder } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface MetaRequestBody {
  buyerToken?: string;
  sellerToken?: string;
  key?: string;
  patch?: Partial<OrderMetadata>;
  disputeMessage?: DisputeMessage;
  doorstep_address?: string;
  landmark?: string;
  rider_phone?: string;
  waybill_notes?: string;
}

const ALLOWED_META_PATCH_KEYS = new Set<keyof OrderMetadata>([
  "notes",
  "item_condition",
  "item_description",
  "doorstep_address",
  "landmark",
  "rider_phone",
  "waybill_notes",
  "dispute_category",
]);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let body: MetaRequestBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: "Invalid JSON body." }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data: order, error: readError } = await admin
    .from("escrow_orders")
    .select("*")
    .eq("id", id)
    .maybeSingle();

  if (readError || !order) {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const buyerToken = request.headers.get("x-buyer-token") ?? body.buyerToken ?? null;
  const sellerToken = request.headers.get("x-seller-token") ?? body.sellerToken ?? body.key ?? null;

  const auth = await authorizeOrderActor(
    order as EscrowOrder,
    { buyerToken, sellerToken },
    admin
  );

  // Also check legacy per-order seller dashboard key
  let hasLegacySellerKey = false;
  if (!auth.authorized && body.key) {
    const { data: sec } = await admin
      .from("escrow_order_secrets")
      .select("seller_secret_key")
      .eq("order_id", id)
      .maybeSingle();
    if (sec?.seller_secret_key && timingSafeStringMatch(body.key.trim(), sec.seller_secret_key)) {
      hasLegacySellerKey = true;
    }
  }

  if (!auth.authorized && !hasLegacySellerKey) {
    return NextResponse.json(
      { success: false, error: "Buyer or seller capability token is required to update order metadata." },
      { status: 403 }
    );
  }

  const { metadata } = parseOrderMetadata(order.delivery_notes);
  const patch: Partial<OrderMetadata> = {};

  if (body.patch && typeof body.patch === "object") {
    for (const [k, v] of Object.entries(body.patch)) {
      if (ALLOWED_META_PATCH_KEYS.has(k as keyof OrderMetadata)) {
        (patch as Record<string, unknown>)[k] = v;
      }
    }
  }

  if (body.doorstep_address) patch.doorstep_address = body.doorstep_address;
  if (body.landmark) patch.landmark = body.landmark;
  if (body.rider_phone) patch.rider_phone = body.rider_phone;
  if (body.waybill_notes) patch.waybill_notes = body.waybill_notes;

  if (body.disputeMessage) {
    const thread = Array.isArray(metadata.dispute_thread) ? [...metadata.dispute_thread] : [];
    const safeSender = auth.role === "seller" || hasLegacySellerKey ? "seller" : "buyer";
    thread.push({
      ...body.disputeMessage,
      sender: safeSender,
    });
    patch.dispute_thread = thread;
  }

  const updatedDeliveryNotes = mergeOrderMetadata(order.delivery_notes, patch);

  const updatePayload: Record<string, unknown> = {
    delivery_notes: updatedDeliveryNotes,
  };

  if (patch.doorstep_address) {
    const formattedAddress = patch.landmark
      ? `${patch.doorstep_address} (Near: ${patch.landmark})`
      : patch.doorstep_address;
    if (!order.buyer_address || order.buyer_address.trim() === "") {
      updatePayload.buyer_address = formattedAddress;
    }
  }

  const { error: updateError } = await admin
    .from("escrow_orders")
    .update(updatePayload)
    .eq("id", id);

  if (updateError) {
    console.error("[meta] update failed:", updateError);
    return NextResponse.json({ success: false, error: "Failed to persist order metadata." }, { status: 500 });
  }

  await recordEscrowAuditLog(
    {
      orderId: id,
      actorType: auth.role === "seller" || hasLegacySellerKey ? "seller" : "buyer",
      action: body.disputeMessage ? "dispute_message_posted" : "order_meta_updated",
    },
    admin
  );

  const { metadata: finalMeta } = parseOrderMetadata(updatedDeliveryNotes);
  return NextResponse.json({ success: true, metadata: finalMeta });
}
