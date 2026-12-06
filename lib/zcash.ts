export const ZEC_DECIMALS = 8;
export const ZCASH_MEMO_BYTES = 512;

export type ZcashAddress = string;

export interface ShieldedPaymentRequest {
  recipient: ZcashAddress;
  amount: number;
  memo: string;
}

export interface ZcashWallet {
  connect(): Promise<{ address: ZcashAddress }>;
  disconnect?(): Promise<void>;
  getAddress?(): Promise<ZcashAddress>;
  sendShieldedPayment(
    request: ShieldedPaymentRequest,
  ): Promise<{ txid: string }>;
}

export interface ZcashPaymentUriInput {
  address: ZcashAddress;
  amountZec: number;
  orderId: string;
  label?: string;
  message?: string;
}

export interface EphemeralZcashWallet {
  address: ZcashAddress;
  network: "testnet";
  balanceZec: number | null;
  createdAt: string;
}

declare global {
  interface Window {
    zcash?: ZcashWallet;
  }
}

export function isZcashAddress(value: string): boolean {
  if (typeof value !== "string") return false;
  const address = value.trim();
  return /^(?:u1|utest1|zs1|ztestsapling1|t1|t3|tm|t2)[a-z0-9]{20,}$/i.test(address);
}

export function isTestnetZcashAddress(value: string): boolean {
  if (typeof value !== "string") return false;
  const address = value.trim();
  return /^(?:utest1|ztestsapling1|tm|t2)[a-z0-9]{20,}$/i.test(address);
}

export function isMainnetZcashAddress(value: string): boolean {
  if (typeof value !== "string") return false;
  const address = value.trim();
  return /^(?:u1|zs1|t1|t3)[a-z0-9]{20,}$/i.test(address);
}

export function isValidZecInput(value: string): boolean {
  return /^\d+(\.\d{1,8})?$/.test(value.trim());
}

export function formatZec(value: number): string {
  return `${value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: ZEC_DECIMALS,
  })} ZEC`;
}

export function shortZcashAddress(address: string): string {
  return `${address.slice(0, 8)}…${address.slice(-6)}`;
}

export function hasInjectedZcashWallet(): boolean {
  return typeof window !== "undefined" && Boolean(window.zcash);
}

export function explorerTxUrl(txid: string, isTestnet?: boolean): string {
  const cleanTxid = encodeURIComponent(txid.trim());
  if (isTestnet) {
    const testnetBase =
      process.env.NEXT_PUBLIC_ZCASH_TESTNET_EXPLORER_URL?.trim() ||
      "https://testnet.zcashexplorer.app/transactions";
    return `${testnetBase.replace(/\/$/, "")}/${cleanTxid}`;
  }
  const configuredMainnet = process.env.NEXT_PUBLIC_ZCASH_MAINNET_EXPLORER_URL?.trim();
  const legacyExplorer = process.env.NEXT_PUBLIC_ZCASH_EXPLORER_URL?.trim();
  const mainnetBase =
    configuredMainnet ||
    (legacyExplorer && !/test/i.test(legacyExplorer) ? legacyExplorer : null) ||
    "https://mainnet.zcashexplorer.app/transactions";
  return `${mainnetBase.replace(/\/$/, "")}/${cleanTxid}`;
}

export function getZcashExplorerTxUrl(txid: string, isTestnet = false): string {
  return explorerTxUrl(txid, isTestnet);
}

export function createOrderMemo(
  orderId: string,
  payload: Record<string, string>,
): string {
  const memo = `trustpay:${orderId}:${JSON.stringify(payload)}`;
  const bytes = new TextEncoder().encode(memo);
  if (bytes.length > ZCASH_MEMO_BYTES) {
    throw new Error(
      "Order metadata exceeds Zcash's 512-byte encrypted memo limit.",
    );
  }
  return memo;
}

export function encodeMemoBase64Url(value: string): string {
  if (!value) return "";
  try {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  } catch (err) {
    console.warn("[encodeMemoBase64Url] fallback encoding warning:", err);
    return "";
  }
}

/** Builds a ZIP-321-compatible payment URI with strict RFC 3986 percent-encoding (%20, never '+') and base64url memo. */
export function buildZcashPaymentUri({
  address,
  amountZec,
  orderId,
  label,
  message,
}: ZcashPaymentUriInput): string {
  if (!isZcashAddress(address))
    throw new Error("A valid Zcash Unified Address is required.");
  if (!Number.isFinite(amountZec) || amountZec <= 0)
    throw new Error("Payment amount must be positive.");
  if (Number(amountZec.toFixed(ZEC_DECIMALS)) !== amountZec)
    throw new Error("Payment amount cannot have more than 8 decimal places.");
  const memoPayload = orderMemoPayload(orderId, message);
  const memoBytes = new TextEncoder().encode(memoPayload);
  if (memoBytes.length > ZCASH_MEMO_BYTES) {
    throw new Error(
      "Order memo exceeds Zcash's 512-byte encrypted memo limit.",
    );
  }
  const encodedAmount = amountZec.toFixed(ZEC_DECIMALS);
  const encodedMemo = encodeMemoBase64Url(memoPayload);
  const queryParts = [`amount=${encodeURIComponent(encodedAmount)}`];
  if (encodedMemo) {
    queryParts.push(`memo=${encodeURIComponent(encodedMemo)}`);
  }
  if (label?.trim()) {
    queryParts.push(`label=${encodeURIComponent(label.trim())}`);
  }
  return `zcash:${address.trim()}?${queryParts.join("&")}`;
}

export function orderMemoPayload(orderId: string, message?: string): string {
  return `trustpay:${orderId}${message ? `:${message}` : ""}`;
}

export function loadEphemeralZcashWallet(): EphemeralZcashWallet | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem("trustpay:ephemeral-zcash-wallet");
  if (!raw) return null;
  try {
    const wallet = JSON.parse(raw) as EphemeralZcashWallet;
    return wallet.network === "testnet" && isTestnetZcashAddress(wallet.address)
      ? { ...wallet, balanceZec: null }
      : null;
  } catch {
    return null;
  }
}

export function createEphemeralZcashWallet(): EphemeralZcashWallet {
  const wallet: EphemeralZcashWallet = {
    address: `ztestsapling1${crypto.randomUUID().replace(/-/g, "")}`,
    network: "testnet",
    balanceZec: null,
    createdAt: new Date().toISOString(),
  };
  window.localStorage.setItem(
    "trustpay:ephemeral-zcash-wallet",
    JSON.stringify(wallet),
  );
  return wallet;
}
