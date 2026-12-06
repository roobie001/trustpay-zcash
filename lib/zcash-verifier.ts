import {
  extractTransparentAddress,
  getShieldedRelayerConfig,
  getZcashConfig,
  isShieldedZcashAddress,
  resolveOrderNetwork,
  zatoshisToZec,
  zecToZatoshis,
  type ZcashNetwork,
} from "@/lib/zcash-config";
import {
  fetchSpendableUtxos,
  fetchTransactionDetails,
  resolveTransparentVaultLookup,
} from "@/lib/zcash-rpc";

export type { ZcashNetwork };

export interface MatchedOutputSummary {
  outputIndex: number;
  valueZatoshis: number;
  recipientAddress?: string | null;
  addressIndex?: number | null;
  pool?: string;
}

export interface VerifyTxResult {
  verified: boolean;
  found?: boolean;
  confirmations: number;
  blockHeight?: number;
  chainTipHeight?: number;
  walletScannedHeight?: number;
  network: ZcashNetwork;
  receivedZatoshis?: number;
  expectedZatoshis?: number;
  underpaid?: boolean;
  overpaid?: boolean;
  excessZatoshis?: number;
  wrongRecipient?: boolean;
  reorged?: boolean;
  addressVerified?: boolean;
  recipientAddress?: string | null;
  addressIndex?: number | null;
  outputIndex?: number;
  matchedOutputs?: MatchedOutputSummary[];
  status?: string;
  syncing?: boolean;
  retryAfterMs?: number;
  error?: string;
  source?: string;
}

export interface VerifyTxOptions {
  vaultAddress?: string | null;
  expectedAddress?: string | null;
  expectedAddressIndex?: number | null;
  expectedAmountZec?: number;
  expectedAmountZatoshis?: number;
  toleranceZatoshis?: number;
  minConfirmations?: number;
  orderId?: string;
  memo?: string;
}

export function detectNetworkFromVaultAddress(address: string): ZcashNetwork {
  return resolveOrderNetwork({ escrow_vault_address: address });
}

export function isValidZcashTxid(txid: string): boolean {
  if (typeof txid !== "string") return false;
  return /^[a-f0-9]{64}$/i.test(txid.trim());
}

function getDefaultDepositTolerance(): number {
  const configured = Number(process.env.ZCASH_DEPOSIT_TOLERANCE_ZATOSHIS ?? "0");
  return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 0;
}

export interface RelayerDerivedAddress {
  address: string;
  addressIndex: number | null;
  kind: string;
  scope: string;
}

export interface DeriveAddressAttemptResult {
  address: RelayerDerivedAddress | null;
  status?: number;
  error?: string;
}

export async function deriveOrderAddressDetailed(
  network: ZcashNetwork,
  orderId?: string
): Promise<DeriveAddressAttemptResult> {
  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) {
    return {
      address: null,
      error: "ZCASH_SHIELDED_RELAYER_URL or ZCASH_SHIELDED_RELAYER_TOKEN is not configured.",
    };
  }

  let lastStatus: number | undefined;
  let lastError = "Shielded relayer is busy or offline; could not derive a unique per-order Orchard address.";

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${relayer.url}/api/derive-address`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${relayer.token}`,
        },
        body: JSON.stringify({ network, orderId }),
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      lastStatus = res.status;

      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        success?: boolean;
        error?: string;
        address?: string;
        encodedAddress?: string;
        addressIndex?: number | null;
        kind?: string;
        scope?: string;
      } | null;

      if (res.ok) {
        const resolvedAddress =
          typeof data?.encodedAddress === "string" && data.encodedAddress.trim()
            ? data.encodedAddress.trim()
            : typeof data?.address === "string" && data.address.trim()
              ? data.address.trim()
              : null;
        if (resolvedAddress) {
          return {
            address: {
              address: resolvedAddress,
              addressIndex: typeof data?.addressIndex === "number" ? data.addressIndex : null,
              kind: data?.kind || "orchard_unified",
              scope: data?.scope || "external",
            },
            status: res.status,
          };
        }
        return {
          address: null,
          status: res.status,
          error: "Relayer returned an empty derived Orchard address.",
        };
      }

      if (res.status === 404) {
        return {
          address: null,
          status: 404,
          error:
            "Shielded relayer service is outdated and missing /api/derive-address. Redeploy zcash-shielded-relayer to Railway.",
        };
      }

      if (res.status === 401 || res.status === 403) {
        return {
          address: null,
          status: res.status,
          error: "Relayer bearer authentication failed (check ZCASH_SHIELDED_RELAYER_TOKEN).",
        };
      }

      lastError =
        typeof data?.error === "string" && data.error.trim()
          ? data.error.trim()
          : `Relayer address derivation returned HTTP ${res.status}.`;

      if (attempt === 0 && (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 429)) {
        const retryHeader = Number(res.headers.get("retry-after") || "1.5");
        const delayMs = Math.max(800, Math.min(3000, Number.isFinite(retryHeader) ? retryHeader * 1000 : 1500));
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      break;
    } catch (err) {
      lastError =
        err instanceof Error && /abort|timeout/i.test(err.message)
          ? "Shielded relayer timed out while waking up or syncing; please retry."
          : err instanceof Error
            ? `Unable to reach shielded relayer: ${err.message}`
            : "Unable to reach shielded relayer.";
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
    }
  }

  return {
    address: null,
    status: lastStatus,
    error: lastError,
  };
}

export async function deriveOrderAddressViaRelayer(
  network: ZcashNetwork,
  orderId?: string
): Promise<RelayerDerivedAddress | null> {
  const res = await deriveOrderAddressDetailed(network, orderId);
  return res.address;
}

export interface RelayerPaymentEvent {
  eventSeq: number;
  eventType: string;
  network: ZcashNetwork;
  txid: string;
  outputIndex: number;
  pool: string;
  recipientAddress: string | null;
  addressIndex: number | null;
  scope: string | null;
  amountZatoshis: number;
  blockHeight: number | null;
  confirmations: number;
  status: string;
  detectedAt: string;
}

export async function fetchRelayerPaymentEvents(
  network: ZcashNetwork,
  sinceSeq = 0,
  limit = 200
): Promise<{
  available: boolean;
  synced?: boolean;
  isSyncing?: boolean;
  chainTipHeight?: number | null;
  walletScannedHeight?: number | null;
  checkpointEpoch?: string | null;
  lastEventSeq: number;
  events: RelayerPaymentEvent[];
}> {
  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) {
    return { available: false, lastEventSeq: sinceSeq, events: [] };
  }

  try {
    const res = await fetch(
      `${relayer.url}/api/payments/events?network=${encodeURIComponent(network)}&sinceSeq=${Math.max(0, Math.floor(sinceSeq))}&limit=${limit}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${relayer.token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      }
    );
    if (!res.ok) {
      return { available: true, lastEventSeq: sinceSeq, events: [] };
    }
    const data = (await res.json().catch(() => ({}))) as {
      synced?: boolean;
      isSyncing?: boolean;
      chainTipHeight?: number | null;
      walletScannedHeight?: number | null;
      checkpointEpoch?: string | null;
      lastEventSeq?: number;
      events?: RelayerPaymentEvent[];
    };
    return {
      available: true,
      synced: data.synced,
      isSyncing: data.isSyncing,
      chainTipHeight: data.chainTipHeight ?? null,
      walletScannedHeight: data.walletScannedHeight ?? null,
      checkpointEpoch: typeof data.checkpointEpoch === "string" ? data.checkpointEpoch : null,
      lastEventSeq: Number(data.lastEventSeq ?? sinceSeq),
      events: Array.isArray(data.events) ? data.events : [],
    };
  } catch {
    return { available: false, lastEventSeq: sinceSeq, events: [] };
  }
}

export async function verifyDepositViaShieldedRelayer(params: {
  network: ZcashNetwork;
  expectedAmountZec?: number;
  expectedAmountZatoshis?: number;
  expectedAddress?: string | null;
  expectedAddressIndex?: number | null;
  toleranceZatoshis: number;
  minConfirmations?: number;
  txid?: string;
  memo?: string;
}): Promise<{
  available: boolean;
  verified: boolean;
  found?: boolean;
  txid?: string;
  receivedZatoshis?: number;
  expectedZatoshis?: number;
  underpaid?: boolean;
  overpaid?: boolean;
  excessZatoshis?: number;
  wrongRecipient?: boolean;
  reorged?: boolean;
  addressVerified?: boolean;
  recipientAddress?: string | null;
  addressIndex?: number | null;
  outputIndex?: number;
  matchedOutputs?: MatchedOutputSummary[];
  blockHeight?: number;
  chainTipHeight?: number;
  walletScannedHeight?: number;
  status?: string;
  confirmations: number;
  syncing?: boolean;
  retryAfterMs?: number;
  error?: string;
}> {
  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) {
    return { available: false, verified: false, confirmations: 0 };
  }

  const expectedZats =
    typeof params.expectedAmountZatoshis === "number" && Number.isSafeInteger(params.expectedAmountZatoshis)
      ? params.expectedAmountZatoshis
      : typeof params.expectedAmountZec === "number"
        ? zecToZatoshis(params.expectedAmountZec)
        : 0;

  try {
    const res = await fetch(`${relayer.url}/api/verify-deposit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relayer.token}`,
      },
      body: JSON.stringify({
        network: params.network,
        expectedAmountZatoshis: expectedZats,
        expectedAddress: params.expectedAddress ?? undefined,
        expectedAddressIndex:
          typeof params.expectedAddressIndex === "number" ? params.expectedAddressIndex : undefined,
        toleranceZatoshis: params.toleranceZatoshis,
        minConfirmations:
          typeof params.minConfirmations === "number" ? params.minConfirmations : undefined,
        txid: params.txid,
        memo: params.memo,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(25000),
    });

    const data = (await res.json().catch(() => ({}))) as {
      verified?: boolean;
      found?: boolean;
      syncing?: boolean;
      retryAfterMs?: number;
      txid?: string;
      receivedZatoshis?: number;
      expectedZatoshis?: number;
      underpaid?: boolean;
      overpaid?: boolean;
      excessZatoshis?: number;
      wrongRecipient?: boolean;
      reorged?: boolean;
      addressVerified?: boolean;
      recipientAddress?: string | null;
      addressIndex?: number | null;
      outputIndex?: number | null;
      matchedOutputs?: MatchedOutputSummary[];
      blockHeight?: number | null;
      chainTipHeight?: number | null;
      walletScannedHeight?: number | null;
      status?: string;
      confirmations?: number;
      error?: string;
    };

    const parsedMatchedOutputs = Array.isArray(data.matchedOutputs)
      ? data.matchedOutputs.filter(
          (o): o is MatchedOutputSummary =>
            Boolean(o) &&
            typeof o.outputIndex === "number" &&
            Number.isInteger(o.outputIndex) &&
            o.outputIndex >= 0 &&
            typeof o.valueZatoshis === "number" &&
            Number.isSafeInteger(o.valueZatoshis) &&
            o.valueZatoshis > 0
        )
      : undefined;
    const parsedOutputIndex =
      typeof data.outputIndex === "number" && Number.isInteger(data.outputIndex) && data.outputIndex >= 0
        ? data.outputIndex
        : parsedMatchedOutputs?.[0]?.outputIndex;

    if (res.ok && data.verified && data.txid) {
      return {
        available: true,
        verified: true,
        found: true,
        txid: data.txid.toLowerCase(),
        receivedZatoshis: data.receivedZatoshis,
        expectedZatoshis: data.expectedZatoshis ?? expectedZats,
        overpaid: Boolean(data.overpaid),
        excessZatoshis: data.excessZatoshis ?? 0,
        addressVerified: Boolean(data.addressVerified),
        recipientAddress: data.recipientAddress ?? null,
        addressIndex: typeof data.addressIndex === "number" ? data.addressIndex : null,
        outputIndex: parsedOutputIndex,
        matchedOutputs: parsedMatchedOutputs,
        blockHeight: typeof data.blockHeight === "number" ? data.blockHeight : undefined,
        chainTipHeight: typeof data.chainTipHeight === "number" ? data.chainTipHeight : undefined,
        walletScannedHeight:
          typeof data.walletScannedHeight === "number" ? data.walletScannedHeight : undefined,
        status: data.status || "CONFIRMED",
        confirmations: data.confirmations ?? 1,
        syncing: Boolean(data.syncing),
      };
    }

    if (data.syncing && !data.found) {
      return {
        available: true,
        verified: false,
        found: false,
        syncing: true,
        retryAfterMs: data.retryAfterMs ?? 5000,
        confirmations: data.confirmations ?? 0,
        error: "Shielded relayer is syncing latest Zcash blocks, retrying automatically...",
      };
    }

    return {
      available: true,
      verified: false,
      found: Boolean(data.found),
      txid: typeof data.txid === "string" ? data.txid.toLowerCase() : undefined,
      receivedZatoshis: data.receivedZatoshis,
      expectedZatoshis: data.expectedZatoshis ?? expectedZats,
      underpaid: Boolean(data.underpaid),
      overpaid: Boolean(data.overpaid),
      excessZatoshis: data.excessZatoshis ?? 0,
      wrongRecipient: Boolean(data.wrongRecipient),
      reorged: Boolean(data.reorged),
      addressVerified: Boolean(data.addressVerified),
      recipientAddress: data.recipientAddress ?? null,
      addressIndex: typeof data.addressIndex === "number" ? data.addressIndex : null,
      outputIndex: parsedOutputIndex,
      matchedOutputs: parsedMatchedOutputs,
      blockHeight: typeof data.blockHeight === "number" ? data.blockHeight : undefined,
      chainTipHeight: typeof data.chainTipHeight === "number" ? data.chainTipHeight : undefined,
      walletScannedHeight:
        typeof data.walletScannedHeight === "number" ? data.walletScannedHeight : undefined,
      status: data.status,
      confirmations: data.confirmations ?? 0,
      syncing: Boolean(data.syncing),
      retryAfterMs: data.retryAfterMs,
      error: data.error,
    };
  } catch (err) {
    const isAbortOrNetwork =
      err instanceof Error &&
      (err.name === "AbortError" || err.name === "TimeoutError" || /timeout|fetch|econn/i.test(err.message));

    if (isAbortOrNetwork) {
      return {
        available: true,
        verified: false,
        syncing: true,
        retryAfterMs: 5000,
        confirmations: 0,
        error: "Shielded relayer is syncing latest Zcash blocks, retrying automatically...",
      };
    }

    return {
      available: true,
      verified: false,
      confirmations: 0,
      error: err instanceof Error ? err.message : "Shielded relayer unreachable.",
    };
  }
}

/**
 * Checks on-chain status of a Zcash transaction hash across the Shielded Relayer
 * (for Orchard/Sapling Unified deposits) and real RPC / explorer endpoints, verifying
 * that the transaction delivers the expected ZEC amount (in zatoshis) to the Escrow Vault.
 */
export async function verifyOnChainTx(
  rawTxid: string,
  expectedNetwork: ZcashNetwork,
  options: VerifyTxOptions = {}
): Promise<VerifyTxResult> {
  const txid = rawTxid.trim().toLowerCase();
  if (!isValidZcashTxid(txid)) {
    return {
      verified: false,
      confirmations: 0,
      network: expectedNetwork,
      error: "Transaction hash must be a valid 64-character hexadecimal string.",
    };
  }

  const expectedZatoshis =
    typeof options.expectedAmountZatoshis === "number" &&
    Number.isSafeInteger(options.expectedAmountZatoshis)
      ? options.expectedAmountZatoshis
      : typeof options.expectedAmountZec === "number" && Number.isFinite(options.expectedAmountZec)
        ? zecToZatoshis(options.expectedAmountZec)
        : undefined;
  const tolerance = options.toleranceZatoshis ?? getDefaultDepositTolerance();

  // 1. Check Zingo Shielded Relayer first when configured (handles Orchard/Sapling notes!)
  if (expectedZatoshis !== undefined || typeof options.expectedAmountZec === "number") {
    const relayerResult = await verifyDepositViaShieldedRelayer({
      network: expectedNetwork,
      expectedAmountZec: options.expectedAmountZec,
      expectedAmountZatoshis: expectedZatoshis,
      expectedAddress: options.expectedAddress,
      expectedAddressIndex: options.expectedAddressIndex,
      toleranceZatoshis: tolerance,
      minConfirmations: options.minConfirmations,
      txid,
      memo: options.memo ?? (options.orderId ? `trustpay:${options.orderId}` : undefined),
    });

    if (relayerResult.available) {
      if (relayerResult.verified) {
        return {
          verified: true,
          found: true,
          confirmations: relayerResult.confirmations,
          blockHeight: relayerResult.blockHeight,
          chainTipHeight: relayerResult.chainTipHeight,
          walletScannedHeight: relayerResult.walletScannedHeight,
          network: expectedNetwork,
          receivedZatoshis: relayerResult.receivedZatoshis,
          expectedZatoshis: relayerResult.expectedZatoshis ?? expectedZatoshis,
          overpaid: relayerResult.overpaid,
          excessZatoshis: relayerResult.excessZatoshis,
          addressVerified: relayerResult.addressVerified,
          recipientAddress: relayerResult.recipientAddress,
          addressIndex: relayerResult.addressIndex,
          outputIndex: relayerResult.outputIndex,
          matchedOutputs: relayerResult.matchedOutputs,
          status: relayerResult.status,
          source: "shielded-relayer",
        };
      }
      // If found (e.g. pending/confirming/underpaid/reorged/wrongRecipient), surface exact state without falling back to weak explorer checks
      if (relayerResult.found) {
        return {
          verified: false,
          found: true,
          confirmations: relayerResult.confirmations,
          blockHeight: relayerResult.blockHeight,
          chainTipHeight: relayerResult.chainTipHeight,
          walletScannedHeight: relayerResult.walletScannedHeight,
          network: expectedNetwork,
          receivedZatoshis: relayerResult.receivedZatoshis,
          expectedZatoshis: relayerResult.expectedZatoshis ?? expectedZatoshis,
          underpaid: relayerResult.underpaid,
          overpaid: relayerResult.overpaid,
          excessZatoshis: relayerResult.excessZatoshis,
          wrongRecipient: relayerResult.wrongRecipient,
          reorged: relayerResult.reorged,
          addressVerified: relayerResult.addressVerified,
          recipientAddress: relayerResult.recipientAddress,
          addressIndex: relayerResult.addressIndex,
          outputIndex: relayerResult.outputIndex,
          matchedOutputs: relayerResult.matchedOutputs,
          status: relayerResult.status,
          syncing: relayerResult.syncing,
          retryAfterMs: relayerResult.retryAfterMs,
          error: relayerResult.error,
          source: "shielded-relayer",
        };
      }
      // If relayer is still syncing startup blocks, surface graceful syncing status
      if (relayerResult.syncing) {
        return {
          verified: false,
          found: false,
          confirmations: relayerResult.confirmations,
          network: expectedNetwork,
          syncing: true,
          retryAfterMs: relayerResult.retryAfterMs ?? 5000,
          expectedZatoshis,
          error: "Shielded relayer is syncing latest Zcash blocks, retrying automatically...",
          source: "shielded-relayer",
        };
      }
      // If vault is shielded-only, relayer is authoritative (transparent RPC cannot decrypt notes)
      const vaultAddr = options.expectedAddress?.trim() || options.vaultAddress?.trim() || getZcashConfig(expectedNetwork).vaultAddress || "";
      const hasTransparentVault = Boolean(resolveTransparentVaultLookup(vaultAddr, expectedNetwork));
      if (isShieldedZcashAddress(vaultAddr) && !hasTransparentVault && relayerResult.error) {
        return {
          verified: false,
          found: false,
          confirmations: relayerResult.confirmations,
          network: expectedNetwork,
          receivedZatoshis: relayerResult.receivedZatoshis,
          expectedZatoshis,
          error: relayerResult.error,
          source: "shielded-relayer",
        };
      }
    }
  }

  // 2. Check custom shielded/transparent indexer if configured in env
  const indexerUrl = process.env.ZCASH_INDEXER_URL?.trim();
  if (indexerUrl) {
    try {
      const res = await fetch(
        `${indexerUrl.replace(/\/$/, "")}/api/tx/${txid}?network=${expectedNetwork}`,
        {
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(4000),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as {
          verified?: boolean;
          confirmations?: number;
          blockHeight?: number;
          amountZatoshis?: number;
          outputIndex?: number;
        };
        const hasValidAmount =
          typeof data.amountZatoshis === "number" &&
          Number.isSafeInteger(data.amountZatoshis) &&
          data.amountZatoshis > 0;
        if (data.verified && hasValidAmount) {
          const verifiedAmount = data.amountZatoshis as number;
          if (expectedZatoshis !== undefined && verifiedAmount < expectedZatoshis - tolerance) {
            return {
              verified: false,
              found: true,
              confirmations: data.confirmations ?? 0,
              blockHeight: data.blockHeight,
              network: expectedNetwork,
              receivedZatoshis: verifiedAmount,
              expectedZatoshis,
              outputIndex: typeof data.outputIndex === "number" ? data.outputIndex : undefined,
              underpaid: true,
              error: `Deposit amount too low: received ${zatoshisToZec(verifiedAmount)} ZEC, expected ${zatoshisToZec(expectedZatoshis)} ZEC.`,
              source: "indexer",
            };
          }
          return {
            verified: true,
            found: true,
            confirmations: data.confirmations ?? 1,
            blockHeight: data.blockHeight,
            network: expectedNetwork,
            receivedZatoshis: verifiedAmount,
            expectedZatoshis,
            outputIndex: typeof data.outputIndex === "number" ? data.outputIndex : undefined,
            source: "indexer",
          };
        }
      }
    } catch {
      // Continue to RPC and public explorers
    }
  }

  // 3. If expecting testnet, ensure this txid is not accidentally a mainnet tx
  if (expectedNetwork === "testnet") {
    const mainnetTx = await fetchTransactionDetails(txid, "mainnet").catch(() => null);
    if (mainnetTx) {
      return {
        verified: false,
        confirmations: 0,
        network: "mainnet",
        error:
          "This transaction hash was found on Zcash Mainnet, but this order requires a TAZ Testnet deposit.",
      };
    }
  }

  // 4. Query real RPC / explorer details on expectedNetwork
  const tx = await fetchTransactionDetails(txid, expectedNetwork);
  if (!tx) {
    return {
      verified: false,
      confirmations: 0,
      network: expectedNetwork,
      error: `Transaction ${txid.slice(0, 10)}… was not found on Zcash ${expectedNetwork}. Wait a few seconds after broadcasting and retry.`,
    };
  }

  // 5. Verify transparent outputs when vault has a transparent receiver
  const targetVault = resolveTransparentVaultLookup(options.vaultAddress, expectedNetwork);
  const rawVault = options.vaultAddress?.trim() || getZcashConfig(expectedNetwork).vaultAddress;

  if (targetVault && expectedZatoshis !== undefined) {
    const matchTargets = new Set<string>([targetVault]);
    if (rawVault) matchTargets.add(rawVault);

    let receivedZatoshis = 0;
    const matchedTransparentOutputs: MatchedOutputSummary[] = [];
    for (const out of tx.outputs) {
      const hitsVault = out.addresses.some((addr) => {
        if (matchTargets.has(addr)) return true;
        try {
          const extracted = extractTransparentAddress(addr, expectedNetwork).transparentAddress;
          return Boolean(extracted && matchTargets.has(extracted));
        } catch {
          return false;
        }
      });
      if (hitsVault && out.valueZatoshis > 0) {
        receivedZatoshis += out.valueZatoshis;
        matchedTransparentOutputs.push({
          outputIndex: out.n,
          valueZatoshis: out.valueZatoshis,
          recipientAddress: targetVault,
          pool: "transparent",
        });
      }
    }

    if (receivedZatoshis === 0) {
      return {
        verified: false,
        confirmations: tx.confirmations,
        blockHeight: tx.blockHeight,
        network: expectedNetwork,
        receivedZatoshis: 0,
        expectedZatoshis,
        error: `Transaction ${txid.slice(0, 10)}… does not send transparent funds to ${targetVault}. If you paid a shielded receiver, ensure ZCASH_SHIELDED_RELAYER_URL is configured.`,
        source: tx.source,
      };
    }

    if (receivedZatoshis < expectedZatoshis - tolerance) {
      return {
        verified: false,
        found: true,
        confirmations: tx.confirmations,
        blockHeight: tx.blockHeight,
        network: expectedNetwork,
        receivedZatoshis,
        expectedZatoshis,
        outputIndex: matchedTransparentOutputs[0]?.outputIndex,
        matchedOutputs: matchedTransparentOutputs,
        underpaid: true,
        error: `Underpaid deposit: received ${zatoshisToZec(receivedZatoshis)} ZEC at vault, expected ${zatoshisToZec(expectedZatoshis)} ZEC.`,
        source: tx.source,
      };
    }

    return {
      verified: true,
      found: true,
      confirmations: tx.confirmations,
      blockHeight: tx.blockHeight,
      network: expectedNetwork,
      receivedZatoshis,
      expectedZatoshis,
      outputIndex: matchedTransparentOutputs[0]?.outputIndex,
      matchedOutputs: matchedTransparentOutputs,
      source: tx.source,
    };
  }

  // Never accept an unverified transaction solely because it exists on a public explorer.
  // Either a transparent vault receiver output or the authenticated Shielded Relayer must prove receipt.
  return {
    verified: false,
    found: true,
    confirmations: tx.confirmations,
    blockHeight: tx.blockHeight,
    network: expectedNetwork,
    expectedZatoshis,
    error: `Transaction ${txid.slice(0, 10)}… was seen on ${expectedNetwork}, but shielded escrow receipt could not be verified by the relayer.`,
    source: tx.source,
  };
}

/**
 * Polls the Shielded Relayer (zingo-cli) for incoming shielded deposits matching
 * the per-order diversified Orchard address, order memo (`trustpay:<orderId>`), or exact amount.
 */
export async function scanShieldedRelayerForOrder(
  orderId: string,
  expectedAmountZec: number,
  network: ZcashNetwork,
  claimedTxids: Set<string>,
  options: {
    expectedAddress?: string | null;
    expectedAddressIndex?: number | null;
    expectedAmountZatoshis?: number;
    minConfirmations?: number;
  } = {}
): Promise<{
  found: boolean;
  verified?: boolean;
  syncing?: boolean;
  retryAfterMs?: number;
  txid?: string;
  confirmations?: number;
  receivedZatoshis?: number;
  outputIndex?: number;
  matchedOutputs?: MatchedOutputSummary[];
  blockHeight?: number;
  underpaid?: boolean;
  overpaid?: boolean;
  excessZatoshis?: number;
  reorged?: boolean;
  addressVerified?: boolean;
  status?: string;
  error?: string;
}> {
  const tolerance = getDefaultDepositTolerance();

  // 1. Primary authoritative match: per-order diversified Orchard address / address index
  if (options.expectedAddress || typeof options.expectedAddressIndex === "number") {
    const addrMatch = await verifyDepositViaShieldedRelayer({
      network,
      expectedAmountZec,
      expectedAmountZatoshis: options.expectedAmountZatoshis,
      expectedAddress: options.expectedAddress,
      expectedAddressIndex: options.expectedAddressIndex,
      toleranceZatoshis: tolerance,
      minConfirmations: options.minConfirmations,
      memo: `trustpay:${orderId}`,
    });

    if (addrMatch.found && addrMatch.txid && !claimedTxids.has(addrMatch.txid.toLowerCase())) {
      return {
        found: true,
        verified: addrMatch.verified,
        txid: addrMatch.txid.toLowerCase(),
        confirmations: addrMatch.confirmations,
        receivedZatoshis: addrMatch.receivedZatoshis,
        outputIndex: addrMatch.outputIndex,
        matchedOutputs: addrMatch.matchedOutputs,
        blockHeight: addrMatch.blockHeight,
        underpaid: addrMatch.underpaid,
        overpaid: addrMatch.overpaid,
        excessZatoshis: addrMatch.excessZatoshis,
        reorged: addrMatch.reorged,
        addressVerified: addrMatch.addressVerified,
        status: addrMatch.status,
        error: addrMatch.error,
      };
    }
    if (addrMatch.syncing) {
      return {
        found: false,
        syncing: true,
        retryAfterMs: addrMatch.retryAfterMs ?? 5000,
      };
    }
    // When an order has a dedicated diversified receiving address, NEVER blindly match an unrelated amount on the shared vault!
    if (addrMatch.available) {
      return { found: false };
    }
  }

  // 2. Legacy shared-address fallback: memo-matched scan (`trustpay:<orderId>`)
  const memoMatch = await verifyDepositViaShieldedRelayer({
    network,
    expectedAmountZec,
    expectedAmountZatoshis: options.expectedAmountZatoshis,
    toleranceZatoshis: tolerance,
    minConfirmations: options.minConfirmations,
    memo: `trustpay:${orderId}`,
  });

  if (memoMatch.found && memoMatch.txid && !claimedTxids.has(memoMatch.txid.toLowerCase())) {
    return {
      found: true,
      verified: memoMatch.verified,
      txid: memoMatch.txid.toLowerCase(),
      confirmations: memoMatch.confirmations,
      receivedZatoshis: memoMatch.receivedZatoshis,
      outputIndex: memoMatch.outputIndex,
      matchedOutputs: memoMatch.matchedOutputs,
      blockHeight: memoMatch.blockHeight,
      underpaid: memoMatch.underpaid,
      overpaid: memoMatch.overpaid,
      reorged: memoMatch.reorged,
      status: memoMatch.status,
      error: memoMatch.error,
    };
  }

  if (memoMatch.available && memoMatch.syncing) {
    return {
      found: false,
      syncing: true,
      retryAfterMs: memoMatch.retryAfterMs ?? 5000,
    };
  }

  return { found: false };
}

/**
 * Checks for incoming unspent UTXOs arriving at a transparent Escrow Vault address.
 */
export async function findDepositUtxoForOrder(
  vaultAddress: string | null | undefined,
  expectedAmountZec: number,
  network: ZcashNetwork,
  claimedTxids: Set<string>
): Promise<{ found: boolean; txid?: string; outputIndex?: number; confirmations?: number; receivedZatoshis?: number }> {
  const targetVault = resolveTransparentVaultLookup(vaultAddress, network);
  if (!targetVault) {
    return { found: false };
  }

  const expectedZatoshis = zecToZatoshis(expectedAmountZec);
  const tolerance = getDefaultDepositTolerance();

  try {
    const utxos = await fetchSpendableUtxos(targetVault, network);
    const candidates = utxos
      .filter((u) => !claimedTxids.has(u.txid.toLowerCase()))
      .filter(
        (u) =>
          u.satoshis >= expectedZatoshis - tolerance &&
          u.satoshis <= expectedZatoshis + Math.max(tolerance, 50_000)
      )
      .sort((a, b) => {
        const diffA = Math.abs(a.satoshis - expectedZatoshis);
        const diffB = Math.abs(b.satoshis - expectedZatoshis);
        if (diffA !== diffB) return diffA - diffB;
        return b.confirmations - a.confirmations;
      });

    const match = candidates[0];
    if (match) {
      return {
        found: true,
        txid: match.txid.toLowerCase(),
        outputIndex: match.vout,
        confirmations: match.confirmations,
        receivedZatoshis: match.satoshis,
      };
    }
  } catch {
    // RPC / explorer might be temporarily unavailable during polling
  }

  return { found: false };
}

/**
 * Checks for incoming shielded notes matching the orderId using UFVK or indexer.
 */
export async function scanViewingKeyForOrder(
  orderId: string,
  expectedAmountZec: number,
  network: ZcashNetwork
): Promise<{ found: boolean; txid?: string; confirmations?: number }> {
  const indexerUrl = process.env.ZCASH_INDEXER_URL?.trim();
  const ufvk = network === "testnet" ? process.env.ZCASH_TESTNET_UFVK : process.env.ZCASH_MAINNET_UFVK;

  if (indexerUrl) {
    try {
      const res = await fetch(
        `${indexerUrl.replace(/\/$/, "")}/api/scan?orderId=${encodeURIComponent(orderId)}&network=${network}&amount=${expectedAmountZec}${ufvk ? `&ufvk=${encodeURIComponent(ufvk)}` : ""}`,
        {
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(3500),
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { found?: boolean; txid?: string; confirmations?: number };
        if (data.found && data.txid) {
          return {
            found: true,
            txid: data.txid.toLowerCase(),
            confirmations: data.confirmations ?? 1,
          };
        }
      }
    } catch {
      // Ignored
    }
  }

  return { found: false };
}
