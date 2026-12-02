import {
  extractTransparentAddress,
  getZcashConfig,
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
  error?: string;
  source?: string;
}

export interface VerifyTxOptions {
  vaultAddress?: string | null;
  expectedAmountZec?: number;
  toleranceZatoshis?: number;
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

/**
 * Checks on-chain status of a Zcash transaction hash across real RPC and explorer endpoints,
 * verifying that the transaction actually delivers the expected ZEC amount (in zatoshis)
 * to the Escrow Vault address on the target network.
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

  // 1. Check custom shielded/transparent indexer if configured in env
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
          recipient?: string;
        };
        if (data.verified) {
          const expectedZatoshis =
            typeof options.expectedAmountZec === "number"
              ? zecToZatoshis(options.expectedAmountZec)
              : undefined;
          const tolerance = options.toleranceZatoshis ?? getDefaultDepositTolerance();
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

  // 2. If expecting testnet, ensure this txid is not accidentally a mainnet tx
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

  // 3. Query real RPC / explorer details on expectedNetwork
  const tx = await fetchTransactionDetails(txid, expectedNetwork);
  if (!tx) {
    return {
      verified: false,
      confirmations: 0,
      network: expectedNetwork,
      error: `Transaction ${txid.slice(0, 10)}… was not found on Zcash ${expectedNetwork}. Wait a few seconds after broadcasting and retry.`,
    };
  }

  // 4. Verify output arrives at the Escrow Vault address for the expected zatoshi amount
  const expectedZatoshis =
    typeof options.expectedAmountZec === "number" && Number.isFinite(options.expectedAmountZec)
      ? zecToZatoshis(options.expectedAmountZec)
      : undefined;
  const tolerance = options.toleranceZatoshis ?? getDefaultDepositTolerance();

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
        error: `Transaction ${txid.slice(0, 10)}… does not send any funds to the Escrow Vault address (${targetVault}).`,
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
 * Checks for incoming unspent UTXOs arriving at the transparent Escrow Vault address
 * matching the expected ZEC amount (used by live polling on /pay/[id]).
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
    // Prefer confirmed UTXOs whose amount closely matches the exact order total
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
