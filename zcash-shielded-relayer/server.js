import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const PORT = Number(process.env.PORT || 7860);
const ZINGO_BIN = process.env.ZINGO_BIN || "zingo-cli";
const RELAYER_TOKEN = (process.env.ZCASH_SHIELDED_RELAYER_TOKEN || "").trim();

function isDirWritable(dirPath) {
  const probeFile = path.join(dirPath, `.write-test-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(probeFile, "ok");
    fs.unlinkSync(probeFile);
    return true;
  } catch {
    return false;
  }
}

function resolveDataDir() {
  const preferred = (
    process.env.ZCASH_DATA_DIR ||
    process.env.ZINGO_DATA_DIR ||
    "/data/zcash"
  ).trim();
  const fallback = "/tmp/zcash";

  if (isDirWritable(preferred)) {
    return preferred;
  }
  console.warn(
    `[trustpay-shielded-relayer] ZCASH_DATA_DIR '${preferred}' is not writable; falling back to '${fallback}'`
  );
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

const DATA_DIR = resolveDataDir();
console.log(`[trustpay-shielded-relayer] using ZCASH_DATA_DIR: ${DATA_DIR}`);

const DEFAULT_SERVER_LISTS = {
  testnet: [
    "https://testnet.zec.rocks:443",
    "https://zaino.testnet.unsafe.zec.rocks:443",
    "https://testnet.lightwalletd.com:9067",
  ],
  mainnet: [
    "https://zec.rocks:443",
    "https://na.zec.rocks:443",
    "https://eu.zec.rocks:443",
    "https://mainnet.lightwalletd.com:9067",
  ],
};

function getServerCandidates(network) {
  const isTestnet = network === "testnet";
  const envMulti = (
    isTestnet
      ? process.env.ZCASH_TESTNET_LIGHTWALLETD_URLS
      : process.env.ZCASH_MAINNET_LIGHTWALLETD_URLS
  )
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean) || [];

  const envSingle = (
    isTestnet
      ? process.env.ZCASH_TESTNET_LIGHTWALLETD_URL
      : process.env.ZCASH_MAINNET_LIGHTWALLETD_URL
  )?.trim();

  const legacyDeadDefault = isTestnet
    ? "https://testnet.lightwalletd.com:9067"
    : "https://mainnet.lightwalletd.com:9067";

  const ordered = [];
  for (const url of envMulti) ordered.push(url);
  if (envSingle && envSingle !== legacyDeadDefault) {
    ordered.push(envSingle);
  }
  for (const url of DEFAULT_SERVER_LISTS[network]) {
    ordered.push(url);
  }
  if (envSingle === legacyDeadDefault) {
    ordered.push(envSingle);
  }

  return [...new Set(ordered)];
}

const serverCandidates = {
  testnet: getServerCandidates("testnet"),
  mainnet: getServerCandidates("mainnet"),
};

const activeServerIndex = {
  testnet: 0,
  mainnet: 0,
};

const EXPLORER_BASES = {
  testnet:
    (process.env.ZCASH_TESTNET_EXPLORER_URL || "https://testnet.zcashexplorer.app/transactions").replace(
      /\/$/,
      ""
    ),
  mainnet:
    (process.env.ZCASH_MAINNET_EXPLORER_URL || "https://mainnet.zcashexplorer.app/transactions").replace(
      /\/$/,
      ""
    ),
};

const COMMAND_TIMEOUT_MS = Number(process.env.ZINGO_CMD_TIMEOUT_MS || 45_000);
const INITIAL_SYNC_TIMEOUT_MS = Number(process.env.ZINGO_INITIAL_SYNC_TIMEOUT_MS || 900_000);
const INCREMENTAL_SYNC_TIMEOUT_MS = Number(process.env.ZINGO_INCREMENTAL_SYNC_TIMEOUT_MS || 45_000);
const SYNC_INTERVAL_MS = Number(process.env.ZINGO_SYNC_INTERVAL_MS || 15_000);
const ZIP317_FEE_ZATOSHIS = Number(process.env.ZCASH_MINER_FEE_ZATOSHIS || 10_000);

// Per-network mutex queue so two zingo-cli processes NEVER run concurrently on the same data dir
const networkQueues = {
  testnet: Promise.resolve(),
  mainnet: Promise.resolve(),
};

const syncScheduled = {
  testnet: false,
  mainnet: false,
};

function createEmptyCache(network) {
  const seedEnv =
    network === "testnet"
      ? process.env.ZCASH_TESTNET_VAULT_SEED
      : process.env.ZCASH_MAINNET_VAULT_SEED;
  const networkDir = path.join(DATA_DIR, network);
  return {
    configured: Boolean(seedEnv && seedEnv.trim()),
    dataDir: networkDir,
    walletPersisted: hasPersistedWallet(networkDir),
    initialized: false,
    synced: false,
    isSyncing: false,
    syncStartedAt: null,
    syncStartedMs: 0,
    syncDurationMs: null,
    syncProgress: null,
    lastProgressLogMs: 0,
    lastSyncedAt: null,
    lastSyncedMs: 0,
    blockHeight: null,
    lightwalletdUrl: serverCandidates[network][0],
    lastError: null,
    lastOutputSnippet: "",
    addresses: {
      unifiedAddress: null,
      saplingAddress: null,
      transparentAddress: null,
    },
    balances: {
      spendableShieldedZatoshis: 0,
      totalShieldedZatoshis: 0,
      spendableTransparentZatoshis: 0,
      raw: {},
    },
    transactions: [],
  };
}

const walletCache = {
  testnet: createEmptyCache("testnet"),
  mainnet: createEmptyCache("mainnet"),
};

function enqueueNetworkTask(network, fn) {
  const previous = networkQueues[network] || Promise.resolve();
  const next = previous.then(fn, fn);
  networkQueues[network] = next.catch(() => {});
  return next;
}

function getNetworkConfig(network) {
  if (network !== "testnet" && network !== "mainnet") {
    throw new Error("Invalid network. Expected 'testnet' or 'mainnet'.");
  }

  const isTestnet = network === "testnet";
  const seed = (
    isTestnet ? process.env.ZCASH_TESTNET_VAULT_SEED : process.env.ZCASH_MAINNET_VAULT_SEED
  )?.trim();
  const birthdayRaw = (
    isTestnet ? process.env.ZCASH_TESTNET_VAULT_BIRTHDAY : process.env.ZCASH_MAINNET_VAULT_BIRTHDAY
  )?.trim();
  const candidates = serverCandidates[network];
  const idx = activeServerIndex[network] % candidates.length;
  const server = candidates[idx] || DEFAULT_SERVER_LISTS[network][0];

  const dataDir = path.join(DATA_DIR, network);
  const birthday = birthdayRaw && /^\d+$/.test(birthdayRaw) ? birthdayRaw : undefined;

  return {
    network,
    chain: network,
    seed: seed || null,
    birthday,
    server,
    dataDir,
  };
}

function isGrpcTransportError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  return /failed to create lightclient|transport error|deadline has elapsed|grpc client error|connection refused|timed out|unavailable|tonic|hyper/i.test(
    msg
  );
}

function rotateLightwalletdServer(network) {
  const candidates = serverCandidates[network];
  const prevIdx = activeServerIndex[network];
  const nextIdx = (prevIdx + 1) % candidates.length;
  activeServerIndex[network] = nextIdx;
  const nextUrl = candidates[nextIdx];
  walletCache[network].lightwalletdUrl = nextUrl;
  return nextUrl;
}

function validateAddressForNetwork(address, network) {
  if (typeof address !== "string") return { valid: false, shielded: false };
  const trimmed = address.trim();
  if (network === "testnet") {
    if (/^(?:utest1|ztestsapling1)[a-z0-9]{20,}$/i.test(trimmed)) {
      return { valid: true, shielded: true };
    }
    if (/^(?:tm|t2)[a-z0-9]{20,}$/i.test(trimmed)) {
      return { valid: true, shielded: false };
    }
    return { valid: false, shielded: false };
  }

  if (/^(?:u1|zs1)[a-z0-9]{20,}$/i.test(trimmed)) {
    return { valid: true, shielded: true };
  }
  if (/^(?:t1|t3)[a-z0-9]{20,}$/i.test(trimmed)) {
    return { valid: true, shielded: false };
  }
  return { valid: false, shielded: false };
}

function hasPersistedWallet(dataDir) {
  try {
    if (!fs.existsSync(dataDir)) return false;
    const files = fs.readdirSync(dataDir);
    return files.some((name) => /wallet\.dat/i.test(name));
  } catch {
    return false;
  }
}

const ANSI_ESCAPE_RE = new RegExp("\\u001b\\[[0-9;?]*[A-Za-z]", "g");

function stripAnsiAndControl(text) {
  return String(text || "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r+/g, "\n");
}

function formatOutputSnippet(rawOutput) {
  const clean = stripAnsiAndControl(rawOutput).trim();
  if (!clean) return "";
  return clean.length > 300 ? clean.slice(-300) : clean;
}

function normalizeBatchStdin(stdinCommands) {
  const base = typeof stdinCommands === "string" ? stdinCommands.replace(/\r\n/g, "\n").trimEnd() : "";
  if (!base) return "quit\n";
  if (/(?:^|\n)quit\s*$/i.test(base)) {
    return `${base}\n`;
  }
  return `${base}\nquit\n`;
}

function parseSyncProgress(cleanText) {
  if (!cleanText) return null;
  const pctMatches = [...cleanText.matchAll(/"percentage_total_blocks_scanned"\s*:\s*([\d.]+)/gi)];
  const genericPctMatches = [...cleanText.matchAll(/\b(\d{1,3}(?:\.\d+)?)\s*%/g)];
  const scannedMatches = [...cleanText.matchAll(/"(?:scanned_blocks|synced_blocks)"\s*:\s*(\d+)/gi)];
  const totalMatches = [...cleanText.matchAll(/"total_blocks"\s*:\s*(\d+)/gi)];
  const heightMatches = [
    ...cleanText.matchAll(/"(?:synced_to_height|current_block|height|latest_block_height)"\s*:\s*(\d+)/gi),
  ];

  const percent =
    pctMatches.length > 0
      ? Number(pctMatches[pctMatches.length - 1][1])
      : genericPctMatches.length > 0
      ? Number(genericPctMatches[genericPctMatches.length - 1][1])
      : null;
  const scannedBlocks =
    scannedMatches.length > 0 ? Number(scannedMatches[scannedMatches.length - 1][1]) : null;
  const totalBlocks =
    totalMatches.length > 0 ? Number(totalMatches[totalMatches.length - 1][1]) : null;
  const currentBlock =
    heightMatches.length > 0 ? Number(heightMatches[heightMatches.length - 1][1]) : null;

  if (percent === null && scannedBlocks === null && totalBlocks === null && currentBlock === null) {
    return null;
  }

  return {
    percent: Number.isFinite(percent) ? Number(percent.toFixed(2)) : null,
    scannedBlocks: Number.isFinite(scannedBlocks) ? scannedBlocks : null,
    totalBlocks: Number.isFinite(totalBlocks) ? totalBlocks : null,
    currentBlock: Number.isFinite(currentBlock) && currentBlock > 0 ? currentBlock : null,
  };
}

function recordOutputSnippet(network, stdout, stderr) {
  if (!network || !walletCache[network]) return;
  const cache = walletCache[network];
  const combined = stripAnsiAndControl([stdout, stderr].filter(Boolean).join("\n"));
  const snippet = formatOutputSnippet(combined);
  if (snippet) {
    cache.lastOutputSnippet = snippet;
  }
  const progress = parseSyncProgress(combined);
  if (progress) {
    cache.syncProgress = progress;
    if (progress.currentBlock && (!cache.blockHeight || progress.currentBlock > cache.blockHeight)) {
      cache.blockHeight = progress.currentBlock;
    }
    const now = Date.now();
    if (now - cache.lastProgressLogMs >= 10_000) {
      cache.lastProgressLogMs = now;
      console.log(
        `[trustpay-shielded-relayer] ${network} sync progress:`,
        JSON.stringify(progress)
      );
    }
  }
}

function runZingoCli(
  args,
  { stdinCommands, timeoutMs = COMMAND_TIMEOUT_MS, env = process.env, network = null } = {}
) {
  return new Promise((resolve, reject) => {
    const child = spawn(ZINGO_BIN, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const batchInput = normalizeBatchStdin(stdinCommands);

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited
        }
        recordOutputSnippet(network, stdout, stderr);
        reject(new Error(`zingo-cli timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      recordOutputSnippet(network, stdout, stderr);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      recordOutputSnippet(network, stdout, stderr);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        recordOutputSnippet(network, stdout, stderr);
        reject(err);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        recordOutputSnippet(network, stdout, stderr);
        if (code !== 0) {
          const detail = formatOutputSnippet(stderr || stdout) || `signal ${signal || "unknown"}`;
          reject(new Error(`zingo-cli exited ${code ?? "null"}: ${detail}`));
        } else {
          resolve({ stdout, stderr });
        }
      }
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write(batchInput);
      child.stdin.end();
    }
  });
}

function extractJsonPayload(rawOutput) {
  const trimmed = rawOutput.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip ANSI / sync progress lines and parse the last JSON object or array
  }

  const lines = trimmed.split(/\r?\n/);
  for (let start = lines.length - 1; start >= 0; start--) {
    const line = lines[start].trim();
    if (line.startsWith("{") || line.startsWith("[")) {
      const candidate = lines.slice(start).join("\n");
      try {
        return JSON.parse(candidate);
      } catch {
        // Keep scanning backward
      }
    }
  }

  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  const starts = [firstObj, firstArr].filter((i) => i >= 0);
  if (starts.length > 0) {
    const startIdx = Math.min(...starts);
    const endIdx = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
    if (endIdx > startIdx) {
      try {
        return JSON.parse(trimmed.slice(startIdx, endIdx + 1));
      } catch {
        return null;
      }
    }
  }

  return null;
}

async function probeTipHeightFromLightwalletd(network, serverUrl) {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), `zingo-tip-${network}-`));
  try {
    const out = await runZingoCli(
      ["--chain", network, "--server", serverUrl, "--data-dir", probeDir, "--nosync"],
      {
        stdinCommands: "info\nquit\n",
        timeoutMs: Math.min(20_000, COMMAND_TIMEOUT_MS),
        network,
      }
    );
    const tipMatch = out.stdout.match(/"latest_block_height"\s*:\s*(\d+)/i);
    if (tipMatch) {
      const tipHeight = Number(tipMatch[1]);
      if (Number.isFinite(tipHeight) && tipHeight > 1000) {
        return String(Math.max(1, tipHeight - 200));
      }
    }
    const parsed = extractJsonPayload(out.stdout);
    const height = parseBlockHeight(parsed, out.stdout);
    if (height && height > 1000) {
      return String(Math.max(1, height - 200));
    }
    return null;
  } catch (err) {
    if (isGrpcTransportError(err)) {
      throw err;
    }
    return null;
  } finally {
    try {
      fs.rmSync(probeDir, { recursive: true, force: true });
    } catch {
      // Ignore temp probe cleanup errors
    }
  }
}

async function ensureWalletInitialized(network) {
  const cfg = getNetworkConfig(network);
  fs.mkdirSync(cfg.dataDir, { recursive: true });

  const buildBaseArgs = (serverUrl) => [
    "--chain",
    cfg.chain,
    "--server",
    serverUrl,
    "--data-dir",
    cfg.dataDir,
  ];

  if (!hasPersistedWallet(cfg.dataDir)) {
    if (!cfg.seed) {
      throw new Error(
        `Wallet for ${network} is not initialized and ZCASH_${network.toUpperCase()}_VAULT_SEED is missing.`
      );
    }

    const candidates = serverCandidates[network];
    let lastErr = null;
    for (let attempt = 0; attempt < candidates.length; attempt++) {
      const serverUrl = getNetworkConfig(network).server;
      walletCache[network].lightwalletdUrl = serverUrl;
      const attemptBaseArgs = buildBaseArgs(serverUrl);
      const childEnv = { ...process.env, ZINGO_SEED: cfg.seed };

      try {
        // Preserve explicitly configured ZCASH_*_VAULT_BIRTHDAY verbatim; only query tip if unset
        const initialBirthday =
          cfg.birthday || (await probeTipHeightFromLightwalletd(network, serverUrl));
        const birthdayArgs = initialBirthday ? ["--birthday", initialBirthday] : [];

        try {
          await runZingoCli(["--nosync", ...attemptBaseArgs, ...birthdayArgs], {
            env: childEnv,
            stdinCommands: "addresses\nsave\nquit\n",
            network,
          });
          lastErr = null;
          break;
        } catch (err1) {
          try {
            await runZingoCli(
              [...attemptBaseArgs, "--nosync", "--seed", cfg.seed, ...birthdayArgs],
              { stdinCommands: "save\nquit\n", network }
            );
            lastErr = null;
            break;
          } catch (err2) {
            throw err2 || err1;
          }
        }
      } catch (err) {
        lastErr = err;
        if (!isGrpcTransportError(lastErr) || attempt === candidates.length - 1) {
          throw lastErr;
        }
        const nextUrl = rotateLightwalletdServer(network);
        console.warn(
          `[trustpay-shielded-relayer] ${network} init gRPC error on ${serverUrl}; rotating to ${nextUrl}`
        );
      }
    }
    if (lastErr) throw lastErr;
  }

  walletCache[network].initialized = true;
  const activeCfg = getNetworkConfig(network);
  return { cfg: activeCfg, baseArgs: buildBaseArgs(activeCfg.server) };
}

async function execWalletCommand(
  network,
  commandArgs,
  {
    nosync = false,
    waitsync = false,
    includeSave = false,
    extraCommands = [],
    timeoutMs = COMMAND_TIMEOUT_MS,
  } = {}
) {
  const { baseArgs } = await ensureWalletInitialized(network);
  const sessionFlags = [];
  if (nosync) sessionFlags.push("--nosync");
  else if (waitsync) sessionFlags.push("--waitsync");

  const fullArgs = [...sessionFlags, ...baseArgs];
  const cmdLine = commandArgs
    .map((a) => (/[\s"\\]/.test(a) ? JSON.stringify(a) : a))
    .join(" ");
  const lines = [cmdLine, ...extraCommands.filter(Boolean)];
  if (includeSave) lines.push("save");
  const batchCommands = `${lines.join("\n")}\nquit\n`;

  try {
    const res = await runZingoCli(fullArgs, { stdinCommands: batchCommands, timeoutMs, network });
    if (/^\s*(?:unknown|unrecognized)\s+command/im.test(`${res.stdout}\n${res.stderr}`)) {
      throw new Error(
        `zingo-cli rejected command '${cmdLine}': ${formatOutputSnippet(res.stdout || res.stderr)}`
      );
    }
    return res;
  } catch (batchErr) {
    if (/timed out/i.test(batchErr?.message || "")) {
      throw batchErr;
    }
    try {
      return await runZingoCli([...fullArgs, ...commandArgs], {
        stdinCommands: includeSave ? "save\nquit\n" : "quit\n",
        timeoutMs,
        network,
      });
    } catch {
      throw batchErr;
    }
  }
}

async function syncWallet(network, { timeoutMs = INCREMENTAL_SYNC_TIMEOUT_MS } = {}) {
  try {
    await execWalletCommand(network, ["sync", "run"], {
      nosync: true,
      extraCommands: ["sync poll"],
      includeSave: true,
      timeoutMs,
    });
  } catch (err) {
    if (/timed out/i.test(err?.message || "")) {
      throw err;
    }
    await execWalletCommand(network, ["sync"], {
      waitsync: true,
      includeSave: true,
      timeoutMs,
    });
  }
}

function parseBalances(balanceJson) {
  const b = balanceJson || {};
  const orchardSpendable = Number(
    b.spendable_orchard_balance ?? b.confirmed_orchard_balance ?? b.orchard_balance ?? 0
  );
  const saplingSpendable = Number(
    b.spendable_sapling_balance ??
      b.confirmed_sapling_balance ??
      b.verified_sapling_balance ??
      b.sapling_balance ??
      0
  );
  const transparentSpendable = Number(
    b.confirmed_transparent_balance ?? b.transparent_balance ?? 0
  );
  const unconfirmedOrchard = Number(b.unconfirmed_orchard_balance ?? 0);
  const unconfirmedSapling = Number(b.unconfirmed_sapling_balance ?? b.unverified_sapling_balance ?? 0);

  return {
    spendableShieldedZatoshis: orchardSpendable + saplingSpendable,
    totalShieldedZatoshis:
      Number(b.total_orchard_balance ?? orchardSpendable + unconfirmedOrchard) +
      Number(b.total_sapling_balance ?? saplingSpendable + unconfirmedSapling),
    spendableTransparentZatoshis: transparentSpendable,
    raw: b,
  };
}

function parseAddresses(addressesJson, rawStdout, network) {
  let unifiedAddress = null;
  let saplingAddress = null;
  let transparentAddress = null;

  const list = Array.isArray(addressesJson)
    ? addressesJson
    : addressesJson && Array.isArray(addressesJson.addresses)
    ? addressesJson.addresses
    : [];

  for (const entry of list) {
    if (typeof entry === "string") {
      if (/^(?:utest1|u1)/i.test(entry) && !unifiedAddress) unifiedAddress = entry;
      if (/^(?:ztestsapling1|zs1)/i.test(entry) && !saplingAddress) saplingAddress = entry;
      if (/^(?:tm|t2|t1|t3)/i.test(entry) && !transparentAddress) transparentAddress = entry;
      continue;
    }
    if (entry && typeof entry === "object") {
      const encoded = entry.encoded_address || entry.address || entry.ua;
      if (typeof encoded === "string") {
        if (/^(?:utest1|u1)/i.test(encoded) && !unifiedAddress) unifiedAddress = encoded;
        if (/^(?:ztestsapling1|zs1)/i.test(encoded) && !saplingAddress) saplingAddress = encoded;
        if (/^(?:tm|t2|t1|t3)/i.test(encoded) && !transparentAddress) transparentAddress = encoded;
      }
      if (entry.receivers && typeof entry.receivers === "object") {
        if (typeof entry.receivers.sapling === "string" && !saplingAddress) {
          saplingAddress = entry.receivers.sapling;
        }
        if (typeof entry.receivers.transparent === "string" && !transparentAddress) {
          transparentAddress = entry.receivers.transparent;
        }
      }
    }
  }

  if (!unifiedAddress) {
    const uaRegex = network === "testnet" ? /utest1[a-z0-9]{40,}/i : /u1[a-z0-9]{40,}/i;
    const match = rawStdout.match(uaRegex);
    if (match) unifiedAddress = match[0];
  }
  if (!saplingAddress) {
    const sapRegex = network === "testnet" ? /ztestsapling1[a-z0-9]{40,}/i : /zs1[a-z0-9]{40,}/i;
    const match = rawStdout.match(sapRegex);
    if (match) saplingAddress = match[0];
  }
  if (!transparentAddress) {
    const tRegex = network === "testnet" ? /(?:tm|t2)[a-z0-9]{25,}/i : /(?:t1|t3)[a-z0-9]{25,}/i;
    const match = rawStdout.match(tRegex);
    if (match) transparentAddress = match[0];
  }

  return { unifiedAddress, saplingAddress, transparentAddress };
}

function extractTxidFromOutput(rawStdout, parsedJson) {
  if (parsedJson) {
    if (typeof parsedJson === "string" && /^[a-f0-9]{64}$/i.test(parsedJson.trim())) {
      return parsedJson.trim().toLowerCase();
    }
    if (Array.isArray(parsedJson)) {
      for (const item of parsedJson) {
        const found = extractTxidFromOutput("", item);
        if (found) return found;
      }
    }
    if (typeof parsedJson === "object") {
      const candidates = [
        parsedJson.txid,
        parsedJson.transaction_id,
        parsedJson.txids?.[0],
        parsedJson.result,
      ];
      for (const c of candidates) {
        if (typeof c === "string" && /^[a-f0-9]{64}$/i.test(c.trim())) {
          return c.trim().toLowerCase();
        }
      }
    }
  }

  const match = rawStdout.match(/\b([a-f0-9]{64})\b/i);
  return match ? match[1].toLowerCase() : null;
}

function normalizeTransactions(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.transactions)) return parsed.transactions;
  if (Array.isArray(parsed.transaction_summaries)) return parsed.transaction_summaries;
  if (Array.isArray(parsed.notes)) return parsed.notes;
  if (Array.isArray(parsed.orchard_notes) || Array.isArray(parsed.sapling_notes)) {
    return [...(parsed.orchard_notes || []), ...(parsed.sapling_notes || [])];
  }
  return [];
}

function parseBlockHeight(parsed, rawStdout) {
  if (typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  if (parsed && typeof parsed === "object") {
    const candidate =
      parsed.height ??
      parsed.block_height ??
      parsed.latest_block_height ??
      parsed.synced_to_height ??
      parsed.scan_targets?.end_height;
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  const match = rawStdout.match(/"(?:height|block_height|latest_block_height)"\s*:\s*(\d+)/i);
  return match ? Number(match[1]) : null;
}

async function readWalletStateIntoCache(network) {
  const cache = walletCache[network];

  if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  const balOut = await execWalletCommand(network, ["balance"], { nosync: true });
  cache.balances = parseBalances(extractJsonPayload(balOut.stdout));

  let entries = [];
  for (const cmd of [["summaries"], ["list"], ["notes"]]) {
    try {
      const out = await execWalletCommand(network, cmd, { nosync: true });
      const parsed = extractJsonPayload(out.stdout);
      const items = normalizeTransactions(parsed);
      if (items.length > 0) {
        entries = items;
        break;
      }
    } catch {
      // Try next command supported by this zingo-cli version
    }
  }
  cache.transactions = entries;

  for (const hCmd of [["height"], ["sync", "status"]]) {
    try {
      const out = await execWalletCommand(network, hCmd, { nosync: true });
      const h = parseBlockHeight(extractJsonPayload(out.stdout), out.stdout);
      if (h) {
        cache.blockHeight = h;
        break;
      }
    } catch {
      // Ignore if unsupported
    }
  }
}

async function syncWalletWithFallback(network, { timeoutMs = INCREMENTAL_SYNC_TIMEOUT_MS } = {}) {
  const candidates = serverCandidates[network];
  let lastErr = null;

  for (let attempt = 0; attempt < candidates.length; attempt++) {
    const currentUrl = getNetworkConfig(network).server;
    walletCache[network].lightwalletdUrl = currentUrl;
    try {
      await syncWallet(network, { timeoutMs });
      return currentUrl;
    } catch (err) {
      lastErr = err;
      if (!isGrpcTransportError(err) || attempt === candidates.length - 1) {
        throw err;
      }
      const nextUrl = rotateLightwalletdServer(network);
      console.warn(
        `[trustpay-shielded-relayer] ${network} gRPC error on ${currentUrl}; rotating to ${nextUrl}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  throw lastErr || new Error(`All lightwalletd endpoints failed for ${network}.`);
}

async function syncAndRefreshCache(network) {
  const cache = walletCache[network];
  if (!cache.configured) return;

  const cfg = getNetworkConfig(network);
  const walletExistedBeforeSync = hasPersistedWallet(cfg.dataDir);
  const syncTimeoutMs = walletExistedBeforeSync
    ? INCREMENTAL_SYNC_TIMEOUT_MS
    : INITIAL_SYNC_TIMEOUT_MS;

  cache.dataDir = cfg.dataDir;
  cache.walletPersisted = walletExistedBeforeSync;
  cache.isSyncing = true;
  cache.syncStartedMs = Date.now();
  cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
  cache.syncDurationMs = 0;
  try {
    await enqueueNetworkTask(network, async () => {
      await ensureWalletInitialized(network);
      await syncWalletWithFallback(network, { timeoutMs: syncTimeoutMs });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      cache.synced = true;
      cache.lastSyncedAt = new Date().toISOString();
      cache.lastSyncedMs = Date.now();
      cache.lastError = null;
    });
  } catch (err) {
    cache.lastError = err instanceof Error ? err.message : String(err);
    console.warn(`[trustpay-shielded-relayer] ${network} background sync warning:`, cache.lastError);
  } finally {
    cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
    cache.syncDurationMs = cache.syncStartedMs ? Date.now() - cache.syncStartedMs : null;
    cache.isSyncing = false;
    syncScheduled[network] = false;
  }
}

function triggerBackgroundSync(network) {
  const cache = walletCache[network];
  if (!cache?.configured || cache.isSyncing || syncScheduled[network]) {
    return;
  }
  syncScheduled[network] = true;
  void syncAndRefreshCache(network);
}

function findMatchingDepositInCache(network, { expectedZats, cleanTxid, expectedMemo, tolerance, minConfirmations }) {
  const cache = walletCache[network];
  for (const entry of cache.transactions) {
    const entryTxid = String(entry.txid || entry.transaction_id || "").toLowerCase();
    const kind = String(entry.kind || entry.tx_type || "").toLowerCase();
    if (kind && /sent|outgoing/.test(kind)) continue;

    const valueZats = Number(
      entry.value ??
        entry.amount ??
        entry.received_amount ??
        entry.orchard_value ??
        entry.sapling_value ??
        0
    );
    const confirmations = Number(
      entry.confirmations ?? (entry.unconfirmed === true || entry.status === "pending" ? 0 : 1)
    );
    const entryMemos = Array.isArray(entry.memos)
      ? entry.memos.map(String).join(" ")
      : String(entry.memo || "");

    if (cleanTxid && entryTxid !== cleanTxid) continue;
    if (expectedMemo && !cleanTxid && !entryMemos.includes(String(expectedMemo))) continue;

    if (expectedZats > 0 && valueZats < expectedZats - tolerance) {
      if (cleanTxid) {
        return {
          verified: false,
          found: true,
          txid: entryTxid,
          receivedZatoshis: valueZats,
          confirmations,
          error: `Underpaid shielded deposit: received ${valueZats} zatoshis, expected ${expectedZats} zatoshis.`,
        };
      }
      continue;
    }

    if (confirmations < minConfirmations) {
      return {
        verified: false,
        found: true,
        txid: entryTxid,
        receivedZatoshis: valueZats,
        confirmations,
        error: `Deposit seen (${confirmations}/${minConfirmations} confirmations).`,
      };
    }

    if (entryTxid) {
      return {
        verified: true,
        found: true,
        txid: entryTxid,
        receivedZatoshis: valueZats,
        confirmations,
        network,
      };
    }
  }
  return null;
}

function checkBearerAuth(req, res, next) {
  if (!RELAYER_TOKEN) {
    return res.status(500).json({
      success: false,
      error: "Relayer misconfigured: ZCASH_SHIELDED_RELAYER_TOKEN is not set.",
    });
  }
  const auth = req.headers.authorization || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ success: false, error: "Missing Bearer token." });
  }
  const provided = Buffer.from(match[1].trim(), "utf8");
  const expected = Buffer.from(RELAYER_TOKEN, "utf8");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return res.status(403).json({ success: false, error: "Invalid Bearer token." });
  }
  return next();
}

const app = express();
app.use(express.json({ limit: "256kb" }));

function formatNetworkHealth(cache) {
  const liveDuration =
    cache.isSyncing && cache.syncStartedMs
      ? Date.now() - cache.syncStartedMs
      : cache.syncDurationMs;
  return {
    configured: cache.configured,
    dataDir: cache.dataDir,
    walletPersisted: cache.walletPersisted,
    initialized: cache.initialized,
    synced: cache.synced,
    isSyncing: cache.isSyncing,
    syncStartedAt: cache.syncStartedAt,
    syncDurationMs: liveDuration,
    syncProgress: cache.syncProgress,
    lastSyncedAt: cache.lastSyncedAt,
    blockHeight: cache.blockHeight,
    lightwalletdUrl: cache.lightwalletdUrl,
    lastError: cache.lastError,
    lastOutputSnippet: cache.lastOutputSnippet || "",
  };
}

// Fast < 5ms health endpoint with zero blocking zingo-cli execution
app.get("/health", (_req, res) => {
  const configuredCaches = Object.values(walletCache).filter((c) => c.configured);
  const allSynced =
    configuredCaches.length > 0 && configuredCaches.every((c) => c.synced);
  const latestSyncedAt =
    configuredCaches
      .map((c) => c.lastSyncedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;
  const activeBlockHeight =
    walletCache.testnet.blockHeight ?? walletCache.mainnet.blockHeight ?? null;

  const activeCache = walletCache.testnet.configured
    ? walletCache.testnet
    : walletCache.mainnet;
  const activeHealth = formatNetworkHealth(activeCache);

  res.json({
    ok: true,
    service: "trustpay-zcash-shielded-relayer",
    dataDir: DATA_DIR,
    walletPersisted: activeHealth.walletPersisted,
    synced: allSynced,
    syncStartedAt: activeHealth.syncStartedAt,
    syncDurationMs: activeHealth.syncDurationMs,
    syncProgress: activeHealth.syncProgress,
    lastSyncedAt: latestSyncedAt,
    blockHeight: activeBlockHeight,
    lightwalletdUrl: activeHealth.lightwalletdUrl,
    lastOutputSnippet: activeHealth.lastOutputSnippet,
    networks: {
      testnet: formatNetworkHealth(walletCache.testnet),
      mainnet: formatNetworkHealth(walletCache.mainnet),
    },
  });
});

app.use("/api", checkBearerAuth);

// Fast cached vault info (< 5ms once initialized)
app.get("/api/vault-info", async (req, res) => {
  const network = req.query.network === "mainnet" ? "mainnet" : "testnet";
  const cache = walletCache[network];

  if (!cache.configured) {
    return res.status(400).json({
      success: false,
      error: `ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`,
    });
  }

  if (Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
    triggerBackgroundSync(network);
  }

  if (cache.addresses.unifiedAddress) {
    return res.json({
      success: true,
      network,
      synced: cache.synced,
      isSyncing: cache.isSyncing,
      lastSyncedAt: cache.lastSyncedAt,
      blockHeight: cache.blockHeight,
      ...cache.addresses,
      ...cache.balances,
    });
  }

  // First boot: quickly read address without blocking on full chain sync
  try {
    const result = await enqueueNetworkTask(network, async () => {
      await ensureWalletInitialized(network);
      if (!cache.addresses.unifiedAddress) {
        const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
        cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
      }
      return {
        success: true,
        network,
        synced: cache.synced,
        isSyncing: cache.isSyncing,
        lastSyncedAt: cache.lastSyncedAt,
        blockHeight: cache.blockHeight,
        ...cache.addresses,
        ...cache.balances,
      };
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// Non-blocking deposit verification reading from cached background-synced wallet state (< 50ms)
async function handleVerifyDeposit(req, res) {
  const {
    network: rawNetwork,
    expectedAmountZatoshis,
    txid: rawTxid,
    memo: expectedMemo,
    toleranceZatoshis = 1000,
    minConfirmations = Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS || 0),
  } = req.body || {};

  const network = rawNetwork === "mainnet" ? "mainnet" : "testnet";
  const cache = walletCache[network];

  if (!cache.configured) {
    return res.status(400).json({
      ok: false,
      success: false,
      verified: false,
      found: false,
      error: `ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`,
    });
  }

  const expectedZats = Number(expectedAmountZatoshis || 0);
  const tolerance = Math.max(0, Number(toleranceZatoshis || 0));
  const cleanTxid = typeof rawTxid === "string" && rawTxid.trim() ? rawTxid.trim().toLowerCase() : null;

  // Refresh in background if cache is older than 15 seconds (never block the HTTP response)
  if (!cache.synced || Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
    triggerBackgroundSync(network);
  }

  const match = findMatchingDepositInCache(network, {
    expectedZats,
    cleanTxid,
    expectedMemo,
    tolerance,
    minConfirmations,
  });

  if (match) {
    return res.json({
      ok: true,
      success: true,
      ...match,
      syncing: cache.isSyncing,
      lastSyncedAt: cache.lastSyncedAt,
      blockHeight: cache.blockHeight,
    });
  }

  // Relayer still doing initial startup sync (or currently syncing with empty/unmatched cache)
  if (!cache.synced || cache.isSyncing) {
    return res.json({
      ok: true,
      success: true,
      verified: false,
      found: false,
      syncing: true,
      retryAfterMs: 5000,
      network,
      lastSyncedAt: cache.lastSyncedAt,
      blockHeight: cache.blockHeight,
    });
  }

  return res.json({
    ok: true,
    success: true,
    verified: false,
    found: false,
    syncing: false,
    network,
    lastSyncedAt: cache.lastSyncedAt,
    blockHeight: cache.blockHeight,
    error: cleanTxid
      ? `Shielded transaction ${cleanTxid.slice(0, 12)}… was not received by the ${network} Escrow Vault.`
      : "No matching incoming shielded deposit detected yet.",
  });
}

app.post("/api/verify-deposit", handleVerifyDeposit);
app.post("/verify-deposit", checkBearerAuth, handleVerifyDeposit);

async function handleRelease(req, res) {
  const { network: rawNetwork, orderId, toAddress, amountZatoshis, memo } = req.body || {};
  const network = rawNetwork === "mainnet" ? "mainnet" : rawNetwork === "testnet" ? "testnet" : null;

  if (!network) {
    return res.status(400).json({ success: false, error: "network must be 'testnet' or 'mainnet'." });
  }

  const addrCheck = validateAddressForNetwork(toAddress, network);
  if (!addrCheck.valid) {
    return res.status(400).json({
      success: false,
      error: `Invalid Zcash ${network} recipient address: ${String(toAddress || "")}`,
    });
  }

  const payoutZats = Math.round(Number(amountZatoshis));
  if (!Number.isFinite(payoutZats) || payoutZats <= 0) {
    return res.status(400).json({
      success: false,
      error: "amountZatoshis must be a positive integer.",
    });
  }

  try {
    const result = await enqueueNetworkTask(network, async () => {
      await syncWalletWithFallback(network);
      await readWalletStateIntoCache(network);

      const balances = walletCache[network].balances;
      const spendableTotal =
        balances.spendableShieldedZatoshis + balances.spendableTransparentZatoshis;

      if (balances.spendableShieldedZatoshis < payoutZats + ZIP317_FEE_ZATOSHIS) {
        if (spendableTotal >= payoutZats + ZIP317_FEE_ZATOSHIS) {
          await execWalletCommand(network, ["shield", "all"], { waitsync: true });
          await syncWalletWithFallback(network);
          await readWalletStateIntoCache(network);
        } else {
          throw new Error(
            `Insufficient spendable shielded balance on ${network}: need ${payoutZats + ZIP317_FEE_ZATOSHIS} zatoshis, have ${balances.spendableShieldedZatoshis} shielded zatoshis.`
          );
        }
      }

      const recipient = toAddress.trim();
      const memoArg =
        addrCheck.shielded && typeof memo === "string" && memo.trim()
          ? memo.trim().slice(0, 500)
          : addrCheck.shielded && orderId
          ? `TrustPay Escrow Payout (${orderId})`
          : null;

      let sendOut;
      try {
        const quickArgs = ["quicksend", recipient, String(payoutZats)];
        if (memoArg) quickArgs.push(memoArg);
        sendOut = await execWalletCommand(network, quickArgs);
      } catch (quickErr) {
        try {
          const sendArgs = ["send", recipient, String(payoutZats)];
          if (memoArg) sendArgs.push(memoArg);
          const { baseArgs } = await ensureWalletInitialized(network);
          const cmdLine = sendArgs.map((a) => (/[\s"\\]/.test(a) ? JSON.stringify(a) : a)).join(" ");
          sendOut = await runZingoCli(baseArgs, {
            stdinCommands: `${cmdLine}\nconfirm\nsave\nquit\n`,
            network,
          });
        } catch {
          throw quickErr;
        }
      }

      const parsedSend = extractJsonPayload(sendOut.stdout);
      const txid = extractTxidFromOutput(sendOut.stdout, parsedSend);
      if (!txid) {
        throw new Error(
          `zingo-cli did not return a valid 64-hex txid. Output: ${sendOut.stdout.slice(0, 300)}`
        );
      }

      // Refresh cached balances after broadcast
      await readWalletStateIntoCache(network).catch(() => {});
      walletCache[network].lastSyncedAt = new Date().toISOString();
      walletCache[network].lastSyncedMs = Date.now();

      return {
        success: true,
        txid,
        network,
        explorerUrl: `${EXPLORER_BASES[network]}/${txid}`,
        amountZatoshis: payoutZats,
        shielded: addrCheck.shielded,
      };
    });

    res.json(result);
  } catch (err) {
    res.status(502).json({
      success: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

app.post("/api/release", handleRelease);
app.post("/release", checkBearerAuth, handleRelease);

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[trustpay-shielded-relayer] listening on port ${PORT}`);

  for (const net of ["testnet", "mainnet"]) {
    if (walletCache[net].configured) {
      // Immediate startup sync
      triggerBackgroundSync(net);

      // Continuous 15-second background sync loop
      setInterval(() => {
        triggerBackgroundSync(net);
      }, SYNC_INTERVAL_MS);
    }
  }
});
