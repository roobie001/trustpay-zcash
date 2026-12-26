import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { checkOrderReadAuth, sanitizeDeliveryNotesForRole } from "@/lib/order-read-auth";
import type { EscrowOrder } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId)) {
    return NextResponse.json({ success: false, error: "Invalid order ID." }, { status: 400 });
  }

  const admin = getSupabaseAdmin();
  const { data: row, error } = await admin
    .from("escrow_orders")
    .select("*")
    .eq("id", cleanId)
    .maybeSingle();

  if (error || !row) {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const order = row as EscrowOrder;
  const role = await checkOrderReadAuth(request, order, admin);
  const hideBuyerPii = role === "public" || (role === "seller" && order.status === "PENDING_PAYMENT");

  const safeOrder: EscrowOrder = {
    ...order,
    seller_phone: role === "public" ? "" : order.seller_phone,
    buyer_name: hideBuyerPii ? null : order.buyer_name,
    buyer_phone: hideBuyerPii ? null : order.buyer_phone,
    buyer_address: hideBuyerPii ? null : order.buyer_address,
    delivery_notes: sanitizeDeliveryNotesForRole(order.delivery_notes, role, order.status),
  };

  return NextResponse.json(
    { success: true, role, order: safeOrder },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
