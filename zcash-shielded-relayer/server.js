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
    walletBirthday: readRecordedBirthday(networkDir),
    syncStateRange: null,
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
    lastWalletReadSnippet: "",
    valueTransfersCount: 0,
    addresses: {
      unifiedAddress: null,
      saplingAddress: null,
      transparentAddress: null,
    },
    balances: {
      spendableShieldedZatoshis: 0,
      totalShieldedZatoshis: 0,
      unconfirmedShieldedZatoshis: 0,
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

const TESTNET_SAFE_BIRTHDAY_FLOOR = Number(
  process.env.ZCASH_TESTNET_BIRTHDAY_FLOOR || 4_688_500
);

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
  const configuredNum = birthdayRaw && /^\d+$/.test(birthdayRaw) ? Number(birthdayRaw) : null;
  let birthday = configuredNum && configuredNum > 0 ? String(configuredNum) : undefined;
  if (isTestnet) {
    const safeFloor =
      Number.isFinite(TESTNET_SAFE_BIRTHDAY_FLOOR) && TESTNET_SAFE_BIRTHDAY_FLOOR > 0
        ? TESTNET_SAFE_BIRTHDAY_FLOOR
        : 4_688_500;
    const clamped =
      configuredNum && configuredNum > 0 ? Math.min(configuredNum, safeFloor) : safeFloor;
    birthday = String(clamped);
  }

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

function extractCompletedJsonValues(rawOutput) {
  const clean = stripAnsiAndControl(rawOutput);
  const values = [];
  let i = 0;
  let lastConsumed = 0;

  while (i < clean.length) {
    const ch = clean[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }

    const stack = [ch === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    let parsedEnd = -1;

    for (let j = i + 1; j < clean.length; j++) {
      const c = clean[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
        continue;
      }

      if (c === '"') {
        inString = true;
      } else if (c === "{") {
        stack.push("}");
      } else if (c === "[") {
        stack.push("]");
      } else if (c === "}" || c === "]") {
        if (stack[stack.length - 1] !== c) {
          break;
        }
        stack.pop();
        if (stack.length === 0) {
          const slice = clean.slice(i, j + 1);
          try {
            values.push(JSON.parse(slice));
            parsedEnd = j;
            lastConsumed = j + 1;
          } catch {
            // Not valid JSON; advance past starting bracket
          }
          break;
        }
      }
    }

    i = parsedEnd >= 0 ? parsedEnd + 1 : i + 1;
  }

  return { values, lastConsumed };
}

function extractAllJsonValues(rawOutput) {
  return extractCompletedJsonValues(rawOutput).values;
}

function extractJsonPayload(rawOutput) {
  const trimmed = stripAnsiAndControl(rawOutput).trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Extract balanced JSON objects/arrays mixed with REPL prompts
  }

  const all = extractAllJsonValues(trimmed);
  if (all.length > 0) {
    return all[all.length - 1];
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

function getBirthdayMarkerPath(dataDir) {
  return path.join(dataDir, ".wallet-birthday");
}

function readRecordedBirthday(dataDir) {
  try {
    const val = fs.readFileSync(getBirthdayMarkerPath(dataDir), "utf8").trim();
    return /^\d+$/.test(val) ? val : null;
  } catch {
    return null;
  }
}

function writeRecordedBirthday(dataDir, birthday) {
  if (!birthday || !/^\d+$/.test(String(birthday))) return;
  try {
    fs.writeFileSync(getBirthdayMarkerPath(dataDir), String(birthday), "utf8");
  } catch {
    // Non-fatal marker write error
  }
}

function clearPersistedWalletFiles(dataDir) {
  try {
    if (!fs.existsSync(dataDir)) return;
    for (const name of fs.readdirSync(dataDir)) {
      if (
        /^zingo-wallet\./i.test(name) ||
        /wallet\.dat/i.test(name) ||
        name === ".wallet-birthday" ||
        /\.(?:wal|shm|lock|db)$/i.test(name)
      ) {
        fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
      }
    }
    for (const explicitFile of [
      "zingo-wallet.dat",
      "zingo-wallet.dat.wal",
      "zingo-wallet.dat.shm",
      ".wallet-birthday",
    ]) {
      const fullPath = path.join(dataDir, explicitFile);
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { recursive: true, force: true });
      }
    }
  } catch (err) {
    console.warn(`[trustpay-shielded-relayer] wallet cleanup warning in ${dataDir}:`, err);
  }
}

async function ensureWalletInitialized(
  network,
  { overrideBirthday = null, forceRecreate = false } = {}
) {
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

  const desiredBirthday =
    overrideBirthday && /^\d+$/.test(String(overrideBirthday))
      ? String(overrideBirthday)
      : cfg.birthday || null;

  let recreated = false;
  if (hasPersistedWallet(cfg.dataDir)) {
    const recordedBirthday = readRecordedBirthday(cfg.dataDir);
    const shouldReinitForBirthday =
      forceRecreate ||
      Boolean(
        desiredBirthday &&
          cfg.seed &&
          (!recordedBirthday || recordedBirthday !== desiredBirthday)
      );

    if (shouldReinitForBirthday) {
      console.warn(
        `[trustpay-shielded-relayer] ${network} wiping stale zingo-wallet.dat and re-initializing from birthday ${
          desiredBirthday || "default"
        } (previous .wallet-birthday: ${recordedBirthday || "missing"})`
      );
      clearPersistedWalletFiles(cfg.dataDir);
      walletCache[network].synced = false;
      walletCache[network].initialized = false;
      walletCache[network].walletBirthday = null;
      walletCache[network].addresses = {
        unifiedAddress: null,
        saplingAddress: null,
        transparentAddress: null,
      };
      walletCache[network].transactions = [];
      recreated = true;
    }
  }

  if (!hasPersistedWallet(cfg.dataDir)) {
    recreated = true;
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
        // Honor overrideBirthday or explicitly configured/clamped birthday; only query tip if unset
        const initialBirthday =
          desiredBirthday || (await probeTipHeightFromLightwalletd(network, serverUrl));
        const birthdayArgs = initialBirthday ? ["--birthday", initialBirthday] : [];

        // Always restore explicitly with --seed first so zingo-cli never generates a random seed
        try {
          await runZingoCli(
            [...attemptBaseArgs, "--seed", cfg.seed, ...birthdayArgs, "--nosync"],
            { stdinCommands: "save\nquit\n", network }
          );
          if (initialBirthday) {
            writeRecordedBirthday(cfg.dataDir, initialBirthday);
            walletCache[network].walletBirthday = initialBirthday;
          }
          lastErr = null;
          break;
        } catch (err1) {
          try {
            await runZingoCli(["--nosync", ...attemptBaseArgs, ...birthdayArgs], {
              env: childEnv,
              stdinCommands: "addresses\nsave\nquit\n",
              network,
            });
            if (initialBirthday) {
              writeRecordedBirthday(cfg.dataDir, initialBirthday);
              walletCache[network].walletBirthday = initialBirthday;
            }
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
  walletCache[network].walletPersisted = hasPersistedWallet(cfg.dataDir);
  walletCache[network].walletBirthday = readRecordedBirthday(cfg.dataDir);
  const activeCfg = getNetworkConfig(network);
  return { cfg: activeCfg, baseArgs: buildBaseArgs(activeCfg.server), recreated };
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

function isSyncPollStatus(val) {
  return Boolean(
    val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      ("scan_ranges" in val ||
        "percentage_total_blocks_scanned" in val ||
        "total_blocks_scanned" in val ||
        "sync_id" in val)
  );
}

function isPepperSyncComplete(status, elapsedMs) {
  if (!status || typeof status !== "object") return false;
  const rangesEmpty = Array.isArray(status.scan_ranges) && status.scan_ranges.length === 0;
  const pct = Number(status.percentage_total_blocks_scanned ?? NaN);
  const scanned = Number(status.total_blocks_scanned ?? status.synced_blocks ?? 0);
  const inProgress = status.in_progress;

  if (rangesEmpty) {
    if (inProgress === false) return true;
    if (Number.isFinite(pct) && pct >= 100) return true;
    if (inProgress === undefined && elapsedMs >= 2000) return true;
    return false;
  }
  if (Number.isFinite(pct) && pct >= 100 && (scanned > 0 || inProgress === false)) {
    return true;
  }
  return false;
}

async function runPepperSyncSession(network, baseArgs, timeoutMs) {
  const cache = walletCache[network];
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(ZINGO_BIN, ["--nosync", ...baseArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    let stdout = "";
    let cleanStdout = "";
    let stderr = "";
    let parseOffset = 0;
    let finished = false;
    let savingAndExiting = false;
    let scanCompleted = false;
    let lastSyncStatus = null;
    let pollTimer = null;

    const cleanupTimers = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      clearTimeout(timeoutTimer);
    };

    const timeoutTimer = setTimeout(() => {
      if (!finished) {
        finished = true;
        cleanupTimers();
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited
        }
        recordOutputSnippet(network, stdout, stderr);
        reject(new Error(`zingo-cli sync timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    const beginSaveAndQuit = () => {
      if (savingAndExiting || finished) return;
      savingAndExiting = true;
      scanCompleted = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (child.stdin && child.stdin.writable) {
        child.stdin.write("save\nquit\n");
        child.stdin.end();
      }
    };

    const inspectNewOutput = () => {
      if (savingAndExiting || finished) return;
      const tail = cleanStdout.slice(parseOffset);
      if (!tail) return;

      const { values, lastConsumed } = extractCompletedJsonValues(tail);
      if (lastConsumed > 0) {
        parseOffset += lastConsumed;
      }

      for (const val of values) {
        if (!isSyncPollStatus(val)) continue;
        lastSyncStatus = val;
        const pct = Number(val.percentage_total_blocks_scanned ?? NaN);
        const scanned = Number(val.total_blocks_scanned ?? val.synced_blocks ?? NaN);
        const remainingRanges = Array.isArray(val.scan_ranges) ? val.scan_ranges.length : null;

        cache.syncProgress = {
          percent: Number.isFinite(pct) ? Number(pct.toFixed(2)) : null,
          scannedBlocks: Number.isFinite(scanned) ? scanned : null,
          remainingRanges,
          inProgress: typeof val.in_progress === "boolean" ? val.in_progress : null,
        };
        cache.syncStateRange = {
          ...(cache.syncStateRange || {}),
          syncStatus: val,
        };

        if (isPepperSyncComplete(val, Date.now() - startedAt)) {
          beginSaveAndQuit();
          break;
        }
      }
    };

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      cleanStdout += stripAnsiAndControl(text);
      recordOutputSnippet(network, stdout, stderr);
      inspectNewOutput();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      recordOutputSnippet(network, stdout, stderr);
    });

    child.on("error", (err) => {
      cleanupTimers();
      if (!finished) {
        finished = true;
        reject(err);
      }
    });

    child.on("close", (code, signal) => {
      cleanupTimers();
      if (finished) return;
      finished = true;
      recordOutputSnippet(network, stdout, stderr);

      if (/^\s*(?:unknown|unrecognized)\s+command/im.test(`${stdout}\n${stderr}`)) {
        return reject(new Error(`UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(stderr || stdout)}`));
      }
      if (code !== 0) {
        const detail = formatOutputSnippet(stderr || stdout) || `signal ${signal || "unknown"}`;
        return reject(new Error(`zingo-cli sync exited ${code ?? "null"}: ${detail}`));
      }
      if (!scanCompleted) {
        return reject(new Error("zingo-cli exited before PepperSync scan_ranges cleared."));
      }
      resolve({ stdout, stderr, scanCompleted, lastSyncStatus });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.write("sync run\n");
    }

    pollTimer = setInterval(() => {
      if (!savingAndExiting && !finished && child.stdin && child.stdin.writable) {
        child.stdin.write("sync poll\n");
      }
    }, 1000);
  });
}

async function syncWallet(network, { timeoutMs = INCREMENTAL_SYNC_TIMEOUT_MS } = {}) {
  const { baseArgs } = await ensureWalletInitialized(network);
  try {
    return await runPepperSyncSession(network, baseArgs, timeoutMs);
  } catch (err) {
    if (/timed out/i.test(err?.message || "") || !/UNSUPPORTED_SYNC_RUN/i.test(err?.message || "")) {
      if (isGrpcTransportError(err) || /timed out/i.test(err?.message || "")) {
        throw err;
      }
    }
    if (!/UNSUPPORTED_SYNC_RUN/i.test(err?.message || "")) {
      throw err;
    }
    await execWalletCommand(network, ["sync"], {
      waitsync: true,
      includeSave: true,
      timeoutMs,
    });
    return { scanCompleted: true, lastSyncStatus: null };
  }
}

function parseBalances(balanceJson) {
  const b = balanceJson && typeof balanceJson === "object" ? balanceJson : {};
  const orchardConfirmed = Number(
    b.confirmed_orchard_balance ?? b.spendable_orchard_balance ?? b.orchard_balance ?? 0
  );
  const orchardSpendable = Number(b.spendable_orchard_balance ?? orchardConfirmed);
  const orchardUnconfirmed = Number(
    b.unconfirmed_orchard_balance ?? b.pending_orchard_balance ?? 0
  );
  const orchardTotal = Number(
    b.total_orchard_balance ?? orchardConfirmed + orchardUnconfirmed
  );

  const saplingConfirmed = Number(
    b.confirmed_sapling_balance ??
      b.spendable_sapling_balance ??
      b.verified_sapling_balance ??
      b.sapling_balance ??
      0
  );
  const saplingSpendable = Number(b.spendable_sapling_balance ?? saplingConfirmed);
  const saplingUnconfirmed = Number(
    b.unconfirmed_sapling_balance ??
      b.unverified_sapling_balance ??
      b.pending_sapling_balance ??
      0
  );
  const saplingTotal = Number(
    b.total_sapling_balance ?? saplingConfirmed + saplingUnconfirmed
  );

  const transparentSpendable = Number(
    b.confirmed_transparent_balance ?? b.transparent_balance ?? 0
  );

  const unconfirmedShielded = Math.max(
    orchardUnconfirmed + saplingUnconfirmed,
    Math.max(0, orchardTotal - orchardConfirmed) + Math.max(0, saplingTotal - saplingConfirmed)
  );
  const totalShielded = Math.max(
    orchardTotal + saplingTotal,
    orchardConfirmed + saplingConfirmed + unconfirmedShielded
  );

  return {
    spendableShieldedZatoshis: orchardSpendable + saplingSpendable,
    totalShieldedZatoshis: totalShielded,
    unconfirmedShieldedZatoshis: unconfirmedShielded,
    spendableTransparentZatoshis: transparentSpendable,
    raw: b,
  };
}

function isStandaloneTransparentAddress(addr, network) {
  if (typeof addr !== "string") return false;
  const trimmed = addr.trim();
  if (network === "testnet") {
    return /^(?:tm|t2)[a-zA-Z0-9]{25,45}$/.test(trimmed);
  }
  return /^(?:t1|t3)[a-zA-Z0-9]{25,45}$/.test(trimmed);
}

function parseAddresses(addressesJson, _rawStdout, network) {
  let unifiedAddress = null;
  let saplingAddress = null;
  let transparentAddress = null;

  const list = Array.isArray(addressesJson)
    ? addressesJson
    : addressesJson && Array.isArray(addressesJson.addresses)
    ? addressesJson.addresses
    : addressesJson && typeof addressesJson === "object"
    ? [addressesJson]
    : [];

  for (const entry of list) {
    if (typeof entry === "string") {
      const s = entry.trim();
      if (/^(?:utest1|u1)[a-z0-9]{40,}$/i.test(s) && !unifiedAddress) unifiedAddress = s;
      else if (/^(?:ztestsapling1|zs1)[a-z0-9]{40,}$/i.test(s) && !saplingAddress) saplingAddress = s;
      else if (isStandaloneTransparentAddress(s, network) && !transparentAddress) {
        transparentAddress = s;
      }
      continue;
    }
    if (entry && typeof entry === "object") {
      const encoded = entry.encoded_address || entry.address || entry.ua;
      if (typeof encoded === "string") {
        const s = encoded.trim();
        if (/^(?:utest1|u1)[a-z0-9]{40,}$/i.test(s) && !unifiedAddress) unifiedAddress = s;
        else if (/^(?:ztestsapling1|zs1)[a-z0-9]{40,}$/i.test(s) && !saplingAddress) saplingAddress = s;
        else if (isStandaloneTransparentAddress(s, network) && !transparentAddress) {
          transparentAddress = s;
        }
      }
      if (entry.receivers && typeof entry.receivers === "object") {
        const recvSap = entry.receivers.sapling;
        const recvTrans = entry.receivers.transparent;
        if (
          typeof recvSap === "string" &&
          /^(?:ztestsapling1|zs1)[a-z0-9]{40,}$/i.test(recvSap.trim()) &&
          !saplingAddress
        ) {
          saplingAddress = recvSap.trim();
        }
        if (isStandaloneTransparentAddress(recvTrans, network) && !transparentAddress) {
          transparentAddress = recvTrans.trim();
        }
      }
    }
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

function reverseHexBytes(txid) {
  if (typeof txid !== "string") return null;
  const clean = txid.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(clean)) return null;
  const pairs = clean.match(/../g);
  return pairs ? pairs.reverse().join("") : null;
}

function collectRawEntries(parsed) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  const groups = [
    parsed.value_transfers,
    parsed.valueTransfers,
    parsed.transactions,
    parsed.transaction_summaries,
    parsed.summaries,
    parsed.messages,
    parsed.notes,
    parsed.orchard_notes,
    parsed.sapling_notes,
    parsed.unspent_orchard_notes,
    parsed.spent_orchard_notes,
    parsed.unspent_sapling_notes,
    parsed.spent_sapling_notes,
  ];
  const out = [];
  for (const g of groups) {
    if (Array.isArray(g)) out.push(...g);
  }
  return out;
}

function normalizeSingleEntry(entry, currentBlockHeight) {
  if (!entry || typeof entry !== "object") return null;
  const rawTxid = String(
    entry.txid || entry.transaction_id || entry.tx_id || entry.created_in_txid || ""
  )
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(rawTxid)) return null;

  const rawKind = String(entry.kind || entry.tx_type || entry.type || "").toLowerCase();
  const txStatus = String(entry.status || "").toLowerCase();
  const noteArrays = [
    ...(Array.isArray(entry.orchard_notes) ? entry.orchard_notes : []),
    ...(Array.isArray(entry.sapling_notes) ? entry.sapling_notes : []),
    ...(Array.isArray(entry.basic_orchard_notes) ? entry.basic_orchard_notes : []),
    ...(Array.isArray(entry.basic_sapling_notes) ? entry.basic_sapling_notes : []),
    ...(Array.isArray(entry.received_orchard_notes) ? entry.received_orchard_notes : []),
    ...(Array.isArray(entry.received_sapling_notes) ? entry.received_sapling_notes : []),
    ...(Array.isArray(entry.incoming_metadata) ? entry.incoming_metadata : []),
  ];

  let incomingNoteValue = 0;
  const memos = [];
  if (Array.isArray(entry.memos)) {
    for (const m of entry.memos) {
      if (typeof m === "string" && m.trim()) memos.push(m.trim());
    }
  }
  if (typeof entry.memo === "string" && entry.memo.trim()) {
    memos.push(entry.memo.trim());
  }
  for (const n of noteArrays) {
    if (!n || typeof n !== "object") continue;
    const nv = Number(n.value ?? n.amount ?? 0);
    if (Number.isFinite(nv) && nv > 0) incomingNoteValue += nv;
    if (typeof n.memo === "string" && n.memo.trim()) memos.push(n.memo.trim());
  }

  const rawDirect =
    entry.received_amount ??
    entry.orchard_value ??
    entry.sapling_value ??
    entry.value ??
    entry.amount ??
    0;
  const numericDirect = Number(rawDirect);
  const outgoingOnly =
    (/^(?:sent|outgoing|send)$/i.test(rawKind) || numericDirect < 0) && incomingNoteValue <= 0;

  const valueZats = outgoingOnly
    ? 0
    : Math.max(incomingNoteValue, Number.isFinite(numericDirect) && numericDirect > 0 ? numericDirect : 0);

  const blockHeight =
    Number(entry.blockheight ?? entry.block_height ?? entry.mined_height ?? entry.height ?? 0) || null;
  let confirmations = Number(entry.confirmations);
  if (!Number.isFinite(confirmations)) {
    if (txStatus === "pending" || txStatus === "calculated" || entry.unconfirmed === true) {
      confirmations = 0;
    } else if (currentBlockHeight && blockHeight) {
      confirmations = Math.max(0, currentBlockHeight - blockHeight + 1);
    } else if (txStatus === "confirmed") {
      confirmations = 1;
    } else {
      confirmations = 0;
    }
  }

  return {
    txid: rawTxid,
    kind: outgoingOnly ? rawKind || "sent" : rawKind || "received",
    status: txStatus || (confirmations > 0 ? "confirmed" : "pending"),
    outgoing: outgoingOnly,
    value: valueZats,
    confirmations,
    blockHeight,
    datetime: Number(entry.datetime ?? 0) || 0,
    memos: [...new Set(memos)],
  };
}

function mergeNormalizedTransactions(allRaw, currentBlockHeight) {
  const byTxid = new Map();
  for (const raw of allRaw) {
    const norm = normalizeSingleEntry(raw, currentBlockHeight);
    if (!norm) continue;
    const existing = byTxid.get(norm.txid);
    if (!existing) {
      byTxid.set(norm.txid, norm);
      continue;
    }
    existing.outgoing = existing.outgoing && norm.outgoing;
    if (!existing.outgoing && /sent|outgoing/i.test(existing.kind) && !norm.outgoing) {
      existing.kind = norm.kind;
    }
    existing.value = Math.max(existing.value, norm.value);
    existing.confirmations = Math.max(existing.confirmations, norm.confirmations);
    existing.blockHeight = existing.blockHeight || norm.blockHeight;
    existing.datetime = Math.max(existing.datetime, norm.datetime);
    existing.memos = [...new Set([...existing.memos, ...norm.memos])];
  }
  return [...byTxid.values()].sort(
    (a, b) => (b.blockHeight || 0) - (a.blockHeight || 0) || b.datetime - a.datetime
  );
}

function getRecentIncomingTxIds(transactions, limit = 10) {
  const seen = new Set();
  const out = [];
  for (const entry of transactions || []) {
    const txid = String(entry.txid || entry.transaction_id || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid)) continue;
    const kind = String(entry.kind || entry.tx_type || "").toLowerCase();
    if (entry.outgoing === true || (kind && /sent|outgoing/i.test(kind))) continue;
    if (seen.has(txid)) continue;
    seen.add(txid);
    out.push(txid);
    if (out.length >= limit) break;
  }
  return out;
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

function isBalancePayload(val) {
  return Boolean(
    val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      ("confirmed_orchard_balance" in val ||
        "unconfirmed_orchard_balance" in val ||
        "spendable_orchard_balance" in val ||
        "total_orchard_balance" in val ||
        "confirmed_sapling_balance" in val ||
        "total_sapling_balance" in val ||
        "confirmed_transparent_balance" in val)
  );
}

function isValueTransfersPayload(val) {
  if (!val) return false;
  if (Array.isArray(val)) {
    return (
      val.length === 0 ||
      val.some(
        (item) =>
          item &&
          typeof item === "object" &&
          ("txid" in item || "transaction_id" in item) &&
          ("kind" in item || "blockheight" in item || "status" in item || "value" in item)
      )
    );
  }
  return typeof val === "object" && Array.isArray(val.value_transfers);
}

async function readAddressesAndBalance(network) {
  const cache = walletCache[network];
  if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  const balOut = await execWalletCommand(network, ["balance"], { nosync: true });
  const balValues = extractAllJsonValues(balOut.stdout);
  const balJson = balValues.find(isBalancePayload) || extractJsonPayload(balOut.stdout);
  if (balJson) {
    cache.balances = parseBalances(balJson);
  }
}

async function readWalletStateIntoCache(network) {
  const cache = walletCache[network];
  const { baseArgs } = await ensureWalletInitialized(network);

  if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  // Run fast single-process --nosync batch read (< 300ms) for balance, value_transfers, summaries, notes, height, sync status, and info
  const batchOut = await runZingoCli(["--nosync", ...baseArgs], {
    stdinCommands: "balance\nvalue_transfers\nsummaries\nnotes\nheight\nsync status\ninfo\nquit\n",
    timeoutMs: COMMAND_TIMEOUT_MS,
    network,
  });

  const parsedValues = extractAllJsonValues(batchOut.stdout);
  let balanceJson = null;
  let valueTransfersList = null;
  let syncStatusJson = null;
  let infoJson = null;
  const rawEntries = [];

  for (const val of parsedValues) {
    if (isBalancePayload(val) && !balanceJson) {
      balanceJson = val;
      continue;
    }

    const h = parseBlockHeight(val, "");
    if (h && h > 1000 && (!cache.blockHeight || h > cache.blockHeight)) {
      cache.blockHeight = h;
    }

    if (Array.isArray(val)) {
      if (valueTransfersList === null && isValueTransfersPayload(val)) {
        valueTransfersList = val;
      }
      rawEntries.push(...val);
      continue;
    }

    if (val && typeof val === "object") {
      if (
        !syncStatusJson &&
        ("scan_ranges" in val ||
          "percentage_total_blocks_scanned" in val ||
          "sync_id" in val ||
          "in_progress" in val)
      ) {
        syncStatusJson = val;
      }
      if (
        !infoJson &&
        ("latest_block_height" in val ||
          "chain_name" in val ||
          "version" in val ||
          "birthday" in val)
      ) {
        infoJson = val;
      }
      if (Array.isArray(val.value_transfers) && valueTransfersList === null) {
        valueTransfersList = val.value_transfers;
      }
      const items = collectRawEntries(val);
      if (items.length > 0) {
        rawEntries.push(...items);
      }
    }
  }

  cache.syncStateRange =
    syncStatusJson || infoJson
      ? {
          syncStatus: syncStatusJson || null,
          info: infoJson || null,
        }
      : null;
  cache.walletBirthday = readRecordedBirthday(getNetworkConfig(network).dataDir);

  if (balanceJson) {
    cache.balances = parseBalances(balanceJson);
  } else {
    await readAddressesAndBalance(network).catch(() => {});
  }

  if (!cache.blockHeight) {
    const h = parseBlockHeight(null, batchOut.stdout);
    if (h) cache.blockHeight = h;
  }

  cache.transactions = mergeNormalizedTransactions(rawEntries, cache.blockHeight);
  cache.valueTransfersCount =
    valueTransfersList !== null ? valueTransfersList.length : cache.transactions.length;

  const compactTransfers = (valueTransfersList ?? cache.transactions).map((t) => ({
    txid: t.txid || t.transaction_id || null,
    kind: t.kind || null,
    value: Number(t.value ?? t.amount ?? 0),
    status: t.status || null,
    blockheight: t.blockheight ?? t.block_height ?? t.blockHeight ?? null,
  }));

  const rawBal = balanceJson || cache.balances.raw || {};
  const compactBalance = {
    confirmed_orchard: Number(rawBal.confirmed_orchard_balance ?? rawBal.spendable_orchard_balance ?? 0),
    unconfirmed_orchard: Number(rawBal.unconfirmed_orchard_balance ?? 0),
    total_orchard: Number(rawBal.total_orchard_balance ?? 0),
    confirmed_sapling: Number(rawBal.confirmed_sapling_balance ?? rawBal.spendable_sapling_balance ?? 0),
    unconfirmed_sapling: Number(rawBal.unconfirmed_sapling_balance ?? 0),
    total_sapling: Number(rawBal.total_sapling_balance ?? 0),
  };

  const diagnosticSummary =
    balanceJson !== null || valueTransfersList !== null || cache.transactions.length > 0
      ? JSON.stringify({
          value_transfers: compactTransfers,
          balance: compactBalance,
        })
      : stripAnsiAndControl(batchOut.stdout).trim();

  cache.lastWalletReadSnippet = diagnosticSummary.slice(0, 600);
  console.log(
    `[trustpay-shielded-relayer] ${network} wallet read (transfers=${cache.valueTransfersCount}, totalShielded=${cache.balances.totalShieldedZatoshis}):`,
    cache.lastWalletReadSnippet
  );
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

  cache.dataDir = cfg.dataDir;
  cache.walletPersisted = walletExistedBeforeSync;
  cache.isSyncing = true;
  cache.syncStartedMs = Date.now();
  cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
  cache.syncDurationMs = 0;
  try {
    await enqueueNetworkTask(network, async () => {
      const { recreated } = await ensureWalletInitialized(network);
      const effectiveTimeoutMs =
        recreated || !walletExistedBeforeSync
          ? INITIAL_SYNC_TIMEOUT_MS
          : INCREMENTAL_SYNC_TIMEOUT_MS;
      // Populate derived vaultAddress immediately so /health displays it even before initial sync finishes
      await readAddressesAndBalance(network).catch(() => {});
      await syncWalletWithFallback(network, { timeoutMs: effectiveTimeoutMs });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const remainingRanges = cache.syncStateRange?.syncStatus?.scan_ranges;
      const scanRangesCleared = !(Array.isArray(remainingRanges) && remainingRanges.length > 0);
      cache.synced = scanRangesCleared;
      if (scanRangesCleared) {
        cache.lastSyncedAt = new Date().toISOString();
        cache.lastSyncedMs = Date.now();
        cache.lastError = null;
      }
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

async function performRescan(network, requestedBirthday) {
  const cache = walletCache[network];
  if (!cache.configured) {
    throw new Error(`ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`);
  }

  const cfg = getNetworkConfig(network);
  const parsedBirthday =
    requestedBirthday !== undefined && requestedBirthday !== null && /^\d+$/.test(String(requestedBirthday).trim())
      ? String(requestedBirthday).trim()
      : cfg.birthday || null;

  cache.isSyncing = true;
  cache.syncStartedMs = Date.now();
  cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
  cache.syncDurationMs = 0;

  try {
    await enqueueNetworkTask(network, async () => {
      if (parsedBirthday && cfg.seed) {
        clearPersistedWalletFiles(cfg.dataDir);
        await ensureWalletInitialized(network, {
          overrideBirthday: parsedBirthday,
          forceRecreate: true,
        });
        await readAddressesAndBalance(network).catch(() => {});
        await syncWalletWithFallback(network, { timeoutMs: INITIAL_SYNC_TIMEOUT_MS });
      } else {
        await ensureWalletInitialized(network);
        await readAddressesAndBalance(network).catch(() => {});
        try {
          await execWalletCommand(network, ["rescan"], {
            nosync: true,
            extraCommands: ["sync poll"],
            includeSave: true,
            timeoutMs: INITIAL_SYNC_TIMEOUT_MS,
          });
        } catch (err) {
          if (/timed out/i.test(err?.message || "")) throw err;
          await execWalletCommand(network, ["rescan"], {
            waitsync: true,
            includeSave: true,
            timeoutMs: INITIAL_SYNC_TIMEOUT_MS,
          }).catch(() => {});
          await syncWalletWithFallback(network, { timeoutMs: INITIAL_SYNC_TIMEOUT_MS });
        }
      }

      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const remainingRanges = cache.syncStateRange?.syncStatus?.scan_ranges;
      const scanRangesCleared = !(Array.isArray(remainingRanges) && remainingRanges.length > 0);
      cache.synced = scanRangesCleared;
      if (scanRangesCleared) {
        cache.lastSyncedAt = new Date().toISOString();
        cache.lastSyncedMs = Date.now();
        cache.lastError = null;
      }
    });
  } catch (err) {
    cache.lastError = err instanceof Error ? err.message : String(err);
    console.warn(`[trustpay-shielded-relayer] ${network} rescan error:`, cache.lastError);
    throw err;
  } finally {
    cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
    cache.syncDurationMs = cache.syncStartedMs ? Date.now() - cache.syncStartedMs : null;
    cache.isSyncing = false;
    syncScheduled[network] = false;
  }
}

function findMatchingDepositInCache(network, { expectedZats, cleanTxid, expectedMemo, tolerance, minConfirmations }) {
  const cache = walletCache[network];
  for (const entry of cache.transactions) {
    const entryTxid = String(entry.txid || entry.transaction_id || "").toLowerCase();
    const reversedTxid = reverseHexBytes(entryTxid);
    const kind = String(entry.kind || entry.tx_type || "").toLowerCase();
    if (entry.outgoing === true || (kind && /sent|outgoing/.test(kind))) continue;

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

    if (cleanTxid && entryTxid !== cleanTxid && reversedTxid !== cleanTxid) continue;
    if (expectedMemo && !cleanTxid && !entryMemos.includes(String(expectedMemo))) continue;

    const matchedTxid = cleanTxid || entryTxid;

    if (expectedZats > 0 && valueZats < expectedZats - tolerance) {
      if (cleanTxid) {
        return {
          verified: false,
          found: true,
          txid: matchedTxid,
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
        txid: matchedTxid,
        receivedZatoshis: valueZats,
        confirmations,
        error: `Deposit seen (${confirmations}/${minConfirmations} confirmations).`,
      };
    }

    if (matchedTxid) {
      return {
        verified: true,
        found: true,
        txid: matchedTxid,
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
    walletBirthday: cache.walletBirthday || readRecordedBirthday(cache.dataDir),
    initialized: cache.initialized,
    synced: cache.synced,
    isSyncing: cache.isSyncing,
    syncStartedAt: cache.syncStartedAt,
    syncDurationMs: liveDuration,
    syncProgress: cache.syncProgress,
    syncStateRange: cache.syncStateRange || null,
    lastSyncedAt: cache.lastSyncedAt,
    blockHeight: cache.blockHeight,
    lightwalletdUrl: cache.lightwalletdUrl,
    vaultAddress: cache.addresses?.unifiedAddress || null,
    saplingAddress: cache.addresses?.saplingAddress || null,
    transparentAddress: cache.addresses?.transparentAddress || null,
    shieldedBalanceZatoshis: Number(cache.balances?.totalShieldedZatoshis ?? 0),
    spendableShieldedZatoshis: Number(cache.balances?.spendableShieldedZatoshis ?? 0),
    unconfirmedBalanceZatoshis: Number(cache.balances?.unconfirmedShieldedZatoshis ?? 0),
    valueTransfersCount: Number(cache.valueTransfersCount ?? 0),
    recentTxIds: getRecentIncomingTxIds(cache.transactions, 10),
    lastWalletReadSnippet: cache.lastWalletReadSnippet || "",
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
    walletBirthday: activeHealth.walletBirthday,
    synced: allSynced,
    syncStartedAt: activeHealth.syncStartedAt,
    syncDurationMs: activeHealth.syncDurationMs,
    syncProgress: activeHealth.syncProgress,
    syncStateRange: activeHealth.syncStateRange,
    lastSyncedAt: latestSyncedAt,
    blockHeight: activeBlockHeight,
    lightwalletdUrl: activeHealth.lightwalletdUrl,
    vaultAddress: activeHealth.vaultAddress,
    shieldedBalanceZatoshis: activeHealth.shieldedBalanceZatoshis,
    spendableShieldedZatoshis: activeHealth.spendableShieldedZatoshis,
    unconfirmedBalanceZatoshis: activeHealth.unconfirmedBalanceZatoshis,
    valueTransfersCount: activeHealth.valueTransfersCount,
    recentTxIds: activeHealth.recentTxIds,
    lastWalletReadSnippet: activeHealth.lastWalletReadSnippet,
    lastOutputSnippet: activeHealth.lastOutputSnippet,
    networks: {
      testnet: formatNetworkHealth(walletCache.testnet),
      mainnet: formatNetworkHealth(walletCache.mainnet),
    },
  });
});

app.use("/api", checkBearerAuth);

// Fast cached vault info (< 5ms once initialized)
async function handleVaultInfo(req, res) {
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
      vaultAddress: cache.addresses.unifiedAddress,
      shieldedBalanceZatoshis: Number(cache.balances?.totalShieldedZatoshis ?? 0),
      recentTxIds: getRecentIncomingTxIds(cache.transactions, 10),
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
        vaultAddress: cache.addresses.unifiedAddress,
        shieldedBalanceZatoshis: Number(cache.balances?.totalShieldedZatoshis ?? 0),
        recentTxIds: getRecentIncomingTxIds(cache.transactions, 10),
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
}

app.get("/api/vault-info", handleVaultInfo);
app.get("/vault-info", checkBearerAuth, handleVaultInfo);

async function handleRescan(req, res) {
  const { network: rawNetwork, birthday } = req.body || {};
  const network = rawNetwork === "mainnet" ? "mainnet" : "testnet";
  const cache = walletCache[network];

  if (!cache.configured) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: `ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`,
    });
  }

  const parsedBirthday =
    birthday !== undefined && birthday !== null && /^\d+$/.test(String(birthday).trim())
      ? Number(String(birthday).trim())
      : null;

  void performRescan(network, parsedBirthday).catch(() => {});

  return res.status(202).json({
    ok: true,
    success: true,
    rescanning: true,
    network,
    birthday: parsedBirthday || getNetworkConfig(network).birthday || null,
    message: `Triggered ${network} shielded wallet rescan in the background. Poll GET /health for live progress.`,
  });
}

app.post("/api/rescan", handleRescan);
app.post("/rescan", checkBearerAuth, handleRescan);

// Non-blocking deposit verification reading from cached background-synced wallet state (< 50ms)
async function handleVerifyDeposit(req, res) {
  const {
    network: rawNetwork,
    expectedAmountZatoshis,
    txid: rawTxid,
    memo: expectedMemo,
    toleranceZatoshis = 1000,
    minConfirmations: rawMinConfirmations,
  } = req.body || {};

  const envMinConfirmations =
    process.env.ZCASH_ALLOW_UNCONFIRMED_UTXOS === "true"
      ? 0
      : Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS || 0);
  const minConfirmations =
    rawMinConfirmations !== undefined && rawMinConfirmations !== null
      ? Math.max(0, Number(rawMinConfirmations))
      : Math.max(0, envMinConfirmations);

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

  let match = findMatchingDepositInCache(network, {
    expectedZats,
    cleanTxid,
    expectedMemo,
    tolerance,
    minConfirmations,
  });

  if (match) {
    if (Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
      triggerBackgroundSync(network);
    }
    return res.json({
      ok: true,
      success: true,
      ...match,
      syncing: cache.isSyncing,
      lastSyncedAt: cache.lastSyncedAt,
      blockHeight: cache.blockHeight,
    });
  }

  // When already-synced cache misses and no sync is active, run immediate incremental sync + value_transfers refresh
  if (!cache.isSyncing && cache.synced) {
    cache.isSyncing = true;
    cache.syncStartedMs = Date.now();
    cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
    cache.syncDurationMs = 0;
    try {
      await enqueueNetworkTask(network, async () => {
        await ensureWalletInitialized(network);
        await syncWalletWithFallback(network, {
          timeoutMs: Math.min(20_000, INCREMENTAL_SYNC_TIMEOUT_MS),
        });
        await readWalletStateIntoCache(network);
        cache.walletPersisted = hasPersistedWallet(getNetworkConfig(network).dataDir);
        const remainingRanges = cache.syncStateRange?.syncStatus?.scan_ranges;
        const scanRangesCleared = !(Array.isArray(remainingRanges) && remainingRanges.length > 0);
        cache.synced = scanRangesCleared;
        if (scanRangesCleared) {
          cache.lastSyncedAt = new Date().toISOString();
          cache.lastSyncedMs = Date.now();
          cache.lastError = null;
        }
      });
    } catch (syncErr) {
      cache.lastError = syncErr instanceof Error ? syncErr.message : String(syncErr);
    } finally {
      cache.syncDurationMs = cache.syncStartedMs ? Date.now() - cache.syncStartedMs : null;
      cache.isSyncing = false;
    }

    match = findMatchingDepositInCache(network, {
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
  } else if (!cache.synced || Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
    triggerBackgroundSync(network);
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
