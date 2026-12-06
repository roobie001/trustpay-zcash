import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import type { EscrowOrder } from "@/lib/supabase";
import {
  checkTxidReplayConflict,
  getDefaultRequiredConfirmations,
  getHydratedOrder,
  getPayoutReleaseRecord,
  listOrderPaymentEvents,
  markOrderExpired,
  recordEscrowAuditLog,
  recordPaymentObservation,
  saveSubmittedTxidHint,
  transitionPayoutReleaseState,
  type HydratedOrderView,
} from "@/lib/escrow-store";
import { buildExplorerTxUrl } from "@/lib/zcash-config";
import { reconcileRelayerRelease } from "@/lib/zcash-payout";
import {
  isPaymentSettledInEscrow,
  type PaymentLifecycleStatus,
} from "@/lib/escrow-state";
import {
  formatZatoshisToZec,
  zatoshisToOrderZecNumber,
} from "@/lib/zcash-amount";
import { parseOrderMetadata, type ZcashNetwork } from "@/lib/storage";
import { resolveTransparentVaultLookup } from "@/lib/zcash-rpc";

function isDemoMode(): boolean {
  return process.env.ZCASH_DEMO_MODE === "true";
}
import {
  fetchRelayerPaymentEvents,
  findDepositUtxoForOrder,
  isValidZcashTxid,
  scanShieldedRelayerForOrder,
  verifyOnChainTx,
} from "@/lib/zcash-verifier";

export interface PaymentVerificationOutcome {
  verified: boolean;
  found: boolean;
  status: string;
  paymentStatus: PaymentLifecycleStatus;
  orderId: string;
  network: ZcashNetwork;
  receivingAddress: string;
  addressIndex: number | null;
  txid: string | null;
  confirmations: number;
  requiredConfirmations: number;
  blockHeight: number | null;
  expectedAmountZatoshis: number;
  receivedAmountZatoshis: number;
  remainingZatoshis: number;
  overpaid: boolean;
  underpaid: boolean;
  expired: boolean;
  reorged: boolean;
  syncing?: boolean;
  retryAfterMs?: number;
  source?: string;
  message?: string;
  error?: string;
  order?: EscrowOrder;
}

const inMemoryObserverSeq: Record<ZcashNetwork, number> = {
  testnet: 0,
  mainnet: 0,
};

const inMemoryObserverEpoch: Record<ZcashNetwork, string | null> = {
  testnet: null,
  mainnet: null,
};

function classifyPaymentStatusFromConfirmation(input: {
  confirmations: number;
  requiredConfirmations: number;
  totalReceivedZatoshis: number;
  expectedAmountZatoshis: number;
  reorged?: boolean;
}): PaymentLifecycleStatus {
  if (input.reorged) return "REORGED";
  if (input.totalReceivedZatoshis < input.expectedAmountZatoshis) {
    return input.confirmations > 0 ? "CONFIRMING" : "PAYMENT_DETECTED";
  }
  if (input.confirmations >= input.requiredConfirmations) {
    return "HELD_IN_ESCROW";
  }
  return input.confirmations > 0 ? "CONFIRMING" : "PAYMENT_DETECTED";
}

function buildOutcomeFromHydrated(
  hydrated: HydratedOrderView,
  overrides: Partial<PaymentVerificationOutcome> = {}
): PaymentVerificationOutcome {
  const remainingZatoshis = Math.max(
    0,
    hydrated.expectedAmountZatoshis - hydrated.verifiedAmountZatoshis
  );
  const settled = isPaymentSettledInEscrow(hydrated.paymentStatus);

  return {
    verified: settled,
    found: settled || Boolean(hydrated.order.deposit_txid || hydrated.order.fund_txid) || hydrated.verifiedAmountZatoshis > 0,
    status: hydrated.order.status,
    paymentStatus: hydrated.paymentStatus,
    orderId: hydrated.order.id,
    network: hydrated.network,
    receivingAddress: hydrated.receivingAddress,
    addressIndex: hydrated.addressIndex,
    txid: hydrated.order.deposit_txid ?? hydrated.order.fund_txid ?? null,
    confirmations: hydrated.order.confirmations ?? 0,
    requiredConfirmations: hydrated.requiredConfirmations,
    blockHeight: hydrated.blockHeight,
    expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
    receivedAmountZatoshis: hydrated.verifiedAmountZatoshis,
    remainingZatoshis,
    overpaid: hydrated.verifiedAmountZatoshis > hydrated.expectedAmountZatoshis,
    underpaid:
      hydrated.verifiedAmountZatoshis > 0 &&
      hydrated.verifiedAmountZatoshis < hydrated.expectedAmountZatoshis,
    expired: hydrated.paymentStatus === "EXPIRED",
    reorged: hydrated.paymentStatus === "REORGED",
    order: hydrated.order,
    ...overrides,
  };
}

/**
 * Reconciles an order in PREPARED / RELEASE_PENDING state against the relayer's
 * durable payout ledger and outgoing note/coin history without re-broadcasting.
 */
export async function reconcilePendingOrderRelease(
  hydrated: HydratedOrderView,
  adminClient?: SupabaseClient
): Promise<{
  reconciled: boolean;
  status: "BROADCAST" | "PREPARED" | "FAILED" | "NOT_FOUND" | "UNAVAILABLE";
  txid?: string;
  explorerUrl?: string;
  pool?: "shielded" | "transparent";
  error?: string;
  hydrated: HydratedOrderView;
}> {
  const admin = adminClient ?? getSupabaseAdmin();
  const release = await getPayoutReleaseRecord(hydrated.order.id, admin);

  if (
    hydrated.order.status === "FUNDS_RELEASED" ||
    hydrated.order.release_txid
  ) {
    const existingTxid = hydrated.order.release_txid || release?.txid || undefined;
    return {
      reconciled: true,
      status: "BROADCAST",
      txid: existingTxid,
      explorerUrl: existingTxid ? buildExplorerTxUrl(existingTxid, hydrated.network) : undefined,
      hydrated,
    };
  }

  const isPending =
    hydrated.paymentStatus === "RELEASE_PENDING" ||
    release?.status === "PREPARED" ||
    release?.status === "RELEASE_REQUESTED";

  if (!isPending) {
    return { reconciled: false, status: "NOT_FOUND", hydrated };
  }

  const check = await reconcileRelayerRelease({
    orderId: hydrated.order.id,
    network: hydrated.network,
    idempotencyKey: release?.idempotency_key,
  });

  if (check.status === "BROADCAST" && check.txid) {
    const pool = check.shielded === false ? "transparent" : "shielded";
    const explorerUrl = check.explorerUrl || buildExplorerTxUrl(check.txid, hydrated.network);
    const fromStatus =
      release?.status === "RELEASE_REQUESTED" ? "RELEASE_REQUESTED" : "PREPARED";
    await transitionPayoutReleaseState(
      {
        orderId: hydrated.order.id,
        fromStatus,
        toStatus: "CONFIRMED",
        txid: check.txid,
        pool,
        explorerUrl,
      },
      admin
    );
    await recordEscrowAuditLog(
      {
        orderId: hydrated.order.id,
        actorType: "system",
        action: "escrow_released_reconciled",
        fromStatus: hydrated.order.status,
        toStatus: "FUNDS_RELEASED",
        details: {
          txid: check.txid,
          pool,
          reconciled: true,
        },
      },
      admin
    );
    const updated = (await getHydratedOrder(hydrated.order.id, admin)) ?? hydrated;
    return {
      reconciled: true,
      status: "BROADCAST",
      txid: check.txid,
      explorerUrl,
      pool,
      hydrated: updated,
    };
  }

  return {
    reconciled: false,
    status: check.status,
    error: check.error,
    hydrated,
  };
}

/**
 * Pulls new incoming note events from the relayer durable observer checkpoint
 * and reconciles matching escrow orders by diversified receiving address / index.
 */
export async function syncObserverEventsToDatabase(
  network: ZcashNetwork,
  adminClient?: SupabaseClient
): Promise<{
  available: boolean;
  processedEvents: number;
  lastEventSeq: number;
}> {
  const admin = adminClient ?? getSupabaseAdmin();

  let sinceSeq = inMemoryObserverSeq[network];
  let storedEpoch = inMemoryObserverEpoch[network];
  try {
    const { data: cpRow, error } = await admin
      .from("observer_checkpoints")
      .select("last_event_seq, checkpoint_epoch")
      .eq("network", network)
      .maybeSingle();
    if (!error && cpRow) {
      if (typeof cpRow.last_event_seq === "number") {
        sinceSeq = Math.max(sinceSeq, cpRow.last_event_seq);
      }
      if (typeof cpRow.checkpoint_epoch === "string" && cpRow.checkpoint_epoch) {
        storedEpoch = cpRow.checkpoint_epoch;
      }
    }
  } catch {
    // Use in-memory fallback seq/epoch if table or column not yet migrated
  }

  let batch = await fetchRelayerPaymentEvents(network, sinceSeq, 200);
  if (!batch.available) {
    return {
      available: false,
      processedEvents: 0,
      lastEventSeq: batch.lastEventSeq,
    };
  }

  const epochChanged = Boolean(
    batch.checkpointEpoch && storedEpoch && batch.checkpointEpoch !== storedEpoch
  );
  const seqRegressed = typeof batch.lastEventSeq === "number" && batch.lastEventSeq < sinceSeq;

  if (epochChanged || seqRegressed) {
    sinceSeq = 0;
    inMemoryObserverSeq[network] = 0;
    batch = await fetchRelayerPaymentEvents(network, 0, 500);
    if (!batch.available) {
      return {
        available: false,
        processedEvents: 0,
        lastEventSeq: 0,
      };
    }
  }

  if (batch.checkpointEpoch) {
    inMemoryObserverEpoch[network] = batch.checkpointEpoch;
  }

  if (batch.events.length === 0) {
    if (epochChanged || seqRegressed || (batch.checkpointEpoch && !storedEpoch)) {
      try {
        await admin.from("observer_checkpoints").upsert(
          {
            network,
            last_synced_height: batch.walletScannedHeight ?? null,
            last_event_seq: inMemoryObserverSeq[network],
            checkpoint_epoch: inMemoryObserverEpoch[network],
            updated_at: new Date().toISOString(),
          },
          { onConflict: "network" }
        );
      } catch {
        // Pre-migration fallback
      }
    }
    return {
      available: true,
      processedEvents: 0,
      lastEventSeq: batch.lastEventSeq,
    };
  }

  // Load candidate active orders on this network once for address matching
  const { data: orders } = await admin
    .from("escrow_orders")
    .select("*")
    .in("status", ["PENDING_PAYMENT", "HELD_IN_ESCROW", "DISPATCHED"])
    .order("created_at", { ascending: false })
    .limit(200);

  const hydratedOrders = (orders || []).map((o) => o as EscrowOrder);
  let paymentRequests: Array<{ order_id: string; receiving_address: string; address_index: number | null }> = [];
  try {
    const { data: prs } = await admin
      .from("payment_requests")
      .select("order_id, receiving_address, address_index")
      .eq("network", network);
    if (Array.isArray(prs)) {
      paymentRequests = prs as typeof paymentRequests;
    }
  } catch {
    // Optional table before migration
  }

  let processed = 0;
  let maxSeq = sinceSeq;

  for (const ev of batch.events) {
    if (typeof ev.eventSeq === "number" && ev.eventSeq > maxSeq) {
      maxSeq = ev.eventSeq;
    }

    let matchedOrderId: string | null = null;
    if (ev.recipientAddress || typeof ev.addressIndex === "number") {
      const prMatch = paymentRequests.find(
        (pr) =>
          (ev.recipientAddress && pr.receiving_address === ev.recipientAddress) ||
          (typeof ev.addressIndex === "number" && pr.address_index === ev.addressIndex)
      );
      if (prMatch) {
        matchedOrderId = prMatch.order_id;
      } else {
        const ordMatch = hydratedOrders.find(
          (o) =>
            (ev.recipientAddress &&
              (o.receiving_address === ev.recipientAddress ||
                (o.delivery_notes && o.delivery_notes.includes(ev.recipientAddress)))) ||
            (typeof ev.addressIndex === "number" && o.address_index === ev.addressIndex)
        );
        if (ordMatch) matchedOrderId = ordMatch.id;
      }
    }

    if (!matchedOrderId) continue;

    let hydrated = await getHydratedOrder(matchedOrderId, admin);
    if (!hydrated || hydrated.network !== network) continue;

    // Enforce expiration BEFORE processing incoming payment events
    const isReorg = ev.eventType === "REORGED" || String(ev.status).toUpperCase() === "REORGED";
    const isExpiredByTime = Boolean(
      hydrated.paymentExpiresAt && Date.now() > Date.parse(hydrated.paymentExpiresAt)
    );
    if (
      !isReorg &&
      (hydrated.paymentStatus === "EXPIRED" ||
        (isExpiredByTime &&
          (hydrated.paymentStatus === "AWAITING_PAYMENT" ||
            hydrated.paymentStatus === "REORGED")))
    ) {
      if (hydrated.paymentStatus !== "EXPIRED") {
        hydrated = await markOrderExpired(
          hydrated,
          {
            reason: "observer_late_payment_after_expiry",
            lateTxid: ev.txid,
            lateAmountZatoshis: ev.amountZatoshis,
          },
          admin
        );
      } else {
        await recordEscrowAuditLog(
          {
            orderId: matchedOrderId,
            actorType: "observer",
            action: "late_payment_after_expiry",
            fromStatus: hydrated.paymentStatus,
            toStatus: "EXPIRED",
            details: { txid: ev.txid, amountZatoshis: ev.amountZatoshis },
          },
          admin
        );
      }
      continue;
    }

    const replay = await checkTxidReplayConflict(
      network,
      ev.txid,
      matchedOrderId,
      hydrated.receivingAddress,
      admin
    );
    if (replay.conflict) continue;

    // Estimate cumulative received amount after this event
    const priorEvents = await listOrderPaymentEvents(matchedOrderId, admin);
    const otherOutputsSum = priorEvents
      .filter(
        (pe) =>
          pe.status !== "REORGED" &&
          !(pe.txid === ev.txid && Number(pe.output_index) === Number(ev.outputIndex ?? 0))
      )
      .reduce((sum, pe) => sum + Math.max(0, Math.round(Number(pe.amount_zatoshis || 0))), 0);

    const cumulativeZats = isReorg ? otherOutputsSum : otherOutputsSum + ev.amountZatoshis;
    const nextPaymentStatus = classifyPaymentStatusFromConfirmation({
      confirmations: ev.confirmations,
      requiredConfirmations: hydrated.requiredConfirmations,
      totalReceivedZatoshis: cumulativeZats,
      expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
      reorged: isReorg,
    });

    await recordPaymentObservation(
      {
        orderId: matchedOrderId,
        network,
        txid: ev.txid,
        outputIndex: ev.outputIndex ?? 0,
        receivingAddress: ev.recipientAddress,
        addressIndex: ev.addressIndex,
        amountZatoshis: ev.amountZatoshis,
        confirmations: ev.confirmations,
        blockHeight: ev.blockHeight,
        nextPaymentStatus,
        source: "observer",
        rawEvent: ev as unknown as Record<string, unknown>,
      },
      admin
    );
    processed += 1;
  }

  inMemoryObserverSeq[network] = Math.max(inMemoryObserverSeq[network], maxSeq, batch.lastEventSeq);
  try {
    await admin.from("observer_checkpoints").upsert(
      {
        network,
        last_synced_height: batch.walletScannedHeight ?? null,
        last_event_seq: inMemoryObserverSeq[network],
        checkpoint_epoch: inMemoryObserverEpoch[network],
        updated_at: new Date().toISOString(),
      },
      { onConflict: "network" }
    );
  } catch {
    // Pre-migration fallback
  }

  return {
    available: true,
    processedEvents: processed,
    lastEventSeq: inMemoryObserverSeq[network],
  };
}

/**
 * Single authoritative verification entry point used for BOTH automatic payment polling
 * and manual TXID submission. Always uses exact integer zatoshis and enforces replay,
 * underpayment, confirmation, expiry, and reorg safety.
 */
export async function verifyOrderPayment(
  input: {
    orderId: string;
    txid?: string | null;
    demoConfirmed?: boolean;
  },
  adminClient?: SupabaseClient
): Promise<PaymentVerificationOutcome> {
  const admin = adminClient ?? getSupabaseAdmin();
  let hydrated = await getHydratedOrder(input.orderId, admin);
  if (!hydrated) {
    return {
      verified: false,
      found: false,
      status: "PENDING_PAYMENT",
      paymentStatus: "AWAITING_PAYMENT",
      orderId: input.orderId,
      network: "testnet",
      receivingAddress: "",
      addressIndex: null,
      txid: null,
      confirmations: 0,
      requiredConfirmations: getDefaultRequiredConfirmations(),
      blockHeight: null,
      expectedAmountZatoshis: 0,
      receivedAmountZatoshis: 0,
      remainingZatoshis: 0,
      overpaid: false,
      underpaid: false,
      expired: false,
      reorged: false,
      error: "Escrow order not found.",
    };
  }

  const network = hydrated.network;

  // Demo mode strictly gated by ZCASH_DEMO_MODE=true
  if (isDemoMode() && input.demoConfirmed) {
    const syntheticTxid =
      input.txid && isValidZcashTxid(input.txid)
        ? input.txid.trim().toLowerCase()
        : hydrated.order.id.replace(/-/g, "").padEnd(64, "0").slice(0, 64);

    const res = await recordPaymentObservation(
      {
        orderId: hydrated.order.id,
        network,
        txid: syntheticTxid,
        outputIndex: 0,
        receivingAddress: hydrated.receivingAddress,
        addressIndex: hydrated.addressIndex,
        amountZatoshis: hydrated.expectedAmountZatoshis,
        confirmations: hydrated.requiredConfirmations,
        blockHeight: null,
        nextPaymentStatus: "HELD_IN_ESCROW",
        source: "manual_txid",
      },
      admin
    );
    return buildOutcomeFromHydrated(res.hydrated ?? hydrated, {
      source: "demo",
      message: "Demo payment recorded in escrow.",
    });
  }

  // Check if already funds-released first
  if (
    hydrated.order.status === "FUNDS_RELEASED" ||
    hydrated.paymentStatus === "RELEASED"
  ) {
    return buildOutcomeFromHydrated(hydrated, {
      verified: true,
      found: true,
      message: "Escrow funds have already been released.",
    });
  }

  // Enforce expiration BEFORE pulling observer events so late deposits cannot resurrect an expired order
  if (
    hydrated.paymentStatus === "EXPIRED" ||
    ((hydrated.paymentStatus === "AWAITING_PAYMENT" || hydrated.paymentStatus === "REORGED") &&
      hydrated.paymentExpiresAt &&
      Date.now() > Date.parse(hydrated.paymentExpiresAt))
  ) {
    if (hydrated.paymentStatus !== "EXPIRED") {
      hydrated = await markOrderExpired(
        hydrated,
        { reason: "payment_window_expired" },
        admin
      );
    }
    return buildOutcomeFromHydrated(hydrated, {
      verified: false,
      expired: true,
      error: "Escrow payment window has expired. Create a new escrow checkout to pay.",
    });
  }

  // Pull observer checkpoint events so automatic and manual verification stay consistent
  await syncObserverEventsToDatabase(network, admin).catch(() => null);
  hydrated = (await getHydratedOrder(input.orderId, admin)) ?? hydrated;

  if (hydrated.paymentStatus === "EXPIRED") {
    return buildOutcomeFromHydrated(hydrated, {
      verified: false,
      expired: true,
      error: "Escrow payment window has expired. Create a new escrow checkout to pay.",
    });
  }

  const rawTxid = typeof input.txid === "string" && input.txid.trim() ? input.txid.trim().toLowerCase() : null;
  if (rawTxid && !isValidZcashTxid(rawTxid)) {
    return buildOutcomeFromHydrated(hydrated, {
      verified: false,
      found: false,
      error: "Transaction ID must be a valid 64-character hexadecimal Zcash TXID.",
    });
  }

  const hasPerOrderDerivedAddress =
    typeof hydrated.addressIndex === "number" ||
    Boolean(
      hydrated.receivingAddress &&
        hydrated.receivingAddress !== hydrated.order.escrow_vault_address
    );

  // Path A: Manual TXID verification OR refreshing an already-detected deposit/hinted TXID
  const hintedTxid =
    !rawTxid &&
    !hydrated.order.deposit_txid &&
    !hydrated.order.fund_txid &&
    typeof hydrated.meta.submitted_txid === "string" &&
    isValidZcashTxid(hydrated.meta.submitted_txid)
      ? hydrated.meta.submitted_txid.trim().toLowerCase()
      : null;
  const targetTxid =
    rawTxid ?? hydrated.order.deposit_txid ?? hydrated.order.fund_txid ?? hintedTxid ?? null;
  const usingHintOnly = Boolean(
    !rawTxid && !hydrated.order.deposit_txid && !hydrated.order.fund_txid && hintedTxid
  );
  if (targetTxid && isValidZcashTxid(targetTxid)) {
    const replay = await checkTxidReplayConflict(
      network,
      targetTxid,
      hydrated.order.id,
      hydrated.receivingAddress,
      admin
    );
    if (replay.conflict && !usingHintOnly) {
      return buildOutcomeFromHydrated(hydrated, {
        verified: false,
        found: false,
        error: replay.reason ?? "This TXID is already bound to another order.",
      });
    }

    const expectedZec = zatoshisToOrderZecNumber(hydrated.expectedAmountZatoshis);
    const rawCheck = replay.conflict
      ? null
      : await verifyOnChainTx(targetTxid, network, {
          vaultAddress: hydrated.order.escrow_vault_address,
          expectedAddress: hasPerOrderDerivedAddress ? hydrated.receivingAddress : undefined,
          expectedAddressIndex: hasPerOrderDerivedAddress ? hydrated.addressIndex : undefined,
          expectedAmountZec: expectedZec,
          expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
          minConfirmations: hydrated.requiredConfirmations,
          orderId: hydrated.order.id,
          memo: `trustpay:${hydrated.order.id}`,
        });

    if (rawCheck?.wrongRecipient && !usingHintOnly) {
      return buildOutcomeFromHydrated(hydrated, {
        verified: false,
        found: false,
        error: rawCheck.error || "Transaction paid a different escrow address.",
      });
    }

    const check = rawCheck && !rawCheck.wrongRecipient ? rawCheck : null;

    if (check?.reorged) {
      const reorgRes = await recordPaymentObservation(
        {
          orderId: hydrated.order.id,
          network,
          txid: targetTxid,
          outputIndex: 0,
          receivingAddress: hydrated.receivingAddress,
          addressIndex: hydrated.addressIndex,
          amountZatoshis: check.receivedZatoshis ?? 0,
          confirmations: 0,
          blockHeight: null,
          nextPaymentStatus: "REORGED",
          source: rawTxid ? "manual_txid" : "observer",
          errorMessage: check.error,
        },
        admin
      );
      return buildOutcomeFromHydrated(reorgRes.hydrated ?? hydrated, {
        verified: false,
        found: true,
        reorged: true,
        txid: targetTxid,
        error: check.error || "Transaction was invalidated by a chain reorganization.",
        source: check.source,
      });
    }

    if (check?.found) {
      const validOutputs = Array.isArray(check.matchedOutputs)
        ? check.matchedOutputs.filter(
            (o) =>
              Number.isInteger(o.outputIndex) &&
              o.outputIndex >= 0 &&
              typeof o.valueZatoshis === "number" &&
              Number.isSafeInteger(o.valueZatoshis) &&
              o.valueZatoshis > 0
          )
        : [];

      const hasExplicitReceived =
        typeof check.receivedZatoshis === "number" &&
        Number.isSafeInteger(check.receivedZatoshis) &&
        check.receivedZatoshis > 0;

      if (validOutputs.length === 0 && !hasExplicitReceived) {
        return buildOutcomeFromHydrated(hydrated, {
          verified: false,
          found: true,
          txid: targetTxid,
          confirmations: check.confirmations,
          blockHeight: check.blockHeight ?? hydrated.blockHeight,
          source: check.source,
          error:
            check.error ||
            "Transaction was found, but the exact received amount in zatoshis could not be verified.",
        });
      }

      const fallbackOutputIndex =
        typeof check.outputIndex === "number" &&
        Number.isInteger(check.outputIndex) &&
        check.outputIndex >= 0
          ? check.outputIndex
          : 0;

      const outputsToRecord =
        validOutputs.length > 0
          ? validOutputs
          : [
              {
                outputIndex: fallbackOutputIndex,
                valueZatoshis: check.receivedZatoshis as number,
                recipientAddress: check.recipientAddress ?? hydrated.receivingAddress,
                addressIndex: check.addressIndex ?? hydrated.addressIndex,
              },
            ];

      const matchedOutputIndices = new Set(outputsToRecord.map((o) => o.outputIndex));
      const priorEvents = await listOrderPaymentEvents(hydrated.order.id, admin);
      const otherOutputs = priorEvents
        .filter(
          (e) =>
            e.status !== "REORGED" &&
            !(e.txid === targetTxid && matchedOutputIndices.has(Number(e.output_index)))
        )
        .reduce((s, e) => s + Math.max(0, Math.round(Number(e.amount_zatoshis || 0))), 0);

      const thisTxSum = outputsToRecord.reduce((s, o) => s + o.valueZatoshis, 0);
      const cumulative = otherOutputs + thisTxSum;

      const nextStatus = classifyPaymentStatusFromConfirmation({
        confirmations: check.confirmations,
        requiredConfirmations: hydrated.requiredConfirmations,
        totalReceivedZatoshis: cumulative,
        expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
      });

      const resolvedStatus =
        check.verified && cumulative >= hydrated.expectedAmountZatoshis
          ? "HELD_IN_ESCROW"
          : nextStatus;

      let obsRes: Awaited<ReturnType<typeof recordPaymentObservation>> | null = null;
      for (const outItem of outputsToRecord) {
        obsRes = await recordPaymentObservation(
          {
            orderId: hydrated.order.id,
            network,
            txid: targetTxid,
            outputIndex: outItem.outputIndex,
            receivingAddress: outItem.recipientAddress ?? check.recipientAddress ?? hydrated.receivingAddress,
            addressIndex: outItem.addressIndex ?? check.addressIndex ?? hydrated.addressIndex,
            amountZatoshis: outItem.valueZatoshis,
            confirmations: check.confirmations,
            blockHeight: check.blockHeight ?? null,
            nextPaymentStatus: resolvedStatus,
            source: rawTxid ? "manual_txid" : "observer",
            errorMessage: check.error,
          },
          admin
        );
      }

      const finalHydrated = obsRes?.hydrated ?? hydrated;
      const underpaid =
        finalHydrated.verifiedAmountZatoshis > 0 &&
        finalHydrated.verifiedAmountZatoshis < finalHydrated.expectedAmountZatoshis;
      const remaining = Math.max(
        0,
        finalHydrated.expectedAmountZatoshis - finalHydrated.verifiedAmountZatoshis
      );

      return buildOutcomeFromHydrated(finalHydrated, {
        verified: isPaymentSettledInEscrow(finalHydrated.paymentStatus),
        found: true,
        txid: targetTxid,
        confirmations: check.confirmations,
        blockHeight: check.blockHeight ?? finalHydrated.blockHeight,
        receivedAmountZatoshis: finalHydrated.verifiedAmountZatoshis,
        remainingZatoshis: remaining,
        underpaid,
        overpaid: finalHydrated.verifiedAmountZatoshis > finalHydrated.expectedAmountZatoshis,
        source: check.source,
        message: check.verified
          ? "Shielded escrow deposit verified."
          : underpaid
            ? `Partial deposit detected (${formatZatoshisToZec(finalHydrated.verifiedAmountZatoshis)} ZEC). Send remaining ${formatZatoshisToZec(remaining)} ZEC.`
            : check.error || `Waiting for confirmations (${check.confirmations}/${hydrated.requiredConfirmations}).`,
        error: check.verified ? undefined : check.error,
      });
    }

    if (check && !check.reorged && !check.found) {
      // Persist buyer-submitted TXID hint so polling, webhooks, and seller dashboard retry it automatically
      if (rawTxid && hydrated.meta.submitted_txid !== rawTxid) {
        await saveSubmittedTxidHint(hydrated, rawTxid, admin).catch(() => null);
      }

      if (check.syncing && !usingHintOnly) {
        return buildOutcomeFromHydrated(hydrated, {
          verified: false,
          found: false,
          txid: targetTxid,
          syncing: true,
          retryAfterMs: check.retryAfterMs ?? 5000,
          message:
            check.error ||
            "Shielded relayer is syncing latest blocks; TXID saved and will re-check automatically.",
          source: check.source,
        });
      }

      // If caller submitted a manual txid and it wasn't found/verified
      if (rawTxid) {
        return buildOutcomeFromHydrated(hydrated, {
          verified: false,
          found: false,
          txid: rawTxid,
          source: check.source,
          error: check.error || "Transaction was not detected at this escrow receiving address yet.",
        });
      }
    }
  }

  // Path B: Automatic scan (Relayer diversified address / memo, plus transparent UTXO if configured)
  const expectedZec = zatoshisToOrderZecNumber(hydrated.expectedAmountZatoshis);
  const { data: claimedOrders } = await admin
    .from("escrow_orders")
    .select("id, deposit_txid, fund_txid")
    .or("deposit_txid.not.is.null,fund_txid.not.is.null")
    .neq("id", hydrated.order.id)
    .limit(500);

  const claimedTxids = new Set<string>();
  for (const row of claimedOrders ?? []) {
    if (row.deposit_txid) claimedTxids.add(String(row.deposit_txid).toLowerCase());
    if (row.fund_txid) claimedTxids.add(String(row.fund_txid).toLowerCase());
  }

  const scan = await scanShieldedRelayerForOrder(
    hydrated.order.id,
    expectedZec,
    network,
    claimedTxids,
    {
      expectedAddress: hasPerOrderDerivedAddress ? hydrated.receivingAddress : undefined,
      expectedAddressIndex: hasPerOrderDerivedAddress ? hydrated.addressIndex : undefined,
      expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
      minConfirmations: hydrated.requiredConfirmations,
    }
  );

  if (scan.found && scan.txid) {
    const replay = await checkTxidReplayConflict(
      network,
      scan.txid,
      hydrated.order.id,
      hydrated.receivingAddress,
      admin
    );
    if (!replay.conflict) {
      const validScanOutputs = Array.isArray(scan.matchedOutputs)
        ? scan.matchedOutputs.filter(
            (o) =>
              Number.isInteger(o.outputIndex) &&
              o.outputIndex >= 0 &&
              typeof o.valueZatoshis === "number" &&
              Number.isSafeInteger(o.valueZatoshis) &&
              o.valueZatoshis > 0
          )
        : [];
      const hasExplicitScanReceived =
        typeof scan.receivedZatoshis === "number" &&
        Number.isSafeInteger(scan.receivedZatoshis) &&
        scan.receivedZatoshis > 0;

      if (validScanOutputs.length > 0 || hasExplicitScanReceived) {
        const scanOutputs =
          validScanOutputs.length > 0
            ? validScanOutputs
            : [
                {
                  outputIndex:
                    typeof scan.outputIndex === "number" && Number.isInteger(scan.outputIndex) && scan.outputIndex >= 0
                      ? scan.outputIndex
                      : 0,
                  valueZatoshis: scan.receivedZatoshis as number,
                  recipientAddress: hydrated.receivingAddress,
                  addressIndex: hydrated.addressIndex,
                },
              ];

        const matchedScanIndices = new Set(scanOutputs.map((o) => o.outputIndex));
        const priorEvents = await listOrderPaymentEvents(hydrated.order.id, admin);
        const otherOutputs = priorEvents
          .filter(
            (e) =>
              e.status !== "REORGED" &&
              !(e.txid === scan.txid && matchedScanIndices.has(Number(e.output_index)))
          )
          .reduce((s, e) => s + Math.max(0, Math.round(Number(e.amount_zatoshis || 0))), 0);

        const totalScanZats = otherOutputs + scanOutputs.reduce((s, o) => s + o.valueZatoshis, 0);
        const nextStatus = classifyPaymentStatusFromConfirmation({
          confirmations: scan.confirmations ?? 0,
          requiredConfirmations: hydrated.requiredConfirmations,
          totalReceivedZatoshis: totalScanZats,
          expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
          reorged: scan.reorged,
        });

        let obsRes: Awaited<ReturnType<typeof recordPaymentObservation>> | null = null;
        for (const outItem of scanOutputs) {
          obsRes = await recordPaymentObservation(
            {
              orderId: hydrated.order.id,
              network,
              txid: scan.txid,
              outputIndex: outItem.outputIndex,
              receivingAddress: outItem.recipientAddress ?? hydrated.receivingAddress,
              addressIndex: outItem.addressIndex ?? hydrated.addressIndex,
              amountZatoshis: outItem.valueZatoshis,
              confirmations: scan.confirmations ?? 0,
              blockHeight: scan.blockHeight ?? null,
              nextPaymentStatus:
                scan.verified && totalScanZats >= hydrated.expectedAmountZatoshis
                  ? "HELD_IN_ESCROW"
                  : nextStatus,
              source: "observer",
              errorMessage: scan.error,
            },
            admin
          );
        }
        return buildOutcomeFromHydrated(obsRes?.hydrated ?? hydrated, {
          source: "shielded-relayer",
          message: scan.verified
            ? "Automatic shielded deposit verified."
            : scan.error || "Deposit detected, awaiting confirmations.",
        });
      }
    }
  }

  if (scan.syncing) {
    return buildOutcomeFromHydrated(hydrated, {
      verified: false,
      found: false,
      syncing: true,
      retryAfterMs: scan.retryAfterMs ?? 5000,
      message: "Shielded relayer is syncing latest Zcash blocks...",
    });
  }

  // Only check transparent UTXOs when vault address explicitly includes a transparent receiver
  if (resolveTransparentVaultLookup(hydrated.order.escrow_vault_address, network)) {
    const utxo = await findDepositUtxoForOrder(
      hydrated.order.escrow_vault_address,
      expectedZec,
      network,
      claimedTxids
    );
    if (utxo.found && utxo.txid) {
      const replay = await checkTxidReplayConflict(
        network,
        utxo.txid,
        hydrated.order.id,
        hydrated.receivingAddress,
        admin
      );
      if (
        !replay.conflict &&
        typeof utxo.receivedZatoshis === "number" &&
        Number.isSafeInteger(utxo.receivedZatoshis) &&
        utxo.receivedZatoshis > 0
      ) {
        const received = utxo.receivedZatoshis;
        const conf = utxo.confirmations ?? 0;
        const nextStatus = classifyPaymentStatusFromConfirmation({
          confirmations: conf,
          requiredConfirmations: hydrated.requiredConfirmations,
          totalReceivedZatoshis: received,
          expectedAmountZatoshis: hydrated.expectedAmountZatoshis,
        });
        const obsRes = await recordPaymentObservation(
          {
            orderId: hydrated.order.id,
            network,
            txid: utxo.txid,
            outputIndex: typeof utxo.outputIndex === "number" ? utxo.outputIndex : 0,
            receivingAddress: hydrated.receivingAddress,
            addressIndex: hydrated.addressIndex,
            amountZatoshis: received,
            confirmations: conf,
            blockHeight: null,
            nextPaymentStatus: nextStatus,
            source: "observer",
          },
          admin
        );
        return buildOutcomeFromHydrated(obsRes.hydrated ?? hydrated, {
          source: "transparent-rpc",
        });
      }
    }
  }

  return buildOutcomeFromHydrated(hydrated, {
    verified: false,
    found: hydrated.verifiedAmountZatoshis > 0,
    message:
      hydrated.verifiedAmountZatoshis > 0
        ? `Partial payment detected (${formatZatoshisToZec(hydrated.verifiedAmountZatoshis)} ZEC). Waiting for remaining ${formatZatoshisToZec(Math.max(0, hydrated.expectedAmountZatoshis - hydrated.verifiedAmountZatoshis))} ZEC.`
        : "Waiting for incoming Zcash deposit.",
  });
}

const lastPendingSyncAttemptMs: Record<ZcashNetwork, number> = {
  testnet: 0,
  mainnet: 0,
};
const PENDING_SYNC_COOLDOWN_MS = 4000;

/**
 * Throttled sync across observer checkpoint events and recent PENDING_PAYMENT orders
 * that have a deposit_txid or buyer-submitted TXID hint waiting on confirmations.
 */
export async function syncRecentPendingOrders(
  network: ZcashNetwork,
  adminClient?: SupabaseClient,
  options?: { force?: boolean; maxOrders?: number }
): Promise<{
  throttled: boolean;
  observerProcessed: number;
  checkedHintedOrders: number;
}> {
  const now = Date.now();
  if (!options?.force && now - lastPendingSyncAttemptMs[network] < PENDING_SYNC_COOLDOWN_MS) {
    return {
      throttled: true,
      observerProcessed: 0,
      checkedHintedOrders: 0,
    };
  }
  lastPendingSyncAttemptMs[network] = now;

  const admin = adminClient ?? getSupabaseAdmin();
  const observerRes = await syncObserverEventsToDatabase(network, admin).catch(() => ({
    available: false,
    processedEvents: 0,
    lastEventSeq: 0,
  }));

  const { data: pendingRows, error } = await admin
    .from("escrow_orders")
    .select("id, delivery_notes, deposit_txid, payment_status")
    .eq("status", "PENDING_PAYMENT")
    .order("created_at", { ascending: false })
    .limit(25);

  if (error || !Array.isArray(pendingRows) || pendingRows.length === 0) {
    return {
      throttled: false,
      observerProcessed: observerRes.processedEvents,
      checkedHintedOrders: 0,
    };
  }

  const maxOrders = Math.max(1, Math.min(options?.maxOrders ?? 5, 15));
  let checkedHintedOrders = 0;

  for (const row of pendingRows) {
    if (checkedHintedOrders >= maxOrders) break;
    const { metadata: meta } = parseOrderMetadata(row.delivery_notes);
    const rowNetwork: ZcashNetwork = meta.network === "mainnet" ? "mainnet" : "testnet";
    if (rowNetwork !== network) continue;

    const hasDepositTx =
      typeof row.deposit_txid === "string" && isValidZcashTxid(row.deposit_txid);
    const hasSubmittedHint =
      typeof meta.submitted_txid === "string" && isValidZcashTxid(meta.submitted_txid);

    if (!hasDepositTx && !hasSubmittedHint) continue;

    checkedHintedOrders += 1;
    await verifyOrderPayment({ orderId: row.id }, admin).catch(() => null);
  }

  return {
    throttled: false,
    observerProcessed: observerRes.processedEvents,
    checkedHintedOrders,
  };
}
