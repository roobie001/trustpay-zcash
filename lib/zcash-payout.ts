import * as utxoLib from "@bitgo/utxo-lib";
import {
  buildExplorerTxUrl,
  DUST_THRESHOLD_ZATOSHIS,
  extractTransparentAddress,
  getZcashConfig,
  loadVaultKeyPair,
  STANDARD_MINER_FEE_ZATOSHIS,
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
}

export interface ExecuteVaultPayoutResult {
  txid: string;
  explorerUrl: string;
  network: ZcashNetwork;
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
 * Selects spendable UTXOs covering `payoutZatoshis` plus ZIP-317 miner fees.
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

  // Sort smallest-sufficient or largest-first to keep input count & ZIP-317 fees low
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

    // Check if total fits cleanly with 1 output (absorbing sub-dust change into miner fee)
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

  if (!allowUnconfirmed && totalUnconfirmed > 0 && totalConfirmed + totalUnconfirmed >= payoutZatoshis + STANDARD_MINER_FEE_ZATOSHIS) {
    throw new Error(
      `Vault deposit (${zatoshisToZec(totalUnconfirmed)} ZEC) is currently in the mempool with 0 confirmations. Wait ~75 seconds for 1 block confirmation before releasing funds.`
    );
  }

  throw new Error(
    `Insufficient spendable vault balance: need at least ${zatoshisToZec(payoutZatoshis + STANDARD_MINER_FEE_ZATOSHIS)} ZEC (payout + miner fee), available confirmed balance is ${zatoshisToZec(totalConfirmed)} ZEC.`
  );
}

/**
 * Resolves the target Zcash transaction version enum for `@bitgo/utxo-lib`.
 */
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
 * Builds, signs, and broadcasts a real Zcash transparent vault disbursement transaction
 * from `ZCASH_<NETWORK>_VAULT_ADDRESS` to the seller's wallet address.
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
  if (payoutZatoshis <= DUST_THRESHOLD_ZATOSHIS) {
    throw new Error("Order payout amount is below Zcash transparent dust threshold.");
  }

  // 1. Resolve recipient transparent address (supports t1/t3/tm/t2 and ZIP-316 Unified Addresses)
  const recipientExtracted = extractTransparentAddress(recipientAddress, network);
  if (!recipientExtracted.transparentAddress) {
    // Allow optional external shielded relayer only if explicitly configured to an external service
    const configuredRelayerUrl = process.env.ZCASH_RELAYER_URL?.trim();
    if (configuredRelayerUrl && !/localhost|127\.0\.0\.1|\/api\/relayer/i.test(configuredRelayerUrl)) {
      const res = await fetch(`${configuredRelayerUrl.replace(/\/$/, "")}/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          orderId,
          network,
          vendorAddress: recipientAddress,
          amount: payoutAmountZec,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const json = (await res.json().catch(() => ({}))) as { txid?: string; error?: string };
      if (!res.ok || !json.txid) {
        throw new Error(json.error || `Shielded relayer payout failed (HTTP ${res.status}).`);
      }
      return {
        txid: json.txid.toLowerCase(),
        explorerUrl: buildExplorerTxUrl(json.txid, network),
        network,
        feeZatoshis: STANDARD_MINER_FEE_ZATOSHIS,
        changeZatoshis: 0,
        payoutZatoshis,
        inputCount: 1,
        provider: "external-relayer",
      };
    }

    throw new Error(
      `Seller payout address (${recipientAddress.slice(0, 12)}…) has no transparent receiver. Automated on-chain vault disbursement requires a ${
        network === "testnet" ? "tm.../t2... or Unified Address with transparent receiver (utest1...)" : "t1.../t3... or Unified Address with transparent receiver (u1...)"
      }.`
    );
  }

  // 2. Load Escrow Vault WIF & validate vault address
  if (!config.vaultWif) {
    throw new Error(
      `Server vault signing key is not configured. Set ZCASH_${network.toUpperCase()}_VAULT_WIF in .env.local.`
    );
  }

  const expectedVault = config.vaultAddress || vaultAddressOverride || null;
  const { keyPair, derivedAddress: vaultTransparentAddress, scriptPubKey: vaultScriptPubKey } =
    loadVaultKeyPair(config.vaultWif, network, expectedVault);

  // 3. Fetch spendable UTXOs for the vault address and select inputs
  const utxos = await fetchSpendableUtxos(vaultTransparentAddress, network);
  const { selected, feeZatoshis, changeZatoshis } = selectUtxosForPayout(utxos, payoutZatoshis);

  // 4. Query chain metadata (block height + active consensus branch id)
  const chainMeta = await getChainMetadata(network);
  const branchOverrideHex = process.env.ZCASH_CONSENSUS_BRANCH_ID?.trim();
  const branchOverride =
    branchOverrideHex && /^(?:0x)?[0-9a-f]{8}$/i.test(branchOverrideHex)
      ? Number.parseInt(branchOverrideHex.replace(/^0x/i, ""), 16)
      : undefined;

  // 5. Build & sign Zcash v5 (ZIP-225 / ZIP-244) transaction via @bitgo/utxo-lib ZcashPsbt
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

  // Output 1: Seller Payout
  const recipientScript = utxoLib.address.toOutputScript(
    recipientExtracted.transparentAddress,
    config.utxoNetwork
  );
  psbt.addOutput({
    script: recipientScript,
    value: BigInt(payoutZatoshis),
  });

  // Output 2: Return Change to Escrow Vault (if above dust threshold)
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

  // 6. Broadcast signed transaction to the Zcash network
  const broadcast = await broadcastRawTransaction(rawHex, network);
  const finalTxid = broadcast.txid || builtTxid;

  return {
    txid: finalTxid,
    explorerUrl: buildExplorerTxUrl(finalTxid, network),
    network,
    feeZatoshis,
    changeZatoshis,
    payoutZatoshis,
    inputCount: selected.length,
    provider: broadcast.provider,
  };
}
