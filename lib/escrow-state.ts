import type { EscrowOrder } from "@/lib/supabase";

export type PaymentLifecycleStatus =
  | "AWAITING_PAYMENT"
  | "PAYMENT_DETECTED"
  | "MINED"
  | "CONFIRMING"
  | "CONFIRMED"
  | "HELD_IN_ESCROW"
  | "REORGED"
  | "EXPIRED"
  | "REFUNDED"
  | "RELEASE_PENDING"
  | "RELEASED"
  | "RELEASE_FAILED";

export type PayoutReleaseStatus =
  | "RELEASE_REQUESTED"
  | "PREPARED"
  | "BROADCAST"
  | "MINED"
  | "CONFIRMED"
  | "RELEASE_FAILED";

export type LegacyOrderStatus = EscrowOrder["status"];

const PAYMENT_TRANSITIONS: Record<PaymentLifecycleStatus, Set<PaymentLifecycleStatus>> = {
  AWAITING_PAYMENT: new Set([
    "AWAITING_PAYMENT",
    "PAYMENT_DETECTED",
    "MINED",
    "CONFIRMING",
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "EXPIRED",
  ]),
  PAYMENT_DETECTED: new Set([
    "PAYMENT_DETECTED",
    "MINED",
    "CONFIRMING",
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "REORGED",
    "EXPIRED",
  ]),
  MINED: new Set([
    "MINED",
    "CONFIRMING",
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "REORGED",
  ]),
  CONFIRMING: new Set([
    "CONFIRMING",
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "REORGED",
  ]),
  CONFIRMED: new Set([
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "REORGED",
    "RELEASE_PENDING",
    "REFUNDED",
  ]),
  HELD_IN_ESCROW: new Set([
    "HELD_IN_ESCROW",
    "REORGED",
    "RELEASE_PENDING",
    "REFUNDED",
  ]),
  REORGED: new Set([
    "REORGED",
    "AWAITING_PAYMENT",
    "PAYMENT_DETECTED",
    "MINED",
    "CONFIRMING",
    "CONFIRMED",
    "HELD_IN_ESCROW",
    "EXPIRED",
  ]),
  EXPIRED: new Set([
    "EXPIRED",
    "REFUNDED",
  ]),
  REFUNDED: new Set(["REFUNDED"]),
  RELEASE_PENDING: new Set([
    "RELEASE_PENDING",
    "RELEASED",
    "RELEASE_FAILED",
  ]),
  RELEASED: new Set(["RELEASED"]),
  RELEASE_FAILED: new Set([
    "RELEASE_FAILED",
    "RELEASE_PENDING",
    "RELEASED",
  ]),
};

const RELEASE_TRANSITIONS: Record<PayoutReleaseStatus, Set<PayoutReleaseStatus>> = {
  RELEASE_REQUESTED: new Set(["RELEASE_REQUESTED", "PREPARED", "BROADCAST", "CONFIRMED", "RELEASE_FAILED"]),
  PREPARED: new Set(["PREPARED", "BROADCAST", "MINED", "CONFIRMED", "RELEASE_FAILED"]),
  BROADCAST: new Set(["BROADCAST", "MINED", "CONFIRMED", "RELEASE_FAILED"]),
  MINED: new Set(["MINED", "CONFIRMED"]),
  CONFIRMED: new Set(["CONFIRMED"]),
  RELEASE_FAILED: new Set(["RELEASE_FAILED", "RELEASE_REQUESTED", "PREPARED", "BROADCAST", "CONFIRMED"]),
};

export function canTransitionPaymentStatus(
  from: PaymentLifecycleStatus,
  to: PaymentLifecycleStatus
): boolean {
  return PAYMENT_TRANSITIONS[from]?.has(to) ?? false;
}

export function canTransitionReleaseStatus(
  from: PayoutReleaseStatus,
  to: PayoutReleaseStatus
): boolean {
  return RELEASE_TRANSITIONS[from]?.has(to) ?? false;
}

export function resolvePaymentStatusFromOrder(
  order: Pick<EscrowOrder, "status" | "payment_status" | "delivery_notes" | "release_txid">
): PaymentLifecycleStatus {
  const candidate = order.payment_status;
  if (candidate && candidate in PAYMENT_TRANSITIONS) {
    return candidate as PaymentLifecycleStatus;
  }
  if (order.delivery_notes) {
    try {
      const parsed = JSON.parse(order.delivery_notes) as { payment_status?: string };
      if (parsed.payment_status && parsed.payment_status in PAYMENT_TRANSITIONS) {
        return parsed.payment_status as PaymentLifecycleStatus;
      }
    } catch {
      // Ignore plain-text notes
    }
  }
  if (order.status === "FUNDS_RELEASED" || order.release_txid) return "RELEASED";
  if (order.status === "HELD_IN_ESCROW" || order.status === "DISPATCHED" || order.status === "DISPUTED") {
    return "HELD_IN_ESCROW";
  }
  return "AWAITING_PAYMENT";
}

export function mapPaymentStatusToLegacyOrderStatus(
  paymentStatus: PaymentLifecycleStatus,
  currentLegacyStatus: LegacyOrderStatus
): LegacyOrderStatus {
  if (paymentStatus === "RELEASED") return "FUNDS_RELEASED";
  if (currentLegacyStatus === "FUNDS_RELEASED") return "FUNDS_RELEASED";
  if (paymentStatus === "REORGED" || paymentStatus === "AWAITING_PAYMENT" || paymentStatus === "PAYMENT_DETECTED" || paymentStatus === "MINED" || paymentStatus === "CONFIRMING" || paymentStatus === "EXPIRED") {
    if (currentLegacyStatus === "DISPATCHED" || currentLegacyStatus === "DISPUTED") {
      return currentLegacyStatus;
    }
    return "PENDING_PAYMENT";
  }
  if (paymentStatus === "CONFIRMED" || paymentStatus === "HELD_IN_ESCROW" || paymentStatus === "RELEASE_PENDING" || paymentStatus === "RELEASE_FAILED") {
    if (currentLegacyStatus === "DISPATCHED" || currentLegacyStatus === "DISPUTED") {
      return currentLegacyStatus;
    }
    return "HELD_IN_ESCROW";
  }
  return currentLegacyStatus;
}

export function isPaymentSettledInEscrow(status: PaymentLifecycleStatus): boolean {
  return (
    status === "CONFIRMED" ||
    status === "HELD_IN_ESCROW" ||
    status === "RELEASE_PENDING" ||
    status === "RELEASED" ||
    status === "RELEASE_FAILED"
  );
}
