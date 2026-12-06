import { NextRequest, NextResponse } from "next/server";
import { isZcashAddress } from "@/lib/zcash";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { verifyOrderPayment } from "@/lib/payment-verifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = (await request.json().catch(() => null)) as {
    txid?: unknown;
    buyerAddress?: unknown;
  } | null;

  if (
    !body ||
    typeof body.txid !== "string" ||
    !/^[a-f0-9]{64}$/i.test(body.txid.trim()) ||
    typeof body.buyerAddress !== "string" ||
    !isZcashAddress(body.buyerAddress)
  ) {
    return NextResponse.json(
      { success: false, error: "Invalid shielded funding transaction." },
      { status: 400 }
    );
  }

  const cleanTxid = body.txid.trim().toLowerCase();
  const outcome = await verifyOrderPayment({ orderId: id, txid: cleanTxid });

  if (outcome.error === "Escrow order not found.") {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  if (!outcome.verified) {
    return NextResponse.json(
      {
        success: false,
        ...outcome,
        error: outcome.error || "Shielded deposit is not confirmed yet.",
      },
      { status: outcome.syncing || outcome.found ? 202 : 409 }
    );
  }

  await getSupabaseAdmin()
    .from("escrow_orders")
    .update({ buyer_address: body.buyerAddress.trim() })
    .eq("id", id);

  return NextResponse.json({
    success: true,
    verified: true,
    txid: outcome.txid ?? cleanTxid,
    paymentStatus: outcome.paymentStatus,
    confirmations: outcome.confirmations,
  });
}
