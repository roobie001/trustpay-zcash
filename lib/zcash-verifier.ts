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

export interface VerifyTxResult {
  verified: boolean;
  confirmations: number;
  blockHeight?: number;
  network: ZcashNetwork;
  receivedZatoshis?: number;
  expectedZatoshis?: number;
  syncing?: boolean;
  retryAfterMs?: number;
  error?: string;
  source?: string;
}

export interface VerifyTxOptions {
  vaultAddress?: string | null;
  expectedAmountZec?: number;
  toleranceZatoshis?: number;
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
  const configured = Number(process.env.ZCASH_DEPOSIT_TOLERANCE_ZATOSHIS ?? "1000");
  return Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 1000;
}

async function verifyDepositViaShieldedRelayer(params: {
  network: ZcashNetwork;
  expectedAmountZec: number;
  toleranceZatoshis: number;
  txid?: string;
  memo?: string;
}): Promise<{
  available: boolean;
  verified: boolean;
  txid?: string;
  receivedZatoshis?: number;
  confirmations: number;
  syncing?: boolean;
  retryAfterMs?: number;
  error?: string;
}> {
  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) {
    return { available: false, verified: false, confirmations: 0 };
  }

  try {
    const res = await fetch(`${relayer.url}/api/verify-deposit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relayer.token}`,
      },
      body: JSON.stringify({
        network: params.network,
        expectedAmountZatoshis: zecToZatoshis(params.expectedAmountZec),
        toleranceZatoshis: params.toleranceZatoshis,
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
      confirmations?: number;
      error?: string;
    };

    if (res.ok && data.verified && data.txid) {
      return {
        available: true,
        verified: true,
        txid: data.txid.toLowerCase(),
        receivedZatoshis: data.receivedZatoshis,
        confirmations: data.confirmations ?? 1,
        syncing: Boolean(data.syncing),
      };
    }

    if (data.syncing) {
      return {
        available: true,
        verified: false,
        syncing: true,
        retryAfterMs: data.retryAfterMs ?? 5000,
        confirmations: data.confirmations ?? 0,
        error: "Shielded relayer is syncing latest Zcash blocks, retrying automatically...",
      };
    }

    return {
      available: true,
      verified: false,
      txid: data.txid,
      receivedZatoshis: data.receivedZatoshis,
      confirmations: data.confirmations ?? 0,
      syncing: false,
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
    typeof options.expectedAmountZec === "number" && Number.isFinite(options.expectedAmountZec)
      ? zecToZatoshis(options.expectedAmountZec)
      : undefined;
  const tolerance = options.toleranceZatoshis ?? getDefaultDepositTolerance();

  // 1. Check Zingo Shielded Relayer first when configured (handles Orchard/Sapling notes!)
  if (typeof options.expectedAmountZec === "number") {
    const relayerResult = await verifyDepositViaShieldedRelayer({
      network: expectedNetwork,
      expectedAmountZec: options.expectedAmountZec,
      toleranceZatoshis: tolerance,
      txid,
      memo: options.memo ?? (options.orderId ? `trustpay:${options.orderId}` : undefined),
    });

    if (relayerResult.available) {
      if (relayerResult.verified) {
        return {
          verified: true,
          confirmations: relayerResult.confirmations,
          network: expectedNetwork,
          receivedZatoshis: relayerResult.receivedZatoshis,
          expectedZatoshis,
          source: "shielded-relayer",
        };
      }
      // If relayer is still syncing startup blocks, surface graceful syncing status
      if (relayerResult.syncing) {
        return {
          verified: false,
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
      const vaultAddr = options.vaultAddress?.trim() || getZcashConfig(expectedNetwork).vaultAddress || "";
      const hasTransparentVault = Boolean(resolveTransparentVaultLookup(vaultAddr, expectedNetwork));
      if (isShieldedZcashAddress(vaultAddr) && !hasTransparentVault && relayerResult.error) {
        return {
          verified: false,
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
        };
        if (data.verified) {
          if (
            expectedZatoshis !== undefined &&
            typeof data.amountZatoshis === "number" &&
            data.amountZatoshis < expectedZatoshis - tolerance
          ) {
            return {
              verified: false,
              confirmations: data.confirmations ?? 0,
              blockHeight: data.blockHeight,
              network: expectedNetwork,
              receivedZatoshis: data.amountZatoshis,
              expectedZatoshis,
              error: `Deposit amount too low: received ${zatoshisToZec(data.amountZatoshis)} ZEC, expected ${zatoshisToZec(expectedZatoshis)} ZEC.`,
              source: "indexer",
            };
          }
          return {
            verified: true,
            confirmations: data.confirmations ?? 1,
            blockHeight: data.blockHeight,
            network: expectedNetwork,
            receivedZatoshis: data.amountZatoshis,
            expectedZatoshis,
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
      if (hitsVault) {
        receivedZatoshis += out.valueZatoshis;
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
        confirmations: tx.confirmations,
        blockHeight: tx.blockHeight,
        network: expectedNetwork,
        receivedZatoshis,
        expectedZatoshis,
        error: `Underpaid deposit: received ${zatoshisToZec(receivedZatoshis)} ZEC at vault, expected ${zatoshisToZec(expectedZatoshis)} ZEC.`,
        source: tx.source,
      };
    }

    return {
      verified: true,
      confirmations: tx.confirmations,
      blockHeight: tx.blockHeight,
      network: expectedNetwork,
      receivedZatoshis,
      expectedZatoshis,
      source: tx.source,
    };
  }

  return {
    verified: true,
    confirmations: tx.confirmations,
    blockHeight: tx.blockHeight,
    network: expectedNetwork,
    expectedZatoshis,
    source: tx.source,
  };
}

/**
 * Polls the Shielded Relayer (zingo-cli) for incoming shielded deposits matching
 * the order memo (`trustpay:<orderId>`) or exact amount.
 */
export async function scanShieldedRelayerForOrder(
  orderId: string,
  expectedAmountZec: number,
  network: ZcashNetwork,
  claimedTxids: Set<string>
): Promise<{
  found: boolean;
  syncing?: boolean;
  retryAfterMs?: number;
  txid?: string;
  confirmations?: number;
  receivedZatoshis?: number;
}> {
  const tolerance = getDefaultDepositTolerance();

  // First try memo-matched scan (`trustpay:<orderId>`)
  const memoMatch = await verifyDepositViaShieldedRelayer({
    network,
    expectedAmountZec,
    toleranceZatoshis: tolerance,
    memo: `trustpay:${orderId}`,
  });

  if (memoMatch.verified && memoMatch.txid && !claimedTxids.has(memoMatch.txid.toLowerCase())) {
    return {
      found: true,
      txid: memoMatch.txid.toLowerCase(),
      confirmations: memoMatch.confirmations,
      receivedZatoshis: memoMatch.receivedZatoshis,
    };
  }

  // Fallback: amount-matched scan (for wallets that didn't attach the ZIP-321 memo)
  if (memoMatch.available) {
    const amountMatch = await verifyDepositViaShieldedRelayer({
      network,
      expectedAmountZec,
      toleranceZatoshis: tolerance,
    });
    if (
      amountMatch.verified &&
      amountMatch.txid &&
      !claimedTxids.has(amountMatch.txid.toLowerCase())
    ) {
      return {
        found: true,
        txid: amountMatch.txid.toLowerCase(),
        confirmations: amountMatch.confirmations,
        receivedZatoshis: amountMatch.receivedZatoshis,
      };
    }

    if (memoMatch.syncing || amountMatch.syncing) {
      return {
        found: false,
        syncing: true,
        retryAfterMs: amountMatch.retryAfterMs ?? memoMatch.retryAfterMs ?? 5000,
      };
    }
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
): Promise<{ found: boolean; txid?: string; confirmations?: number; receivedZatoshis?: number }> {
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
