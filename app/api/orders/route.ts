import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import {
  getShieldedRelayerConfig,
  resolveOrderNetwork,
  resolveVaultAddressForNetwork,
  validateZcashAddressForNetwork,
} from "@/lib/zcash-config";
import { mergeOrderMetadata } from "@/lib/storage";
import { computeOrderTotalZatoshis, parseZecToZatoshis } from "@/lib/zcash-amount";
import {
  createEscrowOrderTransactional,
  generateCapabilityToken,
  getDefaultPaymentExpiresAt,
  getDefaultRequiredConfirmations,
  hashCapabilityToken,
  timingSafeStringMatch,
} from "@/lib/escrow-store";
import { deriveOrderAddressDetailed } from "@/lib/zcash-verifier";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function hasZecPrecision(value: number): boolean {
  try {
    parseZecToZatoshis(value);
    return true;
  } catch {
    return false;
  }
}

export async function POST(request: NextRequest) {
  let body: {
    item_title?: unknown;
    amount?: unknown;
    delivery_fee?: unknown;
    delivery_notes?: string;
    network?: "testnet" | "mainnet";
    seller_id?: string;
    seller_secret_token?: string;
    seller_name?: unknown;
    seller_phone?: string;
    vendor_address?: unknown;
    escrow_vault_address?: string;
    claim_buyer?: boolean;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: "Invalid request body." }, { status: 400 });
  }

  const {
    item_title,
    amount,
    delivery_fee = 0,
    delivery_notes,
    network: requestedNetwork,
    seller_id,
    seller_secret_token,
    seller_name,
    seller_phone = "",
    vendor_address,
    escrow_vault_address: requestedVaultAddress,
  } = body;

  const network = resolveOrderNetwork({
    network: requestedNetwork,
    escrow_vault_address: requestedVaultAddress,
    vendor_address: typeof vendor_address === "string" ? vendor_address : undefined,
    delivery_notes,
  });

  const serverVault = await resolveVaultAddressForNetwork(network);
  const fallbackVaultAddress =
    serverVault ||
    (typeof requestedVaultAddress === "string" && requestedVaultAddress.trim()
      ? requestedVaultAddress.trim()
      : process.env.NEXT_PUBLIC_ZCASH_ESCROW_VAULT_ADDRESS?.trim());

  if (
    typeof item_title !== "string" ||
    (seller_name !== undefined && typeof seller_name !== "string") ||
    (vendor_address !== undefined && typeof vendor_address !== "string") ||
    typeof fallbackVaultAddress !== "string" ||
    !item_title.trim() ||
    !fallbackVaultAddress.trim()
  ) {
    return NextResponse.json(
      { success: false, error: "Missing required order fields." },
      { status: 400 }
    );
  }

  if (
    typeof amount !== "number" ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    !hasZecPrecision(amount)
  ) {
    return NextResponse.json(
      { success: false, error: "amount must be a positive ZEC amount with at most 8 decimals." },
      { status: 400 }
    );
  }

  if (
    typeof delivery_fee !== "number" ||
    !Number.isFinite(delivery_fee) ||
    delivery_fee < 0 ||
    (delivery_fee > 0 && !hasZecPrecision(delivery_fee))
  ) {
    return NextResponse.json(
      { success: false, error: "delivery_fee must be a non-negative ZEC amount with at most 8 decimals." },
      { status: 400 }
    );
  }

  const expectedAmountZatoshis = computeOrderTotalZatoshis(amount, delivery_fee);

  const fallbackVaultCheck = validateZcashAddressForNetwork(fallbackVaultAddress, network);
  if (!fallbackVaultCheck.valid) {
    return NextResponse.json(
      { success: false, error: fallbackVaultCheck.error ?? "Invalid escrow_vault_address for network." },
      { status: 400 }
    );
  }

  try {
    const admin = getSupabaseAdmin();
    if (typeof seller_secret_token !== "string" || !/^[a-f0-9]{64}$/i.test(seller_secret_token)) {
      return NextResponse.json(
        { success: false, error: "Save a seller profile before creating an order." },
        { status: 400 }
      );
    }
    const cleanSellerToken = seller_secret_token.trim().toLowerCase();
    const sellerTokenHash = hashCapabilityToken(cleanSellerToken);
    const { data: seller } = await admin
      .from("sellers")
      .select("id, store_name, payout_address, seller_token_hash")
      .eq("seller_token_hash", sellerTokenHash)
      .maybeSingle();
    if (
      !seller ||
      !seller.seller_token_hash ||
      !timingSafeStringMatch(sellerTokenHash, seller.seller_token_hash) ||
      (seller_id && seller.id !== seller_id)
    ) {
      return NextResponse.json(
        { success: false, error: "Seller profile not found. Sync the profile and try again." },
        { status: 403 }
      );
    }
    const payoutAddress =
      typeof vendor_address === "string" && vendor_address.trim()
        ? vendor_address.trim()
        : seller.payout_address;

    const payoutCheck = validateZcashAddressForNetwork(payoutAddress, network);
    if (!payoutCheck.valid) {
      return NextResponse.json(
        { success: false, error: payoutCheck.error ?? "The payout address must match the selected Zcash network." },
        { status: 400 }
      );
    }

    // Derive a unique per-order diversified Orchard Unified Address when relayer is configured or in production
    const relayerCfg = getShieldedRelayerConfig();
    const requirePerOrderAddress =
      process.env.ZCASH_DEMO_MODE !== "true" &&
      (process.env.ZCASH_REQUIRE_PER_ORDER_ADDRESS === "true" ||
        process.env.NODE_ENV === "production" ||
        Boolean(relayerCfg.url && relayerCfg.token));

    const derivedAttempt = await deriveOrderAddressDetailed(network);
    const derived = derivedAttempt.address;
    const derivedValid =
      derived?.address && validateZcashAddressForNetwork(derived.address, network).valid
        ? derived
        : null;

    if (!derivedValid && requirePerOrderAddress) {
      return NextResponse.json(
        {
          success: false,
          error:
            derivedAttempt.error ||
            "Shielded relayer is busy or offline; could not derive a unique per-order Orchard address.",
        },
        { status: 503, headers: { "Retry-After": "5" } }
      );
    }

    const receivingAddress = derivedValid ? derivedValid.address : fallbackVaultAddress.trim();
    const addressIndex = derivedValid ? derivedValid.addressIndex : null;
    const requiredConfirmations = getDefaultRequiredConfirmations();
    const expiresAt = getDefaultPaymentExpiresAt();

    const encodedDeliveryNotes = mergeOrderMetadata(delivery_notes?.trim() || null, {
      network,
      receiving_address: receivingAddress,
      address_index: addressIndex,
      expected_amount_zatoshis: expectedAmountZatoshis,
      verified_amount_zatoshis: 0,
      required_confirmations: requiredConfirmations,
      payment_status: "AWAITING_PAYMENT",
      payment_expires_at: expiresAt,
      reorg_count: 0,
    });

    const sellerDashboardKey = randomBytes(32).toString("hex");
    const buyerToken = body.claim_buyer === true ? generateCapabilityToken() : null;
    const claimSecret = body.claim_buyer === true ? null : generateCapabilityToken();

    const { orderId } = await createEscrowOrderTransactional(
      {
        itemTitle: item_title.trim(),
        amount,
        deliveryFee: delivery_fee,
        sellerName: seller_name?.trim() || seller.store_name,
        sellerPhone: seller_phone.trim(),
        deliveryNotes: encodedDeliveryNotes,
        sellerId: seller.id,
        vendorAddress: payoutAddress,
        receivingAddress,
        addressIndex,
        expectedAmountZatoshis,
        requiredConfirmations,
        expiresAt,
        network,
        sellerDashboardKey,
        buyerToken,
        buyerClaimSecret: claimSecret,
        perOrderDerived: Boolean(derivedValid),
      },
      admin
    );

    return NextResponse.json({
      success: true,
      id: orderId,
      sellerKey: sellerDashboardKey,
      ...(buyerToken ? { buyerToken } : {}),
      ...(claimSecret ? { claimSecret } : {}),
      network,
      escrow_vault_address: receivingAddress,
      receiving_address: receivingAddress,
      address_index: addressIndex,
      expected_amount_zatoshis: expectedAmountZatoshis,
      required_confirmations: requiredConfirmations,
      payment_expires_at: expiresAt,
    });
  } catch (error) {
    console.error("[orders] server error:", error);
    const message = error instanceof Error ? error.message : "Failed to create order.";
    const isConfigError = /Missing Supabase admin env vars|not a service-role key/i.test(message);
    return NextResponse.json(
      {
        success: false,
        error: isConfigError ? "Server is not configured to create orders yet." : message,
      },
      { status: 500 }
    );
  }
}
