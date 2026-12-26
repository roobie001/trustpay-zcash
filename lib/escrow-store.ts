import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import type { EscrowOrder } from "@/lib/supabase";
import {
  mergeOrderMetadata,
  parseOrderMetadata,
  type OrderMetadata,
  type ZcashNetwork,
} from "@/lib/storage";
import {
  computeOrderTotalZatoshis,
  parseZecToZatoshis,
} from "@/lib/zcash-amount";
import {
  canTransitionPaymentStatus,
  canTransitionReleaseStatus,
  mapPaymentStatusToLegacyOrderStatus,
  resolvePaymentStatusFromOrder,
  type PaymentLifecycleStatus,
  type PayoutReleaseStatus,
} from "@/lib/escrow-state";

export interface PaymentRequestRecord {
  order_id: string;
  network: ZcashNetwork;
  receiving_address: string;
  address_index: number | null;
  expected_amount_zatoshis: number;
  received_amount_zatoshis: number;
  required_confirmations: number;
  payment_status: PaymentLifecycleStatus;
  expires_at: string;
  updated_at?: string;
}

export interface PaymentEventRecord {
  id?: string;
  order_id: string;
  network: ZcashNetwork;
  txid: string;
  output_index: number;
  receiving_address: string | null;
  address_index: number | null;
  amount_zatoshis: number;
  confirmations: number;
  block_height: number | null;
  status: string;
  source: string;
  raw_event?: Record<string, unknown> | null;
  created_at?: string;
  updated_at?: string;
}

export interface PayoutReleaseRecord {
  id?: string;
  order_id: string;
  idempotency_key: string;
  network: ZcashNetwork;
  destination_address: string;
  amount_zatoshis: number;
  status: PayoutReleaseStatus;
  txid: string | null;
  error_message: string | null;
  attempts: number;
  created_at?: string;
  updated_at?: string;
  confirmed_at?: string | null;
}

export interface HydratedOrderView {
  order: EscrowOrder;
  meta: OrderMetadata;
  network: ZcashNetwork;
  receivingAddress: string;
  addressIndex: number | null;
  expectedAmountZatoshis: number;
  verifiedAmountZatoshis: number;
  requiredConfirmations: number;
  paymentStatus: PaymentLifecycleStatus;
  paymentExpiresAt: string | null;
  blockHeight: number | null;
  reorgCount: number;
}

const DEFAULT_EXPIRY_MINUTES = Math.max(
  10,
  Number(process.env.TRUSTPAY_PAYMENT_EXPIRY_MINUTES || 120)
);
const DEFAULT_REQUIRED_CONFIRMATIONS = Math.max(
  0,
  Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS ?? 1)
);

export function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string; details?: string };
  const code = String(e.code || "");
  const msg = `${e.message || ""} ${e.details || ""}`.toLowerCase();
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the")
  );
}

export function hashCapabilityToken(token: string): string {
  const hex = createHash("sha256").update(token, "utf8").digest("hex");
  return `sha256:${hex}`;
}

export function timingSafeStringMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function getCapabilitySigningSecret(): string {
  const secret = process.env.TRUSTPAY_CAPABILITY_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "TRUSTPAY_CAPABILITY_SECRET is not set. Configure TRUSTPAY_CAPABILITY_SECRET to derive capability tokens."
    );
  }
  return secret;
}

export function deriveFallbackBuyerToken(orderId: string, salt: string): string {
  return createHmac("sha256", getCapabilitySigningSecret())
    .update(`trustpay-buyer:${orderId}:${salt}`)
    .digest("hex");
}

export function generateCapabilityToken(): string {
  return randomBytes(32).toString("hex");
}

export function getDefaultRequiredConfirmations(): number {
  if (process.env.ZCASH_ALLOW_UNCONFIRMED_UTXOS === "true") return 0;
  return Number.isFinite(DEFAULT_REQUIRED_CONFIRMATIONS)
    ? DEFAULT_REQUIRED_CONFIRMATIONS
    : 1;
}

export function getDefaultPaymentExpiresAt(fromDate = new Date()): string {
  return new Date(fromDate.getTime() + DEFAULT_EXPIRY_MINUTES * 60_000).toISOString();
}

export function hydrateOrderView(
  order: EscrowOrder,
  paymentReq?: Partial<PaymentRequestRecord> | null
): HydratedOrderView {
  const { metadata: meta } = parseOrderMetadata(order.delivery_notes);
  const network: ZcashNetwork =
    paymentReq?.network ||
    order.network ||
    meta.network ||
    (order.escrow_vault_address?.startsWith("tm") ||
    order.escrow_vault_address?.startsWith("utest")
      ? "testnet"
      : "mainnet");

  const receivingAddress =
    paymentReq?.receiving_address ||
    order.receiving_address ||
    meta.receiving_address ||
    order.escrow_vault_address;

  const addressIndex =
    typeof paymentReq?.address_index === "number"
      ? paymentReq.address_index
      : typeof order.address_index === "number"
        ? order.address_index
        : typeof meta.address_index === "number"
          ? meta.address_index
          : null;

  const expectedAmountZatoshis =
    typeof paymentReq?.expected_amount_zatoshis === "number" &&
    paymentReq.expected_amount_zatoshis > 0
      ? paymentReq.expected_amount_zatoshis
      : typeof order.expected_amount_zatoshis === "number" &&
          order.expected_amount_zatoshis > 0
        ? order.expected_amount_zatoshis
        : typeof meta.expected_amount_zatoshis === "number" &&
            meta.expected_amount_zatoshis > 0
          ? meta.expected_amount_zatoshis
          : computeOrderTotalZatoshis(order.amount, order.delivery_fee || 0);

  const verifiedAmountZatoshis =
    typeof paymentReq?.received_amount_zatoshis === "number"
      ? paymentReq.received_amount_zatoshis
      : typeof order.verified_amount_zatoshis === "number"
        ? order.verified_amount_zatoshis
        : typeof meta.verified_amount_zatoshis === "number"
          ? meta.verified_amount_zatoshis
          : 0;

  const requiredConfirmations =
    typeof paymentReq?.required_confirmations === "number"
      ? paymentReq.required_confirmations
      : typeof order.required_confirmations === "number"
        ? order.required_confirmations
        : typeof meta.required_confirmations === "number"
          ? meta.required_confirmations
          : getDefaultRequiredConfirmations();

  const resolvedFromOrder = resolvePaymentStatusFromOrder(order);
  const prStatus = paymentReq?.payment_status as PaymentLifecycleStatus | undefined;
  const orderColStatus = order.payment_status as PaymentLifecycleStatus | undefined;
  const metaStatus = meta.payment_status as PaymentLifecycleStatus | undefined;
  const anyExpired =
    prStatus === "EXPIRED" ||
    orderColStatus === "EXPIRED" ||
    metaStatus === "EXPIRED";

  let paymentStatus: PaymentLifecycleStatus = prStatus || resolvedFromOrder;
  if (
    anyExpired &&
    paymentStatus === "AWAITING_PAYMENT"
  ) {
    paymentStatus = "EXPIRED";
  }

  const paymentExpiresAt =
    paymentReq?.expires_at ||
    order.payment_expires_at ||
    meta.payment_expires_at ||
    null;

  const blockHeight =
    typeof order.block_height === "number"
      ? order.block_height
      : typeof meta.block_height === "number"
        ? meta.block_height
        : null;

  const reorgCount =
    typeof order.reorg_count === "number"
      ? order.reorg_count
      : typeof meta.reorg_count === "number"
        ? meta.reorg_count
        : 0;

  return {
    order,
    meta,
    network,
    receivingAddress,
    addressIndex,
    expectedAmountZatoshis,
    verifiedAmountZatoshis,
    requiredConfirmations,
    paymentStatus,
    paymentExpiresAt,
    blockHeight,
    reorgCount,
  };
}

export async function recordEscrowAuditLog(
  entry: {
    orderId?: string | null;
    actorType: "buyer" | "seller" | "observer" | "system" | "relayer";
    actorId?: string | null;
    action: string;
    fromStatus?: string | null;
    toStatus?: string | null;
    details?: Record<string, unknown>;
  },
  adminClient?: SupabaseClient
): Promise<void> {
  const admin = adminClient ?? getSupabaseAdmin();
  try {
    const { error } = await admin.from("escrow_audit_logs").insert({
      order_id: entry.orderId ?? null,
      actor_type: entry.actorType,
      actor_id: entry.actorId ?? null,
      action: entry.action,
      from_status: entry.fromStatus ?? null,
      to_status: entry.toStatus ?? null,
      details: entry.details ?? null,
    });
    if (error && !isMissingSchemaError(error)) {
      console.warn("[escrow-audit] insert error:", error.message);
    }
  } catch {
    // Non-fatal audit fallback
  }
}

export async function getHydratedOrder(
  orderId: string,
  adminClient?: SupabaseClient
): Promise<HydratedOrderView | null> {
  const admin = adminClient ?? getSupabaseAdmin();
  const { data: order, error } = await admin
    .from("escrow_orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();

  if (error || !order) return null;

  let paymentReq: Partial<PaymentRequestRecord> | null = null;
  try {
    const { data, error: prErr } = await admin
      .from("payment_requests")
      .select("*")
      .eq("order_id", orderId)
      .maybeSingle();
    if (!prErr && data) {
      paymentReq = data as PaymentRequestRecord;
    }
  } catch {
    // Fallback cleanly when pre-migration
  }

  return hydrateOrderView(order as EscrowOrder, paymentReq);
}

export async function claimBuyerOrderToken(
  orderId: string,
  providedToken?: string | null,
  adminClient?: SupabaseClient,
  providedClaimSecret?: string | null
): Promise<{
  issuedToken?: string;
  authorized: boolean;
  alreadyClaimed: boolean;
  claimRequired?: boolean;
}> {
  const admin = adminClient ?? getSupabaseAdmin();
  const [{ data: orderRow }, { data: secret, error }] = await Promise.all([
    admin.from("escrow_orders").select("id, status, buyer_name").eq("id", orderId).maybeSingle(),
    admin.from("escrow_order_secrets").select("*").eq("order_id", orderId).maybeSingle(),
  ]);

  if (!orderRow || error || !secret) {
    return { authorized: false, alreadyClaimed: false };
  }

  const secretRow = secret as {
    order_id: string;
    seller_secret_key?: string | null;
    salt?: string | null;
    secret_hash?: string | null;
    buyer_token_hash?: string | null;
    buyer_claim_hash?: string | null;
  };

  // Already claimed: only the current token holder passes; never mint/overwrite
  if (typeof secretRow.buyer_token_hash === "string" && secretRow.buyer_token_hash.length > 0) {
    if (!providedToken || !providedToken.trim()) {
      return { authorized: false, alreadyClaimed: true };
    }
    const candidateHash = hashCapabilityToken(providedToken.trim());
    return {
      authorized: timingSafeStringMatch(candidateHash, secretRow.buyer_token_hash),
      alreadyClaimed: true,
    };
  }

  // Only allow first-time claim while order is unpaid / pre-fulfillment or previously unlocked
  if (orderRow.status !== "PENDING_PAYMENT" && Boolean(orderRow.buyer_name)) {
    return { authorized: false, alreadyClaimed: true };
  }

  // Require valid per-order claim secret when buyer_claim_hash is present; allow legacy NULL orders
  if (typeof secretRow.buyer_claim_hash === "string" && secretRow.buyer_claim_hash.length > 0) {
    const cleanClaim = typeof providedClaimSecret === "string" ? providedClaimSecret.trim().toLowerCase() : "";
    if (!cleanClaim) {
      return { authorized: false, alreadyClaimed: false, claimRequired: true };
    }
    const claimHash = hashCapabilityToken(cleanClaim);
    if (!timingSafeStringMatch(claimHash, secretRow.buyer_claim_hash)) {
      return { authorized: false, alreadyClaimed: false, claimRequired: true };
    }
  }

  const freshToken = generateCapabilityToken();
  const freshHash = hashCapabilityToken(freshToken);
  const fallbackSalt = randomBytes(16).toString("hex");

  if ("buyer_token_hash" in secretRow) {
    const { data: claimedRows, error: upErr } = await admin
      .from("escrow_order_secrets")
      .update({
        buyer_token_hash: freshHash,
        salt: fallbackSalt,
      })
      .eq("order_id", orderId)
      .is("buyer_token_hash", null)
      .select("order_id");

    if (!upErr && Array.isArray(claimedRows) && claimedRows.length > 0) {
      return { issuedToken: freshToken, authorized: true, alreadyClaimed: false };
    }
    if (upErr && isMissingSchemaError(upErr)) {
      const { error: onlyHashErr } = await admin
        .from("escrow_order_secrets")
        .update({ buyer_token_hash: freshHash })
        .eq("order_id", orderId)
        .is("buyer_token_hash", null);
      if (!onlyHashErr) {
        return { issuedToken: freshToken, authorized: true, alreadyClaimed: false };
      }
    }
    return { authorized: false, alreadyClaimed: true };
  }

  // Pre-migration DB without buyer_token_hash column: anchor deterministic HMAC on newly persisted random salt
  const fallbackToken = deriveFallbackBuyerToken(orderId, fallbackSalt);
  if (providedToken && secretRow.salt) {
    const expectedPrev = deriveFallbackBuyerToken(orderId, secretRow.salt);
    const matches = timingSafeStringMatch(providedToken.trim(), expectedPrev);
    return {
      authorized: matches,
      alreadyClaimed: Boolean(orderRow.buyer_name),
      ...(matches ? { issuedToken: expectedPrev } : {}),
    };
  }

  await admin
    .from("escrow_order_secrets")
    .update({ salt: fallbackSalt })
    .eq("order_id", orderId);

  return { issuedToken: fallbackToken, authorized: true, alreadyClaimed: false };
}

/**
 * Strictly read-only verification of the buyer capability token.
 * Never mints, issues, or claims a buyer token and rejects missing/unclaimed authorization.
 */
export async function verifyBuyerOrderToken(
  orderId: string,
  providedToken?: string | null,
  adminClient?: SupabaseClient
): Promise<{
  authorized: boolean;
  claimed: boolean;
}> {
  if (!providedToken || typeof providedToken !== "string" || !providedToken.trim()) {
    return { authorized: false, claimed: false };
  }

  const admin = adminClient ?? getSupabaseAdmin();
  const { data: secret, error } = await admin
    .from("escrow_order_secrets")
    .select("*")
    .eq("order_id", orderId)
    .maybeSingle();

  if (error || !secret) {
    return { authorized: false, claimed: false };
  }

  const secretRow = secret as {
    order_id: string;
    seller_secret_key?: string | null;
    salt?: string | null;
    buyer_token_hash?: string | null;
  };

  let tokenOk = false;
  let claimed = false;

  if ("buyer_token_hash" in secretRow) {
    if (typeof secretRow.buyer_token_hash === "string" && secretRow.buyer_token_hash.length > 0) {
      claimed = true;
      tokenOk = timingSafeStringMatch(
        hashCapabilityToken(providedToken.trim()),
        secretRow.buyer_token_hash
      );
    } else {
      // Unclaimed order on migrated schema: reject strictly
      return { authorized: false, claimed: false };
    }
  } else {
    // Pre-migration fallback strictly requires secret salt-bound HMAC match
    const anchor = secretRow.salt || secretRow.seller_secret_key;
    if (!anchor) {
      return { authorized: false, claimed: false };
    }
    claimed = Boolean(secretRow.salt);
    tokenOk = timingSafeStringMatch(
      providedToken.trim(),
      deriveFallbackBuyerToken(orderId, anchor)
    );
  }

  return { authorized: tokenOk, claimed };
}

export async function verifyOrderSellerKey(
  orderId: string,
  providedKey?: string | null,
  adminClient?: SupabaseClient
): Promise<boolean> {
  const cleanKey = typeof providedKey === "string" ? providedKey.trim() : "";
  if (!cleanKey) return false;

  const admin = adminClient ?? getSupabaseAdmin();
  const { data: secret, error } = await admin
    .from("escrow_order_secrets")
    .select("*")
    .eq("order_id", orderId)
    .maybeSingle();

  if (error || !secret) return false;

  const secretRow = secret as {
    seller_key_hash?: string | null;
    seller_secret_key?: string | null;
  };

  if (typeof secretRow.seller_key_hash === "string" && secretRow.seller_key_hash.length > 0) {
    return timingSafeStringMatch(hashCapabilityToken(cleanKey), secretRow.seller_key_hash);
  }

  // Transitional fallback only for pre-migration rows without seller_key_hash
  if (typeof secretRow.seller_secret_key === "string" && secretRow.seller_secret_key.length > 0) {
    return timingSafeStringMatch(cleanKey, secretRow.seller_secret_key);
  }

  return false;
}

export async function authorizeOrderActor(
  order: EscrowOrder,
  creds: {
    buyerToken?: string | null;
    sellerToken?: string | null;
  },
  adminClient?: SupabaseClient
): Promise<{ authorized: boolean; role: "buyer" | "seller" | "none" }> {
  const admin = adminClient ?? getSupabaseAdmin();

  if (creds.buyerToken && creds.buyerToken.trim()) {
    const check = await verifyBuyerOrderToken(order.id, creds.buyerToken.trim(), admin);
    if (check.authorized) {
      return { authorized: true, role: "buyer" };
    }
  }

  if (creds.sellerToken && creds.sellerToken.trim() && order.seller_id) {
    const { data: seller, error } = await admin
      .from("sellers")
      .select("id, seller_token_hash")
      .eq("id", order.seller_id)
      .maybeSingle();
    if (!error && seller?.seller_token_hash) {
      const candidateHash = hashCapabilityToken(creds.sellerToken.trim().toLowerCase());
      if (timingSafeStringMatch(candidateHash, seller.seller_token_hash)) {
        return { authorized: true, role: "seller" };
      }
    }
  }

  return { authorized: false, role: "none" };
}

export async function markOrderExpired(
  hydrated: HydratedOrderView,
  options: { reason?: string; lateTxid?: string | null; lateAmountZatoshis?: number | null } = {},
  adminClient?: SupabaseClient
): Promise<HydratedOrderView> {
  const admin = adminClient ?? getSupabaseAdmin();
  const nowIso = new Date().toISOString();
  const expiredNotes = mergeOrderMetadata(hydrated.order.delivery_notes, {
    payment_status: "EXPIRED",
    last_payment_event_at: nowIso,
    ...(options.reason ? { last_payment_error: options.reason } : {}),
  });

  const { error: ordErr } = await admin
    .from("escrow_orders")
    .update({
      payment_status: "EXPIRED",
      last_payment_event_at: nowIso,
      delivery_notes: expiredNotes,
    })
    .eq("id", hydrated.order.id)
    .in("payment_status", ["AWAITING_PAYMENT", "EXPIRED"]);

  if (ordErr && isMissingSchemaError(ordErr)) {
    await admin
      .from("escrow_orders")
      .update({ delivery_notes: expiredNotes })
      .eq("id", hydrated.order.id);
  }

  try {
    await admin
      .from("payment_requests")
      .update({ payment_status: "EXPIRED", updated_at: nowIso })
      .eq("order_id", hydrated.order.id);
  } catch {
    // Pre-migration fallback
  }

  await recordEscrowAuditLog(
    {
      orderId: hydrated.order.id,
      actorType: options.lateTxid ? "observer" : "system",
      action: options.lateTxid ? "late_payment_after_expiry" : "order_expired",
      fromStatus: hydrated.paymentStatus,
      toStatus: "EXPIRED",
      details: {
        ...(options.lateTxid ? { txid: options.lateTxid } : {}),
        ...(typeof options.lateAmountZatoshis === "number"
          ? { amountZatoshis: options.lateAmountZatoshis }
          : {}),
      },
    },
    admin
  );

  return {
    ...hydrated,
    paymentStatus: "EXPIRED",
    order: {
      ...hydrated.order,
      payment_status: "EXPIRED",
      delivery_notes: expiredNotes,
    },
  };
}

export async function saveSubmittedTxidHint(
  hydrated: HydratedOrderView,
  txid: string,
  adminClient?: SupabaseClient
): Promise<HydratedOrderView> {
  const cleanTxid = txid.trim().toLowerCase();
  if (hydrated.meta.submitted_txid === cleanTxid) {
    return hydrated;
  }
  const admin = adminClient ?? getSupabaseAdmin();
  const nowIso = new Date().toISOString();
  const nextMeta = mergeOrderMetadata(hydrated.order.delivery_notes, {
    submitted_txid: cleanTxid,
    submitted_txid_at: nowIso,
  });
  await admin
    .from("escrow_orders")
    .update({ delivery_notes: nextMeta })
    .eq("id", hydrated.order.id)
    .eq("status", "PENDING_PAYMENT");
  return {
    ...hydrated,
    meta: {
      ...hydrated.meta,
      submitted_txid: cleanTxid,
      submitted_txid_at: nowIso,
    },
    order: {
      ...hydrated.order,
      delivery_notes: nextMeta,
    },
  };
}

export async function createEscrowOrderTransactional(
  input: {
    itemTitle: string;
    amount: number;
    deliveryFee: number;
    sellerName: string;
    sellerPhone: string;
    deliveryNotes: string;
    sellerId: string;
    vendorAddress: string;
    receivingAddress: string;
    addressIndex: number | null;
    expectedAmountZatoshis: number;
    requiredConfirmations: number;
    expiresAt: string;
    network: ZcashNetwork;
    sellerDashboardKey: string;
    buyerToken?: string | null;
    buyerClaimSecret?: string | null;
    perOrderDerived: boolean;
  },
  adminClient?: SupabaseClient
): Promise<{ orderId: string }> {
  const admin = adminClient ?? getSupabaseAdmin();
  const sellerKeyHash = hashCapabilityToken(input.sellerDashboardKey);
  const buyerTokenHash = input.buyerToken ? hashCapabilityToken(input.buyerToken) : null;
  const buyerClaimHash = input.buyerClaimSecret
    ? hashCapabilityToken(input.buyerClaimSecret.trim().toLowerCase())
    : null;

  // Try atomic Postgres RPC first (all inserts + audit inside a single DB transaction)
  try {
    let { data: rpcOrderId, error: rpcErr } = await admin.rpc("create_escrow_order_atomic", {
      p_item_title: input.itemTitle,
      p_amount: input.amount,
      p_delivery_fee: input.deliveryFee,
      p_seller_name: input.sellerName,
      p_seller_phone: input.sellerPhone,
      p_delivery_notes: input.deliveryNotes,
      p_seller_id: input.sellerId,
      p_vendor_address: input.vendorAddress,
      p_receiving_address: input.receivingAddress,
      p_address_index: input.addressIndex,
      p_expected_amount_zatoshis: input.expectedAmountZatoshis,
      p_required_confirmations: input.requiredConfirmations,
      p_payment_expires_at: input.expiresAt,
      p_network: input.network,
      p_seller_secret_key: null,
      p_seller_key_hash: sellerKeyHash,
      p_buyer_token_hash: buyerTokenHash,
      p_secret_hash: null,
      p_salt: null,
      p_per_order_derived: input.perOrderDerived,
      ...(buyerClaimHash ? { p_buyer_claim_hash: buyerClaimHash } : {}),
    });
    if (
      rpcErr &&
      (isMissingSchemaError(rpcErr) ||
        rpcErr.code === "42883" ||
        rpcErr.code === "PGRST202" ||
        rpcErr.code === "23502")
    ) {
      const legacyRpc = await admin.rpc("create_escrow_order_atomic", {
        p_item_title: input.itemTitle,
        p_amount: input.amount,
        p_delivery_fee: input.deliveryFee,
        p_seller_name: input.sellerName,
        p_seller_phone: input.sellerPhone,
        p_delivery_notes: input.deliveryNotes,
        p_seller_id: input.sellerId,
        p_vendor_address: input.vendorAddress,
        p_receiving_address: input.receivingAddress,
        p_address_index: input.addressIndex,
        p_expected_amount_zatoshis: input.expectedAmountZatoshis,
        p_required_confirmations: input.requiredConfirmations,
        p_payment_expires_at: input.expiresAt,
        p_network: input.network,
        p_seller_secret_key: input.sellerDashboardKey,
        p_buyer_token_hash: buyerTokenHash,
        p_secret_hash: null,
        p_salt: null,
        p_per_order_derived: input.perOrderDerived,
      });
      rpcOrderId = legacyRpc.data;
      rpcErr = legacyRpc.error;
      if (!rpcErr && typeof rpcOrderId === "string" && rpcOrderId && buyerClaimHash) {
        await admin
          .from("escrow_order_secrets")
          .update({ buyer_claim_hash: buyerClaimHash })
          .eq("order_id", rpcOrderId);
      }
    }
    if (!rpcErr && typeof rpcOrderId === "string" && rpcOrderId) {
      return { orderId: rpcOrderId };
    }
    if (rpcErr && !isMissingSchemaError(rpcErr) && rpcErr.code !== "42883" && rpcErr.code !== "PGRST202") {
      throw new Error(rpcErr.message);
    }
  } catch (err) {
    if (
      err instanceof Error &&
      !isMissingSchemaError(err) &&
      !/could not find the function|does not exist/i.test(err.message)
    ) {
      throw err;
    }
  }

  // Schema-resilient transactional compensation fallback if migration RPC isn't installed yet
  const { data: order, error: insertError } = await admin
    .from("escrow_orders")
    .insert({
      id: randomUUID(),
      item_title: input.itemTitle,
      amount: input.amount,
      delivery_fee: input.deliveryFee,
      seller_name: input.sellerName,
      seller_phone: input.sellerPhone,
      delivery_notes: input.deliveryNotes,
      seller_id: input.sellerId,
      vendor_address: input.vendorAddress,
      escrow_vault_address: input.receivingAddress,
    })
    .select("id")
    .single();

  if (insertError || !order) {
    throw new Error(insertError?.message ?? "Failed to create order.");
  }

  try {
    let { error: secErr } = await admin.from("escrow_order_secrets").insert({
      order_id: order.id,
      seller_secret_key: null,
      seller_key_hash: sellerKeyHash,
    });
    if (secErr && (isMissingSchemaError(secErr) || secErr.code === "23502")) {
      const legacySec = await admin.from("escrow_order_secrets").insert({
        order_id: order.id,
        seller_secret_key: input.sellerDashboardKey,
      });
      secErr = legacySec.error;
    }
    if (secErr) {
      throw new Error(`Seller key creation failed: ${secErr.message}`);
    }

    await persistNewOrderPaymentSetup(
      {
        orderId: order.id,
        network: input.network,
        receivingAddress: input.receivingAddress,
        addressIndex: input.addressIndex,
        expectedAmountZatoshis: input.expectedAmountZatoshis,
        requiredConfirmations: input.requiredConfirmations,
        expiresAt: input.expiresAt,
        buyerToken: input.buyerToken,
        buyerClaimHash,
        deliveryNotes: input.deliveryNotes,
      },
      admin
    );

    await recordEscrowAuditLog(
      {
        orderId: order.id,
        actorType: "seller",
        actorId: input.sellerId,
        action: "order_created",
        toStatus: "AWAITING_PAYMENT",
        details: {
          network: input.network,
          expectedAmountZatoshis: input.expectedAmountZatoshis,
          addressIndex: input.addressIndex,
          perOrderDerived: input.perOrderDerived,
        },
      },
      admin
    );
    return { orderId: order.id };
  } catch (err) {
    await admin.from("escrow_orders").delete().eq("id", order.id);
    throw err;
  }
}

export async function persistNewOrderPaymentSetup(
  input: {
    orderId: string;
    network: ZcashNetwork;
    receivingAddress: string;
    addressIndex: number | null;
    expectedAmountZatoshis: number;
    requiredConfirmations: number;
    expiresAt: string;
    buyerToken?: string | null;
    buyerClaimHash?: string | null;
    pinSalt?: string | null;
    pinHash?: string | null;
    deliveryNotes: string | null;
  },
  adminClient?: SupabaseClient
): Promise<void> {
  const admin = adminClient ?? getSupabaseAdmin();
  if (input.buyerToken || input.buyerClaimHash || input.pinSalt) {
    const secPatch: Record<string, unknown> = {};
    if (input.buyerToken) secPatch.buyer_token_hash = hashCapabilityToken(input.buyerToken);
    if (input.buyerClaimHash) secPatch.buyer_claim_hash = input.buyerClaimHash;
    if (input.pinSalt && input.pinHash) {
      secPatch.salt = input.pinSalt;
      secPatch.secret_hash = input.pinHash;
    }
    const { error: secErr } = await admin
      .from("escrow_order_secrets")
      .update(secPatch)
      .eq("order_id", input.orderId);
    if (secErr && !isMissingSchemaError(secErr)) {
      throw new Error(`Order secret setup failed: ${secErr.message}`);
    }
  }

  const nextNotes = mergeOrderMetadata(input.deliveryNotes, {
    network: input.network,
    receiving_address: input.receivingAddress,
    address_index: input.addressIndex,
    expected_amount_zatoshis: input.expectedAmountZatoshis,
    verified_amount_zatoshis: 0,
    required_confirmations: input.requiredConfirmations,
    payment_status: "AWAITING_PAYMENT",
    payment_expires_at: input.expiresAt,
    reorg_count: 0,
  });

  // Update escrow_orders with new lifecycle columns + metadata mirror
  const { error: orderErr } = await admin
    .from("escrow_orders")
    .update({
      network: input.network,
      receiving_address: input.receivingAddress,
      address_index: input.addressIndex,
      expected_amount_zatoshis: input.expectedAmountZatoshis,
      verified_amount_zatoshis: 0,
      required_confirmations: input.requiredConfirmations,
      payment_status: "AWAITING_PAYMENT",
      payment_expires_at: input.expiresAt,
      delivery_notes: nextNotes,
    })
    .eq("id", input.orderId);

  if (orderErr) {
    if (isMissingSchemaError(orderErr)) {
      const { error: fallbackErr } = await admin
        .from("escrow_orders")
        .update({ delivery_notes: nextNotes })
        .eq("id", input.orderId);
      if (fallbackErr) {
        throw new Error(`Order metadata persistence failed: ${fallbackErr.message}`);
      }
    } else {
      throw new Error(`Order payment columns setup failed: ${orderErr.message}`);
    }
  }

  const { error: prErr } = await admin.from("payment_requests").upsert(
    {
      order_id: input.orderId,
      network: input.network,
      receiving_address: input.receivingAddress,
      address_index: input.addressIndex,
      expected_amount_zatoshis: input.expectedAmountZatoshis,
      received_amount_zatoshis: 0,
      required_confirmations: input.requiredConfirmations,
      payment_status: "AWAITING_PAYMENT",
      expires_at: input.expiresAt,
    },
    { onConflict: "order_id" }
  );
  if (prErr && !isMissingSchemaError(prErr)) {
    throw new Error(`Payment request persistence failed: ${prErr.message}`);
  }
}

export async function checkTxidReplayConflict(
  network: ZcashNetwork,
  txid: string,
  targetOrderId: string,
  receivingAddress?: string | null,
  adminClient?: SupabaseClient
): Promise<{ conflict: boolean; existingOrderId?: string; reason?: string }> {
  const admin = adminClient ?? getSupabaseAdmin();
  const cleanTxid = txid.trim().toLowerCase();

  // Check payment_events ledger first (supports multi-output shielded transactions paying distinct addresses!)
  try {
    const { data: events, error } = await admin
      .from("payment_events")
      .select("order_id, receiving_address")
      .eq("network", network)
      .eq("txid", cleanTxid);

    if (!error && Array.isArray(events) && events.length > 0) {
      const otherOrderEvent = events.find(
        (ev) =>
          ev.order_id &&
          ev.order_id !== targetOrderId &&
          (!receivingAddress || ev.receiving_address !== receivingAddress)
      );
      if (otherOrderEvent?.order_id) {
        return {
          conflict: true,
          existingOrderId: otherOrderEvent.order_id,
          reason: `Transaction ${cleanTxid.slice(0, 12)}… is already bound to another escrow order.`,
        };
      }
    }
  } catch {
    // Ignore if table missing pre-migration
  }

  // Fallback check directly on escrow_orders
  const { data: existingOrders } = await admin
    .from("escrow_orders")
    .select("id, receiving_address, escrow_vault_address, status")
    .or(`deposit_txid.eq.${cleanTxid},fund_txid.eq.${cleanTxid}`)
    .neq("id", targetOrderId)
    .limit(5);

  if (Array.isArray(existingOrders) && existingOrders.length > 0) {
    const conflict = existingOrders.find(
      (o) => !receivingAddress || o.receiving_address !== receivingAddress
    );
    if (conflict) {
      return {
        conflict: true,
        existingOrderId: conflict.id,
        reason: `Transaction ${cleanTxid.slice(0, 12)}… has already been claimed by order ${conflict.id}.`,
      };
    }
  }

  return { conflict: false };
}

export async function recordPaymentObservation(
  input: {
    orderId: string;
    network: ZcashNetwork;
    txid: string;
    outputIndex?: number;
    receivingAddress?: string | null;
    addressIndex?: number | null;
    amountZatoshis: number;
    confirmations: number;
    blockHeight: number | null;
    nextPaymentStatus: PaymentLifecycleStatus;
    source: "observer" | "manual_txid";
    rawEvent?: Record<string, unknown> | null;
    errorMessage?: string | null;
  },
  adminClient?: SupabaseClient
): Promise<{
  hydrated: HydratedOrderView | null;
  totalReceivedZatoshis: number;
  transitioned: boolean;
}> {
  const admin = adminClient ?? getSupabaseAdmin();
  const current = await getHydratedOrder(input.orderId, admin);
  if (!current) {
    return { hydrated: null, totalReceivedZatoshis: 0, transitioned: false };
  }

  const prevPaymentStatus = current.paymentStatus;
  if (!canTransitionPaymentStatus(prevPaymentStatus, input.nextPaymentStatus)) {
    return {
      hydrated: current,
      totalReceivedZatoshis: current.verifiedAmountZatoshis,
      transitioned: false,
    };
  }

  const cleanTxid = input.txid.trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const outputIdx = Number.isInteger(input.outputIndex) ? Number(input.outputIndex) : 0;

  let totalReceivedZatoshis = input.amountZatoshis;
  try {
    const { error: evErr } = await admin.from("payment_events").upsert(
      {
        order_id: input.orderId,
        network: input.network,
        txid: cleanTxid,
        output_index: outputIdx,
        receiving_address: input.receivingAddress ?? current.receivingAddress,
        address_index: input.addressIndex ?? current.addressIndex,
        amount_zatoshis: input.amountZatoshis,
        confirmations: input.confirmations,
        block_height: input.blockHeight,
        status: input.nextPaymentStatus,
        source: input.source,
        raw_event: input.rawEvent ?? null,
        updated_at: nowIso,
      },
      { onConflict: "network,txid,output_index" }
    );

    if (!evErr) {
      const { data: orderEvents } = await admin
        .from("payment_events")
        .select("amount_zatoshis, status")
        .eq("order_id", input.orderId);
      if (Array.isArray(orderEvents) && orderEvents.length > 0) {
        totalReceivedZatoshis = orderEvents
          .filter((e) => e.status !== "REORGED")
          .reduce((sum, e) => sum + Math.max(0, Math.round(Number(e.amount_zatoshis || 0))), 0);
      }
    }
  } catch {
    // Ignore pre-migration payment_events absence
  }

  const isReorg = input.nextPaymentStatus === "REORGED" && prevPaymentStatus !== "REORGED";
  const nextReorgCount = isReorg ? current.reorgCount + 1 : current.reorgCount;
  const nextLegacyStatus = mapPaymentStatusToLegacyOrderStatus(
    input.nextPaymentStatus,
    current.order.status
  );
  const becameEscrowHeld =
    nextLegacyStatus === "HELD_IN_ESCROW" && current.order.status === "PENDING_PAYMENT";

  const nextMeta = mergeOrderMetadata(current.order.delivery_notes, {
    network: input.network,
    receiving_address: current.receivingAddress,
    address_index: current.addressIndex,
    expected_amount_zatoshis: current.expectedAmountZatoshis,
    verified_amount_zatoshis: totalReceivedZatoshis,
    required_confirmations: current.requiredConfirmations,
    payment_status: input.nextPaymentStatus,
    block_height: input.blockHeight,
    reorg_count: nextReorgCount,
    last_payment_error: input.errorMessage ?? undefined,
    last_payment_event_at: nowIso,
  });

  const orderUpdate: Record<string, unknown> = {
    status: nextLegacyStatus,
    deposit_txid: isReorg ? null : cleanTxid,
    fund_txid: isReorg ? null : cleanTxid,
    confirmations: isReorg ? 0 : input.confirmations,
    delivery_notes: nextMeta,
    payment_status: input.nextPaymentStatus,
    verified_amount_zatoshis: totalReceivedZatoshis,
    block_height: input.blockHeight,
    reorg_count: nextReorgCount,
    last_payment_event_at: nowIso,
  };
  if (becameEscrowHeld) {
    orderUpdate.paid_at = current.order.paid_at ?? nowIso;
    orderUpdate.funded_at = current.order.funded_at ?? nowIso;
  }

  let { data: updatedOrder, error: upErr } = await admin
    .from("escrow_orders")
    .update(orderUpdate)
    .eq("id", input.orderId)
    .select("*")
    .single();

  if (upErr && isMissingSchemaError(upErr)) {
    const fallbackUpdate: Record<string, unknown> = {
      status: nextLegacyStatus,
      deposit_txid: isReorg ? null : cleanTxid,
      fund_txid: isReorg ? null : cleanTxid,
      confirmations: isReorg ? 0 : input.confirmations,
      delivery_notes: nextMeta,
    };
    if (becameEscrowHeld) {
      fallbackUpdate.paid_at = current.order.paid_at ?? nowIso;
      fallbackUpdate.funded_at = current.order.funded_at ?? nowIso;
    }
    const retry = await admin
      .from("escrow_orders")
      .update(fallbackUpdate)
      .eq("id", input.orderId)
      .select("*")
      .single();
    updatedOrder = retry.data;
    upErr = retry.error;
  }

  try {
    await admin
      .from("payment_requests")
      .update({
        received_amount_zatoshis: totalReceivedZatoshis,
        payment_status: input.nextPaymentStatus,
        updated_at: nowIso,
      })
      .eq("order_id", input.orderId);
  } catch {
    // Ignore pre-migration
  }

  await recordEscrowAuditLog(
    {
      orderId: input.orderId,
      actorType: input.source === "observer" ? "observer" : "buyer",
      action: isReorg ? "payment_reorged" : `payment_${input.nextPaymentStatus.toLowerCase()}`,
      fromStatus: prevPaymentStatus,
      toStatus: input.nextPaymentStatus,
      details: {
        txid: cleanTxid,
        outputIndex: outputIdx,
        amountZatoshis: input.amountZatoshis,
        totalReceivedZatoshis,
        confirmations: input.confirmations,
        blockHeight: input.blockHeight,
      },
    },
    admin
  );

  return {
    hydrated: updatedOrder ? hydrateOrderView(updatedOrder as EscrowOrder) : current,
    totalReceivedZatoshis,
    transitioned: prevPaymentStatus !== input.nextPaymentStatus,
  };
}

export async function acquirePayoutReleaseLock(
  input: {
    orderId: string;
    idempotencyKey: string;
    network: ZcashNetwork;
    destinationAddress: string;
    amountZatoshis: number;
  },
  adminClient?: SupabaseClient
): Promise<{
  acquired: boolean;
  existingTxid?: string | null;
  existingStatus?: PayoutReleaseStatus | string;
  lockTimestamp?: string;
  reason?: string;
}> {
  const admin = adminClient ?? getSupabaseAdmin();
  const lockNow = new Date().toISOString();

  // Check existing durable payout_releases row first
  let durableLockAcquired = false;
  try {
    const { data: existing, error: selErr } = await admin
      .from("payout_releases")
      .select("*")
      .eq("order_id", input.orderId)
      .maybeSingle();

    if (!selErr && existing) {
      const row = existing as PayoutReleaseRecord;
      if (row.txid && (row.status === "BROADCAST" || row.status === "MINED" || row.status === "CONFIRMED")) {
        return {
          acquired: false,
          existingTxid: row.txid,
          existingStatus: row.status,
          reason: "Release has already been broadcast.",
        };
      }
      const updatedMs = row.updated_at ? Date.parse(row.updated_at) : 0;
      if (
        (row.status === "RELEASE_REQUESTED" || row.status === "PREPARED") &&
        Number.isFinite(updatedMs) &&
        Date.now() - updatedMs < 60_000
      ) {
        return {
          acquired: false,
          existingStatus: row.status,
          reason: "Payout release is already in progress. Please wait.",
        };
      }
      // Retry allowed after RELEASE_FAILED or stale lock (>60s)
      const { error: retryErr } = await admin
        .from("payout_releases")
        .update({
          status: "RELEASE_REQUESTED",
          idempotency_key: input.idempotencyKey,
          attempts: (row.attempts || 0) + 1,
          error_message: null,
          updated_at: lockNow,
        })
        .eq("order_id", input.orderId)
        .eq("status", row.status);
      if (retryErr) {
        return { acquired: false, reason: "Concurrent release lock contention." };
      }
      durableLockAcquired = true;
    } else if (!selErr) {
      const { error: insErr } = await admin.from("payout_releases").insert({
        order_id: input.orderId,
        idempotency_key: input.idempotencyKey,
        network: input.network,
        destination_address: input.destinationAddress,
        amount_zatoshis: input.amountZatoshis,
        status: "RELEASE_REQUESTED",
        attempts: 1,
        updated_at: lockNow,
      });
      if (insErr) {
        return { acquired: false, reason: "Another payout release request was acquired concurrently." };
      }
      durableLockAcquired = true;
    }
  } catch {
    // Fallback cleanly to atomic escrow_orders.payout_lock_at
  }

  // Acquire atomic row-level lock on escrow_orders
  const staleCutoff = new Date(Date.now() - 60_000).toISOString();
  const { data: lockRows, error: lockErr } = await admin
    .from("escrow_orders")
    .update({ payout_lock_at: lockNow })
    .eq("id", input.orderId)
    .is("release_txid", null)
    .or(`payout_lock_at.is.null,payout_lock_at.lt.${staleCutoff}`)
    .select("id");

  if (lockErr) {
    if (isMissingSchemaError(lockErr) && durableLockAcquired) {
      return { acquired: true, lockTimestamp: lockNow };
    }
    return { acquired: false, reason: lockErr.message };
  }
  if (!lockRows || lockRows.length === 0) {
    return {
      acquired: false,
      reason: "Payout release is already in progress or has already settled.",
    };
  }

  return { acquired: true, lockTimestamp: lockNow };
}

export async function transitionPayoutReleaseState(
  input: {
    orderId: string;
    fromStatus: PayoutReleaseStatus;
    toStatus: PayoutReleaseStatus;
    txid?: string | null;
    errorMessage?: string | null;
    pool?: "shielded" | "transparent";
    explorerUrl?: string | null;
  },
  adminClient?: SupabaseClient
): Promise<void> {
  const admin = adminClient ?? getSupabaseAdmin();
  if (!canTransitionReleaseStatus(input.fromStatus, input.toStatus)) {
    return;
  }

  const nowIso = new Date().toISOString();
  try {
    const releasePatch: Record<string, unknown> = {
      status: input.toStatus,
      updated_at: nowIso,
    };
    if (input.txid) releasePatch.txid = input.txid;
    if (input.errorMessage !== undefined) releasePatch.error_message = input.errorMessage;
    if (input.toStatus === "CONFIRMED") releasePatch.confirmed_at = nowIso;

    await admin
      .from("payout_releases")
      .update(releasePatch)
      .eq("order_id", input.orderId);
  } catch {
    // Ignore pre-migration
  }

  const { data: orderRow } = await admin
    .from("escrow_orders")
    .select("delivery_notes, status, payment_status")
    .eq("id", input.orderId)
    .maybeSingle();

  const currentNotes = (orderRow?.delivery_notes as string | null) ?? null;
  const nextPaymentStatus: PaymentLifecycleStatus =
    input.toStatus === "CONFIRMED" || input.toStatus === "BROADCAST" || input.toStatus === "MINED"
      ? "RELEASED"
      : input.toStatus === "RELEASE_FAILED"
        ? "RELEASE_FAILED"
        : "RELEASE_PENDING";

  const nextMeta = mergeOrderMetadata(currentNotes, {
    payout_release_status: input.toStatus,
    payout_status:
      input.toStatus === "RELEASE_FAILED"
        ? "FAILED"
        : input.toStatus === "CONFIRMED" || input.toStatus === "BROADCAST"
          ? "SETTLED"
          : "PROCESSING",
    payout_txid: input.txid ?? undefined,
    payout_pool: input.pool,
    payout_explorer_url: input.explorerUrl ?? undefined,
    settled_at: input.txid ? nowIso : undefined,
    payout_error: input.errorMessage ?? undefined,
    payment_status: nextPaymentStatus,
  });

  const orderPatch: Record<string, unknown> = {
    delivery_notes: nextMeta,
    payment_status: nextPaymentStatus,
  };
  if (input.txid) {
    orderPatch.status = "FUNDS_RELEASED";
    orderPatch.release_txid = input.txid;
    orderPatch.payout_lock_at = null;
  } else if (input.toStatus === "RELEASE_FAILED") {
    orderPatch.payout_lock_at = null;
  }

  const { error: orderUpErr } = await admin
    .from("escrow_orders")
    .update(orderPatch)
    .eq("id", input.orderId);

  if (orderUpErr && isMissingSchemaError(orderUpErr)) {
    const fallbackPatch: Record<string, unknown> = { delivery_notes: nextMeta };
    if (input.txid) {
      fallbackPatch.status = "FUNDS_RELEASED";
      fallbackPatch.release_txid = input.txid;
    }
    await admin
      .from("escrow_orders")
      .update(fallbackPatch)
      .eq("id", input.orderId);
  }

  await recordEscrowAuditLog(
    {
      orderId: input.orderId,
      actorType: "system",
      action: `payout_${input.toStatus.toLowerCase()}`,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      details: {
        txid: input.txid ?? null,
        error: input.errorMessage ?? null,
      },
    },
    admin
  );
}

export async function listOrderPaymentEvents(
  orderId: string,
  adminClient?: SupabaseClient
): Promise<PaymentEventRecord[]> {
  const admin = adminClient ?? getSupabaseAdmin();
  try {
    const { data, error } = await admin
      .from("payment_events")
      .select("*")
      .eq("order_id", orderId)
      .order("updated_at", { ascending: false });
    if (error || !Array.isArray(data)) return [];
    return data as PaymentEventRecord[];
  } catch {
    return [];
  }
}

export async function getPayoutReleaseRecord(
  orderId: string,
  adminClient?: SupabaseClient
): Promise<PayoutReleaseRecord | null> {
  const admin = adminClient ?? getSupabaseAdmin();
  try {
    const { data, error } = await admin
      .from("payout_releases")
      .select("*")
      .eq("order_id", orderId)
      .maybeSingle();
    if (error || !data) return null;
    return data as PayoutReleaseRecord;
  } catch {
    return null;
  }
}

export function getExpectedAmountZatoshisForOrder(order: Pick<EscrowOrder, "amount" | "delivery_fee" | "expected_amount_zatoshis" | "delivery_notes">): number {
  if (typeof order.expected_amount_zatoshis === "number" && order.expected_amount_zatoshis > 0) {
    return order.expected_amount_zatoshis;
  }
  const { metadata: meta } = parseOrderMetadata(order.delivery_notes);
  if (typeof meta.expected_amount_zatoshis === "number" && meta.expected_amount_zatoshis > 0) {
    return meta.expected_amount_zatoshis;
  }
  return parseZecToZatoshis(order.amount) + (order.delivery_fee > 0 ? parseZecToZatoshis(order.delivery_fee) : 0);
}
