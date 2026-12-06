import * as utxoLib from "@bitgo/utxo-lib";
import {
  buildExplorerTxUrl,
  DUST_THRESHOLD_ZATOSHIS,
  extractTransparentAddress,
  getShieldedRelayerConfig,
  getZcashConfig,
  isShieldedZcashAddress,
  loadVaultKeyPair,
  STANDARD_MINER_FEE_ZATOSHIS,
  validateZcashAddressForNetwork,
  zatoshisToZec,
  zecToZatoshis,
  type ZcashNetwork,
} from "@/lib/zcash-config";
import {
  broadcastRawTransaction,
  fetchSpendableUtxos,
  getChainMetadata,
  type ZcashUtxo,
} from "@/lib/zcash-rpc";

const { ZcashPsbt, ZcashTransaction } = utxoLib.bitgo;

export interface ExecuteVaultPayoutInput {
  orderId: string;
  network: ZcashNetwork;
  recipientAddress: string;
  payoutAmountZec: number;
  vaultAddressOverride?: string | null;
  idempotencyKey?: string;
}

export class PayoutPendingError extends Error {
  readonly network: ZcashNetwork;
  readonly orderId: string;
  readonly idempotencyKey?: string;

  constructor(
    message: string,
    opts: { network: ZcashNetwork; orderId: string; idempotencyKey?: string }
  ) {
    super(message);
    this.name = "PayoutPendingError";
    this.network = opts.network;
    this.orderId = opts.orderId;
    this.idempotencyKey = opts.idempotencyKey;
  }
}

export interface RelayerReleaseStatusResult {
  configured: boolean;
  reconciled: boolean;
  status: "BROADCAST" | "PREPARED" | "FAILED" | "NOT_FOUND" | "UNAVAILABLE";
  txid?: string;
  explorerUrl?: string;
  shielded?: boolean;
  error?: string;
}

export async function reconcileRelayerRelease(input: {
  orderId: string;
  network: ZcashNetwork;
  idempotencyKey?: string | null;
}): Promise<RelayerReleaseStatusResult> {
  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) {
    return { configured: false, reconciled: false, status: "UNAVAILABLE" };
  }

  try {
    const qs = new URLSearchParams({
      network: input.network,
      orderId: input.orderId,
    });
    if (input.idempotencyKey) {
      qs.set("idempotencyKey", input.idempotencyKey);
    }

    const res = await fetch(`${relayer.url}/api/release/status?${qs.toString()}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${relayer.token}`,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      return { configured: true, reconciled: false, status: "UNAVAILABLE" };
    }

    const data = (await res.json().catch(() => ({}))) as {
      reconciled?: boolean;
      status?: "BROADCAST" | "PREPARED" | "FAILED" | "NOT_FOUND";
      txid?: string | null;
      explorerUrl?: string | null;
      shielded?: boolean;
      error?: string | null;
    };

    const txid = typeof data.txid === "string" && data.txid.trim() ? data.txid.trim().toLowerCase() : undefined;
    return {
      configured: true,
      reconciled: Boolean(data.reconciled),
      status: data.status ?? (txid ? "BROADCAST" : "NOT_FOUND"),
      txid,
      explorerUrl: txid ? data.explorerUrl || buildExplorerTxUrl(txid, input.network) : undefined,
      shielded: data.shielded,
      error: data.error ?? undefined,
    };
  } catch (err) {
    return {
      configured: true,
      reconciled: false,
      status: "UNAVAILABLE",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ExecuteVaultPayoutResult {
  txid: string;
  explorerUrl: string;
  network: ZcashNetwork;
  pool: "shielded" | "transparent";
  feeZatoshis: number;
  changeZatoshis: number;
  payoutZatoshis: number;
  inputCount: number;
  provider: string;
}

/**
 * Computes Zcash ZIP-317 conventional fee (5,000 zatoshis per logical action, min 10,000 zatoshis).
 */
function computeZip317Fee(inputCount: number, outputCount: number): number {
  const configuredMin = Number(
    process.env.ZCASH_MINER_FEE_ZATOSHIS ?? String(STANDARD_MINER_FEE_ZATOSHIS)
  );
  const baseFee =
    Number.isFinite(configuredMin) && configuredMin >= STANDARD_MINER_FEE_ZATOSHIS
      ? Math.floor(configuredMin)
      : STANDARD_MINER_FEE_ZATOSHIS;

  const logicalActions = Math.max(inputCount, outputCount, 2);
  return Math.max(baseFee, 5_000 * logicalActions);
}

/**
 * Selects spendable transparent UTXOs covering `payoutZatoshis` plus ZIP-317 miner fees.
 */
function selectUtxosForPayout(
  utxos: ZcashUtxo[],
  payoutZatoshis: number
): {
  selected: ZcashUtxo[];
  totalInputZatoshis: number;
  feeZatoshis: number;
  changeZatoshis: number;
} {
  const allowUnconfirmed = process.env.ZCASH_ALLOW_UNCONFIRMED_UTXOS === "true";
  const confirmed = utxos.filter((u) => u.confirmations >= 1 && u.satoshis > 0);
  const pool = allowUnconfirmed
    ? utxos.filter((u) => u.satoshis > 0)
    : confirmed;

  const sorted = [...pool].sort((a, b) => b.satoshis - a.satoshis);
  const selected: ZcashUtxo[] = [];
  let totalInput = 0;

  for (const utxo of sorted) {
    selected.push(utxo);
    totalInput += utxo.satoshis;

    const preliminaryFeeWithChange = computeZip317Fee(selected.length, 2);
    const remaining = totalInput - payoutZatoshis - preliminaryFeeWithChange;

    if (remaining > DUST_THRESHOLD_ZATOSHIS) {
      return {
        selected,
        totalInputZatoshis: totalInput,
        feeZatoshis: preliminaryFeeWithChange,
        changeZatoshis: remaining,
      };
    }

    const feeSingleOutput = computeZip317Fee(selected.length, 1);
    if (totalInput >= payoutZatoshis + feeSingleOutput) {
      const leftover = totalInput - payoutZatoshis;
      return {
        selected,
        totalInputZatoshis: totalInput,
        feeZatoshis: leftover,
        changeZatoshis: 0,
      };
    }
  }

  const totalConfirmed = confirmed.reduce((sum, u) => sum + u.satoshis, 0);
  const totalUnconfirmed = utxos
    .filter((u) => u.confirmations === 0 && u.satoshis > 0)
    .reduce((sum, u) => sum + u.satoshis, 0);

  if (
    !allowUnconfirmed &&
    totalUnconfirmed > 0 &&
    totalConfirmed + totalUnconfirmed >= payoutZatoshis + STANDARD_MINER_FEE_ZATOSHIS
  ) {
    throw new Error(
      `Vault deposit (${zatoshisToZec(totalUnconfirmed)} ZEC) is currently in the mempool with 0 confirmations. Wait ~75 seconds for 1 block confirmation before releasing funds.`
    );
  }

  throw new Error(
    `Insufficient spendable vault balance: need at least ${zatoshisToZec(payoutZatoshis + STANDARD_MINER_FEE_ZATOSHIS)} ZEC (payout + miner fee), available confirmed balance is ${zatoshisToZec(totalConfirmed)} ZEC.`
  );
}

function resolveZcashVersionEnum(network: ZcashNetwork): number {
  const versionEnv = process.env.ZCASH_TX_VERSION?.trim();
  if (versionEnv === "4") {
    return network === "testnet"
      ? ZcashTransaction.VERSION4_BRANCH_NU6_1
      : ZcashTransaction.VERSION4_BRANCH_NU6_2;
  }
  return network === "testnet"
    ? ZcashTransaction.VERSION5_BRANCH_NU6_1
    : ZcashTransaction.VERSION5_BRANCH_NU6_2;
}

/**
 * Executes an end-to-end shielded Orchard/Sapling (or transparent) payout through
 * the Dockerized `zingo-cli` Shielded Relayer when `ZCASH_SHIELDED_RELAYER_URL` is configured,
 * falling back cleanly to transparent `@bitgo/utxo-lib` settlement only for transparent receivers
 * when no Shielded Relayer is set.
 */
export async function executeVaultPayout(
  input: ExecuteVaultPayoutInput
): Promise<ExecuteVaultPayoutResult> {
  const { orderId, network, recipientAddress, payoutAmountZec, vaultAddressOverride } = input;
  const config = getZcashConfig(network);

  if (!Number.isFinite(payoutAmountZec) || payoutAmountZec <= 0) {
    throw new Error("Order payout amount must be a positive ZEC value.");
  }

  const payoutZatoshis = zecToZatoshis(payoutAmountZec);
  if (!Number.isSafeInteger(payoutZatoshis) || payoutZatoshis <= 0) {
    throw new Error("Order payout amount must be a positive ZEC value.");
  }

  const trimmedRecipient = recipientAddress.trim();
  const addrValidation = validateZcashAddressForNetwork(trimmedRecipient, network);
  if (!addrValidation.valid) {
    throw new Error(addrValidation.error || `Invalid Zcash ${network} recipient address.`);
  }
  if (!isShieldedZcashAddress(trimmedRecipient) && payoutZatoshis < DUST_THRESHOLD_ZATOSHIS) {
    throw new Error("Transparent payout amount is below Zcash minimum output threshold.");
  }

  // 1. Primary Production Path: Dockerized zingo-cli Shielded Relayer (Orchard/Sapling/Unified/Transparent)
  const relayer = getShieldedRelayerConfig();
  if (relayer.url) {
    if (!relayer.token) {
      throw new Error(
        "ZCASH_SHIELDED_RELAYER_URL is configured, but ZCASH_SHIELDED_RELAYER_TOKEN is missing."
      );
    }

    let res: Response;
    try {
      res = await fetch(`${relayer.url}/api/release`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${relayer.token}`,
        },
        body: JSON.stringify({
          network,
          orderId,
          idempotencyKey: input.idempotencyKey,
          toAddress: trimmedRecipient,
          amountZatoshis: payoutZatoshis,
          memo: isShieldedZcashAddress(trimmedRecipient)
            ? `TrustPay Escrow Payout (${orderId})`
            : undefined,
        }),
        cache: "no-store",
        signal: AbortSignal.timeout(45_000),
      });
    } catch (fetchErr) {
      if (
        fetchErr instanceof Error &&
        (fetchErr.name === "TimeoutError" || fetchErr.name === "AbortError")
      ) {
        throw new PayoutPendingError(
          "Shielded relayer payout is still processing past the request window; reconciliation will confirm when broadcast finishes.",
          { network, orderId, idempotencyKey: input.idempotencyKey }
        );
      }
      throw fetchErr;
    }

    const data = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      pending?: boolean;
      txid?: string;
      explorerUrl?: string;
      shielded?: boolean;
      error?: string;
    };

    if (res.status === 202 || (data.pending && !data.txid)) {
      throw new PayoutPendingError(
        data.error || "Shielded relayer payout is queued/proving and awaiting broadcast confirmation.",
        { network, orderId, idempotencyKey: input.idempotencyKey }
      );
    }

    if (!res.ok || !data.success || !data.txid) {
      throw new Error(
        data.error || `Shielded relayer payout failed with HTTP ${res.status}.`
      );
    }

    const txid = data.txid.trim().toLowerCase();
    return {
      txid,
      explorerUrl: data.explorerUrl || buildExplorerTxUrl(txid, network),
      network,
      pool: data.shielded === false ? "transparent" : "shielded",
      feeZatoshis: STANDARD_MINER_FEE_ZATOSHIS,
      changeZatoshis: 0,
      payoutZatoshis,
      inputCount: 1,
      provider: "zingo-shielded-relayer",
    };
  }

  // 2. Legacy External Relayer Fallback (if configured to an external URL)
  const legacyRelayerUrl = process.env.ZCASH_RELAYER_URL?.trim();
  if (
    legacyRelayerUrl &&
    !/localhost|127\.0\.0\.1|\/api\/relayer/i.test(legacyRelayerUrl)
  ) {
    const res = await fetch(`${legacyRelayerUrl.replace(/\/$/, "")}/payout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        orderId,
        network,
        vendorAddress: trimmedRecipient,
        amount: payoutAmountZec,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json().catch(() => ({}))) as { txid?: string; error?: string };
    if (!res.ok || !json.txid) {
      throw new Error(json.error || `External relayer payout failed (HTTP ${res.status}).`);
    }
    const txid = json.txid.toLowerCase();
    return {
      txid,
      explorerUrl: buildExplorerTxUrl(txid, network),
      network,
      pool: isShieldedZcashAddress(trimmedRecipient) ? "shielded" : "transparent",
      feeZatoshis: STANDARD_MINER_FEE_ZATOSHIS,
      changeZatoshis: 0,
      payoutZatoshis,
      inputCount: 1,
      provider: "external-relayer",
    };
  }

  // 3. Transparent-Only Fallback (only when ZCASH_SHIELDED_RELAYER_URL is unset)
  const recipientExtracted = extractTransparentAddress(trimmedRecipient, network);
  if (!recipientExtracted.transparentAddress) {
    throw new Error(
      `Shielded Zcash payout requires ZCASH_SHIELDED_RELAYER_URL and ZCASH_SHIELDED_RELAYER_TOKEN to be configured in your environment variables.`
    );
  }

  if (!config.vaultWif) {
    throw new Error(
      `Automated payout requires ZCASH_SHIELDED_RELAYER_URL (for shielded zingo-cli payouts) or ZCASH_${network.toUpperCase()}_VAULT_WIF (for transparent payouts).`
    );
  }

  const expectedVault = config.vaultAddress || vaultAddressOverride || null;
  const { keyPair, derivedAddress: vaultTransparentAddress, scriptPubKey: vaultScriptPubKey } =
    loadVaultKeyPair(config.vaultWif, network, expectedVault);

  const utxos = await fetchSpendableUtxos(vaultTransparentAddress, network);
  const { selected, feeZatoshis, changeZatoshis } = selectUtxosForPayout(utxos, payoutZatoshis);

  const chainMeta = await getChainMetadata(network);
  const branchOverrideHex = process.env.ZCASH_CONSENSUS_BRANCH_ID?.trim();
  const branchOverride =
    branchOverrideHex && /^(?:0x)?[0-9a-f]{8}$/i.test(branchOverrideHex)
      ? Number.parseInt(branchOverrideHex.replace(/^0x/i, ""), 16)
      : undefined;

  const psbt = ZcashPsbt.createPsbt({ network: config.utxoNetwork });
  psbt.setDefaultsForVersion(config.utxoNetwork, resolveZcashVersionEnum(network));

  const effectiveBranchId = branchOverride ?? chainMeta.consensusBranchId;
  if (effectiveBranchId !== undefined) {
    psbt.setConsensusBranchId(effectiveBranchId);
  }
  psbt.setExpiryHeight(chainMeta.blockHeight > 0 ? chainMeta.blockHeight + 40 : 0);

  for (const utxo of selected) {
    const inputScript = utxo.scriptPubKeyHex
      ? Buffer.from(utxo.scriptPubKeyHex, "hex")
      : vaultScriptPubKey;
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      witnessUtxo: {
        script: inputScript,
        value: BigInt(utxo.satoshis),
      },
    });
  }

  const recipientScript = utxoLib.address.toOutputScript(
    recipientExtracted.transparentAddress,
    config.utxoNetwork
  );
  psbt.addOutput({
    script: recipientScript,
    value: BigInt(payoutZatoshis),
  });

  if (changeZatoshis > DUST_THRESHOLD_ZATOSHIS) {
    psbt.addOutput({
      script: vaultScriptPubKey,
      value: BigInt(changeZatoshis),
    });
  }

  for (let i = 0; i < selected.length; i++) {
    psbt.signInput(i, keyPair);
  }
  psbt.finalizeAllInputs();

  const tx = psbt.extractTransaction();
  const rawHex = tx.toHex();
  const builtTxid = tx.getId().toLowerCase();

  const broadcast = await broadcastRawTransaction(rawHex, network);
  const finalTxid = broadcast.txid || builtTxid;

  return {
    txid: finalTxid,
    explorerUrl: buildExplorerTxUrl(finalTxid, network),
    network,
    pool: "transparent",
    feeZatoshis,
    changeZatoshis,
    payoutZatoshis,
    inputCount: selected.length,
    provider: broadcast.provider,
  };
}
