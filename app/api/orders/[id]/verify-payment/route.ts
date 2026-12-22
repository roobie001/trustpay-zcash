import { NextRequest, NextResponse } from "next/server";
import { verifyOrderPayment } from "@/lib/payment-verifier";
import { isValidZcashTxid } from "@/lib/zcash-verifier";

function isDemoMode(): boolean {
  return process.env.ZCASH_DEMO_MODE === "true";
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/orders/[id]/verify-payment
 * Authoritative automatic check: syncs relayer observer events & checks per-order
 * diversified address / memo / transparent vault outputs.
 */
export async function GET(_request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  if (!id) {
    return NextResponse.json({ success: false, error: "Missing order ID." }, { status: 400 });
  }

  const outcome = await verifyOrderPayment({ orderId: id });
  if (outcome.error === "Escrow order not found.") {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const safeOutcome = { ...outcome };
  delete safeOutcome.order;
  return NextResponse.json(
    {
      success: true,
      ...safeOutcome,
      receivedZatoshis: outcome.receivedAmountZatoshis,
      expectedZatoshis: outcome.expectedAmountZatoshis,
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}

/**
 * POST /api/orders/[id]/verify-payment
 * Authoritative verification for both manual 64-hex TXID submission and explicit scan trigger.
 */
export async function POST(request: NextRequest, { params }: RouteContext) {
  const { id } = await params;
  if (!id) {
    return NextResponse.json({ success: false, error: "Missing order ID." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    txid?: unknown;
    demoConfirmed?: boolean;
  } | null;

  const rawTxid = typeof body?.txid === "string" ? body.txid.trim().toLowerCase() : null;
  if (rawTxid && !isValidZcashTxid(rawTxid)) {
    return NextResponse.json(
      {
        success: false,
        verified: false,
        error: "Invalid transaction hash. Provide a 64-character hexadecimal Zcash TXID.",
      },
      { status: 400 }
    );
  }

  if (!rawTxid && !body?.demoConfirmed) {
    const outcome = await verifyOrderPayment({ orderId: id });
    if (outcome.error === "Escrow order not found.") {
      return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
    }
    const safeOutcome = { ...outcome };
    delete safeOutcome.order;
    return NextResponse.json(
      {
        success: outcome.verified || outcome.found || Boolean(outcome.syncing),
        ...safeOutcome,
        receivedZatoshis: outcome.receivedAmountZatoshis,
        expectedZatoshis: outcome.expectedAmountZatoshis,
      },
      {
        status: outcome.verified ? 200 : outcome.syncing || outcome.found ? 202 : 400,
        headers: { "Cache-Control": "no-store, max-age=0" },
      }
    );
  }

  if (body?.demoConfirmed && !isDemoMode()) {
    return NextResponse.json(
      { success: false, error: "Demo payment confirmation is disabled in live mode." },
      { status: 403 }
    );
  }

  const outcome = await verifyOrderPayment({
    orderId: id,
    txid: rawTxid,
    demoConfirmed: Boolean(body?.demoConfirmed),
  });

  if (outcome.error === "Escrow order not found.") {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const safeOutcome = { ...outcome };
  delete safeOutcome.order;

  if (!outcome.verified) {
    if (outcome.syncing || outcome.found) {
      return NextResponse.json(
        {
          success: false,
          ...safeOutcome,
          status: outcome.syncing ? "syncing" : outcome.paymentStatus,
          receivedZatoshis: outcome.receivedAmountZatoshis,
          expectedZatoshis: outcome.expectedAmountZatoshis,
        },
        { status: 202, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }

    const isReplay = Boolean(outcome.error && /already (?:bound|claimed)/i.test(outcome.error));
    const statusCode = outcome.expired ? 410 : isReplay ? 409 : 400;

    return NextResponse.json(
      {
        success: false,
        ...safeOutcome,
        receivedZatoshis: outcome.receivedAmountZatoshis,
        expectedZatoshis: outcome.expectedAmountZatoshis,
      },
      { status: statusCode, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  return NextResponse.json(
    {
      success: true,
      ...safeOutcome,
      receivedZatoshis: outcome.receivedAmountZatoshis,
      expectedZatoshis: outcome.expectedAmountZatoshis,
    },
    { headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
