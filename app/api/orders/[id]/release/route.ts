import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { buildExplorerTxUrl } from "@/lib/zcash-config";
import {
  executeVaultPayout,
  PayoutPendingError,
} from "@/lib/zcash-payout";
import { reconcilePendingOrderRelease } from "@/lib/payment-verifier";
import {
  acquirePayoutReleaseLock,
  getExpectedAmountZatoshisForOrder,
  getHydratedOrder,
  getPayoutReleaseRecord,
  recordEscrowAuditLog,
  transitionPayoutReleaseState,
  verifyBuyerOrderToken,
} from "@/lib/escrow-store";
import { isPaymentSettledInEscrow } from "@/lib/escrow-state";
import { formatZatoshisToZec } from "@/lib/zcash-amount";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface ReleaseRequestBody {
  handoverPin?: string;
  buyerToken?: string;
  idempotencyKey?: string;
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => null)) as ReleaseRequestBody | null;
    const admin = getSupabaseAdmin();

    const hydrated = await getHydratedOrder(id, admin);
    if (!hydrated) {
      return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
    }

    const order = hydrated.order;
    const network = hydrated.network;

    // 1. Dispute Guard
    if (order.status === "DISPUTED") {
      return NextResponse.json(
        { success: false, error: "Order is frozen due to an active dispute." },
        { status: 409 }
      );
    }

    // 2. Idempotency Guard (settled in escrow_orders or payout_releases)
    const existingRelease = await getPayoutReleaseRecord(id, admin);
    const settledTxid = order.release_txid || existingRelease?.txid || null;
    if (order.status === "FUNDS_RELEASED" || settledTxid) {
      const explorerUrl = settledTxid ? buildExplorerTxUrl(settledTxid, network) : undefined;
      return NextResponse.json({
        success: true,
        reconciled: true,
        status: "FUNDS_RELEASED",
        paymentStatus: "RELEASED",
        txid: settledTxid ?? undefined,
        payoutTxid: settledTxid ?? undefined,
        explorerUrl,
        network,
      });
    }

    // 3. Escrow Deposit & Fulfillment Guards
    if (hydrated.paymentStatus === "REORGED") {
      return NextResponse.json(
        {
          success: false,
          error: "Deposit was affected by a chain reorganization and is no longer confirmed in escrow.",
        },
        { status: 409 }
      );
    }

    if (
      !isPaymentSettledInEscrow(hydrated.paymentStatus) &&
      order.status !== "DISPATCHED"
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "Escrow deposit has not been verified on-chain.",
        },
        { status: 409 }
      );
    }

    if (order.status !== "DISPATCHED") {
      return NextResponse.json(
        { success: false, error: "Only dispatched orders can be released." },
        { status: 409 }
      );
    }

    // 4. Strictly Read-Only Buyer Capability Token Authorization + Salted Handover PIN Verification
    const providedBuyerToken =
      request.headers.get("x-buyer-token") ?? body?.buyerToken ?? null;
    const providedPin = typeof body?.handoverPin === "string" ? body.handoverPin.trim() : undefined;
    const tokenCheck = await verifyBuyerOrderToken(id, providedBuyerToken, providedPin, admin);

    if (!tokenCheck.claimed || !tokenCheck.authorized) {
      return NextResponse.json(
        {
          success: false,
          error: !tokenCheck.claimed
            ? "Buyer authorization has not been claimed for this order."
            : "Valid buyer authorization token is required to confirm delivery and release escrow funds.",
        },
        { status: 403 }
      );
    }

    const requirePin = process.env.ZCASH_REQUIRE_HANDOVER_PIN === "true";
    const pinCheckRequested =
      requirePin || (tokenCheck.hasStoredPin && Boolean(providedPin && providedPin.length > 0));
    if (pinCheckRequested && !tokenCheck.pinVerified) {
      return NextResponse.json(
        { success: false, error: "Invalid 4-digit delivery handover PIN." },
        { status: 403 }
      );
    }

    // 5. Compute Exact Integer Payout Zatoshis & Reconcile Any In-Flight Broadcast Before Lock Acquisition
    const payoutAmountZatoshis = getExpectedAmountZatoshisForOrder(order);
    const payoutAmountZec = Number(formatZatoshisToZec(payoutAmountZatoshis));
    const idempotencyKey =
      typeof body?.idempotencyKey === "string" && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : `release:${id}:${payoutAmountZatoshis}`;

    if (
      existingRelease &&
      (existingRelease.status === "PREPARED" ||
        existingRelease.status === "RELEASE_REQUESTED" ||
        hydrated.paymentStatus === "RELEASE_PENDING")
    ) {
      const reconciled = await reconcilePendingOrderRelease(hydrated, admin);

      if (reconciled.status === "BROADCAST" && reconciled.txid) {
        return NextResponse.json({
          success: true,
          reconciled: true,
          status: "FUNDS_RELEASED",
          paymentStatus: "RELEASED",
          txid: reconciled.txid,
          payoutTxid: reconciled.txid,
          explorerUrl: reconciled.explorerUrl,
          network,
          pool: reconciled.pool,
          amountZatoshis: payoutAmountZatoshis,
          settledAt: new Date().toISOString(),
          delivery_notes: reconciled.hydrated.order.delivery_notes ?? order.delivery_notes,
        });
      }

      if (reconciled.status === "PREPARED") {
        return NextResponse.json(
          {
            success: true,
            pending: true,
            status: "DISPATCHED",
            paymentStatus: "RELEASE_PENDING",
            network,
            message: "A payout broadcast is already in progress on the relayer.",
          },
          { status: 202 }
        );
      }
    }

    const lock = await acquirePayoutReleaseLock(
      {
        orderId: id,
        idempotencyKey,
        network,
        destinationAddress: order.vendor_address,
        amountZatoshis: payoutAmountZatoshis,
      },
      admin
    );

    if (!lock.acquired) {
      if (lock.existingTxid) {
        return NextResponse.json({
          success: true,
          reconciled: true,
          status: "FUNDS_RELEASED",
          paymentStatus: "RELEASED",
          txid: lock.existingTxid,
          payoutTxid: lock.existingTxid,
          explorerUrl: buildExplorerTxUrl(lock.existingTxid, network),
          network,
        });
      }
      if (lock.existingStatus === "PREPARED" || hydrated.paymentStatus === "RELEASE_PENDING") {
        return NextResponse.json(
          {
            success: true,
            pending: true,
            status: "DISPATCHED",
            paymentStatus: "RELEASE_PENDING",
            network,
            message: lock.reason || "A ZEC payout broadcast is already in progress.",
          },
          { status: 202 }
        );
      }
      return NextResponse.json(
        {
          success: false,
          error: lock.reason || "A ZEC payout broadcast is already in progress for this order.",
        },
        { status: 409 }
      );
    }

    await transitionPayoutReleaseState(
      {
        orderId: id,
        fromStatus: "RELEASE_REQUESTED",
        toStatus: "PREPARED",
      },
      admin
    );

    // 6. Execute Vault Payout (with idempotencyKey + pre-broadcast outgoing transfer reconciliation)
    let payoutResult;
    try {
      payoutResult = await executeVaultPayout({
        orderId: order.id,
        network,
        recipientAddress: order.vendor_address,
        payoutAmountZec,
        vaultAddressOverride: order.escrow_vault_address,
        idempotencyKey,
      });
    } catch (payoutErr) {
      if (payoutErr instanceof PayoutPendingError) {
        await transitionPayoutReleaseState(
          {
            orderId: id,
            fromStatus: "PREPARED",
            toStatus: "PREPARED",
            errorMessage: null,
          },
          admin
        );
        return NextResponse.json(
          {
            success: true,
            pending: true,
            status: "DISPATCHED",
            paymentStatus: "RELEASE_PENDING",
            network,
            message: payoutErr.message,
          },
          { status: 202 }
        );
      }

      const message =
        payoutErr instanceof Error ? payoutErr.message : "Failed to broadcast ZEC payout transaction.";
      console.error("[orders/release] on-chain payout failed:", payoutErr);

      await transitionPayoutReleaseState(
        {
          orderId: id,
          fromStatus: "PREPARED",
          toStatus: "RELEASE_FAILED",
          errorMessage: message,
        },
        admin
      );

      return NextResponse.json(
        { success: false, status: "RELEASE_FAILED", error: message, network },
        { status: 502 }
      );
    }

    // 7. Record Broadcast & Settled State
    await transitionPayoutReleaseState(
      {
        orderId: id,
        fromStatus: "PREPARED",
        toStatus: "CONFIRMED",
        txid: payoutResult.txid,
        pool: payoutResult.pool,
        explorerUrl: payoutResult.explorerUrl,
      },
      admin
    );

    await recordEscrowAuditLog(
      {
        orderId: id,
        actorType: "buyer",
        action: "escrow_released",
        fromStatus: order.status,
        toStatus: "FUNDS_RELEASED",
        details: {
          txid: payoutResult.txid,
          amountZatoshis: payoutAmountZatoshis,
          pool: payoutResult.pool,
        },
      },
      admin
    );

    const refreshed = await getHydratedOrder(id, admin);
    return NextResponse.json({
      success: true,
      status: "FUNDS_RELEASED",
      paymentStatus: "RELEASED",
      txid: payoutResult.txid,
      payoutTxid: payoutResult.txid,
      explorerUrl: payoutResult.explorerUrl,
      network,
      pool: payoutResult.pool,
      feeZatoshis: payoutResult.feeZatoshis,
      changeZatoshis: payoutResult.changeZatoshis,
      amountZatoshis: payoutAmountZatoshis,
      settledAt: new Date().toISOString(),
      delivery_notes: refreshed?.order.delivery_notes ?? order.delivery_notes,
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
