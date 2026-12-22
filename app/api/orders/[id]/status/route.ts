import { timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mergeOrderMetadata, parseOrderMetadata, type DisputeMessage } from "@/lib/storage";
import {
  authorizeOrderActor,
  getHydratedOrder,
  recordEscrowAuditLog,
} from "@/lib/escrow-store";
import { checkOrderReadAuth, sanitizeDeliveryNotesForRole } from "@/lib/order-read-auth";
import {
  reconcilePendingOrderRelease,
  verifyOrderPayment,
} from "@/lib/payment-verifier";
import type { EscrowOrder } from "@/lib/supabase";

export const dynamic = "force-dynamic";

const transitions: Record<string, Set<string>> = {
  PENDING_PAYMENT: new Set(["DISPUTED"]),
  HELD_IN_ESCROW: new Set(["DISPATCHED", "DISPUTED"]),
  DISPATCHED: new Set(["DISPUTED"]),
};
const allowed = new Set(["DISPATCHED", "DISPUTED"]);

function matchesSecret(value: unknown, expected: string): boolean {
  if (typeof value !== "string") return false;
  const actual = Buffer.from(value, "utf8");
  const target = Buffer.from(expected, "utf8");
  return actual.length === target.length && timingSafeEqual(actual, target);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const admin = getSupabaseAdmin();
  let hydrated = await getHydratedOrder(id, admin);
  if (!hydrated) {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  if (hydrated.order.status === "PENDING_PAYMENT") {
    const outcome = await verifyOrderPayment({ orderId: id }, admin).catch(() => null);
    if (outcome?.order) {
      hydrated = (await getHydratedOrder(id, admin)) ?? hydrated;
    }
  } else if (
    hydrated.order.status === "DISPATCHED" ||
    hydrated.paymentStatus === "RELEASE_PENDING"
  ) {
    const reconciled = await reconcilePendingOrderRelease(hydrated, admin).catch(() => null);
    if (reconciled?.hydrated) {
      hydrated = reconciled.hydrated;
    }
  }

  const readRole = await checkOrderReadAuth(request, hydrated.order, admin);
  const safeNotes = sanitizeDeliveryNotesForRole(
    hydrated.order.delivery_notes,
    readRole,
    hydrated.order.status
  );

  return NextResponse.json(
    {
      success: true,
      id: hydrated.order.id,
      status: hydrated.order.status,
      payment_status: hydrated.paymentStatus,
      receiving_address: hydrated.receivingAddress,
      address_index: hydrated.addressIndex,
      expected_amount_zatoshis: hydrated.expectedAmountZatoshis,
      verified_amount_zatoshis: hydrated.verifiedAmountZatoshis,
      required_confirmations: hydrated.requiredConfirmations,
      payment_expires_at: hydrated.paymentExpiresAt,
      block_height: hydrated.blockHeight,
      reorg_count: hydrated.reorgCount,
      confirmations: hydrated.order.confirmations ?? 0,
      deposit_txid: hydrated.order.deposit_txid,
      fund_txid: hydrated.order.fund_txid,
      release_txid: hydrated.order.release_txid,
      delivery_notes: safeNotes,
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as {
    status?: string;
    key?: string;
    buyerToken?: string;
    rider_phone?: string;
    waybill_notes?: string;
    digital_pickup?: boolean;
    is_digital?: boolean;
    dispute_category?: string;
    message?: string;
    photoUrl?: string;
    sender?: "buyer" | "seller";
  } | null;

  if (!body || typeof body.status !== "string" || !allowed.has(body.status)) {
    return NextResponse.json({ success: false, error: "Invalid order status." }, { status: 400 });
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
  if (!transitions[order.status]?.has(body.status)) {
    return NextResponse.json(
      { success: false, error: `Cannot move an order from ${order.status} to ${body.status}.` },
      { status: 409 }
    );
  }

  const patch: Record<string, unknown> = {};

  if (body.status === "DISPATCHED") {
    // 1. Mandatory seller authorization
    const { data: secret } = await admin
      .from("escrow_order_secrets")
      .select("seller_secret_key")
      .eq("order_id", id)
      .maybeSingle();
    const actorAuth = await authorizeOrderActor(
      order as EscrowOrder,
      { sellerToken: request.headers.get("x-seller-token") ?? body.key },
      admin
    );
    const hasSecretKey = Boolean(secret && matchesSecret(body.key, secret.seller_secret_key));
    if (!hasSecretKey && actorAuth.role !== "seller") {
      return NextResponse.json({ success: false, error: "Seller authorization is required." }, { status: 403 });
    }

    // 2. Either rider_phone OR digital_pickup is required
    const isDigitalFulfillment = Boolean(body.digital_pickup || body.is_digital);

    if (
      !isDigitalFulfillment &&
      (!body.rider_phone || typeof body.rider_phone !== "string" || !body.rider_phone.trim())
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Dispatch rider phone number or digital/pickup fulfillment confirmation is required.",
        },
        { status: 400 }
      );
    }

    patch.rider_phone = isDigitalFulfillment
      ? body.rider_phone?.trim() || "Digital / Direct Pickup"
      : body.rider_phone!.trim();
    if (isDigitalFulfillment) {
      patch.is_digital_fulfillment = true;
    }
    if (body.waybill_notes) patch.waybill_notes = body.waybill_notes.trim();
    patch.dispatched_at = new Date().toISOString();
  }

  if (body.status === "DISPUTED") {
    const buyerToken = request.headers.get("x-buyer-token") ?? body.buyerToken ?? null;
    const sellerToken = request.headers.get("x-seller-token") ?? body.key ?? null;
    const auth = await authorizeOrderActor(
      order as EscrowOrder,
      { buyerToken, sellerToken },
      admin
    );
    let hasLegacySellerKey = false;
    if (!auth.authorized && body.key) {
      const { data: sec } = await admin
        .from("escrow_order_secrets")
        .select("seller_secret_key")
        .eq("order_id", id)
        .maybeSingle();
      if (sec?.seller_secret_key && matchesSecret(body.key, sec.seller_secret_key)) {
        hasLegacySellerKey = true;
      }
    }
    if (!auth.authorized && !hasLegacySellerKey) {
      return NextResponse.json(
        { success: false, error: "Buyer or seller capability authorization is required to raise a dispute." },
        { status: 403 }
      );
    }

    const category = body.dispute_category?.trim() || "Item not delivered";
    patch.dispute_category = category;

    if (body.message) {
      const { metadata } = parseOrderMetadata(order.delivery_notes);
      const thread = Array.isArray(metadata.dispute_thread) ? [...metadata.dispute_thread] : [];
      const newMsg: DisputeMessage = {
        id: `msg_${Date.now()}`,
        sender: body.sender === "seller" ? "seller" : "buyer",
        text: body.message.trim(),
        photoUrl: body.photoUrl,
        createdAt: new Date().toISOString(),
      };
      thread.push(newMsg);
      patch.dispute_thread = thread;
    }
  }

  const updatedDeliveryNotes = mergeOrderMetadata(order.delivery_notes, patch);

  const { error } = await admin
    .from("escrow_orders")
    .update({
      status: body.status,
      delivery_notes: updatedDeliveryNotes,
    })
    .eq("id", id)
    .eq("status", order.status);

  if (error) {
    console.error("[orders/status] update error:", error);
    return NextResponse.json({ success: false, error: "Failed to update order status." }, { status: 500 });
  }

  await recordEscrowAuditLog(
    {
      orderId: id,
      actorType: body.status === "DISPATCHED" ? "seller" : body.sender === "seller" ? "seller" : "buyer",
      action: `status_${body.status.toLowerCase()}`,
      fromStatus: order.status,
      toStatus: body.status,
    },
    admin
  );

  return NextResponse.json({ success: true, status: body.status });
}
