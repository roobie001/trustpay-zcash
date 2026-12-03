import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { mergeOrderMetadata } from "@/lib/storage";
import {
  resolveOrderNetwork,
  resolveVaultAddressForNetwork,
  validateZcashAddressForNetwork,
  type ZcashNetwork,
} from "@/lib/zcash-config";

export const runtime = "nodejs";

function hasZecPrecision(value: number): boolean {
  return /^\d+(\.\d{1,8})?$/.test(String(value));
}

interface CreateOrderBody {
  item_title?: string;
  amount?: number;
  delivery_fee?: number;
  delivery_notes?: string;
  network?: ZcashNetwork;
  seller_id?: string;
  seller_secret_token?: string;
  seller_name?: string;
  seller_phone?: string;
  vendor_address?: string;
  escrow_vault_address?: string;
}

export async function POST(request: NextRequest) {
  let body: CreateOrderBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: "Invalid JSON body." }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ success: false, error: "Invalid JSON body." }, { status: 400 });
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
    vendor_address,
    delivery_notes,
  });

  const serverVault = await resolveVaultAddressForNetwork(network);
  const escrow_vault_address =
    serverVault ||
    (typeof requestedVaultAddress === "string" && requestedVaultAddress.trim()
      ? requestedVaultAddress.trim()
      : process.env.NEXT_PUBLIC_ZCASH_ESCROW_VAULT_ADDRESS?.trim());

  if (
    typeof item_title !== "string" ||
    (seller_name !== undefined && typeof seller_name !== "string") ||
    (vendor_address !== undefined && typeof vendor_address !== "string") ||
    typeof escrow_vault_address !== "string" ||
    !item_title.trim() ||
    !escrow_vault_address.trim()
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
    !hasZecPrecision(delivery_fee)
  ) {
    return NextResponse.json(
      { success: false, error: "delivery_fee must be a non-negative ZEC amount with at most 8 decimals." },
      { status: 400 }
    );
  }

  const vaultCheck = validateZcashAddressForNetwork(escrow_vault_address, network);
  if (!vaultCheck.valid) {
    return NextResponse.json(
      { success: false, error: vaultCheck.error ?? "Invalid escrow_vault_address for network." },
      { status: 400 }
    );
  }

  try {
    const admin = getSupabaseAdmin();
    if (typeof seller_secret_token !== "string" || !/^[a-f0-9]{64}$/i.test(seller_secret_token)) {
      return NextResponse.json({ success: false, error: "Save a seller profile before creating an order." }, { status: 400 });
    }
    const { data: seller } = await admin.from("sellers").select("id, store_name, payout_address")
      .eq("seller_secret_token", seller_secret_token).maybeSingle();
    if (!seller || (seller_id && seller.id !== seller_id)) {
      return NextResponse.json({ success: false, error: "Seller profile not found. Sync the profile and try again." }, { status: 403 });
    }
    const payoutAddress = typeof vendor_address === "string" && vendor_address.trim()
      ? vendor_address.trim()
      : seller.payout_address;

    const payoutCheck = validateZcashAddressForNetwork(payoutAddress, network);
    if (!payoutCheck.valid) {
      return NextResponse.json(
        { success: false, error: payoutCheck.error ?? "The payout address must match the selected Zcash network." },
        { status: 400 }
      );
    }

    const encodedDeliveryNotes = mergeOrderMetadata(delivery_notes?.trim() || null, {
      network,
    });

    const { data: order, error: insertError } = await admin
      .from("escrow_orders")
      .insert({
        item_title: item_title.trim(),
        amount,
        delivery_fee,
        seller_name: seller_name?.trim() || seller.store_name,
        seller_phone: seller_phone.trim(),
        delivery_notes: encodedDeliveryNotes,
        seller_id: seller.id,
        vendor_address: payoutAddress,
        escrow_vault_address: escrow_vault_address.trim(),
      })
      .select("id")
      .single();

    if (insertError || !order) {
      return NextResponse.json(
        { success: false, error: insertError?.message ?? "Failed to create order." },
        { status: 500 }
      );
    }

    const sellerDashboardKey = randomBytes(32).toString("hex");
    const { error: secretError } = await admin.from("escrow_order_secrets").insert({
      order_id: order.id,
      seller_secret_key: sellerDashboardKey,
    });
    if (secretError) {
      console.error("[orders] seller dashboard key creation failed:", secretError);
      return NextResponse.json(
        { success: false, error: "Order created, but the seller dashboard key could not be saved." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      id: order.id,
      sellerKey: sellerDashboardKey,
      network,
      escrow_vault_address: escrow_vault_address.trim(),
    });
  } catch (error) {
    console.error("[orders] server error:", error);
    return NextResponse.json(
      { success: false, error: "Server is not configured to create orders yet." },
      { status: 500 }
    );
  }
}
