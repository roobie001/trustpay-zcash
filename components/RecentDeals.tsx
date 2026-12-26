"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Clock,
  History,
  Loader2,
  RefreshCw,
  Smartphone,
  Wallet,
  X,
} from "lucide-react";
import { formatZec } from "@/lib/zcash";
import {
  getRecentDeals,
  mergeRecentDeals,
  saveBuyerOrderToken,
  saveSellerProfile,
  type DealRecord,
} from "@/lib/storage";
import {
  cardClass,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/lib/ui";

interface RecentDealsProps {
  onOpenSellerDashboard?: () => void;
}

export function RecentDeals({ onOpenSellerDashboard }: RecentDealsProps) {
  const [deals, setDeals] = useState<DealRecord[]>([]);
  const [syncModalOpen, setSyncModalOpen] = useState(false);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDeals(getRecentDeals());
    }, 0);
    return () => window.clearTimeout(id);
  }, []);
  const [syncQuery, setSyncQuery] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  async function handleSync(e: React.FormEvent) {
    e.preventDefault();
    const query = syncQuery.trim();
    if (!query) return;

    setSyncing(true);
    setSyncError(null);
    setSyncResult(null);

    try {
      const tokenMatch = query.match(/sellerToken=([a-f0-9]{64})/i);
      const bareHexMatch = !query.includes("/order/") ? query.match(/^([a-f0-9]{64})$/i) : null;
      const sellerToken = (tokenMatch?.[1] || bareHexMatch?.[1] || "").toLowerCase();

      if (sellerToken) {
        const sellerRes = await fetch("/api/seller", {
          headers: { "x-seller-token": sellerToken },
          cache: "no-store",
        });
        if (!sellerRes.ok) {
          setSyncError("Invalid seller token or Device Sync Link.");
          return;
        }
        const sellerData = (await sellerRes.json()) as {
          seller?: { store_name: string; social_handle?: string | null; payout_address: string };
        };
        if (sellerData.seller) {
          saveSellerProfile({
            store_name: sellerData.seller.store_name,
            phone: "",
            social_handle: sellerData.seller.social_handle ?? "",
            payout_address: sellerData.seller.payout_address,
            seller_secret_token: sellerToken,
          });
        }

        const ordersRes = await fetch("/api/seller/orders", {
          headers: { "x-seller-token": sellerToken },
          cache: "no-store",
        });
        const ordersData = (await ordersRes.json().catch(() => ({}))) as {
          success?: boolean;
          orders?: Array<{
            id: string;
            item_title: string;
            amount: number;
            delivery_fee?: number;
            status: string;
            created_at: string;
            vendor_address?: string;
          }>;
        };

        const imported: DealRecord[] = (ordersData.orders || []).map((ord) => ({
          id: ord.id,
          item_title: ord.item_title,
          amount: Number(ord.amount),
          delivery_fee: Number(ord.delivery_fee || 0),
          role: "seller",
          status: ord.status,
          created_at: ord.created_at,
          vendor_address: ord.vendor_address,
        }));

        mergeRecentDeals(imported);
        setDeals(getRecentDeals());
        setSyncResult(
          imported.length > 0
            ? `Synced seller profile and ${imported.length} orders to this device!`
            : "Seller profile synced! No orders found yet."
        );
        setSyncQuery("");
        return;
      }

      const orderIdMatch = query.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      const buyerHexMatch = query.match(/(?:buyer=|#)([a-f0-9]{64})/i);
      const sellerKeyMatch = query.match(/[?&]key=([^&#]+)/i);
      if (!orderIdMatch) {
        setSyncError("Paste a Seller Device Sync Link (?sellerToken=...), a 64-character seller token, or an Order Tracking / Release Link.");
        return;
      }

      const orderId = orderIdMatch[1].toLowerCase();
      const headers: Record<string, string> = {};
      if (buyerHexMatch?.[1]) {
        const cleanBuyer = buyerHexMatch[1].toLowerCase();
        saveBuyerOrderToken(orderId, cleanBuyer);
        headers["x-buyer-token"] = cleanBuyer;
      }
      if (sellerKeyMatch?.[1]) {
        headers["x-seller-key"] = decodeURIComponent(sellerKeyMatch[1]);
      }

      const orderRes = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
        headers,
        cache: "no-store",
      });
      if (!orderRes.ok) {
        setSyncResult("Order not found for that link.");
        return;
      }
      const orderData = (await orderRes.json()) as {
        role?: "buyer" | "seller" | "public";
        order?: {
          id: string;
          item_title: string;
          amount: number;
          delivery_fee?: number;
          status: string;
          created_at: string;
          vendor_address?: string;
        };
      };
      if (!orderData.order) {
        setSyncResult("Order not found for that link.");
        return;
      }

      mergeRecentDeals([
        {
          id: orderData.order.id,
          item_title: orderData.order.item_title,
          amount: Number(orderData.order.amount),
          delivery_fee: Number(orderData.order.delivery_fee || 0),
          role: orderData.role === "seller" ? "seller" : "buyer",
          status: orderData.order.status,
          created_at: orderData.order.created_at,
          vendor_address: orderData.order.vendor_address,
          ...(sellerKeyMatch?.[1] ? { sellerKey: decodeURIComponent(sellerKeyMatch[1]) } : {}),
        },
      ]);
      setDeals(getRecentDeals());
      setSyncResult("Restored order to this device!");
      setSyncQuery("");
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : "Sync lookup failed.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <section aria-labelledby="recent-deals-heading" className="mt-14 w-full">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <History className="h-4 w-4 text-amber-500" />
          <h2 id="recent-deals-heading" className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Recent Escrow Deals ({deals.length})
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          {onOpenSellerDashboard && (
            <button
              type="button"
              onClick={onOpenSellerDashboard}
              className="inline-flex flex-1 sm:flex-initial min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/80 px-3.5 py-1.5 text-xs font-semibold text-slate-200 transition-colors hover:bg-white/10 hover:text-white"
            >
              <Wallet className="h-3.5 w-3.5 text-amber-500" />
              Seller Dashboard
            </button>
          )}

          <button
            type="button"
            onClick={() => setSyncModalOpen(true)}
            className="inline-flex flex-1 sm:flex-initial min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-1.5 text-xs font-semibold text-amber-400 transition-colors hover:bg-amber-500/20"
          >
            <Smartphone className="h-3.5 w-3.5" />
            Sync from Another Device
          </button>
        </div>
      </div>

      {deals.length === 0 ? (
        <div className={`${cardClass} rounded-2xl border-slate-800/80 bg-[#0F172A]/90 p-8 text-center shadow-xl`}>
          <Clock className="mx-auto mb-2 h-7 w-7 text-slate-500" />
          <p className="text-base font-semibold text-white">No local escrow orders yet</p>
          <p className="mt-1 text-xs text-slate-400">
            Create an escrow link or sync orders previously created on your mobile phone or another device.
          </p>
          <button
            type="button"
            onClick={() => setSyncModalOpen(true)}
            className={`${secondaryButtonClass} mx-auto mt-4 text-xs font-semibold`}
          >
            <Smartphone className="h-4 w-4" />
            Lookup &amp; Sync My Orders
          </button>
        </div>
      ) : (
        <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {deals.slice(0, 6).map((deal) => {
            const isReleased = deal.status === "FUNDS_RELEASED";
            const isDisputed = deal.status === "DISPUTED";
            const isHeld = deal.status === "HELD_IN_ESCROW";
            const isDispatched = deal.status === "DISPATCHED";

            return (
              <div
                key={deal.id}
                className={`${cardClass} flex flex-col justify-between rounded-2xl border-slate-800/80 bg-[#0F172A]/90 p-5 shadow-lg transition-all hover:border-amber-500/40`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`rounded-md px-2 py-0.5 text-xs font-semibold uppercase tracking-wider ${
                        deal.role === "seller"
                          ? "bg-purple-500/10 text-purple-300 border border-purple-500/20"
                          : "bg-blue-500/10 text-blue-300 border border-blue-500/20"
                      }`}
                    >
                      {deal.role === "seller" ? "Seller" : "Buyer"}
                    </span>
                    <span className="text-xs text-slate-400">
                      {new Date(deal.created_at).toLocaleDateString()}
                    </span>
                  </div>

                  <h3 className="mt-2.5 truncate font-semibold text-white text-sm sm:text-base">
                    {deal.item_title}
                  </h3>
                  <p className="mt-1 font-mono text-base font-bold tabular-nums text-amber-400">
                    {formatZec(deal.amount + (deal.delivery_fee || 0))}
                  </p>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-800 pt-3">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      isReleased
                        ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                        : isDisputed
                        ? "border border-red-500/30 bg-red-500/10 text-red-300"
                        : isDispatched
                        ? "border border-blue-500/30 bg-blue-500/10 text-blue-300"
                        : isHeld
                        ? "border border-amber-500/30 bg-amber-500/10 text-amber-400"
                        : "border border-slate-700 bg-slate-800 text-slate-300"
                    }`}
                  >
                    {isReleased ? "Released" : isDisputed ? "Disputed" : isDispatched ? "Dispatched" : isHeld ? "In Escrow" : "Awaiting Deposit"}
                  </span>

                  <Link
                    href={`/order/${deal.id}${deal.sellerKey ? `#key=${encodeURIComponent(deal.sellerKey)}` : ""}`}
                    className="inline-flex min-h-[32px] items-center gap-1 text-xs font-semibold text-amber-400 transition-colors hover:text-amber-300 hover:underline"
                  >
                    Track <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Sync from Another Device Modal */}
      {syncModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm p-0 sm:items-center sm:p-4">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md rounded-t-2xl sm:rounded-2xl border border-slate-800/80 bg-[#0F172A] p-6 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-400">
                  <Smartphone className="h-5 w-5" />
                </span>
                <h3 className="text-base sm:text-lg font-semibold tracking-tight text-white">
                  Sync Orders from Another Device
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSyncModalOpen(false)}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-white/10 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="text-xs text-slate-400 leading-relaxed">
              Paste your Seller Device Sync Link (<code className="text-amber-300">#sellerToken=...</code>),
              64-character seller token, or a Buyer Release / Order Tracking Link to restore orders onto this browser.
            </p>

            <form onSubmit={handleSync} className="mt-4 space-y-3.5">
              <input
                value={syncQuery}
                onChange={(e) => setSyncQuery(e.target.value)}
                placeholder="Paste sync link, release link, or 64-char token"
                className={`${inputClass} font-mono text-xs sm:text-sm`}
              />

              {syncResult && (
                <p className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-300">
                  {syncResult}
                </p>
              )}

              {syncError && (
                <p className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                  {syncError}
                </p>
              )}

              <button
                type="submit"
                disabled={syncing || !syncQuery.trim()}
                className={`${primaryButtonClass} w-full`}
              >
                {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                Find &amp; Restore Orders
              </button>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
