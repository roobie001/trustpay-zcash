"use client";

import { use, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileCheck2,
  LayoutDashboard,
  Loader2,
  Lock,
  MessageCircle,
  PackageCheck,
  PackageSearch,
  PhoneCall,
  ShieldAlert,
  ShieldCheck,
  Truck,
  Wallet,
  X,
} from "lucide-react";
import type { EscrowOrder } from "@/lib/supabase";
import {
  explorerTxUrl,
  formatZec,
  isTestnetZcashAddress,
  shortZcashAddress,
} from "@/lib/zcash";
import { formatZecEquivalents, getZecRates, type ZecRates } from "@/lib/format";
import {
  getRecentDeals,
  getSavedBuyerOrderToken,
  getSavedSellerProfile,
  parseOrderMetadata,
  saveBuyerOrderToken,
  updateDealStatus,
} from "@/lib/storage";
import {
  cardClass,
  inputClass,
  labelClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/lib/ui";
import { PageMessage, PageShell } from "@/components/page-shell";
import { DisputeDrawer } from "@/components/DisputeDrawer";
import { SellerSettlementCard } from "@/components/SellerSettlementCard";
import { SellerDashboard } from "@/components/SellerDashboard";

const stages = [
  ["PENDING_PAYMENT", "Awaiting Deposit", ShieldCheck],
  ["HELD_IN_ESCROW", "Funds Held in Escrow", ShieldCheck],
  ["DISPATCHED", "Dispatched with Rider", Truck],
  ["FUNDS_RELEASED", "Delivered & Funds Released", PackageCheck],
] as const;

export default function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const searchParams = useSearchParams();
  const [urlKey, setUrlKey] = useState<string | null>(null);

  const [order, setOrder] = useState<EscrowOrder | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [sellerAuthorized, setSellerAuthorized] = useState(false);
  const [activeSellerKey, setActiveSellerKey] = useState<string | null>(null);
  const [sellerDashOpen, setSellerDashOpen] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedTracking, setCopiedTracking] = useState(false);
  const [copiedAddress, setCopiedAddress] = useState(false);
  const [copiedReceipt, setCopiedReceipt] = useState(false);
  const [buyerToken, setBuyerToken] = useState<string | null>(null);
  const [copiedBuyerReleaseLink, setCopiedBuyerReleaseLink] = useState(false);
  const [buyerRecoveryInput, setBuyerRecoveryInput] = useState("");
  const [buyerRecoveryError, setBuyerRecoveryError] = useState<string | null>(null);

  // Dispatch Modal state
  const [dispatchModalOpen, setDispatchModalOpen] = useState(false);
  const [isDigitalPickup, setIsDigitalPickup] = useState(false);
  const [riderPhone, setRiderPhone] = useState("");
  const [waybillNotes, setWaybillNotes] = useState("");
  const [dispatchKeyInput, setDispatchKeyInput] = useState("");
  const [dispatchError, setDispatchError] = useState<string | null>(null);

  // Dispute Drawer state
  const [disputeDrawerOpen, setDisputeDrawerOpen] = useState(false);

  // Manual payment verification state
  const [manualTxid, setManualTxid] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);

  // Rates
  const [rates, setRates] = useState<ZecRates | null>(null);
  const authContextRef = useRef({ buyerToken: null as string | null, activeSellerKey: null as string | null, urlKey: null as string | null });
  useEffect(() => {
    authContextRef.current = { buyerToken, activeSellerKey, urlKey };
  }, [buyerToken, activeSellerKey, urlKey]);

  useEffect(() => {
    void getZecRates().then(setRates);
  }, []);

  // Hydrate private buyer token (#buyer= / ?buyer=) and seller key (#key= / ?key=) client-side and scrub URL bar
  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    const queryToken = searchParams.get("buyer");
    const queryKey = searchParams.get("key");
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const hashToken = hashParams.get("buyer");
    const hashKey = hashParams.get("key");
    const urlCandidate = (hashToken || queryToken || "").trim();
    const validUrlToken = /^[a-f0-9]{64}$/i.test(urlCandidate)
      ? urlCandidate.toLowerCase()
      : null;

    const rawUrlSellerKey = (hashKey || queryKey || "").trim() || null;
    const sellerStorageKey = `trustpay_seller_key_${id}`;
    if (rawUrlSellerKey) {
      try {
        window.sessionStorage.setItem(sellerStorageKey, rawUrlSellerKey);
      } catch {
        // Ignore storage errors
      }
    }
    let storedSellerKey: string | null = rawUrlSellerKey;
    if (!storedSellerKey) {
      try {
        storedSellerKey = window.sessionStorage.getItem(sellerStorageKey);
      } catch {
        storedSellerKey = null;
      }
    }

    if (validUrlToken) {
      saveBuyerOrderToken(id, validUrlToken);
    }

    if (validUrlToken || rawUrlSellerKey || hashToken || hashKey || queryToken || queryKey) {
      try {
        const cleaned = new URL(window.location.href);
        cleaned.searchParams.delete("buyer");
        cleaned.searchParams.delete("key");
        hashParams.delete("buyer");
        hashParams.delete("key");
        const nextHash = hashParams.toString();
        cleaned.hash = nextHash ? `#${nextHash}` : "";
        window.history.replaceState(null, "", cleaned.toString());
      } catch {
        // Ignore history errors
      }
    }

    const resolvedBuyer = validUrlToken || getSavedBuyerOrderToken(id);
    const timer = window.setTimeout(() => {
      if (!active) return;
      if (resolvedBuyer) {
        setBuyerToken(resolvedBuyer);
        if (validUrlToken) {
          setError(null);
          setBuyerRecoveryError(null);
        }
      }
      if (storedSellerKey) {
        setUrlKey(storedSellerKey);
        setActiveSellerKey((prev) => prev || storedSellerKey);
        setDispatchKeyInput((prev) => prev || storedSellerKey);
      }
    }, 0);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [id, searchParams]);

  // Hydrate order via server API and verify seller credentials
  useEffect(() => {
    let active = true;

    function buildOrderReadHeaders(): Record<string, string> {
      const headers: Record<string, string> = {};
      const activeBuyer = buyerToken || getSavedBuyerOrderToken(id);
      if (activeBuyer) {
        headers["x-buyer-token"] = activeBuyer;
      }
      const localDeals = getRecentDeals();
      const dealSellerKey = localDeals.find((d) => d.id === id)?.sellerKey;
      const sellerKey = activeSellerKey || urlKey || dealSellerKey;
      if (sellerKey) {
        headers["x-seller-key"] = sellerKey;
      }
      const sellerProfileToken = getSavedSellerProfile()?.seller_secret_token;
      if (sellerProfileToken) {
        headers["x-seller-token"] = sellerProfileToken;
      }
      return headers;
    }

    // 1. Fetch order through authenticated server API route
    async function fetchOrder() {
      try {
        const res = await fetch(`/api/orders/${encodeURIComponent(id)}?ts=${Date.now()}`, {
          cache: "no-store",
          headers: buildOrderReadHeaders(),
        });
        if (!active) return;
        if (!res.ok) {
          setNotFound(true);
          return;
        }
        const data = (await res.json()) as { success?: boolean; order?: EscrowOrder };
        if (!active) return;
        if (data?.success && data.order) {
          setOrder(data.order);
        } else {
          setNotFound(true);
        }
      } catch {
        if (active) setNotFound(true);
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchOrder();

    // 2. Determine seller key / authorization strictly via verified seller key
    async function checkSellerAuth() {
      let keyToTest = urlKey;
      if (!keyToTest) {
        const localDeals = getRecentDeals();
        const found = localDeals.find((d) => d.id === id);
        if (found?.sellerKey) keyToTest = found.sellerKey;
      }

      // If no seller key is present, strictly remain in buyer mode
      if (!keyToTest) {
        if (active) {
          setSellerAuthorized(false);
          setActiveSellerKey(null);
        }
        return;
      }

      try {
        const res = await fetch(`/api/orders/${encodeURIComponent(id)}/verify-seller`, {
          headers: { "x-seller-key": keyToTest },
          cache: "no-store",
        });
        const data = (await res.json()) as { isSeller?: boolean };
        if (active) {
          if (data.isSeller) {
            setSellerAuthorized(true);
            setActiveSellerKey(keyToTest);
          } else {
            setSellerAuthorized(false);
            setActiveSellerKey(null);
          }
        }
      } catch {
        if (active) {
          setSellerAuthorized(false);
          setActiveSellerKey(null);
        }
      }
    }

    void checkSellerAuth();

    return () => {
      active = false;
    };
  }, [id, urlKey, buyerToken, activeSellerKey]);

  // SSE live updates + Status polling fallback for fast synchronization
  useEffect(() => {
    let active = true;
    let eventSource: EventSource | null = null;
    if (typeof window !== "undefined" && "EventSource" in window) {
      eventSource = new EventSource(`/api/orders/${encodeURIComponent(id)}/events`);
      eventSource.onmessage = (ev) => {
        if (!active) return;
        try {
          const snap = JSON.parse(ev.data) as {
            status?: EscrowOrder["status"];
            paymentStatus?: string;
            depositTxid?: string | null;
            releaseTxid?: string | null;
            confirmations?: number;
            verifiedAmountZatoshis?: number;
            expectedAmountZatoshis?: number;
            blockHeight?: number | null;
            reorgCount?: number;
          };
          if (!snap.status) return;
          setOrder((current) =>
            current
              ? {
                ...current,
                status: snap.status!,
                payment_status: snap.paymentStatus ?? current.payment_status,
                deposit_txid: snap.depositTxid ?? current.deposit_txid,
                fund_txid: snap.depositTxid ?? current.fund_txid,
                release_txid: snap.releaseTxid ?? current.release_txid,
                confirmations: snap.confirmations ?? current.confirmations,
                verified_amount_zatoshis:
                  snap.verifiedAmountZatoshis ?? current.verified_amount_zatoshis,
                expected_amount_zatoshis:
                  snap.expectedAmountZatoshis ?? current.expected_amount_zatoshis,
                block_height: snap.blockHeight ?? current.block_height,
                reorg_count: snap.reorgCount ?? current.reorg_count,
              }
              : current
          );
          updateDealStatus(id, snap.status, snap.releaseTxid ?? undefined);
        } catch {
          // Ignore malformed keepalive events
        }
      };
    }

    async function refreshStatus() {
      try {
        const ctx = authContextRef.current;
        const statusHeaders: Record<string, string> = { "cache-control": "no-cache" };
        const activeBuyer = ctx.buyerToken || getSavedBuyerOrderToken(id);
        if (activeBuyer) statusHeaders["x-buyer-token"] = activeBuyer;
        const localDeals = getRecentDeals();
        const dealSellerKey = localDeals.find((d) => d.id === id)?.sellerKey;
        const sellerKey = ctx.activeSellerKey || ctx.urlKey || dealSellerKey;
        if (sellerKey) statusHeaders["x-seller-key"] = sellerKey;
        const sellerProfileToken = getSavedSellerProfile()?.seller_secret_token;
        if (sellerProfileToken) statusHeaders["x-seller-token"] = sellerProfileToken;

        const response = await fetch(`/api/orders/${encodeURIComponent(id)}/status?ts=${Date.now()}`, {
          cache: "no-store",
          headers: statusHeaders,
        });
        if (!response.ok) return;
        const data = (await response.json()) as {
          status?: EscrowOrder["status"];
          payment_status?: string;
          deposit_txid?: string | null;
          fund_txid?: string | null;
          release_txid?: string | null;
          confirmations?: number;
          verified_amount_zatoshis?: number;
          expected_amount_zatoshis?: number;
          block_height?: number | null;
          reorg_count?: number;
          delivery_notes?: string | null;
        };
        if (active && data.status) {
          setOrder((current) =>
            current
              ? {
                ...current,
                status: data.status!,
                payment_status: data.payment_status ?? current.payment_status,
                deposit_txid: data.deposit_txid ?? current.deposit_txid,
                fund_txid: data.fund_txid ?? current.fund_txid,
                release_txid: data.release_txid ?? current.release_txid,
                confirmations: data.confirmations ?? current.confirmations,
                verified_amount_zatoshis:
                  data.verified_amount_zatoshis ?? current.verified_amount_zatoshis,
                expected_amount_zatoshis:
                  data.expected_amount_zatoshis ?? current.expected_amount_zatoshis,
                block_height: data.block_height ?? current.block_height,
                reorg_count: data.reorg_count ?? current.reorg_count,
                delivery_notes: data.delivery_notes ?? current.delivery_notes,
              }
              : current
          );
        }
      } catch {
        // Realtime handles main sync
      }
    }

    const interval = window.setInterval(() => void refreshStatus(), 4000);
    return () => {
      active = false;
      if (eventSource) eventSource.close();
      window.clearInterval(interval);
    };
  }, [id]);

  // Continuous 8-second on-chain deposit auto-detection while order awaits payment
  const orderStatusForVerify = order?.status ?? null;
  useEffect(() => {
    const statusStr = String(orderStatusForVerify || "");
    const isPending = statusStr === "PENDING_PAYMENT" || statusStr === "AWAITING_PAYMENT";
    if (!isPending) return;
    let active = true;
    let inFlight = false;

    async function pollVerifyDeposit() {
      if (inFlight || !active) return;
      inFlight = true;
      try {
        const res = await fetch(
          `/api/orders/${encodeURIComponent(id)}/verify-payment?ts=${Date.now()}`,
          {
            cache: "no-store",
            headers: { "cache-control": "no-cache" },
          }
        );
        const data = (await res.json().catch(() => ({}))) as {
          verified?: boolean;
          txid?: string;
        };
        if (active && data.verified && data.txid) {
          setOrder((current) =>
            current
              ? {
                ...current,
                status: "HELD_IN_ESCROW",
                deposit_txid: data.txid!,
                fund_txid: data.txid!,
              }
              : current
          );
        }
      } catch {
        // Continue polling every 8s on syncing or transient errors
      } finally {
        inFlight = false;
      }
    }

    void pollVerifyDeposit();
    const interval = window.setInterval(() => void pollVerifyDeposit(), 8000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [id, orderStatusForVerify]);

  async function copyTrackingLink() {
    const url = `${window.location.origin}/order/${id}`;
    await navigator.clipboard.writeText(url);
    setCopiedTracking(true);
    setTimeout(() => setCopiedTracking(false), 2000);
  }

  async function copyBuyerAddressText(text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedAddress(true);
    setTimeout(() => setCopiedAddress(false), 2000);
  }

  async function handleDispatchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setDispatchError(null);

    const key = activeSellerKey || dispatchKeyInput.trim();
    if (!key) {
      setDispatchError("Seller authorization key is required to dispatch.");
      return;
    }

    if (!isDigitalPickup && !riderPhone.trim()) {
      setDispatchError("Dispatch rider phone number is required (or select Digital / Direct Pickup Fulfillment).");
      return;
    }

    if (isDigitalPickup && !waybillNotes.trim() && !riderPhone.trim()) {
      setDispatchError("Please provide a fulfillment reference or delivery note for digital/pickup fulfillment.");
      return;
    }

    setBusy(true);
    try {
      const response = await fetch(`/api/orders/${id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "DISPATCHED",
          key,
          digital_pickup: isDigitalPickup,
          rider_phone: isDigitalPickup
            ? (riderPhone.trim() || "Digital / Direct Pickup")
            : riderPhone.trim(),
          waybill_notes: waybillNotes.trim() || (isDigitalPickup ? "Digital delivery / direct pickup fulfillment" : undefined),
        }),
      });

      const data = (await response.json()) as { success?: boolean; error?: string };
      if (!response.ok || !data.success) {
        throw new Error(data.error ?? "Dispatch update rejected.");
      }

      setDispatchModalOpen(false);
      setOrder((prev) => (prev ? { ...prev, status: "DISPATCHED" } : prev));
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : "Failed to dispatch order.");
    } finally {
      setBusy(false);
    }
  }

  async function releaseFunds() {
    setBusy(true);
    setError(null);
    try {
      const activeBuyerToken = buyerToken || getSavedBuyerOrderToken(id);
      const response = await fetch(`/api/orders/${id}/release`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(activeBuyerToken ? { "x-buyer-token": activeBuyerToken } : {}),
        },
        body: JSON.stringify({
          buyerToken: activeBuyerToken ?? undefined,
        }),
      });
      const data = (await response.json()) as {
        success?: boolean;
        pending?: boolean;
        status?: string;
        paymentStatus?: string;
        payoutTxid?: string;
        txid?: string;
        explorerUrl?: string;
        delivery_notes?: string;
        error?: string;
      };

      if (response.status === 202 || data.pending) {
        setOrder((current) =>
          current
            ? {
              ...current,
              payment_status: data.paymentStatus ?? "RELEASE_PENDING",
            }
            : current
        );
        return;
      }

      if (!response.ok || !data.success) {
        throw new Error(data.error ?? `Release failed with status ${response.status}.`);
      }

      const finalTxid = data.txid ?? data.payoutTxid;
      setOrder((current) =>
        current
          ? {
            ...current,
            status: "FUNDS_RELEASED",
            release_txid: finalTxid ?? current.release_txid,
            delivery_notes: data.delivery_notes ?? current.delivery_notes,
          }
          : current
      );
      if (finalTxid) {
        updateDealStatus(id, "FUNDS_RELEASED", finalTxid);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Unable to release funds.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmManualPayment() {
    setManualError(null);
    const txid = manualTxid.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid)) {
      setManualError("Paste the 64-character transaction ID from the wallet receipt.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/orders/${id}/verify-payment`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txid }),
      });
      const data = (await response.json().catch(() => ({}))) as {
        success?: boolean;
        txid?: string;
        syncing?: boolean;
        status?: string;
        message?: string;
        error?: string;
      };
      if (response.status === 202 || data.syncing || data.status === "syncing") {
        setManualError(
          data.message ||
          "Shielded relayer is syncing latest Zcash blocks, retrying automatically..."
        );
        return;
      }
      if (!response.ok || !data.success) {
        throw new Error(data.error ?? "Unable to verify this payment ID.");
      }
      setOrder((current) =>
        current
          ? {
            ...current,
            status: "HELD_IN_ESCROW",
            deposit_txid: data.txid ?? txid,
            fund_txid: data.txid ?? txid,
          }
          : current
      );
      setManualTxid("");
    } catch (reason) {
      setManualError(reason instanceof Error ? reason.message : "Unable to verify this payment ID.");
    } finally {
      setBusy(false);
    }
  }

  async function copyReceiptSummary() {
    if (!order) return;
    const totalAmount = Number(order.amount) + Number(order.delivery_fee);
    const text =
      `=== TRUSTPAY SHIELDED ESCROW RECEIPT ===\n` +
      `Order: ${order.item_title} (ID: ${order.id})\n` +
      `Amount: ${formatZec(totalAmount)}\n` +
      `Vendor: ${order.seller_name} (${shortZcashAddress(order.vendor_address)})\n` +
      `Deposited: ${order.paid_at || order.created_at} | Tx: ${order.deposit_txid || order.fund_txid || "Confirmed"}\n` +
      `Dispatched: ${metadata.dispatched_at || "Yes"} | Fulfillment: ${metadata.rider_phone || "Assigned"}\n` +
      `Released: ${metadata.settled_at || new Date().toISOString()} | Payout Tx: ${order.release_txid || "Settled"}\n` +
      `Status: Delivered & Funds Released Privately\n` +
      `=======================================`;

    await navigator.clipboard.writeText(text);
    setCopiedReceipt(true);
    setTimeout(() => setCopiedReceipt(false), 2000);
  }

  if (notFound) {
    return (
      <PageShell role="tracker">
        <div className="mx-auto max-w-md text-center py-12 px-4">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl border border-slate-800 bg-[#0F172A] text-slate-400">
            <PackageSearch className="h-8 w-8 text-amber-500" />
          </div>
          <h2 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
            Escrow Order Not Found
          </h2>
          <p className="mt-2.5 text-xs sm:text-sm text-slate-400 leading-relaxed">
            This tracking link does not exist, has expired, or is an invalid reference.
          </p>
          <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
            <a
              href={`/order/${encodeURIComponent(id)}`}
              className={`${primaryButtonClass} w-full sm:w-auto px-6 py-2.5 text-xs`}
            >
              Retry
            </a>
          </div>
        </div>
      </PageShell>
    );
  }

  if (loading || !order) {
    return (
      <PageShell role="tracker">
        <PageMessage icon={<Loader2 className="h-7 w-7 animate-spin text-amber-500" />}>
          Loading order details…
        </PageMessage>
      </PageShell>
    );
  }

  const { metadata } = parseOrderMetadata(order.delivery_notes);
  const total = Number(order.amount) + Number(order.delivery_fee);
  const stageIndex = Math.max(0, stages.findIndex(([status]) => status === order.status));
  const released = order.status === "FUNDS_RELEASED";
  const isDisputed = order.status === "DISPUTED";
  const isDispatched = order.status === "DISPATCHED";
  const isHeld = order.status === "HELD_IN_ESCROW";
  const isPending = order.status === "PENDING_PAYMENT";

  // Strict role separation: Only authorized sellers (with verified key) have seller view
  const isSeller = Boolean(sellerAuthorized && activeSellerKey);
  const isBuyer = !isSeller;
  const isTestnet =
    metadata.network === "testnet"
      ? true
      : metadata.network === "mainnet"
        ? false
        : isTestnetZcashAddress(order.escrow_vault_address || order.vendor_address || "");
  const depositTxid = order.deposit_txid || order.fund_txid;
  const payoutExplorerHref = order.release_txid
    ? metadata.payout_explorer_url || explorerTxUrl(order.release_txid, isTestnet)
    : null;
  const isShieldedPayout =
    metadata.payout_pool === "shielded" ||
    (metadata.payout_pool !== "transparent" &&
      /^(?:u1|utest1|zs1|ztestsapling1)/i.test(order.vendor_address || ""));

  // Buyer full delivery address (optional for digital/pickup orders)
  const rawBuyerAddress =
    metadata.doorstep_address?.trim()
      ? metadata.landmark?.trim()
        ? `${metadata.doorstep_address.trim()} (Landmark: ${metadata.landmark.trim()})`
        : metadata.doorstep_address.trim()
      : order.buyer_address && order.buyer_address.trim() !== "Doorstep Address not specified"
        ? order.buyer_address.trim()
        : null;

  // Clean buyer phone for links
  const buyerCleanPhone = (order.buyer_phone || "").replace(/\D/g, "");

  return (
    <PageShell
      role={isSeller ? "seller" : "tracker"}
      rightSlot={
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 sm:px-3 py-1 text-xs font-semibold text-emerald-400">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden xs:inline">Shielded</span>
            <span>Escrow</span>
          </span>
          <span className="rounded-full border border-slate-800 bg-[#0F172A] px-2.5 py-1 text-xs font-semibold text-amber-400">
            {isTestnet ? "TAZ Testnet" : "ZEC Mainnet"}
          </span>
        </div>
      }
    >
      {/* Prominent Real-Time On-Chain Deposit Verification Banner */}
      {(isHeld || depositTxid) && !isDisputed && (
        <div className="mb-5 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3.5 rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-4 sm:p-5 shadow-lg shadow-emerald-500/5">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/20 text-emerald-400">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <p className="font-bold text-white text-sm sm:text-base">
                Deposit Verified On-Chain — Funds Locked in TrustPay Vault
              </p>
              <p className="text-xs text-emerald-300/90 mt-0.5">
                Payment verified on {isTestnet ? "TAZ Testnet" : "ZEC Mainnet"}. Funds are cryptographically secured in escrow.
              </p>
            </div>
          </div>
          {depositTxid && (
            <a
              href={explorerTxUrl(depositTxid, isTestnet)}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 min-h-[38px] items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/20 px-3.5 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30 transition-colors"
            >
              <span>View On-Chain Tx</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      )}

      {/* Top Bar: Order Escrow Tracker ID + Share / Copy Tracking Link */}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-slate-900/90 px-3 py-1.5 text-xs font-semibold text-slate-200">
            <ShieldCheck className="h-3.5 w-3.5 text-amber-500" />
            <span>{isSeller ? "SELLER VIEW — Order Manager" : "Order Escrow Tracker"}</span>
          </span>
          <span className="font-mono text-xs text-slate-400">
            #{order.id.slice(0, 8)}
          </span>
        </div>

        <button
          type="button"
          onClick={() => void copyTrackingLink()}
          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-slate-700/80 bg-slate-900/90 px-3.5 py-1.5 text-xs font-semibold text-slate-300 transition hover:bg-slate-800 hover:text-white"
        >
          {copiedTracking ? <Check className="h-3.5 w-3.5 text-amber-500" /> : <Copy className="h-3.5 w-3.5 text-slate-400" />}
          {copiedTracking ? "Tracking Link Copied!" : "Share Tracking Link"}
        </button>
      </div>

      {/* Authorized Seller Management Bar (ONLY rendered when authorized via private seller key) */}
      {isSeller && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-purple-500/30 bg-purple-500/10 p-3.5 sm:px-4 text-xs font-medium text-purple-200 shadow-sm">
          <div className="flex items-center gap-2">
            <LayoutDashboard className="h-4 w-4 text-purple-400 shrink-0" />
            <span><strong>SELLER VIEW</strong> — Seller Management Mode (Authorized via private key)</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSellerDashOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-purple-500/30 bg-purple-500/20 px-3 py-1.5 text-xs font-semibold text-purple-100 hover:bg-purple-500/30 transition"
            >
              <Wallet className="h-3.5 w-3.5 text-amber-400" />
              Seller Ledger
            </button>
            <Link
              href="/dashboard"
              className="inline-flex items-center gap-1.5 rounded-lg border border-purple-500/40 bg-purple-900/60 px-3 py-1.5 text-xs font-semibold text-purple-200 hover:bg-purple-800/80 transition"
            >
              <LayoutDashboard className="h-3.5 w-3.5" />
              Dashboard
            </Link>
          </div>
        </div>
      )}

      {/* Order Title and Pricing Header */}
      <div className="mb-6 text-center">
        {isSeller && (
          <span className="mb-2.5 inline-flex items-center gap-1.5 rounded-full border border-purple-500/30 bg-purple-500/10 px-3 py-1 text-xs font-medium text-purple-300">
            <LayoutDashboard className="h-3.5 w-3.5" />
            SELLER VIEW — Management Mode
          </span>
        )}
        <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white leading-tight">
          {order.item_title}
        </h1>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-2 text-sm text-slate-400">
          <strong className="font-mono text-2xl font-bold tabular-nums text-amber-500">
            {formatZec(total)}
          </strong>
          <span>·</span>
          <span>Sold by <strong className="text-slate-200 font-semibold">{order.seller_name}</strong></span>
        </div>
        <p className="text-xs font-medium text-slate-400 mt-1 tabular-nums">
          {formatZecEquivalents(total, rates).summary}
        </p>
      </div>

      {/* Disputed Alert Banner */}
      {isDisputed && (
        <div className="mb-5 flex items-start gap-3.5 rounded-2xl border border-red-500/30 bg-red-500/10 p-4 sm:p-5 text-xs text-red-200 shadow-sm">
          <ShieldAlert className="h-5 w-5 shrink-0 text-red-400 mt-0.5" />
          <div className="flex-1">
            <p className="font-semibold text-red-300 text-sm">Escrow Frozen — Structured Dispute Raised</p>
            <p className="mt-1 leading-relaxed text-slate-300">
              Reason: <span className="font-semibold text-white">{metadata.dispute_category || "Dispute under review"}</span>. Payouts are halted until evidence satisfies the settlement criteria.
            </p>
            <button
              type="button"
              onClick={() => setDisputeDrawerOpen(true)}
              className="mt-3 inline-flex items-center gap-1.5 font-semibold text-amber-400 underline hover:text-amber-300"
            >
              Open Dispute Evidence Thread ({metadata.dispute_thread?.length || 0} messages) →
            </button>
          </div>
        </div>
      )}

      {/* Released Banner */}
      {released && !isDisputed && (
        <div className="mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-4 sm:p-5 text-xs text-emerald-200 shadow-sm">
          <div className="flex items-start gap-3.5">
            <ShieldCheck className="h-5 w-5 shrink-0 text-emerald-400 mt-0.5" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-semibold text-emerald-300 text-sm">Escrow Delivered &amp; Funds Released</p>
                {isShieldedPayout && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/40 bg-emerald-500/20 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-200">
                    <Lock className="h-3 w-3" />
                    Shielded Pool Settlement (Orchard/Sapling)
                  </span>
                )}
              </div>
              <p className="mt-1 text-emerald-200/90 text-xs">
                The buyer confirmed delivery. On-chain ZEC payout has been broadcast to the vendor.
              </p>
            </div>
          </div>
          {payoutExplorerHref && (
            <a
              href={payoutExplorerHref}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/20 px-3.5 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/30 transition"
            >
              <span>View Payout Tx</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          )}
        </div>
      )}

      {/* 4-Step Lifecycle Tracker */}
      <div className={`${cardClass} mb-5 p-5 sm:p-6`}>
        <div className="mb-4 flex items-center justify-between border-b border-slate-800/80 pb-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Escrow Lifecycle Progress
          </span>
          <span className="font-mono text-xs font-semibold text-slate-400">
            {isDisputed
              ? "DISPUTED"
              : released
                ? "4 / 4 COMPLETED"
                : `${stageIndex + 1} / 4 STAGES`}
          </span>
        </div>
        <ol className="relative space-y-4">
          {stages.map(([status, label, Icon], index) => {
            const isCompleted = !isDisputed && (released ? true : index < stageIndex);
            const isActive = !isDisputed && !released && index === stageIndex;
            const isUpcoming = isDisputed || (!isCompleted && !isActive);

            return (
              <li key={status} className="relative flex items-center gap-3.5">
                {/* Vertical connector line connecting consecutive step icons */}
                {index < stages.length - 1 && (
                  <span
                    className={`absolute left-[18px] top-9 h-4 w-0.5 -translate-x-1/2 transition-colors ${isCompleted && !isDisputed ? "bg-emerald-500/40" : "bg-slate-800"
                      }`}
                    aria-hidden="true"
                  />
                )}

                {/* State-specific Icon Badge */}
                {isCompleted ? (
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-400 shadow-sm shadow-emerald-500/10">
                    <Check className="h-4 w-4 stroke-[2.5]" />
                  </span>
                ) : isActive ? (
                  <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 border-amber-400 bg-amber-500/20 text-amber-400 ring-4 ring-amber-500/15 shadow-md shadow-amber-500/10">
                    <Icon className="h-4 w-4" />
                  </span>
                ) : (
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-slate-800 bg-[#030712] text-slate-600">
                    <Icon className="h-4 w-4" />
                  </span>
                )}

                {/* Stage Label & Status Tag */}
                <div className="flex flex-col">
                  <span
                    className={`text-sm ${isActive
                      ? "font-bold text-white"
                      : isCompleted
                        ? "font-semibold text-slate-200"
                        : "text-slate-500"
                      }`}
                  >
                    {label}
                  </span>
                  {isCompleted && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400">
                      <Check className="h-3 w-3 stroke-[3]" />
                      <span>Completed</span>
                    </span>
                  )}
                  {isActive && (
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-400">
                      <span className="relative flex h-2 w-2">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-amber-500" />
                      </span>
                      <span>Active Stage</span>
                    </span>
                  )}
                  {isUpcoming && (
                    <span className="text-[11px] font-medium text-slate-600">
                      {isDisputed ? "Paused" : "Upcoming"}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>

      {/* =========================================================================
          ASYMMETRIC PRIVACY: SELLER VIEW (Authorized Sellers Only)
          ========================================================================= */}
      {isSeller && (
        <div className="mb-5 space-y-5">
          {/* Asymmetric Privacy Information Box */}
          <div className={`${cardClass} p-5 sm:p-6`}>
            <div className="flex items-center justify-between border-b border-slate-800/80 pb-3.5">
              <div className="flex items-center gap-2">
                {isPending ? (
                  <EyeOff className="h-4 w-4 text-amber-400" />
                ) : (
                  <Eye className="h-4 w-4 text-emerald-400" />
                )}
                <h3 className="text-base font-semibold text-white">
                  Buyer Doorstep Delivery Contact
                </h3>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold uppercase ${isPending
                  ? "border border-amber-500/30 bg-amber-500/10 text-amber-300"
                  : "border border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  }`}
              >
                {isPending ? "Protected / Masked" : "Unlocked"}
              </span>
            </div>

            {isPending ? (
              /* Asymmetrically Masked Information */
              <div className="mt-4 space-y-3.5">
                <div className="flex items-start gap-3 rounded-xl border border-amber-500/20 bg-amber-500/10 p-3.5 text-xs text-amber-200">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <p className="leading-relaxed">
                    <span className="font-semibold text-amber-300">Asymmetric Privacy Active:</span> Buyer
                    name, phone number, and doorstep delivery address are hidden until funds are verified in
                    escrow. Once the deposit is locked, full delivery details unlock automatically.
                  </p>
                </div>

                <div className="space-y-2.5 text-xs font-mono text-slate-400">
                  <div>Buyer Name / Alias: <span className="text-slate-300 font-sans">•••••••• ••••••••</span></div>
                  <div>Phone / Handle: <span>••••••••••••••••</span></div>
                  <div>Delivery Address / Pickup: <span>••••••••••••••••••••••••••••••••</span></div>
                </div>
              </div>
            ) : (
              /* Unlocked Buyer Information */
              <div className="mt-4 space-y-4 text-xs sm:text-sm">
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Buyer Name / Alias:
                  </span>
                  <p className="mt-1 font-semibold text-white text-base">
                    {order.buyer_name || "Verified Buyer"}
                  </p>
                </div>

                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      Delivery Address / Pickup Point:
                    </span>
                    {rawBuyerAddress && (
                      <button
                        type="button"
                        onClick={() => void copyBuyerAddressText(rawBuyerAddress)}
                        className="inline-flex items-center gap-1 text-xs text-amber-500 hover:underline"
                      >
                        {copiedAddress ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        {copiedAddress ? "Copied!" : "Copy Address"}
                      </button>
                    )}
                  </div>
                  {rawBuyerAddress ? (
                    <p className="mt-1.5 rounded-xl border border-slate-800 bg-[#030712] p-3 font-medium text-slate-100">
                      {rawBuyerAddress}
                    </p>
                  ) : (
                    <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 p-3 text-xs text-amber-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-400 shrink-0" />
                      <span>No address provided — coordinate pickup or digital delivery via buyer contact</span>
                    </div>
                  )}
                </div>

                {order.buyer_phone && (
                  <div>
                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      Buyer Contact Phone / Handle:
                    </span>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
                      <span className="rounded-xl border border-slate-800 bg-[#030712] px-3.5 py-2 font-mono text-slate-100">
                        {order.buyer_phone}
                      </span>
                      <a
                        href={`tel:${order.buyer_phone}`}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                      >
                        <PhoneCall className="h-3.5 w-3.5 text-amber-500" />
                        Call
                      </a>
                      <a
                        href={`https://wa.me/${buyerCleanPhone}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
                      >
                        <MessageCircle className="h-3.5 w-3.5" />
                        WhatsApp
                      </a>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Seller Action: Dispatch Button */}
          {isHeld && (
            <button
              type="button"
              onClick={() => setDispatchModalOpen(true)}
              disabled={busy}
              className={`${primaryButtonClass} w-full py-4 text-base`}
            >
              <Truck className="h-5 w-5" />
              Mark as Dispatched with Rider
            </button>
          )}

          {/* Seller Fulfillment Status Block when DISPATCHED */}
          {isDispatched && (
            <div className={`${cardClass} border-blue-500/30 bg-blue-500/5 p-5 text-left`}>
              <div className="flex items-start gap-3.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-blue-500/30 bg-blue-500/15 text-blue-400">
                  <Truck className="h-5 w-5" />
                </div>
                <div className="flex-1">
                  <h4 className="text-sm font-semibold text-white">Order Dispatched to Buyer</h4>
                  <p className="mt-1 text-xs text-slate-300 leading-relaxed">
                    {metadata.rider_phone === "Digital / Direct Pickup"
                      ? "Fulfillment marked as Digital / Pickup Delivery."
                      : `Dispatched with rider: ${metadata.rider_phone || "Assigned"}.`}
                    {" "}Awaiting buyer package inspection and delivery acceptance to release escrow funds.
                  </p>
                  {metadata.waybill_notes && (
                    <p className="mt-2 rounded-lg border border-slate-800 bg-[#030712] p-2.5 font-mono text-[11px] text-slate-300">
                      <span className="font-sans font-semibold text-amber-400">Waybill Note: </span>
                      {metadata.waybill_notes}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Seller Action: Raise a Dispute */}
          {(isHeld || isDispatched) && !isDisputed && (
            <button
              type="button"
              onClick={() => setDisputeDrawerOpen(true)}
              className={`${secondaryButtonClass} w-full text-xs text-slate-400 hover:text-red-300 hover:border-red-500/40`}
            >
              <ShieldAlert className="h-4 w-4 text-amber-500" />
              Raise a Seller Escrow Dispute
            </button>
          )}

          {/* Two-Stage Settlement Card on Seller View when released */}
          {released && (
            <SellerSettlementCard
              order={order}
              onRetryPayout={releaseFunds}
            />
          )}
        </div>
      )}

      {/* =========================================================================
          BUYER VIEW: ESCROW VAULT SECURED, FULFILLMENT DETAILS & RELEASE
          ========================================================================= */}
      {isBuyer && (
        <div className="mb-5 space-y-5">
          {/* When HELD_IN_ESCROW: Inform buyer that deposit is safely locked in the shielded vault */}
          {isHeld && (
            <div className={`${cardClass} border-emerald-500/30 bg-emerald-500/5 p-5 text-left shadow-sm`}>
              <div className="flex items-start gap-3.5">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/15 text-emerald-400">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div className="flex-1">
                  <h3 className="text-sm font-semibold text-white">Funds Secured in Shielded Vault</h3>
                  <p className="mt-1 text-xs text-slate-300 leading-relaxed">
                    Your deposit of <span className="font-mono font-bold text-amber-400">{formatZec(total)}</span> is securely locked in escrow. The seller (<span className="font-semibold text-slate-200">{order.seller_name}</span>) has been notified to dispatch your package.
                  </p>
                  <p className="mt-2 text-[11px] text-slate-400">
                    Once dispatched by the seller, confirm delivery right here to release shielded funds to the seller.
                  </p>
                  {buyerToken && (
                    <button
                      type="button"
                      onClick={async () => {
                        const url = `${window.location.origin}/order/${order.id}#buyer=${encodeURIComponent(buyerToken)}`;
                        await navigator.clipboard.writeText(url);
                        setCopiedBuyerReleaseLink(true);
                        setTimeout(() => setCopiedBuyerReleaseLink(false), 2000);
                      }}
                      className={`${secondaryButtonClass} mt-3 px-3 py-1.5 text-xs`}
                    >
                      {copiedBuyerReleaseLink ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedBuyerReleaseLink ? "Copied Private Release Link" : "Copy Private Release Link"}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Once DISPATCHED: Show Rider Contact / Fulfillment Note if present */}
          {isDispatched &&
            ((metadata.rider_phone && metadata.rider_phone !== "Digital / Direct Pickup") ||
              metadata.waybill_notes) && (
              <div className={`${cardClass} border-amber-500/40 bg-amber-500/5 p-5 sm:p-6 shadow-lg shadow-black/20`}>
                <div className="flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-500">
                    <Truck className="h-5 w-5" />
                  </div>
                  <div className="flex-1 space-y-2.5">
                    <div>
                      <h3 className="text-sm sm:text-base font-bold text-white tracking-tight">
                        Order Dispatched — Delivery Details
                      </h3>
                      <p className="mt-0.5 text-xs text-slate-300 leading-relaxed">
                        Inspect your package or fulfillment before confirming delivery below.
                      </p>
                    </div>
                    {metadata.rider_phone && metadata.rider_phone !== "Digital / Direct Pickup" && (
                      <a
                        href={`tel:${metadata.rider_phone}`}
                        className={`${secondaryButtonClass} inline-flex px-4 py-2 text-xs`}
                      >
                        <PhoneCall className="h-3.5 w-3.5" />
                        Call Rider ({metadata.rider_phone})
                      </a>
                    )}
                    {metadata.waybill_notes && (
                      <div className="rounded-xl border border-slate-800 bg-[#030712] p-3 text-xs text-slate-300">
                        <span className="font-semibold text-amber-400">Fulfillment Note: </span>
                        {metadata.waybill_notes}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

          {/* Confirm Delivery & Release Action for Buyer */}
          {isDispatched && (
            <div className="space-y-3">
              <button
                type="button"
                onClick={() => void releaseFunds()}
                disabled={busy}
                className={`${primaryButtonClass} w-full py-4 text-base font-bold`}
              >
                {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Wallet className="h-5 w-5" />}
                {busy ? "Broadcasting ZEC Payout..." : `Confirm Delivery & Release ${formatZec(total)}`}
              </button>

              {!buyerToken && (
                <div className={`${cardClass} border-amber-500/30 bg-amber-500/5 p-4 text-xs`}>
                  <p className="font-semibold text-amber-300">
                    Switched browsers or devices since paying?
                  </p>
                  <p className="mt-1 text-slate-300 leading-relaxed">
                    Paste the Private Release Link (or 64-character buyer key) from the browser where you paid to unlock release on this device:
                  </p>
                  <div className="mt-2.5 flex flex-col gap-2 sm:flex-row">
                    <input
                      value={buyerRecoveryInput}
                      onChange={(e) => {
                        setBuyerRecoveryInput(e.target.value);
                        setBuyerRecoveryError(null);
                      }}
                      placeholder="Paste private release link or 64-char buyer key"
                      className={`${inputClass} flex-1 font-mono text-xs`}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const raw = buyerRecoveryInput.trim();
                        const match = raw.match(/([a-f0-9]{64})/i);
                        if (!match) {
                          setBuyerRecoveryError("Paste a valid Private Release Link or 64-character buyer key.");
                          return;
                        }
                        const extracted = match[1].toLowerCase();
                        saveBuyerOrderToken(order.id, extracted);
                        setBuyerToken(extracted);
                        setBuyerRecoveryInput("");
                        setBuyerRecoveryError(null);
                        setError(null);
                      }}
                      className={`${secondaryButtonClass} shrink-0 px-4 py-2 text-xs`}
                    >
                      Unlock Release
                    </button>
                  </div>
                  {buyerRecoveryError && (
                    <p role="alert" className="mt-1.5 text-xs text-red-300">
                      {buyerRecoveryError}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Manual Payment Verification (for Zingo! or direct wallet transfers) */}
          {isPending && (
            <details className={`${cardClass} p-5`}>
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-white">
                Manual Shielded Payment Verification (Wallet Tx ID)
              </summary>
              <div className="mt-3.5 space-y-3.5">
                <p className="text-xs text-slate-300 leading-relaxed">
                  If you paid directly via desktop or mobile wallet, enter the 64-character transaction ID:
                </p>
                <input
                  value={manualTxid}
                  onChange={(e) => setManualTxid(e.target.value)}
                  placeholder="64-character txid (hex)"
                  className={`${inputClass} font-mono text-xs`}
                />
                {manualError && <p role="alert" className="text-xs text-red-300">{manualError}</p>}
                <button
                  type="button"
                  onClick={() => void confirmManualPayment()}
                  disabled={busy}
                  className={`${primaryButtonClass} w-full`}
                >
                  {busy ? "Verifying deposit…" : "Confirm Payment ID"}
                </button>
              </div>
            </details>
          )}

          {/* Raise a Dispute Action */}
          {(isHeld || isDispatched) && !isDisputed && (
            <button
              type="button"
              onClick={() => setDisputeDrawerOpen(true)}
              className={`${secondaryButtonClass} w-full text-xs text-slate-400 hover:text-red-300 hover:border-red-500/40`}
            >
              <ShieldAlert className="h-4 w-4 text-amber-500" />
              Raise an Escrow Dispute
            </button>
          )}
        </div>
      )}

      {/* =========================================================================
          TIMESTAMPED ESCROW RECEIPT
          ========================================================================= */}
      {released && (
        <div className={`${cardClass} mb-5 overflow-hidden p-6`}>
          <div className="flex items-center justify-between border-b border-slate-800/80 pb-3.5">
            <div className="flex items-center gap-2.5">
              <FileCheck2 className="h-5 w-5 text-emerald-400" />
              <h3 className="text-sm sm:text-base font-semibold text-white">
                Timestamped Escrow Receipt
              </h3>
            </div>
            <button
              type="button"
              onClick={() => void copyReceiptSummary()}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-500 hover:underline"
            >
              {copiedReceipt ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedReceipt ? "Copied!" : "Copy Receipt"}
            </button>
          </div>

          <div className="mt-4 space-y-3.5 text-xs sm:text-sm">
            <div className="flex items-center justify-between border-b border-slate-800/60 pb-2.5">
              <span className="text-slate-400">Deposited to Vault:</span>
              <div className="text-right">
                <span className="font-mono text-slate-200 tabular-nums">
                  {order.paid_at ? new Date(order.paid_at).toLocaleString() : new Date(order.created_at).toLocaleString()}
                </span>
                {depositTxid && (
                  <a
                    href={explorerTxUrl(depositTxid, isTestnet)}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-0.5 inline-flex items-center gap-1 font-mono text-[11px] text-amber-400 hover:underline"
                  >
                    <span>Tx: {depositTxid.slice(0, 10)}…{depositTxid.slice(-8)}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between border-b border-slate-800/60 pb-2.5">
              <span className="text-slate-400">Dispatched / Fulfilled:</span>
              <div className="text-right">
                <span className="font-mono text-slate-200 tabular-nums">
                  {metadata.dispatched_at ? new Date(metadata.dispatched_at).toLocaleString() : "Verified"}
                </span>
                {metadata.rider_phone && (
                  <p className="text-[11px] text-slate-400">
                    {metadata.rider_phone === "Digital / Direct Pickup" ? "Digital / Pickup Fulfillment" : `Rider: ${metadata.rider_phone}`}
                  </p>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between border-b border-slate-800/60 pb-2.5">
              <div>
                <span className="text-slate-400">Delivered &amp; Released:</span>
                {isShieldedPayout && (
                  <p className="mt-0.5 inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-300 ml-0 sm:ml-2">
                    <Lock className="h-2.5 w-2.5" />
                    Shielded Pool Settlement (Orchard/Sapling)
                  </p>
                )}
              </div>
              <div className="text-right">
                <span className="font-mono text-emerald-400 font-semibold tabular-nums">
                  {metadata.settled_at ? new Date(metadata.settled_at).toLocaleString() : new Date().toLocaleString()}
                </span>
                {order.release_txid && payoutExplorerHref && (
                  <a
                    href={payoutExplorerHref}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-0.5 inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300 hover:underline"
                  >
                    <span>Payout Tx: {order.release_txid.slice(0, 10)}…{order.release_txid.slice(-8)}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-slate-400 font-medium">Total Net Settled:</span>
              <strong className="font-mono text-base font-bold tabular-nums text-amber-500">
                {formatZec(total)}
              </strong>
            </div>
          </div>
        </div>
      )}

      {/* General Error Message */}
      {error && (
        <p
          role="alert"
          className="mb-5 flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs text-red-300"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {error}
        </p>
      )}

      {/* Mandatory Dispatch Modal (Authorized Seller Only) */}
      {isSeller && dispatchModalOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 backdrop-blur-sm p-4 sm:items-center">
          <div
            role="dialog"
            aria-modal="true"
            className="w-full max-w-md rounded-2xl border border-slate-800 bg-[#0F172A] p-6 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Truck className="h-5 w-5 text-amber-500" />
                <h3 className="text-base font-semibold text-white">Confirm Order Dispatch</h3>
              </div>
              <button
                type="button"
                onClick={() => setDispatchModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">
              Move this escrow to dispatched. For physical delivery, enter your rider&apos;s phone. For digital goods or direct pickup, check Digital / Direct Pickup Fulfillment.
            </p>

            <form onSubmit={handleDispatchSubmit} className="mt-4 space-y-4">
              {/* Digital / Direct Pickup Fulfillment Checkbox */}
              <label className="flex items-start gap-2.5 rounded-xl border border-slate-800 bg-[#030712] p-3 text-xs text-slate-300 cursor-pointer hover:border-slate-700 transition">
                <input
                  type="checkbox"
                  checked={isDigitalPickup}
                  onChange={(e) => {
                    setIsDigitalPickup(e.target.checked);
                    if (e.target.checked && !waybillNotes) {
                      setWaybillNotes("Digital delivery / direct pickup fulfillment");
                    }
                  }}
                  className="mt-0.5 h-4 w-4 rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-amber-500"
                />
                <div>
                  <span className="font-semibold text-white block">Digital / Direct Pickup Fulfillment</span>
                  <span className="text-slate-400 text-[11px]">No rider needed — coordinate pickup or digital fulfillment directly with the buyer.</span>
                </div>
              </label>

              {!isDigitalPickup ? (
                <div>
                  <label className={labelClass}>Dispatch Rider Phone Number *</label>
                  <input
                    value={riderPhone}
                    onChange={(e) => setRiderPhone(e.target.value)}
                    placeholder="e.g. +2348012345678"
                    className={inputClass}
                  />
                </div>
              ) : (
                <div>
                  <label className={labelClass}>Coordination Phone / Channel (Optional)</label>
                  <input
                    value={riderPhone}
                    onChange={(e) => setRiderPhone(e.target.value)}
                    placeholder="e.g. WhatsApp, phone, or leave blank"
                    className={inputClass}
                  />
                </div>
              )}

              <div>
                <label className={labelClass}>
                  {isDigitalPickup ? "Fulfillment Note / Reference *" : "Waybill / Tracking Reference (Optional)"}
                </label>
                <input
                  value={waybillNotes}
                  onChange={(e) => setWaybillNotes(e.target.value)}
                  placeholder={
                    isDigitalPickup
                      ? "e.g. Sent via email / Telegram, or Pickup at Store"
                      : "e.g. GIGM-98234 or Gokada #481"
                  }
                  className={inputClass}
                />
              </div>

              {!activeSellerKey && (
                <div>
                  <label className={labelClass}>Seller Dashboard Secret Key *</label>
                  <input
                    value={dispatchKeyInput}
                    onChange={(e) => setDispatchKeyInput(e.target.value)}
                    placeholder="Enter private seller key"
                    className={`${inputClass} font-mono text-xs`}
                  />
                </div>
              )}

              {dispatchError && (
                <p className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
                  {dispatchError}
                </p>
              )}

              <button
                type="submit"
                disabled={
                  busy ||
                  (!isDigitalPickup && !riderPhone.trim()) ||
                  (isDigitalPickup && !waybillNotes.trim() && !riderPhone.trim())
                }
                className={`${primaryButtonClass} w-full`}
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Truck className="h-4 w-4" />}
                {isDigitalPickup ? "Confirm Digital / Pickup Fulfillment" : "Confirm Order Dispatched"}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Dispute Resolution Drawer */}
      <DisputeDrawer
        open={disputeDrawerOpen}
        order={order}
        isSeller={isSeller}
        sellerKey={activeSellerKey}
        onClose={() => setDisputeDrawerOpen(false)}
        onStatusUpdated={(newStatus) => {
          setOrder((prev) => (prev ? { ...prev, status: newStatus } : prev));
        }}
      />

      {/* Seller Dashboard Modal (Authorized Seller Only) */}
      {isSeller && (
        <SellerDashboard
          open={sellerDashOpen}
          onClose={() => setSellerDashOpen(false)}
          initialLookup={order.vendor_address || order.seller_phone}
        />
      )}
    </PageShell>
  );
}
