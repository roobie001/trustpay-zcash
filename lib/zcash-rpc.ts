import {
  extractTransparentAddress,
  getZcashConfig,
  zatoshisToZec,
  zecToZatoshis,
  type ZcashNetwork,
} from "@/lib/zcash-config";

export interface ZcashUtxo {
  txid: string;
  vout: number;
  satoshis: number;
  confirmations: number;
  height?: number;
  scriptPubKeyHex?: string;
}

export interface ZcashTxOutputInfo {
  n: number;
  valueZatoshis: number;
  addresses: string[];
  spentByTxid?: string | null;
}

export interface ZcashTxDetails {
  txid: string;
  confirmations: number;
  blockHeight?: number;
  outputs: ZcashTxOutputInfo[];
  source: string;
}

export interface ZcashChainMetadata {
  blockHeight: number;
  consensusBranchId?: number;
}

function buildRpcHeaders(network: ZcashNetwork): Record<string, string> {
  const config = getZcashConfig(network);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "TrustPay/1.0",
  };

  if (config.rpcApiKey) {
    if (config.rpcApiKeyHeader) {
      headers[config.rpcApiKeyHeader] = config.rpcApiKey;
    } else if (config.rpcUrl && /tatum/i.test(config.rpcUrl)) {
      headers["x-api-key"] = config.rpcApiKey;
    } else if (config.rpcUrl && /nownodes/i.test(config.rpcUrl)) {
      headers["api-key"] = config.rpcApiKey;
    } else {
      // Send common provider headers when generic RPC URL is supplied
      headers["x-api-key"] = config.rpcApiKey;
      headers["api-key"] = config.rpcApiKey;
    }
  }

  return headers;
}

function isBlockbookUrl(url: string): boolean {
  return /\/api\/v2(?:\/|$)/i.test(url) || /zecbook\.nownodes/i.test(url);
}

function isBlockchairUrl(url: string): boolean {
  return /api\.blockchair\.com/i.test(url);
}

function isTatumRestUrl(url: string): boolean {
  return /api\.tatum\.io\/v3\/zcash/i.test(url);
}

async function callJsonRpc<T>(
  rpcUrl: string,
  network: ZcashNetwork,
  method: string,
  params: unknown[]
): Promise<T> {
  const parsed = new URL(rpcUrl);
  const headers = buildRpcHeaders(network);

  if (parsed.username || parsed.password) {
    const auth = Buffer.from(
      `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
      "utf8"
    ).toString("base64");
    headers.Authorization = `Basic ${auth}`;
    parsed.username = "";
    parsed.password = "";
  }

  const res = await fetch(parsed.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "1.0",
      id: `trustpay_${Date.now()}`,
      method,
      params,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(10000),
  });

  const text = await res.text();
  let json: { result?: T; error?: { code?: number; message?: string } | string } | null = null;
  try {
    json = JSON.parse(text) as { result?: T; error?: { code?: number; message?: string } | string };
  } catch {
    throw new Error(`RPC returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }

  if (!res.ok || json.error) {
    const errMsg =
      typeof json.error === "string"
        ? json.error
        : json.error?.message || `RPC HTTP ${res.status}`;
    throw new Error(`Zcash RPC ${method} error: ${errMsg}`);
  }

  return json.result as T;
}

/**
 * Queries current block height and active consensus branch ID (if exposed by node).
 */
export async function getChainMetadata(network: ZcashNetwork): Promise<ZcashChainMetadata> {
  const config = getZcashConfig(network);
  if (config.rpcUrl && !isBlockbookUrl(config.rpcUrl) && !isBlockchairUrl(config.rpcUrl) && !isTatumRestUrl(config.rpcUrl)) {
    try {
      const info = await callJsonRpc<{
        blocks?: number;
        consensus?: {
          chaintip?: string;
          nextblock?: string;
        };
      }>(config.rpcUrl, network, "getblockchaininfo", []);
      const branchHex = info?.consensus?.nextblock || info?.consensus?.chaintip;
      const parsedBranch =
        branchHex && /^[0-9a-f]{8}$/i.test(branchHex)
          ? Number.parseInt(branchHex, 16)
          : undefined;
      return {
        blockHeight: typeof info?.blocks === "number" ? info.blocks : 0,
        consensusBranchId: parsedBranch,
      };
    } catch {
      // Fall back to default branch ID and expiryHeight = 0
    }
  }

  if (network === "mainnet") {
    try {
      const suffix = config.blockchairApiKey
        ? `?key=${encodeURIComponent(config.blockchairApiKey)}`
        : "";
      const res = await fetch(`https://api.blockchair.com/zcash/stats${suffix}`, {
        headers: { "User-Agent": "TrustPay/1.0" },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as { data?: { blocks?: number } };
        if (typeof json?.data?.blocks === "number") {
          return { blockHeight: json.data.blocks };
        }
      }
    } catch {
      // Ignore
    }
  }

  return { blockHeight: 0 };
}

/**
 * Fetches unspent transparent transaction outputs (UTXOs) for `address` on `network`.
 */
export async function fetchSpendableUtxos(
  address: string,
  network: ZcashNetwork
): Promise<ZcashUtxo[]> {
  const config = getZcashConfig(network);
  const errors: string[] = [];

  // 1. User-configured RPC or Blockbook REST endpoint
  if (config.rpcUrl) {
    if (isBlockbookUrl(config.rpcUrl)) {
      try {
        const base = config.rpcUrl.replace(/\/api\/v2\/?$/i, "").replace(/\/$/, "");
        const res = await fetch(`${base}/api/v2/utxo/${encodeURIComponent(address)}`, {
          headers: buildRpcHeaders(network),
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const items = (await res.json()) as Array<{
          txid: string;
          vout: number;
          value: string | number;
          confirmations?: number;
          height?: number;
        }>;
        return (items || []).map((u) => ({
          txid: u.txid.toLowerCase(),
          vout: Number(u.vout),
          satoshis: Number(u.value),
          confirmations: Number(u.confirmations ?? 0),
          height: u.height,
        }));
      } catch (err) {
        errors.push(`Blockbook UTXO lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!isBlockchairUrl(config.rpcUrl) && !isTatumRestUrl(config.rpcUrl)) {
      // Try Insight/Zcash node `getaddressutxos`, then wallet `listunspent`
      try {
        const result = await callJsonRpc<
          Array<{
            txid: string;
            outputIndex?: number;
            vout?: number;
            satoshis?: number;
            amount?: number;
            height?: number;
            script?: string;
            confirmations?: number;
          }>
        >(config.rpcUrl, network, "getaddressutxos", [{ addresses: [address] }]);

        if (Array.isArray(result)) {
          return result.map((u) => ({
            txid: u.txid.toLowerCase(),
            vout: typeof u.outputIndex === "number" ? u.outputIndex : Number(u.vout ?? 0),
            satoshis:
              typeof u.satoshis === "number"
                ? u.satoshis
                : zecToZatoshis(Number(u.amount ?? 0)),
            confirmations:
              typeof u.confirmations === "number"
                ? u.confirmations
                : u.height && u.height > 0
                ? 1
                : 0,
            height: u.height,
            scriptPubKeyHex: u.script,
          }));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Fallback to wallet `listunspent` if `getaddressutxos` is not enabled
        try {
          const walletUnspent = await callJsonRpc<
            Array<{
              txid: string;
              vout: number;
              amount: number;
              confirmations: number;
              scriptPubKey?: string;
            }>
          >(config.rpcUrl, network, "listunspent", [0, 9999999, [address]]);

          if (Array.isArray(walletUnspent)) {
            return walletUnspent.map((u) => ({
              txid: u.txid.toLowerCase(),
              vout: Number(u.vout),
              satoshis: zecToZatoshis(Number(u.amount)),
              confirmations: Number(u.confirmations ?? 0),
              scriptPubKeyHex: u.scriptPubKey,
            }));
          }
        } catch (walletErr) {
          errors.push(
            `RPC UTXO lookup failed (${msg}; listunspent: ${walletErr instanceof Error ? walletErr.message : String(walletErr)})`
          );
        }
      }
    }
  }

  // 2. Mainnet Blockchair UTXO API (works out of the box without node URL)
  if (network === "mainnet") {
    try {
      const keyParam = config.blockchairApiKey
        ? `&key=${encodeURIComponent(config.blockchairApiKey)}`
        : "";
      const res = await fetch(
        `https://api.blockchair.com/zcash/dashboards/address/${encodeURIComponent(address)}?limit=100${keyParam}`,
        {
          headers: { "User-Agent": "TrustPay/1.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(8000),
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Record<
            string,
            {
              utxo?: Array<{
                transaction_hash: string;
                index: number;
                value: number;
                block_id: number;
              }>;
            }
          >;
          context?: { state?: number };
        };
        const addrData = json?.data?.[address];
        const tipHeight = json?.context?.state ?? 0;
        if (addrData && Array.isArray(addrData.utxo)) {
          return addrData.utxo.map((u) => ({
            txid: u.transaction_hash.toLowerCase(),
            vout: Number(u.index),
            satoshis: Number(u.value),
            confirmations:
              u.block_id > 0 ? Math.max(1, tipHeight > 0 ? tipHeight - u.block_id + 1 : 1) : 0,
            height: u.block_id > 0 ? u.block_id : undefined,
          }));
        }
      } else {
        errors.push(`Blockchair returned HTTP ${res.status}`);
      }
    } catch (err) {
      errors.push(`Blockchair lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Testnet public Insight/Explorer fallbacks (best-effort if no ZCASH_TESTNET_RPC_URL is configured)
  if (network === "testnet") {
    const insightBases = [
      "https://explorer.testnet.zec.rocks/api",
      "https://testnet.zcashblockexplorer.com/api/v1",
    ];
    for (const base of insightBases) {
      try {
        const res = await fetch(`${base}/addr/${encodeURIComponent(address)}/utxo`, {
          headers: { Accept: "application/json" },
          cache: "no-store",
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          const items = (await res.json()) as Array<{
            txid: string;
            vout: number;
            satoshis?: number;
            amount?: number;
            confirmations?: number;
            height?: number;
            scriptPubKey?: string;
          }>;
          if (Array.isArray(items)) {
            return items.map((u) => ({
              txid: u.txid.toLowerCase(),
              vout: Number(u.vout),
              satoshis:
                typeof u.satoshis === "number"
                  ? u.satoshis
                  : zecToZatoshis(Number(u.amount ?? 0)),
              confirmations: Number(u.confirmations ?? 0),
              height: u.height,
              scriptPubKeyHex: u.scriptPubKey,
            }));
          }
        }
      } catch (err) {
        errors.push(`${base}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  throw new Error(
    `Unable to fetch spendable UTXOs for ${address} on Zcash ${network}${
      errors.length ? ` (${errors.join("; ")})` : ""
    }. Configure ZCASH_${network.toUpperCase()}_RPC_URL in .env.local.`
  );
}

/**
 * Fetches decoded transaction outputs and confirmation count for deposit verification.
 */
export async function fetchTransactionDetails(
  rawTxid: string,
  network: ZcashNetwork
): Promise<ZcashTxDetails | null> {
  const txid = rawTxid.trim().toLowerCase();
  const config = getZcashConfig(network);

  // 1. Configured RPC / Blockbook endpoint
  if (config.rpcUrl) {
    if (isBlockbookUrl(config.rpcUrl)) {
      try {
        const base = config.rpcUrl.replace(/\/api\/v2\/?$/i, "").replace(/\/$/, "");
        const res = await fetch(`${base}/api/v2/tx/${txid}`, {
          headers: buildRpcHeaders(network),
          cache: "no-store",
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            txid?: string;
            confirmations?: number;
            blockHeight?: number;
            vout?: Array<{ value?: string | number; n?: number; addresses?: string[] }>;
          };
          if (json.txid) {
            return {
              txid: json.txid.toLowerCase(),
              confirmations: Number(json.confirmations ?? 0),
              blockHeight: json.blockHeight,
              outputs: (json.vout || []).map((o, idx) => ({
                n: typeof o.n === "number" ? o.n : idx,
                valueZatoshis: Number(o.value ?? 0),
                addresses: Array.isArray(o.addresses) ? o.addresses : [],
              })),
              source: "blockbook",
            };
          }
        }
      } catch {
        // Fall through
      }
    } else if (!isBlockchairUrl(config.rpcUrl) && !isTatumRestUrl(config.rpcUrl)) {
      try {
        const rawTx = await callJsonRpc<{
          txid?: string;
          confirmations?: number;
          height?: number;
          vout?: Array<{
            n?: number;
            value?: number;
            valueZat?: number;
            scriptPubKey?: { addresses?: string[]; address?: string };
          }>;
        }>(config.rpcUrl, network, "getrawtransaction", [txid, 1]);

        if (rawTx?.txid) {
          return {
            txid: rawTx.txid.toLowerCase(),
            confirmations: Number(rawTx.confirmations ?? 0),
            blockHeight: rawTx.height,
            outputs: (rawTx.vout || []).map((o, idx) => {
              const addrs = o.scriptPubKey?.addresses ?? (o.scriptPubKey?.address ? [o.scriptPubKey.address] : []);
              return {
                n: typeof o.n === "number" ? o.n : idx,
                valueZatoshis:
                  typeof o.valueZat === "number"
                    ? o.valueZat
                    : zecToZatoshis(Number(o.value ?? 0)),
                addresses: addrs,
              };
            }),
            source: "rpc",
          };
        }
      } catch {
        // Fall through to public explorers
      }
    }
  }

  // 2. Mainnet public explorers
  if (network === "mainnet") {
    try {
      const keyParam = config.blockchairApiKey
        ? `?key=${encodeURIComponent(config.blockchairApiKey)}`
        : "";
      const res = await fetch(
        `https://api.blockchair.com/zcash/dashboards/transaction/${txid}${keyParam}`,
        {
          headers: { "User-Agent": "TrustPay/1.0" },
          cache: "no-store",
          signal: AbortSignal.timeout(5000),
        }
      );
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Record<
            string,
            {
              transaction?: { hash?: string; block_id?: number; confirmations?: number };
              outputs?: Array<{
                index?: number;
                value?: number;
                recipient?: string;
                spending_tx_hash?: string | null;
              }>;
            }
          >;
          context?: { state?: number };
        };
        const entry = json?.data?.[txid];
        if (entry?.transaction?.hash) {
          const tip = json?.context?.state ?? 0;
          const blockId = entry.transaction.block_id ?? -1;
          const confs =
            typeof entry.transaction.confirmations === "number"
              ? entry.transaction.confirmations
              : blockId > 0 && tip > 0
              ? Math.max(1, tip - blockId + 1)
              : blockId > 0
              ? 1
              : 0;
          return {
            txid,
            confirmations: confs,
            blockHeight: blockId > 0 ? blockId : undefined,
            outputs: (entry.outputs || []).map((o, idx) => ({
              n: typeof o.index === "number" ? o.index : idx,
              valueZatoshis: Number(o.value ?? 0),
              addresses: o.recipient ? [o.recipient] : [],
              spentByTxid: o.spending_tx_hash,
            })),
            source: "blockchair",
          };
        }
      }
    } catch {
      // Fall through
    }
  }

  // 3. Insight / Zcash Explorer REST fallbacks
  const insightUrls =
    network === "testnet"
      ? [
          `https://explorer.testnet.zec.rocks/api/tx/${txid}`,
          `https://testnet.zcashblockexplorer.com/api/v1/tx/${txid}`,
        ]
      : [`https://explorer.zec.rocks/api/tx/${txid}`];

  for (const url of insightUrls) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          txid?: string;
          confirmations?: number;
          height?: number;
          blockheight?: number;
          vout?: Array<{
            n?: number;
            value?: string | number;
            valueZat?: number;
            scriptPubKey?: { addresses?: string[] };
          }>;
        };
        if (json.txid) {
          return {
            txid: json.txid.toLowerCase(),
            confirmations: Number(json.confirmations ?? 0),
            blockHeight: json.height ?? json.blockheight,
            outputs: (json.vout || []).map((o, idx) => ({
              n: typeof o.n === "number" ? o.n : idx,
              valueZatoshis:
                typeof o.valueZat === "number"
                  ? o.valueZat
                  : zecToZatoshis(Number(o.value ?? 0)),
              addresses: o.scriptPubKey?.addresses ?? [],
            })),
            source: new URL(url).hostname,
          };
        }
      }
    } catch {
      // Continue
    }
  }

  return null;
}

/**
 * Broadcasts a signed raw Zcash transaction hex string to `network`.
 */
export async function broadcastRawTransaction(
  rawHex: string,
  network: ZcashNetwork
): Promise<{ txid: string; provider: string }> {
  const config = getZcashConfig(network);
  const errors: string[] = [];

  // 1. Configured RPC / Blockbook / Tatum endpoint
  if (config.rpcUrl) {
    if (isBlockbookUrl(config.rpcUrl)) {
      try {
        const base = config.rpcUrl.replace(/\/api\/v2\/?$/i, "").replace(/\/$/, "");
        const res = await fetch(`${base}/api/v2/sendtx/`, {
          method: "POST",
          headers: {
            ...buildRpcHeaders(network),
            "Content-Type": "text/plain",
          },
          body: rawHex,
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        });
        const data = (await res.json()) as { result?: string; error?: string };
        if (res.ok && data.result && /^[a-f0-9]{64}$/i.test(data.result)) {
          return { txid: data.result.toLowerCase(), provider: "blockbook" };
        }
        throw new Error(data.error || `HTTP ${res.status}`);
      } catch (err) {
        errors.push(`Blockbook broadcast failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (isTatumRestUrl(config.rpcUrl)) {
      try {
        const base = config.rpcUrl.replace(/\/$/, "");
        const res = await fetch(`${base}/broadcast`, {
          method: "POST",
          headers: buildRpcHeaders(network),
          body: JSON.stringify({ txData: rawHex }),
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        });
        const data = (await res.json()) as { txId?: string; message?: string };
        if (res.ok && data.txId && /^[a-f0-9]{64}$/i.test(data.txId)) {
          return { txid: data.txId.toLowerCase(), provider: "tatum" };
        }
        throw new Error(data.message || `HTTP ${res.status}`);
      } catch (err) {
        errors.push(`Tatum broadcast failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!isBlockchairUrl(config.rpcUrl)) {
      try {
        const txid = await callJsonRpc<string>(config.rpcUrl, network, "sendrawtransaction", [
          rawHex,
        ]);
        if (typeof txid === "string" && /^[a-f0-9]{64}$/i.test(txid.trim())) {
          return { txid: txid.trim().toLowerCase(), provider: "rpc" };
        }
        throw new Error(`Unexpected sendrawtransaction result: ${String(txid)}`);
      } catch (err) {
        errors.push(`RPC broadcast failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // 2. Mainnet Blockchair /push/transaction
  if (network === "mainnet") {
    try {
      const keyParam = config.blockchairApiKey
        ? `?key=${encodeURIComponent(config.blockchairApiKey)}`
        : "";
      const res = await fetch(`https://api.blockchair.com/zcash/push/transaction${keyParam}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "TrustPay/1.0",
        },
        body: JSON.stringify({ data: rawHex }),
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
      });
      const json = (await res.json()) as {
        data?: { transaction_hash?: string };
        context?: { error?: string };
      };
      const txHash = json?.data?.transaction_hash;
      if (res.ok && txHash && /^[a-f0-9]{64}$/i.test(txHash)) {
        return { txid: txHash.toLowerCase(), provider: "blockchair" };
      }
      errors.push(
        `Blockchair broadcast failed: ${json?.context?.error || `HTTP ${res.status}`}`
      );
    } catch (err) {
      errors.push(`Blockchair broadcast error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Insight /tx/send fallback
  const insightBroadcastUrls =
    network === "testnet"
      ? ["https://explorer.testnet.zec.rocks/api/tx/send"]
      : ["https://explorer.zec.rocks/api/tx/send"];

  for (const url of insightBroadcastUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawtx: rawHex }),
        cache: "no-store",
        signal: AbortSignal.timeout(6000),
      });
      const json = (await res.json().catch(() => null)) as { txid?: string; error?: string } | null;
      if (res.ok && json?.txid && /^[a-f0-9]{64}$/i.test(json.txid)) {
        return { txid: json.txid.toLowerCase(), provider: new URL(url).hostname };
      }
      errors.push(`${url}: ${json?.error || `HTTP ${res.status}`}`);
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(
    `Failed to broadcast Zcash ${network} payout transaction (${errors.join("; ")}).`
  );
}

/**
 * Helper to resolve a vault's canonical transparent lookup address for UTXO / deposit checks.
 */
export function resolveTransparentVaultLookup(
  vaultAddress: string | null | undefined,
  network: ZcashNetwork
): string | null {
  const candidate = vaultAddress?.trim() || getZcashConfig(network).vaultAddress;
  if (!candidate) return null;
  try {
    return extractTransparentAddress(candidate, network).transparentAddress;
  } catch {
    return null;
  }
}

export function formatZatoshisSummary(zatoshis: number): string {
  return `${zatoshisToZec(zatoshis)} ZEC (${zatoshis.toLocaleString()} zatoshis)`;
}
