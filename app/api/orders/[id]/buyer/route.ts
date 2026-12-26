import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mergeOrderMetadata } from "@/lib/storage";
import {
  claimBuyerOrderToken,
  recordEscrowAuditLog,
} from "@/lib/escrow-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as {
    buyer_name?: string;
    buyer_phone?: string;
    doorstep_address?: string;
    landmark?: string;
    buyerToken?: string;
    claimSecret?: string;
  } | null;

  if (!body || typeof body.buyer_name !== "string" || !body.buyer_name.trim()) {
    return NextResponse.json(
      { success: false, error: "Buyer full name is required." },
      { status: 400 }
    );
  }
  if (typeof body.buyer_phone !== "string" || !body.buyer_phone.trim()) {
    return NextResponse.json(
      { success: false, error: "Buyer phone number is required." },
      { status: 400 }
    );
  }

  const admin = getSupabaseAdmin();
  const { data: order, error: readErr } = await admin
    .from("escrow_orders")
    .select("id, status, delivery_notes, buyer_name, buyer_address")
    .eq("id", id)
    .maybeSingle();

  if (readErr || !order) {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const providedToken = request.headers.get("x-buyer-token") ?? body.buyerToken ?? null;
  const providedClaimSecret = request.headers.get("x-claim-secret") ?? body.claimSecret ?? null;
  const tokenCheck = await claimBuyerOrderToken(id, providedToken, admin, providedClaimSecret);

  if (!tokenCheck.authorized && tokenCheck.claimRequired) {
    return NextResponse.json(
      {
        success: false,
        error: "A valid per-order buyer claim link is required to initialize checkout for this order.",
      },
      { status: 403 }
    );
  }

  if (!tokenCheck.authorized && tokenCheck.alreadyClaimed) {
    return NextResponse.json(
      {
        success: false,
        error: "This escrow order has already been locked by its buyer session.",
      },
      { status: 403 }
    );
  }

  if (!tokenCheck.authorized) {
    return NextResponse.json(
      {
        success: false,
        error: "Buyer checkout session could not be initialized.",
      },
      { status: 403 }
    );
  }

  const nextNotes = mergeOrderMetadata(order.delivery_notes, {
    doorstep_address: body.doorstep_address?.trim() || undefined,
    landmark: body.landmark?.trim() || undefined,
  });

  const formattedAddress =
    body.doorstep_address?.trim()
      ? body.landmark?.trim()
        ? `${body.doorstep_address.trim()} (Near: ${body.landmark.trim()})`
        : body.doorstep_address.trim()
      : order.buyer_address;

  const { error: upErr } = await admin
    .from("escrow_orders")
    .update({
      buyer_name: body.buyer_name.trim(),
      buyer_phone: body.buyer_phone.trim(),
      buyer_address: formattedAddress,
      delivery_notes: nextNotes,
    })
    .eq("id", id);

  if (upErr) {
    console.error("[orders/buyer] update failed:", upErr);
    return NextResponse.json(
      { success: false, error: upErr.message || "Failed to save buyer delivery details." },
      { status: 500 }
    );
  }

  await recordEscrowAuditLog(
    {
      orderId: id,
      actorType: "buyer",
      action: "buyer_delivery_locked",
    },
    admin
  );

  return NextResponse.json({
    success: true,
    buyerToken: tokenCheck.issuedToken ?? providedToken ?? undefined,
    buyer_address: formattedAddress,
  });
}
