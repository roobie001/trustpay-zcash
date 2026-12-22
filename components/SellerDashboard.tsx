"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  LayoutDashboard,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { supabase, type EscrowOrder } from "@/lib/supabase";
import { explorerTxUrl, formatZec, isTestnetZcashAddress } from "@/lib/zcash";
import { formatZecEquivalents, getZecRates, type ZecRates } from "@/lib/format";
import {
  getRecentDeals,
  getSavedSellerProfile,
  parseOrderMetadata,
  type PayoutStatus,
} from "@/lib/storage";
import {
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/lib/ui";

interface SellerDashboardProps {
  open: boolean;
  onClose: () => void;
  initialLookup?: string;
}

export function SellerDashboard({ open, onClose, initialLookup }: SellerDashboardProps) {
  const [profile, setProfile] = useState(() => getSavedSellerProfile());
  const [lookupValue, setLookupValue] = useState(initialLookup || "");
  const [syncTokenInput, setSyncTokenInput] = useState("");
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncingToken, setSyncingToken] = useState(false);
  const [orders, setOrders] = useState<EscrowOrder[]>([]);
  const [loading, setLoading] = useState(false);
  const [rates, setRates] = useState<ZecRates | null>(null);

  useEffect(() => {
    void getZecRates().then(setRates);
  }, []);

  useEffect(() => {
    if (!open) return;

    void fetchSellerOrders(lookupValue);

    const interval = setInterval(() => {
      void fetchSellerOrders(lookupValue, { silent: true });
    }, 12_000);

    // Subscribe to live escrow_orders table changes so the seller ledger and summary cards update in real time
    const channel = supabase
      .channel("seller_dashboard_orders")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "escrow_orders" },
        () => {
          void fetchSellerOrders(lookupValue, { silent: true });
        }
      )
      .subscribe();

    return () => {
      clearInterval(interval);
      void supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, lookupValue]);

  async function fetchSellerOrders(searchVal: string, options?: { silent?: boolean; overrideToken?: string }) {
    const activeToken = options?.overrideToken || profile?.seller_secret_token || "";
    if (!activeToken) {
      setOrders([]);
      return;
    }
    const term = searchVal.trim();
    if (!options?.silent) {
      setLoading(true);
    }

    try {
      const qs = new URLSearchParams();
      if (term) qs.set("lookup", term);

      const apiRes = await fetch(`/api/seller/orders?${qs.toString()}`, {
        headers: {
          "x-seller-token": activeToken,
        },
        cache: "no-store",
      });
      if (!apiRes.ok) {
        if (apiRes.status === 401) {
          setOrders([]);
        }
        return;
      }
      const apiData = (await apiRes.json().catch(() => null)) as {
        success?: boolean;
        orders?: EscrowOrder[];
      } | null;
      if (apiData?.success && Array.isArray(apiData.orders)) {
        setOrders(apiData.orders);
      }
    } catch (err) {
      console.warn("Failed to load seller orders:", err);
    } finally {
      if (!options?.silent) {
        setLoading(false);
      }
    }
  }

  async function handleSellerTokenSync(e: React.FormEvent) {
    e.preventDefault();
    setSyncError(null);
    const raw = syncTokenInput.trim();
    const match = raw.match(/([a-f0-9]{64})/i);
    if (!match) {
      setSyncError("Paste your Device Sync Link or 64-character seller token.");
      return;
    }
    const token = match[1].toLowerCase();
    setSyncingToken(true);
    try {
      const res = await fetch(`/api/seller?token=${encodeURIComponent(token)}`, {
        cache: "no-store",
      });
      const data = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        seller?: {
          store_name: string;
          social_handle?: string | null;
          payout_address: string;
          seller_secret_token?: string;
        };
        error?: string;
      };
      if (!res.ok || !data.seller) {
        setSyncError(data.error || "Seller token was not found.");
        return;
      }
      const { saveSellerProfile } = await import("@/lib/storage");
      const nextProfile = {
        store_name: data.seller.store_name,
        phone: profile?.phone || "",
        social_handle: data.seller.social_handle ?? "",
        payout_address: data.seller.payout_address,
        seller_secret_token: token,
      };
      saveSellerProfile(nextProfile);
      setProfile(nextProfile);
      setSyncTokenInput("");
      await fetchSellerOrders(lookupValue, { overrideToken: token });
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : "Unable to sync seller account.");
    } finally {
      setSyncingToken(false);
    }
  }

  // Summary Card Totals
  const { heldInEscrowZec, pendingSettlementZec, totalSettledZec } = useMemo(() => {
    let held = 0;
    let pending = 0;
    let settled = 0;

    for (const order of orders) {
      const total = Number(order.amount) + Number(order.delivery_fee);
      const { metadata } = parseOrderMetadata(order.delivery_notes);
      const payoutStatus: PayoutStatus = metadata.payout_status ?? "PROCESSING";

      if (order.status === "HELD_IN_ESCROW" || order.status === "DISPATCHED") {
        held += total;
      } else if (order.status === "FUNDS_RELEASED") {
        if (payoutStatus === "SETTLED") {
          settled += total;
        } else {
          pending += total;
        }
      }
    }

    return {
      heldInEscrowZec: held,
      pendingSettlementZec: pending,
      totalSettledZec: settled,
    };
  }, [orders]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm p-0 sm:items-center sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="seller-dash-title"
        className="flex max-h-[88vh] w-full max-w-4xl flex-col rounded-t-2xl border border-slate-800/80 bg-[#0F172A] shadow-2xl sm:rounded-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 p-5">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-800 bg-slate-900 text-amber-400">
              <LayoutDashboard className="h-5 w-5" />
            </span>
            <div>
              <h2 id="seller-dash-title" className="text-base sm:text-lg font-semibold tracking-tight text-white">
                Seller Payout Dashboard &amp; Ledger
              </h2>
              <p className="text-xs text-slate-400">
                {profile?.store_name ? `Vendor: ${profile.store_name}` : "Track escrow holdings and shielded payouts"}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Search / Sync Bar */}
        <div className="border-b border-slate-800 bg-[#030712]/60 p-4">
          {profile?.seller_secret_token ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void fetchSellerOrders(lookupValue);
              }}
              className="flex gap-2"
            >
              <div className="relative flex-1 min-w-0">
                <Search className="pointer-events-none absolute inset-y-0 left-3 my-auto h-4 w-4 text-slate-400" />
                <input
                  value={lookupValue}
                  onChange={(e) => setLookupValue(e.target.value)}
                  placeholder="Filter my orders (item title, ID, or status)"
                  className={`${inputClass} font-mono text-xs sm:text-sm pl-10 h-11 rounded-xl`}
                />
              </div>
              <button
                type="submit"
                disabled={loading}
                className={`${primaryButtonClass} shrink-0 px-4 text-xs font-semibold`}
              >
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Filter"}
              </button>
              <button
                type="button"
                onClick={() => void fetchSellerOrders(lookupValue)}
                title="Refresh"
                className={`${secondaryButtonClass} shrink-0 px-3`}
              >
                <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleSellerTokenSync(e)} className="space-y-2">
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  value={syncTokenInput}
                  onChange={(e) => {
                    setSyncTokenInput(e.target.value);
                    setSyncError(null);
                  }}
                  placeholder="Paste Device Sync Link (?sellerToken=...) or 64-character seller token"
                  className={`${inputClass} flex-1 font-mono text-xs h-11 rounded-xl`}
                />
                <button
                  type="submit"
                  disabled={syncingToken}
                  className={`${primaryButtonClass} shrink-0 px-4 text-xs font-semibold`}
                >
                  {syncingToken ? <Loader2 className="h-4 w-4 animate-spin" /> : "Unlock Seller Ledger"}
                </button>
              </div>
              {syncError && (
                <p role="alert" className="text-xs text-red-300">
                  {syncError}
                </p>
              )}
            </form>
          )}
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          {/* 3 Summary Cards */}
          <div className="grid gap-3 sm:grid-cols-3">
            {/* Card 1: Held in Escrow */}
            <div className="rounded-2xl border border-slate-800 bg-[#030712] p-4 sm:p-5">
              <div className="flex items-center justify-between text-slate-400">
                <span className="text-xs font-semibold uppercase tracking-wider">Held in Escrow</span>
                <ShieldCheck className="h-4 w-4 text-amber-500" />
              </div>
              <strong className="mt-2 block font-mono text-2xl font-bold tabular-nums text-white">
                {formatZec(heldInEscrowZec)}
              </strong>
              <p className="mt-1 text-xs text-slate-400 tabular-nums">
                {formatZecEquivalents(heldInEscrowZec, rates).summary}
              </p>
            </div>

            {/* Card 2: Pending Chain Settlement */}
            <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 sm:p-5">
              <div className="flex items-center justify-between text-amber-300">
                <span className="text-xs font-semibold uppercase tracking-wider">Pending Settlement</span>
                <Clock className="h-4 w-4" />
              </div>
              <strong className="mt-2 block font-mono text-2xl font-bold tabular-nums text-amber-400">
                {formatZec(pendingSettlementZec)}
              </strong>
              <p className="mt-1 text-xs text-amber-200/80 tabular-nums">
                {formatZecEquivalents(pendingSettlementZec, rates).summary}
              </p>
            </div>

            {/* Card 3: Total Settled Payouts */}
            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 sm:p-5">
              <div className="flex items-center justify-between text-emerald-300">
                <span className="text-xs font-semibold uppercase tracking-wider">Total Settled</span>
                <CheckCircle2 className="h-4 w-4" />
              </div>
              <strong className="mt-2 block font-mono text-2xl font-bold tabular-nums text-emerald-400">
                {formatZec(totalSettledZec)}
              </strong>
              <p className="mt-1 text-xs text-emerald-200/80 tabular-nums">
                {formatZecEquivalents(totalSettledZec, rates).summary}
              </p>
            </div>
          </div>

          {/* Chronological Payout Ledger */}
          <div className="rounded-2xl border border-slate-800/80 bg-[#030712] p-5 overflow-hidden">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Chronological Payout Ledger ({orders.length})
              </h3>
              <span className="text-xs text-slate-400">Sorted by newest</span>
            </div>

            {loading ? (
              <div className="flex justify-center py-10">
                <Loader2 className="h-6 w-6 animate-spin text-amber-500" />
              </div>
            ) : orders.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                No orders found for this seller identifier. Create a link or lookup another phone/address.
              </div>
            ) : (
              <div className="divide-y divide-slate-800">
                {orders.map((ord) => {
                  const total = Number(ord.amount) + Number(ord.delivery_fee);
                  const { metadata } = parseOrderMetadata(ord.delivery_notes);
                  const payoutStatus: PayoutStatus = metadata.payout_status ?? "PROCESSING";
                  const isReleased = ord.status === "FUNDS_RELEASED";
                  const matchingDeal = getRecentDeals().find((d) => d.id === ord.id);
                  const sellerKey = matchingDeal?.sellerKey || profile?.seller_secret_token;
                  const orderHref = sellerKey
                    ? `/order/${ord.id}?key=${encodeURIComponent(sellerKey)}`
                    : `/order/${ord.id}`;

                  return (
                    <div
                      key={ord.id}
                      className="flex flex-col justify-between gap-3 py-3.5 sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="truncate text-sm sm:text-base font-semibold text-white">
                            {ord.item_title}
                          </p>
                          {ord.status === "PENDING_PAYMENT" && (
                            <span className="rounded-full border border-slate-700 bg-slate-800 px-2.5 py-0.5 text-xs text-slate-300">
                              Awaiting Deposit
                            </span>
                          )}
                          {ord.status === "HELD_IN_ESCROW" && (
                            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-xs text-amber-400">
                              Held in Escrow
                            </span>
                          )}
                          {ord.status === "DISPATCHED" && (
                            <span className="rounded-full border border-blue-500/30 bg-blue-500/10 px-2.5 py-0.5 text-xs text-blue-300">
                              Dispatched
                            </span>
                          )}
                          {ord.status === "DISPUTED" && (
                            <span className="rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-0.5 text-xs text-red-300">
                              Disputed
                            </span>
                          )}
                          {isReleased && (
                            <span
                              className={`rounded-full border px-2.5 py-0.5 text-xs ${payoutStatus === "SETTLED"
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                                }`}
                            >
                              {payoutStatus === "SETTLED" ? "Settled" : "Processing Payout"}
                            </span>
                          )}
                        </div>

                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                          <span>{new Date(ord.created_at).toLocaleDateString()}</span>
                          <span>·</span>
                          <span className="font-mono font-semibold tabular-nums text-amber-400">{formatZec(total)}</span>
                          <span>·</span>
                          <span className="text-xs text-slate-400 tabular-nums">
                            {formatZecEquivalents(total, rates).summary}
                          </span>
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex flex-wrap items-center gap-2">
                        {ord.release_txid && (
                          <a
                            href={
                              metadata.payout_explorer_url ||
                              explorerTxUrl(
                                ord.release_txid,
                                metadata.network === "testnet"
                                  ? true
                                  : metadata.network === "mainnet"
                                  ? false
                                  : isTestnetZcashAddress(ord.escrow_vault_address || ord.vendor_address)
                              )
                            }
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-500/20"
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                            Explorer Tx
                          </a>
                        )}
                        <Link
                          href={orderHref}
                          onClick={onClose}
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-slate-800 bg-[#0B1120] px-3 text-xs font-semibold text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                        >
                          View Order <ArrowRight className="h-3.5 w-3.5" />
                        </Link>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
