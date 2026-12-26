import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { hashCapabilityToken, timingSafeStringMatch } from "@/lib/escrow-store";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import { isZcashAddress } from "@/lib/zcash";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type SellerBody = {
  seller_secret_token?: string;
  store_name?: string;
  social_handle?: string;
  payout_address?: string;
};

const PUBLIC_SELLER_COLUMNS =
  "id, store_name, social_handle, payout_address, created_at, updated_at";

function isToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value.trim());
}

export async function GET(request: NextRequest) {
  const token = (
    request.headers.get("x-seller-token") ??
    request.nextUrl.searchParams.get("token")
  )?.trim();
  if (!isToken(token)) {
    return NextResponse.json(
      { success: false, error: "A valid seller token is required." },
      { status: 400 }
    );
  }

  const tokenHash = hashCapabilityToken(token.toLowerCase());
  try {
    const { data, error } = await getSupabaseAdmin()
      .from("sellers")
      .select(
        "id, store_name, social_handle, payout_address, seller_token_hash, created_at, updated_at"
      )
      .eq("seller_token_hash", tokenHash)
      .maybeSingle();

    if (error) {
      console.error("[seller] profile lookup failed:", {
        code: error.code,
        message: error.message,
        details: error.details,
      });
      return NextResponse.json(
        { success: false, error: error.message || "Failed to look up seller profile." },
        { status: 500 }
      );
    }

    if (
      !data ||
      !data.seller_token_hash ||
      !timingSafeStringMatch(tokenHash, data.seller_token_hash)
    ) {
      return NextResponse.json(
        { success: false, error: "Seller profile not found." },
        { status: 404 }
      );
    }

    const safeSeller = {
      id: data.id,
      store_name: data.store_name,
      social_handle: data.social_handle,
      payout_address: data.payout_address,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };

    return NextResponse.json({ success: true, seller: safeSeller });
  } catch (err) {
    console.error("[seller] profile GET configuration/network failure:", err);
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Failed to fetch seller profile.",
      },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as SellerBody | null;
  if (
    !body ||
    typeof body.store_name !== "string" ||
    !body.store_name.trim() ||
    typeof body.payout_address !== "string" ||
    !body.payout_address.trim()
  ) {
    return NextResponse.json(
      { success: false, error: "Store name and payout address are required." },
      { status: 400 }
    );
  }

  const payoutAddress = body.payout_address.trim();
  if (!isZcashAddress(payoutAddress)) {
    return NextResponse.json(
      {
        success: false,
        error:
          "Use a valid Zcash payout address (supporting u1..., zs1..., t1..., or testnet utest1... / tm...).",
      },
      { status: 400 }
    );
  }

  try {
    const admin = getSupabaseAdmin();
    const existingRawToken = isToken(body.seller_secret_token)
      ? body.seller_secret_token.trim().toLowerCase()
      : null;

    if (existingRawToken) {
      const tokenHash = hashCapabilityToken(existingRawToken);
      const { data: existing, error: lookupErr } = await admin
        .from("sellers")
        .select("id, seller_token_hash")
        .eq("seller_token_hash", tokenHash)
        .maybeSingle();

      if (lookupErr) {
        console.error("[seller] profile lookup failed:", {
          code: lookupErr.code,
          message: lookupErr.message,
          details: lookupErr.details,
        });
        return NextResponse.json(
          { success: false, error: lookupErr.message || "Failed to look up seller profile." },
          { status: 500 }
        );
      }

      if (
        !existing ||
        !existing.seller_token_hash ||
        !timingSafeStringMatch(tokenHash, existing.seller_token_hash)
      ) {
        return NextResponse.json(
          { success: false, error: "Seller profile not found for this token." },
          { status: 401 }
        );
      }

      const { data: updated, error: upErr } = await admin
        .from("sellers")
        .update({
          store_name: body.store_name.trim(),
          social_handle: body.social_handle?.trim() || null,
          payout_address: payoutAddress,
          seller_secret_token: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id)
        .select(PUBLIC_SELLER_COLUMNS)
        .single();

      if (upErr || !updated) {
        console.error("[seller] profile update failed:", {
          code: upErr?.code,
          message: upErr?.message,
        });
        return NextResponse.json(
          { success: false, error: upErr?.message ?? "Failed to update seller profile." },
          { status: 500 }
        );
      }

      return NextResponse.json({ success: true, seller: updated });
    }

    const freshToken = randomBytes(32).toString("hex");
    const tokenHash = hashCapabilityToken(freshToken);
    const { data: created, error: insErr } = await admin
      .from("sellers")
      .insert({
        seller_token_hash: tokenHash,
        seller_secret_token: null,
        store_name: body.store_name.trim(),
        social_handle: body.social_handle?.trim() || null,
        payout_address: payoutAddress,
        updated_at: new Date().toISOString(),
      })
      .select(PUBLIC_SELLER_COLUMNS)
      .single();

    if (insErr || !created) {
      console.error("[seller] profile save failed:", {
        code: insErr?.code,
        message: insErr?.message,
        details: insErr?.details,
        hint: insErr?.hint,
      });
      return NextResponse.json(
        { success: false, error: insErr?.message ?? "Failed to save seller profile." },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      seller: created,
      issuedToken: freshToken,
    });
  } catch (error) {
    console.error("[seller] configuration failed:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : "Supabase server configuration is invalid.",
      },
      { status: 500 }
    );
  }
}
