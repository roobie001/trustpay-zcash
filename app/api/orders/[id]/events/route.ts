import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { getHydratedOrder } from "@/lib/escrow-store";
import { checkOrderReadAuth } from "@/lib/order-read-auth";
import {
  reconcilePendingOrderRelease,
  syncObserverEventsToDatabase,
} from "@/lib/payment-verifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const POLL_MS = 3500;
const KEEPALIVE_MS = 15000;
const MAX_STREAM_MS = 52000;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const admin = getSupabaseAdmin();
  const initial = await getHydratedOrder(id, admin);
  if (!initial) {
    return new Response(
      JSON.stringify({ success: false, error: "Order not found." }),
      {
        status: 404,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      }
    );
  }

  const readRole = await checkOrderReadAuth(request, initial.order, admin);
  const isAuthorized = readRole === "buyer" || readRole === "seller";
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let lastSignature = "";
      const startedAt = Date.now();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(tickTimer);
        clearInterval(keepaliveTimer);
        try {
          controller.close();
        } catch {
          // Stream already closed
        }
      };

      const pushSnapshot = (hydrated: NonNullable<typeof initial>) => {
        if (closed) return;
        const payload = {
          orderId: hydrated.order.id,
          status: hydrated.order.status,
          paymentStatus: hydrated.paymentStatus,
          network: hydrated.network,
          receivingAddress: hydrated.receivingAddress,
          addressIndex: hydrated.addressIndex,
          ...(isAuthorized
            ? {
                depositTxid: hydrated.order.deposit_txid ?? hydrated.order.fund_txid ?? null,
                releaseTxid: hydrated.order.release_txid ?? null,
                verifiedAmountZatoshis: hydrated.verifiedAmountZatoshis,
              }
            : {}),
          confirmations: hydrated.order.confirmations ?? 0,
          requiredConfirmations: hydrated.requiredConfirmations,
          expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
          blockHeight: hydrated.blockHeight,
          reorgCount: hydrated.reorgCount,
          updatedAt: new Date().toISOString(),
        };
        const sig = JSON.stringify({
          s: payload.status,
          ps: payload.paymentStatus,
          ...(isAuthorized
            ? {
                dtx: payload.depositTxid,
                rtx: payload.releaseTxid,
                v: payload.verifiedAmountZatoshis,
              }
            : {}),
          c: payload.confirmations,
          bh: payload.blockHeight,
          rc: payload.reorgCount,
        });
        if (sig === lastSignature) return;
        lastSignature = sig;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          cleanup();
        }
      };

      pushSnapshot(initial);

      const tickTimer = setInterval(async () => {
        if (closed || request.signal.aborted || Date.now() - startedAt > MAX_STREAM_MS) {
          cleanup();
          return;
        }
        try {
          const current = await getHydratedOrder(id, admin);
          if (!current) {
            cleanup();
            return;
          }
          if (current.order.status === "PENDING_PAYMENT") {
            await syncObserverEventsToDatabase(current.network, admin).catch(() => null);
            const refreshed = await getHydratedOrder(id, admin);
            if (refreshed) pushSnapshot(refreshed);
          } else if (
            current.order.status === "DISPATCHED" ||
            current.paymentStatus === "RELEASE_PENDING"
          ) {
            const reconciled = await reconcilePendingOrderRelease(current, admin).catch(() => null);
            pushSnapshot(reconciled?.hydrated ?? current);
          } else {
            pushSnapshot(current);
          }
        } catch {
          // Keep SSE stream resilient against transient DB/relayer blips
        }
      }, POLL_MS);

      const keepaliveTimer = setInterval(() => {
        if (closed || request.signal.aborted) {
          cleanup();
          return;
        }
        try {
          controller.enqueue(encoder.encode(`: keepalive ${Date.now()}\n\n`));
        } catch {
          cleanup();
        }
      }, KEEPALIVE_MS);

      request.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
