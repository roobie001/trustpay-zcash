import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mergeOrderMetadata, parseOrderMetadata } from "@/lib/storage";
import { getHandoverPin } from "@/lib/zcash";
import { buildExplorerTxUrl, resolveOrderNetwork } from "@/lib/zcash-config";
import { executeVaultPayout } from "@/lib/zcash-payout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface ReleaseRequestBody {
  handoverPin?: string;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as ReleaseRequestBody | null;

    const admin = getSupabaseAdmin();
    const { data: order, error } = await admin
      .from("escrow_orders")
      .select(
        "id, status, vendor_address, escrow_vault_address, amount, delivery_fee, release_txid, delivery_notes"
      )
      .eq("id", id)
      .maybeSingle();

    if (error) {
      console.error("[orders/release] order lookup failed:", error);
      return NextResponse.json({ success: false, error: error.message }, { status: 500 });
    }
    if (!order) {
      return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
    }

    const network = resolveOrderNetwork(order);

    // 1. Dispute Guard
    if (order.status === "DISPUTED") {
      return NextResponse.json(
        { success: false, error: "Order is frozen due to an active dispute." },
        { status: 409 }
      );
    }

    // 2. Idempotency Guard (prevent double-payouts)
    if (order.status === "FUNDS_RELEASED" || order.release_txid) {
      const existingTxid = order.release_txid ?? undefined;
      const explorerUrl = existingTxid ? buildExplorerTxUrl(existingTxid, network) : undefined;
      return NextResponse.json({
        success: true,
        status: "FUNDS_RELEASED",
        txid: existingTxid,
        payoutTxid: existingTxid,
        explorerUrl,
        network,
      });
    }

    if (order.status !== "DISPATCHED") {
      return NextResponse.json(
        { success: false, error: "Only dispatched orders can be released." },
        { status: 409 }
      );
    }

    // 3. Optional Handover PIN Guard
    const requirePin = process.env.ZCASH_REQUIRE_HANDOVER_PIN === "true";
    if (requirePin || body?.handoverPin !== undefined) {
      const submittedPin = typeof body?.handoverPin === "string" ? body.handoverPin.trim() : "";
      if (submittedPin !== getHandoverPin(order.id)) {
        return NextResponse.json(
          { success: false, error: "Invalid 4-digit delivery handover PIN." },
          { status: 403 }
        );
      }
    }

    // 4. Concurrency Lock Guard (prevent duplicate simultaneous broadcasts)
    const { metadata } = parseOrderMetadata(order.delivery_notes);
    if (metadata.payout_lock_at) {
      const lockAgeMs = Date.now() - new Date(metadata.payout_lock_at).getTime();
      if (Number.isFinite(lockAgeMs) && lockAgeMs >= 0 && lockAgeMs < 30_000) {
        return NextResponse.json(
          { success: false, error: "A ZEC payout broadcast is already in progress for this order." },
          { status: 409 }
        );
      }
    }

    const lockNotes = mergeOrderMetadata(order.delivery_notes, {
      payout_status: "PROCESSING",
      payout_lock_at: new Date().toISOString(),
      payout_error: undefined,
    });
    await admin
      .from("escrow_orders")
      .update({ delivery_notes: lockNotes })
      .eq("id", id)
      .eq("status", "DISPATCHED");

    const payoutAmountZec = Number(order.amount) + Number(order.delivery_fee || 0);

    // 5. Build, Sign & Broadcast Real Zcash Vault Disbursement
    let payoutResult;
    try {
      payoutResult = await executeVaultPayout({
        orderId: order.id,
        network,
        recipientAddress: order.vendor_address,
        payoutAmountZec,
        vaultAddressOverride: order.escrow_vault_address,
      });
    } catch (payoutErr) {
      const message =
        payoutErr instanceof Error ? payoutErr.message : "Failed to broadcast ZEC payout transaction.";
      console.error("[orders/release] on-chain payout failed:", payoutErr);

      const failedNotes = mergeOrderMetadata(order.delivery_notes, {
        payout_status: "FAILED",
        payout_error: message,
        payout_lock_at: undefined,
        network,
      });
      await admin
        .from("escrow_orders")
        .update({ delivery_notes: failedNotes })
        .eq("id", id)
        .eq("status", "DISPATCHED");

      return NextResponse.json(
        { success: false, error: message, network },
        { status: 502 }
      );
    }

    // 6. Persist Settled State & Explorer Receipt
    const nowIso = new Date().toISOString();
    const settledNotes = mergeOrderMetadata(order.delivery_notes, {
      payout_status: "SETTLED",
      settled_at: nowIso,
      payout_error: undefined,
      payout_lock_at: undefined,
      payout_txid: payoutResult.txid,
      payout_explorer_url: payoutResult.explorerUrl,
      payout_pool: payoutResult.pool,
      network,
    });

    const { data: releasedOrder, error: updateError } = await admin
      .from("escrow_orders")
      .update({
        status: "FUNDS_RELEASED",
        release_txid: payoutResult.txid,
        delivery_notes: settledNotes,
      })
      .eq("id", id)
      .eq("status", "DISPATCHED")
      .select("id, status, release_txid, delivery_notes")
      .maybeSingle();

    if (updateError) {
      console.error("[orders/release] payout DB update failed after broadcast:", {
        orderId: id,
        txid: payoutResult.txid,
        error: updateError,
      });
      return NextResponse.json(
        {
          success: false,
          error: `ZEC payout was broadcast (${payoutResult.txid}), but database update failed: ${updateError.message}`,
          txid: payoutResult.txid,
          explorerUrl: payoutResult.explorerUrl,
        },
        { status: 500 }
      );
    }

    if (!releasedOrder) {
      return NextResponse.json(
        {
          success: false,
          error: "Order state changed before the payout receipt could be recorded.",
          txid: payoutResult.txid,
          explorerUrl: payoutResult.explorerUrl,
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      status: "FUNDS_RELEASED",
      txid: payoutResult.txid,
      payoutTxid: payoutResult.txid,
      explorerUrl: payoutResult.explorerUrl,
      network,
      pool: payoutResult.pool,
      feeZatoshis: payoutResult.feeZatoshis,
      changeZatoshis: payoutResult.changeZatoshis,
      settledAt: nowIso,
      delivery_notes: releasedOrder.delivery_notes,
    });
  } catch (error) {
    console.error("[orders/release] unexpected error:", error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}
