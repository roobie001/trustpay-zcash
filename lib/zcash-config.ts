import { createRequire } from "node:module";
import * as utxoLib from "@bitgo/utxo-lib";
import { parseOrderMetadata } from "@/lib/storage";

export type ZcashNetwork = "testnet" | "mainnet";

export const ZATOSHIS_PER_ZEC = 100_000_000;
export const STANDARD_MINER_FEE_ZATOSHIS = 10_000; // 0.0001 ZEC (ZIP-317 baseline)
export const DUST_THRESHOLD_ZATOSHIS = 1_000; // 0.00001 ZEC

export interface ZcashNetworkConfig {
  network: ZcashNetwork;
  vaultAddress: string | null;
  vaultWif: string | null;
  rpcUrl: string | null;
  rpcApiKey: string | null;
  rpcApiKeyHeader: string | null;
  blockchairApiKey: string | null;
  shieldedRelayerUrl: string | null;
  shieldedRelayerToken: string | null;
  utxoNetwork: typeof utxoLib.networks.zcash | typeof utxoLib.networks.zcashTest;
  ecpairNetwork: typeof utxoLib.networks.bitcoin | typeof utxoLib.networks.testnet;
  explorerBaseUrl: string;
}

export interface ShieldedRelayerConfig {
  url: string | null;
  token: string | null;
}

export function getShieldedRelayerConfig(): ShieldedRelayerConfig {
  const rawUrl = process.env.ZCASH_SHIELDED_RELAYER_URL?.trim() || null;
  const token = process.env.ZCASH_SHIELDED_RELAYER_TOKEN?.trim() || null;
  return {
    url: rawUrl ? rawUrl.replace(/\/$/, "") : null,
    token,
  };
}

export function isShieldedZcashAddress(address: string): boolean {
  if (typeof address !== "string") return false;
  return /^(?:u1|utest1|zs1|ztestsapling1)[a-z0-9]{20,}$/i.test(address.trim());
}

const require = createRequire(import.meta.url);

type Blake2bFactory = (
  outlen: number,
  key: null,
  salt: null,
  personal: Buffer
) => {
  update(data: Buffer): { digest(out: Buffer): Buffer };
};

interface Bech32Codec {
  bech32m: {
    decode(str: string, limit?: number): { prefix: string; words: number[] };
    fromWords(words: number[]): number[];
  };
  bech32: {
    decode(str: string, limit?: number): { prefix: string; words: number[] };
  };
}

const blake2b = require("@bitgo/blake2b") as Blake2bFactory;
const { bech32m, bech32 } = require("bech32") as Bech32Codec;

export function zecToZatoshis(zec: number): number {
  if (!Number.isFinite(zec) || zec < 0) {
    throw new Error(`Invalid ZEC amount: ${String(zec)}`);
  }
  return Math.round(zec * ZATOSHIS_PER_ZEC);
}

export function zatoshisToZec(zatoshis: number): number {
  if (!Number.isFinite(zatoshis)) {
    throw new Error(`Invalid zatoshi amount: ${String(zatoshis)}`);
  }
  return Number((zatoshis / ZATOSHIS_PER_ZEC).toFixed(8));
}

export function resolveOrderNetwork(input: {
  network?: string | null;
  escrow_vault_address?: string | null;
  vendor_address?: string | null;
  delivery_notes?: string | null;
}): ZcashNetwork {
  if (input.network === "mainnet" || input.network === "testnet") {
    return input.network;
  }

  const { metadata } = parseOrderMetadata(input.delivery_notes);
  if (metadata.network === "mainnet" || metadata.network === "testnet") {
    return metadata.network;
  }

  const vault = input.escrow_vault_address?.trim() ?? "";
  if (/^(?:utest1|ztestsapling1|tm|t2)/i.test(vault)) return "testnet";
  if (/^(?:u1|zs1|t1|t3)/i.test(vault)) return "mainnet";

  const vendor = input.vendor_address?.trim() ?? "";
  if (/^(?:utest1|ztestsapling1|tm|t2)/i.test(vendor)) return "testnet";
  if (/^(?:u1|zs1|t1|t3)/i.test(vendor)) return "mainnet";

  return "testnet";
}

function pickVaultAddressForNetwork(network: ZcashNetwork): string | null {
  const shieldedSpecific =
    network === "testnet"
      ? process.env.ZCASH_TESTNET_SHIELDED_VAULT_ADDRESS?.trim() ||
        process.env.NEXT_PUBLIC_ZCASH_TESTNET_SHIELDED_VAULT_ADDRESS?.trim()
      : process.env.ZCASH_MAINNET_SHIELDED_VAULT_ADDRESS?.trim() ||
        process.env.NEXT_PUBLIC_ZCASH_MAINNET_SHIELDED_VAULT_ADDRESS?.trim();

  if (shieldedSpecific) return shieldedSpecific;

  const networkSpecific =
    network === "testnet"
      ? process.env.ZCASH_TESTNET_VAULT_ADDRESS?.trim() ||
        process.env.NEXT_PUBLIC_ZCASH_TESTNET_VAULT_ADDRESS?.trim()
      : process.env.ZCASH_MAINNET_VAULT_ADDRESS?.trim() ||
        process.env.NEXT_PUBLIC_ZCASH_MAINNET_VAULT_ADDRESS?.trim();

  if (networkSpecific) return networkSpecific;

  const shared = process.env.NEXT_PUBLIC_ZCASH_ESCROW_VAULT_ADDRESS?.trim();
  if (!shared) return null;

  const sharedIsTestnet = /^(?:utest1|ztestsapling1|tm|t2)/i.test(shared);
  if ((network === "testnet" && sharedIsTestnet) || (network === "mainnet" && !sharedIsTestnet)) {
    return shared;
  }
  return null;
}

const relayerVaultCache: Partial<Record<ZcashNetwork, { address: string; expiresAt: number }>> = {};

/**
 * Resolves the authoritative Escrow Vault address for `network` — preferring
 * configured env vars and falling back to live `GET /api/vault-info` on the
 * Shielded Relayer when `ZCASH_SHIELDED_RELAYER_URL` is configured.
 */
export async function resolveVaultAddressForNetwork(
  network: ZcashNetwork
): Promise<string | null> {
  const configured = pickVaultAddressForNetwork(network);
  if (configured) return configured;

  const cached = relayerVaultCache[network];
  if (cached && cached.expiresAt > Date.now()) {
    return cached.address;
  }

  const relayer = getShieldedRelayerConfig();
  if (!relayer.url || !relayer.token) return null;

  try {
    const res = await fetch(`${relayer.url}/api/vault-info?network=${network}`, {
      headers: {
        Authorization: `Bearer ${relayer.token}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      unifiedAddress?: string | null;
      saplingAddress?: string | null;
      transparentAddress?: string | null;
    };
    const addr = data.unifiedAddress || data.saplingAddress || data.transparentAddress || null;
    if (addr) {
      relayerVaultCache[network] = { address: addr, expiresAt: Date.now() + 5 * 60_000 };
    }
    return addr;
  } catch {
    return null;
  }
}

export function getZcashConfig(network: ZcashNetwork): ZcashNetworkConfig {
  const relayer = getShieldedRelayerConfig();
  if (network === "testnet") {
    return {
      network: "testnet",
      vaultAddress: pickVaultAddressForNetwork("testnet"),
      vaultWif: process.env.ZCASH_TESTNET_VAULT_WIF?.trim() || null,
      rpcUrl: process.env.ZCASH_TESTNET_RPC_URL?.trim() || null,
      rpcApiKey:
        process.env.ZCASH_TESTNET_RPC_API_KEY?.trim() ||
        process.env.ZCASH_RPC_API_KEY?.trim() ||
        null,
      rpcApiKeyHeader:
        process.env.ZCASH_TESTNET_RPC_API_KEY_HEADER?.trim() ||
        process.env.ZCASH_RPC_API_KEY_HEADER?.trim() ||
        null,
      blockchairApiKey: null,
      shieldedRelayerUrl: relayer.url,
      shieldedRelayerToken: relayer.token,
      utxoNetwork: utxoLib.networks.zcashTest,
      ecpairNetwork: utxoLib.networks.testnet,
      explorerBaseUrl:
        process.env.NEXT_PUBLIC_ZCASH_TESTNET_EXPLORER_URL?.trim() ||
        "https://testnet.zcashexplorer.app/transactions",
    };
  }

  const legacyExplorer = process.env.NEXT_PUBLIC_ZCASH_EXPLORER_URL?.trim();
  const mainnetExplorer =
    process.env.NEXT_PUBLIC_ZCASH_MAINNET_EXPLORER_URL?.trim() ||
    (legacyExplorer && !/test/i.test(legacyExplorer) ? legacyExplorer : null) ||
    "https://mainnet.zcashexplorer.app/transactions";

  return {
    network: "mainnet",
    vaultAddress: pickVaultAddressForNetwork("mainnet"),
    vaultWif: process.env.ZCASH_MAINNET_VAULT_WIF?.trim() || null,
    rpcUrl: process.env.ZCASH_MAINNET_RPC_URL?.trim() || null,
    rpcApiKey:
      process.env.ZCASH_MAINNET_RPC_API_KEY?.trim() ||
      process.env.ZCASH_RPC_API_KEY?.trim() ||
      null,
    rpcApiKeyHeader:
      process.env.ZCASH_MAINNET_RPC_API_KEY_HEADER?.trim() ||
      process.env.ZCASH_RPC_API_KEY_HEADER?.trim() ||
      null,
    blockchairApiKey: process.env.ZCASH_BLOCKCHAIR_API_KEY?.trim() || null,
    shieldedRelayerUrl: relayer.url,
    shieldedRelayerToken: relayer.token,
    utxoNetwork: utxoLib.networks.zcash,
    ecpairNetwork: utxoLib.networks.bitcoin,
    explorerBaseUrl: mainnetExplorer,
  };
}

export function buildExplorerTxUrl(txid: string, network: ZcashNetwork): string {
  const { explorerBaseUrl } = getZcashConfig(network);
  return `${explorerBaseUrl.replace(/\/$/, "")}/${encodeURIComponent(txid.trim())}`;
}

/**
 * Inverse F4Jumble per Zcash ZIP-316 specification.
 */
function f4JumbleInv(message: Buffer): Buffer {
  const n = message.length;
  if (n < 48) {
    throw new Error("Unified address payload is shorter than ZIP-316 minimum length.");
  }
  const lL = Math.min(64, Math.floor(n / 2));
  const lR = n - lL;
  let left: Buffer = Buffer.from(message.subarray(0, lL));
  let right: Buffer = Buffer.from(message.subarray(lL));

  const hashH = (round: number, input: Buffer, outLen: number): Buffer => {
    const pers = Buffer.alloc(16, 0);
    pers.write("UA_F4Jumble_H", 0, "ascii");
    pers[13] = round;
    const out = Buffer.allocUnsafe(outLen);
    return blake2b(outLen, null, null, pers).update(input).digest(out);
  };

  const hashG = (round: number, input: Buffer, outLen: number): Buffer => {
    const chunks: Buffer[] = [];
    const total = Math.ceil(outLen / 64);
    for (let j = 0; j < total; j++) {
      const pers = Buffer.alloc(16, 0);
      pers.write("UA_F4Jumble_G", 0, "ascii");
      pers[13] = round;
      pers.writeUInt16LE(j, 14);
      const out = Buffer.allocUnsafe(64);
      blake2b(64, null, null, pers).update(input).digest(out);
      chunks.push(out);
    }
    return Buffer.concat(chunks).subarray(0, outLen);
  };

  const xor = (a: Buffer, b: Buffer): Buffer => {
    const out = Buffer.allocUnsafe(a.length);
    for (let i = 0; i < a.length; i++) {
      out[i] = a[i]! ^ b[i]!;
    }
    return out;
  };

  left = xor(left, hashH(1, right, lL));
  right = xor(right, hashG(1, left, lR));
  left = xor(left, hashH(0, right, lL));
  right = xor(right, hashG(0, left, lR));
  return Buffer.concat([left, right]);
}

function readCompactSize(buf: Buffer, offset: number): { value: number; nextOffset: number } {
  if (offset >= buf.length) {
    throw new Error("Unexpected end of Unified Address receiver stream.");
  }
  const first = buf[offset]!;
  if (first < 0xfd) {
    return { value: first, nextOffset: offset + 1 };
  }
  if (first === 0xfd) {
    if (offset + 3 > buf.length) throw new Error("Invalid CompactSize in Unified Address.");
    return { value: buf.readUInt16LE(offset + 1), nextOffset: offset + 3 };
  }
  if (first === 0xfe) {
    if (offset + 5 > buf.length) throw new Error("Invalid CompactSize in Unified Address.");
    return { value: buf.readUInt32LE(offset + 1), nextOffset: offset + 5 };
  }
  throw new Error("Unsupported 64-bit CompactSize in Unified Address.");
}

/**
 * Decodes a Zcash Unified Address (`u1...` / `utest1...`) per ZIP-316 and extracts
 * any transparent P2PKH (`t1`/`tm`) or P2SH (`t3`/`t2`) receiver if present.
 */
export function decodeUnifiedAddressTransparentReceiver(
  address: string,
  expectedNetwork: ZcashNetwork
): string | null {
  const decoded = bech32m.decode(address.trim(), 1023);
  const expectedHrp = expectedNetwork === "testnet" ? "utest" : "u";
  if (decoded.prefix !== expectedHrp) {
    throw new Error(
      `Unified Address prefix '${decoded.prefix}' does not match ${expectedNetwork} (expected '${expectedHrp}').`
    );
  }

  const raw = Buffer.from(bech32m.fromWords(decoded.words));
  const padded = f4JumbleInv(raw);
  const tail = padded.subarray(padded.length - 16);
  const expectedTail = Buffer.alloc(16, 0);
  expectedTail.write(expectedHrp, 0, "ascii");
  if (!tail.equals(expectedTail)) {
    throw new Error("Invalid ZIP-316 Unified Address trailing padding.");
  }

  const utxoNet = expectedNetwork === "testnet" ? utxoLib.networks.zcashTest : utxoLib.networks.zcash;
  const end = padded.length - 16;
  let pos = 0;

  while (pos < end) {
    const typeRes = readCompactSize(padded, pos);
    const lenRes = readCompactSize(padded, typeRes.nextOffset);
    const dataStart = lenRes.nextOffset;
    const dataEnd = dataStart + lenRes.value;
    if (dataEnd > end) {
      throw new Error("Malformed receiver length in ZIP-316 Unified Address.");
    }

    const receiverData = padded.subarray(dataStart, dataEnd);
    if (typeRes.value === 0x00 && receiverData.length === 20) {
      return utxoLib.address.toBase58Check(receiverData, utxoNet.pubKeyHash, utxoNet);
    }
    if (typeRes.value === 0x01 && receiverData.length === 20) {
      return utxoLib.address.toBase58Check(receiverData, utxoNet.scriptHash, utxoNet);
    }
    pos = dataEnd;
  }

  return null;
}

export type ZcashAddressKind = "p2pkh" | "p2sh" | "unified" | "sapling";

export function validateZcashAddressForNetwork(
  address: string,
  network: ZcashNetwork
): { valid: boolean; kind?: ZcashAddressKind; error?: string } {
  const trimmed = address.trim();
  if (!trimmed) {
    return { valid: false, error: "Zcash address is required." };
  }

  const utxoNet = network === "testnet" ? utxoLib.networks.zcashTest : utxoLib.networks.zcash;

  // Transparent Base58Check (Testnet: tm / t2, Mainnet: t1 / t3)
  if (/^t[123m]/i.test(trimmed)) {
    const expectedPrefixes = network === "testnet" ? ["tm", "t2"] : ["t1", "t3"];
    const matchesNetworkPrefix = expectedPrefixes.some((prefix) =>
      trimmed.toLowerCase().startsWith(prefix)
    );
    if (!matchesNetworkPrefix) {
      return {
        valid: false,
        error: `Transparent address '${trimmed.slice(0, 6)}…' does not match Zcash ${network} (expected ${expectedPrefixes.join(" / ")}).`,
      };
    }

    try {
      const { version, hash } = utxoLib.address.fromBase58Check(trimmed, utxoNet);
      if (hash.length !== 20) {
        return { valid: false, error: "Invalid transparent Zcash address payload length." };
      }
      if (version === utxoNet.pubKeyHash) {
        return { valid: true, kind: "p2pkh" };
      }
      if (version === utxoNet.scriptHash) {
        return { valid: true, kind: "p2sh" };
      }
      return { valid: false, error: `Address version byte does not match Zcash ${network}.` };
    } catch {
      return { valid: false, error: "Invalid Base58Check checksum on transparent Zcash address." };
    }
  }

  // Unified Address (Testnet: utest1..., Mainnet: u1...)
  if (/^(?:utest1|u1)/i.test(trimmed)) {
    const isTestnetUa = trimmed.toLowerCase().startsWith("utest1");
    if ((network === "testnet") !== isTestnetUa) {
      return {
        valid: false,
        error: `Unified Address does not match Zcash ${network} (expected ${network === "testnet" ? "utest1..." : "u1..."}).`,
      };
    }
    try {
      decodeUnifiedAddressTransparentReceiver(trimmed, network);
      return { valid: true, kind: "unified" };
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : "Invalid ZIP-316 Unified Address.",
      };
    }
  }

  // Sapling Address (Testnet: ztestsapling1..., Mainnet: zs1...)
  if (/^(?:ztestsapling1|zs1)/i.test(trimmed)) {
    const isTestnetSapling = trimmed.toLowerCase().startsWith("ztestsapling1");
    if ((network === "testnet") !== isTestnetSapling) {
      return {
        valid: false,
        error: `Sapling address does not match Zcash ${network}.`,
      };
    }
    try {
      const dec = bech32.decode(trimmed, 256);
      const expectedHrp = network === "testnet" ? "ztestsapling" : "zs";
      if (dec.prefix !== expectedHrp) {
        return { valid: false, error: `Invalid Sapling HRP for ${network}.` };
      }
      return { valid: true, kind: "sapling" };
    } catch {
      return { valid: false, error: "Invalid Sapling Bech32 address." };
    }
  }

  return {
    valid: false,
    error: `Unsupported Zcash address format for ${network}.`,
  };
}

/**
 * Extracts a transparent P2PKH/P2SH address for `network`, decoding ZIP-316 Unified
 * Addresses when applicable. Returns `null` if the address has no transparent receiver.
 */
export function extractTransparentAddress(
  address: string,
  network: ZcashNetwork
): { transparentAddress: string | null; wasUnified: boolean; kind: ZcashAddressKind } {
  const check = validateZcashAddressForNetwork(address, network);
  if (!check.valid || !check.kind) {
    throw new Error(check.error || `Invalid Zcash ${network} address.`);
  }

  const trimmed = address.trim();
  if (check.kind === "p2pkh" || check.kind === "p2sh") {
    return { transparentAddress: trimmed, wasUnified: false, kind: check.kind };
  }

  if (check.kind === "unified") {
    const transparent = decodeUnifiedAddressTransparentReceiver(trimmed, network);
    return { transparentAddress: transparent, wasUnified: true, kind: "unified" };
  }

  return { transparentAddress: null, wasUnified: false, kind: "sapling" };
}

/**
 * Loads the Escrow Vault's signing keypair from WIF and verifies its derived
 * transparent address on the target network.
 */
export function loadVaultKeyPair(
  wif: string,
  network: ZcashNetwork,
  expectedVaultAddress?: string | null
): { keyPair: utxoLib.ECPairInterface; derivedAddress: string; scriptPubKey: Buffer } {
  const config = getZcashConfig(network);
  const trimmedWif = wif.trim();
  if (!trimmedWif) {
    throw new Error(`Missing ZCASH_${network.toUpperCase()}_VAULT_WIF.`);
  }

  let keyPair: utxoLib.ECPairInterface;
  try {
    keyPair = utxoLib.ECPair.fromWIF(trimmedWif, config.ecpairNetwork);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Invalid WIF format";
    throw new Error(
      `Invalid ZCASH_${network.toUpperCase()}_VAULT_WIF for ${network}: ${reason}.`
    );
  }

  const p2pkh = utxoLib.payments.p2pkh({ pubkey: keyPair.publicKey });
  if (!p2pkh.output) {
    throw new Error("Failed to derive P2PKH output script from vault public key.");
  }

  const derivedAddress = utxoLib.address.fromOutputScript(p2pkh.output, config.utxoNetwork);

  if (expectedVaultAddress) {
    const extracted = extractTransparentAddress(expectedVaultAddress, network);
    if (extracted.transparentAddress && extracted.transparentAddress !== derivedAddress) {
      throw new Error(
        `Configured ${network} vault WIF derives ${derivedAddress}, which does not match vault address ${extracted.transparentAddress}.`
      );
    }
  }

  return {
    keyPair,
    derivedAddress,
    scriptPubKey: p2pkh.output,
  };
}
