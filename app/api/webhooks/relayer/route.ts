import { createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { timingSafeStringMatch } from "@/lib/escrow-store";
import { syncRecentPendingOrders } from "@/lib/payment-verifier";
import { getSupabaseAdmin } from "@/lib/supabase-admin";
import type { ZcashNetwork } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function getAcceptedWebhookSecrets(): string[] {
  const candidates = [
    process.env.TRUSTPAY_WEBHOOK_SECRET,
    process.env.ZCASH_SHIELDED_RELAYER_TOKEN,
    process.env.ZCASH_RELAYER_TOKEN,
  ];
  const unique = new Set<string>();
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? candidate.trim() : "";
    if (trimmed) unique.add(trimmed);
  }
  return Array.from(unique);
}

function isAuthorizedWebhook(
  rawBody: string,
  authHeader: string | null,
  sigHeader: string | null,
  secrets: string[]
): boolean {
  const bearer =
    authHeader && authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
  const sig = sigHeader ? sigHeader.trim().toLowerCase() : "";

  if (!bearer && !sig) return false;

  if (bearer) {
    const bearerOk = secrets.some((secret) => timingSafeStringMatch(bearer, secret));
    if (!bearerOk) return false;
  }

  if (sig) {
    const sigOk = secrets.some((secret) => {
      const expectedHex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
      return timingSafeStringMatch(sig, expectedHex);
    });
    if (!sigOk) return false;
  }

  return true;
}

export async function POST(req: NextRequest) {
  try {
    const secrets = getAcceptedWebhookSecrets();
    if (secrets.length === 0) {
      return NextResponse.json(
        { success: false, error: "Relayer webhook secret is not configured." },
        { status: 503 }
      );
    }

    const rawBody = await req.text();
    const authHeader = req.headers.get("authorization");
    const sigHeader = req.headers.get("x-trustpay-signature");

    if (!isAuthorizedWebhook(rawBody, authHeader, sigHeader, secrets)) {
      return NextResponse.json(
        { success: false, error: "Unauthorized webhook request." },
        { status: 401 }
      );
    }

    let payload: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        payload = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        return NextResponse.json(
          { success: false, error: "Invalid JSON webhook payload." },
          { status: 400 }
        );
      }
    }

    const network: ZcashNetwork = payload.network === "mainnet" ? "mainnet" : "testnet";
    const admin = getSupabaseAdmin();
    const result = await syncRecentPendingOrders(network, admin, {
      force: true,
      maxOrders: 15,
    });

    return NextResponse.json({
      success: true,
      network,
      ...result,
    });
  } catch (err) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : "Failed to process relayer webhook.",
      },
      { status: 500 }
    );
  }
}
