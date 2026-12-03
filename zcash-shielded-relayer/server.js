import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

function isPersistentDataDirRequired(env = process.env) {
  return Boolean(
    env.NODE_ENV === "production" ||
      env.ZCASH_REQUIRE_PERSISTENT_DATA_DIR === "true" ||
      env.RAILWAY_ENVIRONMENT ||
      env.RAILWAY_PROJECT_ID ||
      env.RAILWAY_SERVICE_ID ||
      env.RAILWAY_VOLUME_MOUNT_PATH ||
      (env.ZCASH_DATA_DIR || env.ZINGO_DATA_DIR || "").trim()
  );
}

function resolveDataDir(env = process.env) {
  const preferred = (
    env.ZCASH_DATA_DIR ||
    env.ZINGO_DATA_DIR ||
    "/data/zcash"
  ).trim();
  const requirePersistent = isPersistentDataDirRequired(env);

  if (isDirWritable(preferred)) {
    return { dataDir: preferred, available: true, requirePersistent, error: null };
  }

  if (requirePersistent) {
    const error = `Persistent Zcash data directory '${preferred}' is unavailable or not writable; refusing ephemeral /tmp fallback.`;
    console.error(`[trustpay-shielded-relayer] FATAL: ${error}`);
    return { dataDir: preferred, available: false, requirePersistent: true, error };
  }

  const fallback = path.join(os.tmpdir(), "zcash");
  if (isDirWritable(fallback)) {
    console.warn(
      `[trustpay-shielded-relayer] Local dev ZCASH_DATA_DIR '${preferred}' is not writable; using ephemeral dev directory '${fallback}'`
    );
    return { dataDir: fallback, available: true, requirePersistent: false, error: null };
  }

  const error = `Zcash data directory '${preferred}' and local dev fallback '${fallback}' are both unwritable.`;
  return { dataDir: preferred, available: false, requirePersistent: false, error };
}

const DATA_DIR_STATE = resolveDataDir();
const DATA_DIR = DATA_DIR_STATE.dataDir;
console.log(
  `[trustpay-shielded-relayer] using ZCASH_DATA_DIR: ${DATA_DIR} (available=${DATA_DIR_STATE.available}, persistentRequired=${DATA_DIR_STATE.requirePersistent})`
);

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
const EXISTING_WALLET_CATCHUP_TIMEOUT_MS = Number(
  process.env.ZINGO_EXISTING_CATCHUP_TIMEOUT_MS || INITIAL_SYNC_TIMEOUT_MS
);
const INCREMENTAL_SYNC_TIMEOUT_MS = Number(process.env.ZINGO_INCREMENTAL_SYNC_TIMEOUT_MS || 60_000);
const CATCHUP_LAG_BLOCKS = Number(process.env.ZINGO_CATCHUP_LAG_BLOCKS || 100);
const SYNC_INACTIVITY_TIMEOUT_MS = Number(process.env.ZINGO_SYNC_INACTIVITY_TIMEOUT_MS || 45_000);
const SYNC_POLL_RESPONSE_TIMEOUT_MS = Number(
  process.env.ZINGO_SYNC_POLL_RESPONSE_TIMEOUT_MS || 15_000
);
const SYNC_POLL_COOLDOWN_MS = Number(process.env.ZINGO_SYNC_POLL_COOLDOWN_MS || 1_500);
const SYNC_INTERVAL_MS = Number(process.env.ZINGO_SYNC_INTERVAL_MS || 15_000);
const MAX_STDIO_BUFFER_BYTES = Number(process.env.ZINGO_MAX_STDIO_BUFFER_BYTES || 65_536);
const ZIP317_FEE_ZATOSHIS = Number(process.env.ZCASH_MINER_FEE_ZATOSHIS || 10_000);
const PTY_SCRIPT_BIN =
  process.platform !== "win32" &&
    process.env.ZINGO_USE_PTY !== "false" &&
    fs.existsSync("/usr/bin/script")
    ? "/usr/bin/script"
    : null;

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
    processState: "idle",
    syncStartedAt: null,
    syncStartedMs: 0,
    syncDurationMs: null,
    syncProgress: null,
    lastProgressLogMs: 0,
    lastSyncedAt: null,
    lastSyncedMs: 0,
    lastWalletRefreshAt: null,
    cacheRefreshOk: null,
    lastCommandSent: null,
    lastCommandCompleted: null,
    stdoutBytesReceived: 0,
    stderrBytesReceived: 0,
    lastStdoutMs: 0,
    chainTipHeight: null,
    walletScannedHeight: null,
    scanRanges: null,
    totalBlocksScanned: null,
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
  networkQueues[network] = next.catch(() => { });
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

function redactStringPatterns(str) {
  let out = String(str || "");
  if (!out) return out;

  // Dynamically scrub configured vault seed phrases and bearer token if they appear anywhere
  const secretSeeds = [
    process.env.ZCASH_TESTNET_VAULT_SEED,
    process.env.ZCASH_MAINNET_VAULT_SEED,
    process.env.ZINGO_SEED,
  ];
  for (const rawSeed of secretSeeds) {
    const trimmed = typeof rawSeed === "string" ? rawSeed.trim() : "";
    if (trimmed.length >= 16) {
      out = out.split(trimmed).join("[REDACTED_SEED]");
    }
  }
  if (RELAYER_TOKEN && RELAYER_TOKEN.length >= 6) {
    out = out.split(RELAYER_TOKEN).join("[REDACTED_TOKEN]");
  }

  // CLI seed arguments (quoted, multi-word mnemonic, or single token)
  out = out.replace(
    /--seed(?:\s*=\s*|\s+)(?:"[^"]*"|'[^']*'|\S+(?:\s+\S+){11,23}|\S+)/gi,
    "--seed [REDACTED_SEED]"
  );

  // Environment-style seed or token assignments
  out = out.replace(
    /\b(ZINGO_SEED|ZCASH_(?:TESTNET|MAINNET)_VAULT_SEED|ZCASH_SHIELDED_RELAYER_TOKEN|RELAYER_TOKEN)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n,;]+)/gi,
    "$1=[REDACTED]"
  );

  // Authorization / Bearer tokens
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");

  // Unified & Sapling viewing keys (Zcash uview/uivk/zxviews encodings)
  out = out.replace(
    /\b(?:uview(?:test)?1|uivk(?:test)?1|zxviews|zxviewtestsapling)[a-z0-9]{20,}\b/gi,
    "[REDACTED_VIEWING_KEY]"
  );

  // Extended spend/private keys
  out = out.replace(
    /\bsecret-extended-key-(?:main|test)[a-z0-9]{20,}\b/gi,
    "[REDACTED_PRIVATE_KEY]"
  );

  // Labeled private keys, viewing keys, mnemonics, seeds
  out = out.replace(
    /\b(viewing_?key|ufvk|uivk|fvk|ivk|ovk|spend(?:ing)?_?key|extsk|private_?key|secret_?key|mnemonic|seed(?:_?phrase)?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    "$1=[REDACTED]"
  );

  // Plaintext memo fields (handles JSON, truncated JSON fragments, and key=value text)
  out = out.replace(
    /"?memos?"?\s*:\s*(?:\[[^\]]*\]?|"(?:\\.|[^"\\])*"?)/gi,
    "\"memo\":\"[REDACTED]\""
  );
  out = out.replace(/\bmemo\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n,;}\]]+)/gi, "memo=[REDACTED]");

  return out;
}

const SENSITIVE_DIAGNOSTIC_KEYS = new Set([
  "memo",
  "memos",
  "seed",
  "seedphrase",
  "mnemonic",
  "phrase",
  "viewingkey",
  "ufvk",
  "uivk",
  "uview",
  "fvk",
  "ivk",
  "ovk",
  "spendkey",
  "spendingkey",
  "extsk",
  "privatekey",
  "secret",
  "secretkey",
  "wif",
  "zkey",
  "token",
  "bearertoken",
  "authorization",
]);

function sanitizeDiagnosticJsonValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactStringPatterns(val);
  if (typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(sanitizeDiagnosticJsonValue);

  const sanitized = {};
  for (const [k, v] of Object.entries(val)) {
    const normKey = k.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (SENSITIVE_DIAGNOSTIC_KEYS.has(normKey)) {
      sanitized[k] = Array.isArray(v) ? ["[REDACTED]"] : "[REDACTED]";
    } else {
      sanitized[k] = sanitizeDiagnosticJsonValue(v);
    }
  }
  return sanitized;
}

function redactSensitiveText(rawText) {
  const clean = stripAnsiAndControl(rawText);
  if (!clean) return "";

  const trimmed = clean.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      return redactStringPatterns(JSON.stringify(sanitizeDiagnosticJsonValue(parsed)));
    } catch {
      // Fall through to embedded-span + regex redaction
    }
  }

  const { spans } = extractCompletedJsonSpans(clean);
  if (spans.length === 0) {
    return redactStringPatterns(clean);
  }

  const parts = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) {
      parts.push(redactStringPatterns(clean.slice(cursor, s.start)));
    }
    parts.push(JSON.stringify(sanitizeDiagnosticJsonValue(s.value)));
    cursor = s.end;
  }
  if (cursor < clean.length) {
    parts.push(redactStringPatterns(clean.slice(cursor)));
  }
  return redactStringPatterns(parts.join(""));
}

function sanitizeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err || "");
  return redactSensitiveText(raw).trim();
}

function formatOutputSnippet(rawOutput) {
  const redacted = redactSensitiveText(rawOutput).trim();
  if (!redacted) return "";
  return redacted.length > 300 ? redacted.slice(-300) : redacted;
}

function normalizeBatchStdin(stdinCommands) {
  const base = typeof stdinCommands === "string" ? stdinCommands.replace(/\r\n/g, "\n").trimEnd() : "";
  if (!base) return "quit\n";
  if (/(?:^|\n)quit\s*$/i.test(base)) {
    return `${base}\n`;
  }
  return `${base}\nquit\n`;
}

function appendBoundedBuffer(current, addition, maxBytes = MAX_STDIO_BUFFER_BYTES) {
  const combined = `${current}${addition}`;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  const sliced = combined.slice(-maxBytes);
  return sliced;
}

function resetProcessDiagnostics(network) {
  if (!network || !walletCache[network]) return;
  const cache = walletCache[network];
  cache.stdoutBytesReceived = 0;
  cache.stderrBytesReceived = 0;
  cache.lastStdoutMs = 0;
  cache.lastCommandSent = null;
  cache.lastCommandCompleted = null;
  cache.lastOutputSnippet = "";
}

function shellQuoteArg(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function spawnZingoChild(args, { env = process.env, usePty = Boolean(PTY_SCRIPT_BIN) } = {}) {
  const spawnEnv = usePty ? { TERM: "xterm", COLUMNS: "1000", ...env } : env;
  const posixDetached = process.platform !== "win32";

  if (usePty && PTY_SCRIPT_BIN) {
    const shellCmd = [ZINGO_BIN, ...args].map(shellQuoteArg).join(" ");
    const child = spawn(PTY_SCRIPT_BIN, ["-q", "-e", "-f", "-c", shellCmd, "/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv,
      detached: posixDetached,
    });
    return { child, usingPty: true, detached: posixDetached };
  }

  const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(ZINGO_BIN);
  const child = spawn(ZINGO_BIN, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: spawnEnv,
    detached: posixDetached,
    shell: useShell,
  });
  return { child, usingPty: false, detached: posixDetached };
}

function terminateChildSafely(
  child,
  detached = false,
  { killEscalationMs = 1_200, maxWaitMs = 2_500 } = {}
) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let killEscalation = null;
    let hardCapTimer = null;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = null;
      }
      if (hardCapTimer) {
        clearTimeout(hardCapTimer);
        hardCapTimer = null;
      }
      child.removeListener("close", onDone);
      child.removeListener("exit", onDone);
      resolve();
    };

    const onDone = () => cleanup();

    const sendSignal = (sig) => {
      try {
        if (detached && process.platform !== "win32" && typeof child.pid === "number") {
          process.kill(-child.pid, sig);
        } else {
          child.kill(sig);
        }
      } catch {
        // Child already exited
      }
    };

    child.once("close", onDone);
    child.once("exit", onDone);
    sendSignal("SIGTERM");

    killEscalation = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        sendSignal("SIGKILL");
      } else {
        cleanup();
      }
    }, killEscalationMs);
    if (typeof killEscalation.unref === "function") killEscalation.unref();

    hardCapTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        sendSignal("SIGKILL");
      }
      cleanup();
    }, maxWaitMs);
    if (typeof hardCapTimer.unref === "function") hardCapTimer.unref();
  });
}

function parseSyncProgress(cleanText) {
  if (!cleanText) return null;
  const pctMatches = [...cleanText.matchAll(/"percentage_total_blocks_scanned"\s*:\s*([\d.]+)/gi)];
  const scannedMatches = [
    ...cleanText.matchAll(/"(?:total_blocks_scanned|scanned_blocks|synced_blocks)"\s*:\s*(\d+)/gi),
  ];
  const totalMatches = [...cleanText.matchAll(/"total_blocks"\s*:\s*(\d+)/gi)];

  const percent =
    pctMatches.length > 0 ? Number(pctMatches[pctMatches.length - 1][1]) : null;
  const scannedBlocks =
    scannedMatches.length > 0 ? Number(scannedMatches[scannedMatches.length - 1][1]) : null;
  const totalBlocks =
    totalMatches.length > 0 ? Number(totalMatches[totalMatches.length - 1][1]) : null;

  if (percent === null && scannedBlocks === null && totalBlocks === null) {
    return null;
  }

  return {
    percent: Number.isFinite(percent) ? Number(percent.toFixed(2)) : null,
    scannedBlocks: Number.isFinite(scannedBlocks) ? scannedBlocks : null,
    totalBlocks: Number.isFinite(totalBlocks) ? totalBlocks : null,
    currentBlock: null,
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
    cache.syncProgress = {
      ...(cache.syncProgress || {}),
      percent: progress.percent ?? cache.syncProgress?.percent ?? null,
      scannedBlocks: progress.scannedBlocks ?? cache.syncProgress?.scannedBlocks ?? null,
      totalBlocks: progress.totalBlocks ?? cache.syncProgress?.totalBlocks ?? null,
    };
    if (progress.scannedBlocks !== null) {
      cache.totalBlocksScanned = progress.scannedBlocks;
    }
    const now = Date.now();
    if (now - cache.lastProgressLogMs >= 10_000) {
      cache.lastProgressLogMs = now;
      console.log(
        `[trustpay-shielded-relayer] ${network} sync progress:`,
        JSON.stringify(cache.syncProgress)
      );
    }
  }
}

function summarizeBatchCommands(stdinCommands) {
  const cmds = String(stdinCommands || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== "quit");
  if (cmds.length === 0) return "quit";
  return cmds.slice(0, 8).join(", ");
}

function runZingoCli(
  args,
  {
    stdinCommands,
    timeoutMs = COMMAND_TIMEOUT_MS,
    env = process.env,
    network = null,
    usePty = false,
    commandLabel = null,
  } = {}
) {
  return new Promise((resolve, reject) => {
    const cache = network && walletCache[network] ? walletCache[network] : null;
    if (cache) {
      resetProcessDiagnostics(network);
      cache.lastCommandSent = commandLabel || summarizeBatchCommands(stdinCommands);
    }

    const { child, detached } = spawnZingoChild(args, { env, usePty });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const batchInput = normalizeBatchStdin(stdinCommands);

    const cleanupListeners = () => {
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
    };

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      recordOutputSnippet(network, stdout, stderr);
      terminateChildSafely(child, detached).finally(() => {
        reject(new Error(`zingo-cli timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    const onStdout = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      if (cache) {
        cache.stdoutBytesReceived += Buffer.byteLength(text, "utf8");
        cache.lastStdoutMs = Date.now();
      }
      stdout = appendBoundedBuffer(stdout, text);
      recordOutputSnippet(network, stdout, stderr);
    };
    const onStderr = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      if (cache) {
        cache.stderrBytesReceived += Buffer.byteLength(text, "utf8");
      }
      stderr = appendBoundedBuffer(stderr, text);
      recordOutputSnippet(network, stdout, stderr);
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        cleanupListeners();
        recordOutputSnippet(network, stdout, stderr);
        reject(err);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        cleanupListeners();
        recordOutputSnippet(network, stdout, stderr);
        if (code !== 0) {
          const detail = formatOutputSnippet(stderr || stdout) || `signal ${signal || "unknown"}`;
          reject(new Error(`zingo-cli exited ${code ?? "null"}: ${detail}`));
        } else {
          if (cache && cache.lastCommandSent) {
            cache.lastCommandCompleted = cache.lastCommandSent;
          }
          resolve({ stdout, stderr });
        }
      }
    });

    if (child.stdin) {
      child.stdin.on("error", () => { });
      child.stdin.write(batchInput);
      child.stdin.end();
    }
  });
}

function extractCompletedJsonSpans(rawOutput) {
  const clean = stripAnsiAndControl(rawOutput);
  const spans = [];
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
            spans.push({ value: JSON.parse(slice), start: i, end: j + 1 });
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

  return { spans, clean, lastConsumed };
}

function extractCompletedJsonValues(rawOutput) {
  const { spans, lastConsumed } = extractCompletedJsonSpans(rawOutput);
  return { values: spans.map((s) => s.value), lastConsumed };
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

async function ensureWalletInitialized(network, { overrideBirthday = null } = {}) {
  const activeState = DATA_DIR_STATE;
  if (!activeState.available) {
    throw new Error(
      activeState.error ||
        `Persistent Zcash data directory '${activeState.dataDir}' is unavailable.`
    );
  }
  const cfg = getNetworkConfig(network);
  if (!isDirWritable(cfg.dataDir)) {
    throw new Error(
      `Zcash ${network} wallet directory '${cfg.dataDir}' is unavailable or not writable.`
    );
  }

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

  // Preserve any existing persisted wallet on disk; never delete, wipe, or reinitialize zingo-wallet.dat
  if (hasPersistedWallet(cfg.dataDir)) {
    walletCache[network].initialized = true;
    walletCache[network].walletPersisted = true;
    walletCache[network].walletBirthday = readRecordedBirthday(cfg.dataDir);
    const activeCfg = getNetworkConfig(network);
    return { cfg: activeCfg, baseArgs: buildBaseArgs(activeCfg.server), recreated: false };
  }

  let recreated = false;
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

function isPepperSyncComplete(status, elapsedMs = 0, { consecutiveEmptyPolls = 0 } = {}) {
  if (!status || typeof status !== "object" || Array.isArray(status)) return false;
  if (!Array.isArray(status.scan_ranges) || status.scan_ranges.length > 0) return false;
  if (status.in_progress === true) return false;

  const hasPctField =
    status.percentage_total_blocks_scanned !== undefined &&
    status.percentage_total_blocks_scanned !== null;
  const pct = hasPctField ? Number(status.percentage_total_blocks_scanned) : NaN;
  const scanned = Number(status.total_blocks_scanned ?? status.synced_blocks ?? 0);

  if (status.in_progress === false) {
    // Reject contradictory partial progress even when in_progress is false
    if (Number.isFinite(pct) && pct < 100 && !(pct === 0 && scanned === 0)) {
      return false;
    }
    return true;
  }

  // If in_progress is omitted, require consecutive polls confirming empty scan_ranges and 100%
  if (
    status.in_progress === undefined &&
    consecutiveEmptyPolls >= 2 &&
    elapsedMs >= 0 &&
    Number.isFinite(pct) &&
    pct >= 100
  ) {
    return true;
  }

  return false;
}

const REPL_PROMPT_PREFIX_RE =
  /^(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*>>\s*/i;
const REPL_BARE_PROMPT_RE =
  /^(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*$/i;
const REPL_RETURNED_PROMPT_RE =
  /(?:^|\n)(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*>>[ \t]*$/i;

function hasReturnedPtyPrompt(text) {
  return REPL_RETURNED_PROMPT_RE.test(String(text || "").trimEnd());
}

function isPlainTextSyncIncomplete(nonEchoTail, rawTail = nonEchoTail) {
  const cleanNonEcho = String(nonEchoTail || "");
  const match = /\bsync\s+task\s+is\s+not\s+complete\.(?=\s|$)/i.exec(cleanNonEcho);
  if (!match) return false;
  const rawStr = String(rawTail || "");
  const rawMatch = /\bsync\s+task\s+is\s+not\s+complete\.(?=\s|$)/i.exec(rawStr);
  if (!rawMatch) return false;
  const afterMatch = rawStr.slice(rawMatch.index + rawMatch[0].length);
  return (
    /[\r\n]/.test(afterMatch) ||
    hasReturnedPtyPrompt(rawStr) ||
    rawMatch.index + rawMatch[0].length === rawStr.trimEnd().length
  );
}

function stripLeadingCommandEcho(text, cmd) {
  const escapedCmd = String(cmd || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactCmdRe = new RegExp(`^${escapedCmd}$`, "i");

  const lines = String(text || "").split("\n");
  const filtered = [];
  let strippedEcho = false;

  for (const line of lines) {
    let trimmed = line.trim();
    if (!trimmed) continue;

    // Strip any prompt prefix (e.g., "(test) Block:0 [Syncing] >> ") before checking echoed commands or output
    while (REPL_PROMPT_PREFIX_RE.test(trimmed)) {
      trimmed = trimmed.replace(REPL_PROMPT_PREFIX_RE, "").trim();
    }
    if (!trimmed || REPL_BARE_PROMPT_RE.test(trimmed)) {
      continue;
    }
    if (!strippedEcho && exactCmdRe.test(trimmed)) {
      strippedEcho = true;
      continue;
    }
    filtered.push(trimmed);
  }
  return filtered.join("\n");
}

async function runPepperSyncSession(
  network,
  baseArgs,
  timeoutMs,
  {
    inactivityTimeoutMs = SYNC_INACTIVITY_TIMEOUT_MS,
    pollResponseTimeoutMs = SYNC_POLL_RESPONSE_TIMEOUT_MS,
    pollCooldownMs = SYNC_POLL_COOLDOWN_MS,
    saveSettleMs = 1_500,
    usePty = Boolean(PTY_SCRIPT_BIN),
  } = {}
) {
  const cache = walletCache[network];
  const startedAt = Date.now();
  resetProcessDiagnostics(network);
  cache.syncProgress = null;
  cache.scanRanges = null;
  cache.totalBlocksScanned = null;
  cache.processState = "spawning";

  return new Promise((resolve, reject) => {
    const { child, detached } = spawnZingoChild(["--nosync", ...baseArgs], {
      env: process.env,
      usePty,
    });

    let stdout = "";
    let cleanStdout = "";
    let stderr = "";
    let parseOffset = 0;
    let finished = false;
    let scanCompleted = false;
    let awaitingPollResponse = false;
    let pollSequence = 0;
    let activePollSequence = 0;
    let consecutiveEmptyPolls = 0;
    let lastActivityAt = startedAt;
    let lastSyncStatus = null;
    let pollCooldownTimer = null;
    let pollResponseTimer = null;
    let saveSettleTimer = null;
    let inactivityTimer = null;

    const clearPollResponseTimer = () => {
      if (pollResponseTimer) {
        clearTimeout(pollResponseTimer);
        pollResponseTimer = null;
      }
    };

    const cleanupTimers = () => {
      if (pollCooldownTimer) {
        clearTimeout(pollCooldownTimer);
        pollCooldownTimer = null;
      }
      clearPollResponseTimer();
      if (saveSettleTimer) {
        clearTimeout(saveSettleTimer);
        saveSettleTimer = null;
      }
      if (inactivityTimer) {
        clearInterval(inactivityTimer);
        inactivityTimer = null;
      }
      clearTimeout(maxTimeoutTimer);
    };

    const cleanupListeners = () => {
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
    };

    const failSession = (state, errMessage) => {
      if (finished) return;
      finished = true;
      awaitingPollResponse = false;
      activePollSequence = 0;
      cache.processState = state;
      cleanupTimers();
      cleanupListeners();
      recordOutputSnippet(network, stdout, stderr);
      terminateChildSafely(child, detached).finally(() => {
        reject(new Error(errMessage));
      });
    };

    const maxTimeoutTimer = setTimeout(() => {
      failSession("timed_out", `zingo-cli sync timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    inactivityTimer = setInterval(() => {
      if (finished) return;
      const idleMs = Date.now() - lastActivityAt;
      if (idleMs > inactivityTimeoutMs) {
        failSession(
          "timed_out",
          `zingo-cli sync stalled (no output for ${idleMs}ms, state=${cache.processState})`
        );
      }
    }, Math.min(2_000, Math.max(200, Math.floor(inactivityTimeoutMs / 4))));

    const writeLine = (cmd) => {
      if (finished || !child.stdin || !child.stdin.writable) return false;
      cache.lastCommandSent = cmd;
      child.stdin.write(`${cmd}\n`);
      return true;
    };

    const sendQuitNow = () => {
      if (finished) return;
      if (saveSettleTimer) {
        clearTimeout(saveSettleTimer);
        saveSettleTimer = null;
      }
      if (cache.processState === "saving") {
        cache.lastCommandCompleted = "save";
      }
      cache.processState = "exiting";
      writeLine("quit");
      if (child.stdin) {
        child.stdin.end();
      }
    };

    const beginSaveAndQuit = () => {
      if (finished || cache.processState === "saving" || cache.processState === "exiting") return;
      if (pollCooldownTimer) {
        clearTimeout(pollCooldownTimer);
        pollCooldownTimer = null;
      }
      clearPollResponseTimer();
      awaitingPollResponse = false;
      activePollSequence = 0;
      scanCompleted = true;
      parseOffset = cleanStdout.length;
      cache.processState = "saving";
      writeLine("save");
      saveSettleTimer = setTimeout(sendQuitNow, saveSettleMs);
    };

    const sendNextPoll = () => {
      pollCooldownTimer = null;
      if (finished || cache.processState !== "polling_sync" || awaitingPollResponse) return;
      clearPollResponseTimer();
      pollSequence += 1;
      const expectedSeq = pollSequence;
      activePollSequence = expectedSeq;
      awaitingPollResponse = true;
      if (!writeLine("sync poll")) {
        awaitingPollResponse = false;
        activePollSequence = 0;
        failSession("failed", "Cannot write sync poll: zingo-cli stdin is not writable.");
        return;
      }
      pollResponseTimer = setTimeout(() => {
        if (finished || !awaitingPollResponse || activePollSequence !== expectedSeq) return;
        failSession(
          "timed_out",
          `zingo-cli sync poll timed out after ${pollResponseTimeoutMs}ms with no valid response (poll=${expectedSeq})`
        );
      }, pollResponseTimeoutMs);
    };

    const inspectNewOutput = () => {
      if (finished) return;
      const tail = cleanStdout.slice(parseOffset);
      if (!tail) return;

      if (
        cache.processState !== "exiting" &&
        /^\s*(?:unknown|unrecognized)\s+command/im.test(tail)
      ) {
        failSession(
          "failed",
          `UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(tail)}`
        );
        return;
      }

      if (cache.processState === "launching_sync") {
        const nonEchoTail = stripLeadingCommandEcho(tail, "sync run");
        if (!nonEchoTail.trim()) return;

        const { values } = extractCompletedJsonValues(nonEchoTail);
        const sawPollPayload = values.some(isSyncPollStatus);
        const sawExplicitSyncAck =
          /(?:launching sync task|sync started|already syncing|"sync_id"\s*:)/i.test(nonEchoTail);
        if (!sawPollPayload && !sawExplicitSyncAck) return;

        cache.lastCommandCompleted = "sync run";
        cache.processState = "polling_sync";
        parseOffset = cleanStdout.length;

        // If sync run already emitted a poll payload, process it immediately
        let handledInlinePoll = false;
        for (const val of values) {
          if (!isSyncPollStatus(val)) continue;
          handledInlinePoll = true;
          lastSyncStatus = val;
          const pct = Number(val.percentage_total_blocks_scanned ?? NaN);
          const rangesEmpty = Array.isArray(val.scan_ranges) && val.scan_ranges.length === 0;
          if (rangesEmpty && val.in_progress !== true && Number.isFinite(pct) && pct >= 100) {
            consecutiveEmptyPolls += 1;
          } else {
            consecutiveEmptyPolls = 0;
          }
          if (
            isPepperSyncComplete(val, Date.now() - startedAt, { consecutiveEmptyPolls })
          ) {
            beginSaveAndQuit();
            return;
          }
        }
        if (!handledInlinePoll) {
          pollCooldownTimer = setTimeout(sendNextPoll, Math.min(300, pollCooldownMs));
        }
        return;
      }

      if (cache.processState === "polling_sync") {
        const nonEchoTail = stripLeadingCommandEcho(tail, "sync poll");
        const { values, lastConsumed } = extractCompletedJsonValues(nonEchoTail);
        if (lastConsumed > 0) {
          parseOffset = cleanStdout.length;
        }

        let handledJsonPoll = false;
        for (const val of values) {
          if (!isSyncPollStatus(val)) continue;
          handledJsonPoll = true;
          clearPollResponseTimer();
          awaitingPollResponse = false;
          activePollSequence = 0;
          cache.lastCommandCompleted = "sync poll";
          lastSyncStatus = val;

          const pct = Number(val.percentage_total_blocks_scanned ?? NaN);
          const scanned = Number(val.total_blocks_scanned ?? val.synced_blocks ?? NaN);
          const remainingRanges = Array.isArray(val.scan_ranges) ? val.scan_ranges : null;
          const rangesEmpty = Boolean(remainingRanges && remainingRanges.length === 0);

          if (rangesEmpty && val.in_progress !== true && Number.isFinite(pct) && pct >= 100) {
            consecutiveEmptyPolls += 1;
          } else {
            consecutiveEmptyPolls = 0;
          }

          cache.scanRanges = remainingRanges;
          if (Number.isFinite(scanned)) {
            cache.totalBlocksScanned = scanned;
          }
          if (typeof val.synced_to_height === "number" && val.synced_to_height > 0) {
            cache.walletScannedHeight = val.synced_to_height;
          } else if (typeof val.wallet_height === "number" && val.wallet_height > 0) {
            cache.walletScannedHeight = val.wallet_height;
          }

          cache.syncProgress = {
            percent: Number.isFinite(pct) ? Number(pct.toFixed(2)) : null,
            scannedBlocks: Number.isFinite(scanned) ? scanned : null,
            remainingRanges: remainingRanges ? remainingRanges.length : null,
            inProgress: typeof val.in_progress === "boolean" ? val.in_progress : null,
          };
          cache.syncStateRange = {
            ...(cache.syncStateRange || {}),
            syncStatus: val,
          };

          if (
            isPepperSyncComplete(val, Date.now() - startedAt, { consecutiveEmptyPolls })
          ) {
            beginSaveAndQuit();
            return;
          }

          if (!pollCooldownTimer) {
            pollCooldownTimer = setTimeout(sendNextPoll, pollCooldownMs);
          }
        }

        if (
          !handledJsonPoll &&
          awaitingPollResponse &&
          isPlainTextSyncIncomplete(nonEchoTail, tail)
        ) {
          clearPollResponseTimer();
          awaitingPollResponse = false;
          activePollSequence = 0;
          consecutiveEmptyPolls = 0;
          parseOffset = cleanStdout.length;
          cache.lastCommandCompleted = "sync poll";
          cache.syncProgress = {
            ...(cache.syncProgress || {}),
            inProgress: true,
          };
          if (!pollCooldownTimer) {
            pollCooldownTimer = setTimeout(sendNextPoll, pollCooldownMs);
          }
        }
        return;
      }

      if (cache.processState === "saving") {
        const nonEchoTail = stripLeadingCommandEcho(tail, "save");
        if (
          /(?:launching save task|successfully saved|\bsaved\b|save complete|"result"\s*:\s*"success")/i.test(
            nonEchoTail
          )
        ) {
          sendQuitNow();
        }
      }
    };

    const appendCleanStdout = (text) => {
      const stripped = stripAnsiAndControl(text);
      const next = `${cleanStdout}${stripped}`;
      if (Buffer.byteLength(next, "utf8") <= MAX_STDIO_BUFFER_BYTES) {
        cleanStdout = next;
      } else {
        const prevLen = cleanStdout.length;
        const kept = next.slice(-MAX_STDIO_BUFFER_BYTES);
        const dropped = prevLen + stripped.length - kept.length;
        cleanStdout = kept;
        parseOffset = Math.max(0, parseOffset - Math.max(0, dropped));
      }
    };

    const onStdout = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      lastActivityAt = Date.now();
      cache.stdoutBytesReceived += Buffer.byteLength(text, "utf8");
      cache.lastStdoutMs = lastActivityAt;
      stdout = appendBoundedBuffer(stdout, text);
      appendCleanStdout(text);
      recordOutputSnippet(network, stdout, stderr);
      inspectNewOutput();
    };

    const onStderr = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      lastActivityAt = Date.now();
      cache.stderrBytesReceived += Buffer.byteLength(text, "utf8");
      stderr = appendBoundedBuffer(stderr, text);
      recordOutputSnippet(network, stdout, stderr);
      if (/^\s*(?:unknown|unrecognized)\s+command/im.test(text)) {
        failSession("failed", `UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(text)}`);
      }
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);

    child.on("error", (err) => {
      cleanupTimers();
      cleanupListeners();
      if (!finished) {
        finished = true;
        cache.processState = "failed";
        reject(err);
      }
    });

    child.on("close", (code, signal) => {
      cleanupTimers();
      cleanupListeners();
      if (finished) return;
      finished = true;
      recordOutputSnippet(network, stdout, stderr);

      if (/^\s*(?:unknown|unrecognized)\s+command/im.test(`${stdout}\n${stderr}`)) {
        cache.processState = "failed";
        return reject(new Error(`UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(stderr || stdout)}`));
      }
      if (code !== 0) {
        cache.processState = "failed";
        const detail = formatOutputSnippet(stderr || stdout) || `signal ${signal || "unknown"}`;
        return reject(new Error(`zingo-cli sync exited ${code ?? "null"}: ${detail}`));
      }
      if (!scanCompleted) {
        cache.processState = "failed";
        return reject(new Error("zingo-cli exited before PepperSync scan_ranges cleared."));
      }
      if (cache.processState === "exiting") {
        cache.lastCommandCompleted = "quit";
      }
      cache.processState = "completed";
      resolve({
        stdout,
        stderr,
        scanCompleted,
        lastSyncStatus,
        stdoutBytesReceived: cache.stdoutBytesReceived,
        stderrBytesReceived: cache.stderrBytesReceived,
      });
    });

    cache.processState = "launching_sync";
    if (!writeLine("sync run")) {
      failSession("failed", "Cannot write sync run: zingo-cli stdin is not writable.");
    }
  });
}

async function syncWallet(network, { timeoutMs = INCREMENTAL_SYNC_TIMEOUT_MS, syncOpts = {} } = {}) {
  const { baseArgs } = await ensureWalletInitialized(network);
  try {
    return await runPepperSyncSession(network, baseArgs, timeoutMs, syncOpts);
  } catch (err) {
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
    return val.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        ("txid" in item || "transaction_id" in item || "tx_id" in item) &&
        ("kind" in item || "blockheight" in item || "status" in item || "value" in item || "amount" in item)
    );
  }
  return (
    typeof val === "object" &&
    !Array.isArray(val) &&
    Array.isArray(val.value_transfers) &&
    val.value_transfers.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        ("txid" in item || "transaction_id" in item || "tx_id" in item)
    )
  );
}

function collectNonJsonText(clean, spans) {
  const parts = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start > cursor) {
      parts.push(clean.slice(cursor, s.start));
    }
    cursor = s.end;
  }
  if (cursor < clean.length) {
    parts.push(clean.slice(cursor));
  }
  return parts.join("\n");
}

function parseStandaloneHeightFromText(text) {
  const lines = String(text || "").split(/\r?\n/);
  for (let idx = lines.length - 1; idx >= 0; idx -= 1) {
    const t = lines[idx].trim();
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

async function readAddressesAndBalance(network) {
  const cache = walletCache[network];
  if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  const balOut = await execWalletCommand(network, ["balance"], { nosync: true });
  const balValues = extractAllJsonValues(balOut.stdout);
  const balJson = balValues.find(isBalancePayload) || null;
  if (balJson) {
    const nextBalances = parseBalances(balJson);
    if (Number.isFinite(nextBalances.totalShieldedZatoshis)) {
      cache.balances = nextBalances;
      return true;
    }
  }
  return false;
}

async function readPreSyncStatusIntoCache(network) {
  const cache = walletCache[network];
  const { baseArgs } = await ensureWalletInitialized(network);
  const out = await runZingoCli(["--nosync", ...baseArgs], {
    stdinCommands: "sync status\ninfo\nheight\nquit\n",
    timeoutMs: Math.min(20_000, COMMAND_TIMEOUT_MS),
    network,
  });
  const { spans, clean } = extractCompletedJsonSpans(out.stdout);
  let tipHeight = null;
  let scannedHeight = null;
  let scanRanges = null;

  for (const s of spans) {
    const val = s.value;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    if (Array.isArray(val.scan_ranges) && scanRanges === null) {
      scanRanges = val.scan_ranges;
    }
    if ("latest_block_height" in val && typeof val.latest_block_height === "number" && val.latest_block_height > 0) {
      tipHeight = val.latest_block_height;
    } else {
      const candidate = val.synced_to_height ?? val.wallet_height ?? val.height;
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
        scannedHeight = candidate;
      }
    }
  }
  if (scannedHeight === null) {
    scannedHeight = parseStandaloneHeightFromText(collectNonJsonText(clean, spans));
  }
  if (tipHeight !== null) cache.chainTipHeight = tipHeight;
  if (scannedHeight !== null) {
    cache.walletScannedHeight = scannedHeight;
    cache.blockHeight = scannedHeight;
  }
  if (scanRanges !== null) cache.scanRanges = scanRanges;
}

function computeSyncTimeoutMs(network, { recreated = false, walletExistedBeforeSync = true, cache = walletCache[network] } = {}) {
  if (recreated || !walletExistedBeforeSync) {
    return INITIAL_SYNC_TIMEOUT_MS;
  }
  const c = cache || walletCache[network];
  if (!c) return EXISTING_WALLET_CATCHUP_TIMEOUT_MS;

  const hasRemainingRanges = Array.isArray(c.scanRanges) && c.scanRanges.length > 0;
  if (!c.synced || !c.lastSyncedAt || hasRemainingRanges) {
    return EXISTING_WALLET_CATCHUP_TIMEOUT_MS;
  }

  if (
    typeof c.chainTipHeight !== "number" ||
    !Number.isFinite(c.chainTipHeight) ||
    typeof c.walletScannedHeight !== "number" ||
    !Number.isFinite(c.walletScannedHeight)
  ) {
    // Insufficient height data to confirm wallet is caught up; preserve conservative catch-up timeout
    return EXISTING_WALLET_CATCHUP_TIMEOUT_MS;
  }

  const lag = c.chainTipHeight - c.walletScannedHeight;
  if (lag > CATCHUP_LAG_BLOCKS) {
    return EXISTING_WALLET_CATCHUP_TIMEOUT_MS;
  }

  return INCREMENTAL_SYNC_TIMEOUT_MS;
}

async function readWalletStateIntoCache(network) {
  const cache = walletCache[network];
  try {
    const { cfg, baseArgs } = await ensureWalletInitialized(network);

    if (!cache.addresses.unifiedAddress) {
      const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
      cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
    }

    // Run fast single-process --nosync batch read (< 300ms) for balance, value_transfers, summaries, notes, sync status, info, and height
    const batchOut = await runZingoCli(["--nosync", ...baseArgs], {
      stdinCommands: "balance\nvalue_transfers\nsummaries\nnotes\nsync status\ninfo\nheight\nquit\n",
      timeoutMs: COMMAND_TIMEOUT_MS,
      network,
    });

    const { spans, clean } = extractCompletedJsonSpans(batchOut.stdout);
    const nonJsonAll = collectNonJsonText(clean, spans);
    if (
      /^\s*(?:unknown|unrecognized)\s+command/im.test(`${nonJsonAll}\n${batchOut.stderr || ""}`)
    ) {
      throw new Error(
        `zingo-cli rejected wallet state command: ${formatOutputSnippet(nonJsonAll || batchOut.stderr)}`
      );
    }

    const balanceIdx = spans.findIndex((s) => isBalancePayload(s.value));
    if (balanceIdx < 0) {
      throw new Error("zingo-cli wallet read failed: missing valid balance JSON.");
    }
    const balanceSpan = spans[balanceIdx];
    const balanceJson = balanceSpan.value;
    const nextBalances = parseBalances(balanceJson);
    if (!Number.isFinite(nextBalances.totalShieldedZatoshis)) {
      throw new Error("zingo-cli wallet read failed: invalid numeric balance values.");
    }

    // Validate the actual value_transfers response immediately following balance (never fall back to notes [])
    const vtSpan = spans[balanceIdx + 1] || null;
    const gapBetweenBalanceAndVt = clean.slice(
      balanceSpan.end,
      vtSpan ? vtSpan.start : clean.length
    );
    if (
      /(?:^\s*error\b|error\s*:|failed\s+to|corrupt|invalid)/im.test(gapBetweenBalanceAndVt)
    ) {
      throw new Error("zingo-cli wallet read failed: invalid value_transfers output.");
    }
    if (!vtSpan || !isValueTransfersPayload(vtSpan.value)) {
      throw new Error("zingo-cli wallet read failed: missing valid value_transfers JSON.");
    }
    const valueTransfersList = Array.isArray(vtSpan.value)
      ? vtSpan.value
      : vtSpan.value.value_transfers;

    let syncStatusJson = null;
    let infoJson = null;
    let nextChainTipHeight = null;
    let scannedHeight = null;
    const rawEntries = [];

    for (let idx = balanceIdx + 1; idx < spans.length; idx += 1) {
      const val = spans[idx].value;

      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        scannedHeight = val;
        continue;
      }

      if (Array.isArray(val)) {
        rawEntries.push(...val);
        continue;
      }

      if (val && typeof val === "object") {
        if (!syncStatusJson && isSyncPollStatus(val)) {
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
          if (typeof val.latest_block_height === "number" && val.latest_block_height > 0) {
            nextChainTipHeight = val.latest_block_height;
          }
        }
        // Genuine wallet scanned height: never read info.latest_block_height as walletScannedHeight
        if (!("latest_block_height" in val)) {
          const candidate = val.synced_to_height ?? val.wallet_height ?? val.height;
          if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
            scannedHeight = candidate;
          }
        }
        const items = collectRawEntries(val);
        if (items.length > 0) {
          rawEntries.push(...items);
        }
      }
    }

    if (scannedHeight === null) {
      scannedHeight = parseStandaloneHeightFromText(nonJsonAll);
    }

    if (!infoJson || nextChainTipHeight === null) {
      throw new Error("zingo-cli wallet read failed: missing valid info/latest_block_height JSON.");
    }
    if (scannedHeight === null) {
      throw new Error("zingo-cli wallet read failed: missing valid wallet height response.");
    }

    const confirmationRefHeight = nextChainTipHeight ?? scannedHeight;
    const nextTransactions = mergeNormalizedTransactions(rawEntries, confirmationRefHeight);
    const nextValueTransfersCount = valueTransfersList.length;

    const compactTransfers = valueTransfersList.map((t) => ({
      txid: t.txid || t.transaction_id || null,
      kind: t.kind || null,
      value: Number(t.value ?? t.amount ?? 0),
      status: t.status || null,
      blockheight: t.blockheight ?? t.block_height ?? t.blockHeight ?? null,
    }));

    const rawBal = balanceJson || {};
    const compactBalance = {
      confirmed_orchard: Number(rawBal.confirmed_orchard_balance ?? rawBal.spendable_orchard_balance ?? 0),
      unconfirmed_orchard: Number(rawBal.unconfirmed_orchard_balance ?? 0),
      total_orchard: Number(rawBal.total_orchard_balance ?? 0),
      confirmed_sapling: Number(rawBal.confirmed_sapling_balance ?? rawBal.spendable_sapling_balance ?? 0),
      unconfirmed_sapling: Number(rawBal.unconfirmed_sapling_balance ?? 0),
      total_sapling: Number(rawBal.total_sapling_balance ?? 0),
    };

    const diagnosticSummary = JSON.stringify({
      value_transfers: compactTransfers,
      balance: compactBalance,
    });

    // Compute updated sync metadata cleanly before committing snapshot
    let nextScanRanges = cache.scanRanges;
    let nextTotalBlocksScanned = cache.totalBlocksScanned;
    let nextSyncProgress = cache.syncProgress;
    if (syncStatusJson) {
      if (Array.isArray(syncStatusJson.scan_ranges)) {
        nextScanRanges = syncStatusJson.scan_ranges;
      }
      const scannedCount = Number(
        syncStatusJson.total_blocks_scanned ?? syncStatusJson.synced_blocks ?? NaN
      );
      if (Number.isFinite(scannedCount)) {
        nextTotalBlocksScanned = scannedCount;
      }
      const pct = Number(syncStatusJson.percentage_total_blocks_scanned ?? NaN);
      nextSyncProgress = {
        ...(cache.syncProgress || {}),
        percent: Number.isFinite(pct) ? Number(pct.toFixed(2)) : cache.syncProgress?.percent ?? null,
        scannedBlocks: Number.isFinite(scannedCount)
          ? scannedCount
          : cache.syncProgress?.scannedBlocks ?? null,
        remainingRanges: Array.isArray(syncStatusJson.scan_ranges)
          ? syncStatusJson.scan_ranges.length
          : cache.syncProgress?.remainingRanges ?? null,
        inProgress:
          typeof syncStatusJson.in_progress === "boolean"
            ? syncStatusJson.in_progress
            : cache.syncProgress?.inProgress ?? null,
      };
    }

    // Atomic commit: only mutate cache after every required validation passes
    cache.balances = nextBalances;
    cache.chainTipHeight = nextChainTipHeight;
    cache.walletScannedHeight = scannedHeight;
    cache.blockHeight = scannedHeight;
    cache.scanRanges = nextScanRanges;
    cache.totalBlocksScanned = nextTotalBlocksScanned;
    cache.syncProgress = nextSyncProgress;
    cache.syncStateRange = {
      syncStatus: syncStatusJson || null,
      info: infoJson,
    };
    cache.walletBirthday = readRecordedBirthday(cfg.dataDir);
    cache.transactions = nextTransactions;
    cache.valueTransfersCount = nextValueTransfersCount;
    cache.lastWalletReadSnippet = redactSensitiveText(diagnosticSummary).slice(0, 600);
    cache.lastWalletRefreshAt = new Date().toISOString();
    cache.cacheRefreshOk = true;

    console.log(
      `[trustpay-shielded-relayer] ${network} wallet read (transfers=${cache.valueTransfersCount}, totalShielded=${cache.balances.totalShieldedZatoshis}):`,
      cache.lastWalletReadSnippet
    );
  } catch (err) {
    cache.cacheRefreshOk = false;
    cache.synced = false;
    throw err;
  }
}

async function syncWalletWithFallback(
  network,
  { timeoutMs = INCREMENTAL_SYNC_TIMEOUT_MS, syncOpts = {} } = {}
) {
  const candidates = serverCandidates[network];
  let lastErr = null;

  for (let attempt = 0; attempt < candidates.length; attempt++) {
    const currentUrl = getNetworkConfig(network).server;
    walletCache[network].lightwalletdUrl = currentUrl;
    try {
      return await syncWallet(network, { timeoutMs, syncOpts });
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

async function syncAndRefreshCache(network, { syncOpts = {} } = {}) {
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
      // Populate derived vaultAddress immediately so /health displays it before scan finishes
      if (!cache.addresses.unifiedAddress) {
        await readAddressesAndBalance(network).catch(() => {});
      }
      if (
        walletExistedBeforeSync &&
        !recreated &&
        (cache.walletScannedHeight === null || cache.chainTipHeight === null)
      ) {
        await readPreSyncStatusIntoCache(network).catch(() => {});
      }
      const effectiveTimeoutMs = computeSyncTimeoutMs(network, {
        recreated,
        walletExistedBeforeSync,
        cache,
      });
      const syncResult = await syncWalletWithFallback(network, {
        timeoutMs: effectiveTimeoutMs,
        syncOpts,
      });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const remainingRanges = cache.scanRanges ?? cache.syncStateRange?.syncStatus?.scan_ranges;
      const scanRangesCleared = !(Array.isArray(remainingRanges) && remainingRanges.length > 0);
      const allDone =
        Boolean(syncResult?.scanCompleted) &&
        cache.cacheRefreshOk === true &&
        scanRangesCleared;
      cache.synced = allDone;
      if (allDone) {
        cache.lastSyncedAt = new Date().toISOString();
        cache.lastSyncedMs = Date.now();
        cache.lastError = null;
      }
    });
  } catch (err) {
    cache.synced = false;
    cache.lastError = sanitizeErrorMessage(err);
    console.warn(`[trustpay-shielded-relayer] ${network} background sync warning:`, cache.lastError);
  } finally {
    cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
    cache.syncDurationMs = cache.syncStartedMs ? Date.now() - cache.syncStartedMs : null;
    cache.isSyncing = false;
    syncScheduled[network] = false;
  }
}

function triggerBackgroundSync(network) {
  if (!DATA_DIR_STATE.available) return;
  const cache = walletCache[network];
  if (!cache?.configured || cache.isSyncing || syncScheduled[network]) {
    return;
  }
  syncScheduled[network] = true;
  void syncAndRefreshCache(network);
}

async function performRescan(network, _requestedBirthday, { syncOpts = {} } = {}) {
  const cache = walletCache[network];
  if (!cache.configured) {
    throw new Error(`ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`);
  }

  const cfg = getNetworkConfig(network);
  try {
    await enqueueNetworkTask(network, async () => {
      cache.isSyncing = true;
      cache.syncStartedMs = Date.now();
      cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
      cache.syncDurationMs = 0;

      // Strictly non-destructive: preserve persisted wallet files and execute in-place rescan + PepperSync
      await ensureWalletInitialized(network);
      if (!cache.addresses.unifiedAddress) {
        await readAddressesAndBalance(network).catch(() => {});
      }
      try {
        await execWalletCommand(network, ["rescan"], {
          nosync: true,
          timeoutMs: COMMAND_TIMEOUT_MS,
        });
      } catch (rescanErr) {
        if (/timed out/i.test(rescanErr?.message || "")) throw rescanErr;
      }
      const syncResult = await syncWalletWithFallback(network, {
        timeoutMs: INITIAL_SYNC_TIMEOUT_MS,
        syncOpts,
      });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const remainingRanges = cache.scanRanges ?? cache.syncStateRange?.syncStatus?.scan_ranges;
      const scanRangesCleared = !(Array.isArray(remainingRanges) && remainingRanges.length > 0);
      const allDone =
        Boolean(syncResult?.scanCompleted) &&
        cache.cacheRefreshOk === true &&
        scanRangesCleared;
      cache.synced = allDone;
      if (allDone) {
        cache.lastSyncedAt = new Date().toISOString();
        cache.lastSyncedMs = Date.now();
        cache.lastError = null;
      }
    });
  } catch (err) {
    cache.synced = false;
    cache.lastError = sanitizeErrorMessage(err);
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
  const msSinceLastStdout = cache.lastStdoutMs ? Math.max(0, Date.now() - cache.lastStdoutMs) : null;
  return {
    configured: cache.configured,
    dataDir: cache.dataDir,
    walletPersisted: cache.walletPersisted,
    walletBirthday: cache.walletBirthday || readRecordedBirthday(cache.dataDir),
    initialized: cache.initialized,
    synced: cache.synced,
    isSyncing: cache.isSyncing,
    processState: cache.processState,
    ptyEnabled: Boolean(PTY_SCRIPT_BIN),
    syncStartedAt: cache.syncStartedAt,
    syncDurationMs: liveDuration,
    syncProgress: cache.syncProgress,
    syncStateRange: cache.syncStateRange
      ? sanitizeDiagnosticJsonValue(cache.syncStateRange)
      : null,
    lastSyncedAt: cache.lastSyncedAt,
    lastWalletRefreshAt: cache.lastWalletRefreshAt,
    cacheRefreshOk: cache.cacheRefreshOk,
    lastCommandSent: cache.lastCommandSent,
    lastCommandCompleted: cache.lastCommandCompleted,
    stdoutBytesReceived: cache.stdoutBytesReceived,
    stderrBytesReceived: cache.stderrBytesReceived,
    msSinceLastStdout,
    chainTipHeight: cache.chainTipHeight,
    walletScannedHeight: cache.walletScannedHeight,
    scanRanges: cache.scanRanges,
    totalBlocksScanned: cache.totalBlocksScanned,
    blockHeight: cache.walletScannedHeight ?? null,
    lightwalletdUrl: cache.lightwalletdUrl,
    vaultAddress: cache.addresses?.unifiedAddress || null,
    saplingAddress: cache.addresses?.saplingAddress || null,
    transparentAddress: cache.addresses?.transparentAddress || null,
    shieldedBalanceZatoshis: Number(cache.balances?.totalShieldedZatoshis ?? 0),
    spendableShieldedZatoshis: Number(cache.balances?.spendableShieldedZatoshis ?? 0),
    unconfirmedBalanceZatoshis: Number(cache.balances?.unconfirmedShieldedZatoshis ?? 0),
    valueTransfersCount: Number(cache.valueTransfersCount ?? 0),
    recentTxIds: getRecentIncomingTxIds(cache.transactions, 10),
    lastWalletReadSnippet: cache.lastWalletReadSnippet
      ? redactSensitiveText(cache.lastWalletReadSnippet)
      : "",
    lastError: cache.lastError ? sanitizeErrorMessage(cache.lastError) : null,
    lastOutputSnippet: cache.lastOutputSnippet
      ? redactSensitiveText(cache.lastOutputSnippet)
      : "",
  };
}

// Public minimal liveness/readiness endpoint for Docker HEALTHCHECK (zero sensitive fields)
app.get("/health", (_req, res) => {
  const configuredCaches = Object.values(walletCache).filter((c) => c.configured);
  const allSynced =
    configuredCaches.length > 0 && configuredCaches.every((c) => c.synced);
  const activeCache = walletCache.testnet.configured
    ? walletCache.testnet
    : walletCache.mainnet;

  res.status(DATA_DIR_STATE.available ? 200 : 503).json({
    ok: DATA_DIR_STATE.available,
    service: "trustpay-zcash-shielded-relayer",
    configured: configuredCaches.length > 0,
    dataDirAvailable: DATA_DIR_STATE.available,
    synced: DATA_DIR_STATE.available && allSynced,
    isSyncing: Boolean(activeCache.isSyncing),
    processState: activeCache.configured ? activeCache.processState : "unconfigured",
  });
});

app.use("/api", checkBearerAuth);

// Authenticated operator diagnostics endpoint (never reachable before checkBearerAuth)
app.get("/api/diagnostics", (_req, res) => {
  const configuredCaches = Object.values(walletCache).filter((c) => c.configured);
  const allSynced =
    configuredCaches.length > 0 && configuredCaches.every((c) => c.synced);
  const latestSyncedAt =
    configuredCaches
      .map((c) => c.lastSyncedAt)
      .filter(Boolean)
      .sort()
      .pop() || null;

  const activeCache = walletCache.testnet.configured
    ? walletCache.testnet
    : walletCache.mainnet;
  const activeHealth = formatNetworkHealth(activeCache);

  res.status(DATA_DIR_STATE.available ? 200 : 503).json({
    ok: DATA_DIR_STATE.available,
    service: "trustpay-zcash-shielded-relayer",
    dataDir: DATA_DIR,
    dataDirAvailable: DATA_DIR_STATE.available,
    ptyEnabled: Boolean(PTY_SCRIPT_BIN),
    walletPersisted: activeHealth.walletPersisted,
    walletBirthday: activeHealth.walletBirthday,
    synced: DATA_DIR_STATE.available && allSynced,
    isSyncing: activeHealth.isSyncing,
    processState: activeHealth.processState,
    syncStartedAt: activeHealth.syncStartedAt,
    syncDurationMs: activeHealth.syncDurationMs,
    syncProgress: activeHealth.syncProgress,
    syncStateRange: activeHealth.syncStateRange,
    lastSyncedAt: latestSyncedAt,
    lastWalletRefreshAt: activeHealth.lastWalletRefreshAt,
    cacheRefreshOk: activeHealth.cacheRefreshOk,
    lastCommandSent: activeHealth.lastCommandSent,
    lastCommandCompleted: activeHealth.lastCommandCompleted,
    stdoutBytesReceived: activeHealth.stdoutBytesReceived,
    stderrBytesReceived: activeHealth.stderrBytesReceived,
    msSinceLastStdout: activeHealth.msSinceLastStdout,
    chainTipHeight: activeHealth.chainTipHeight,
    walletScannedHeight: activeHealth.walletScannedHeight,
    scanRanges: activeHealth.scanRanges,
    totalBlocksScanned: activeHealth.totalBlocksScanned,
    blockHeight: activeHealth.walletScannedHeight,
    lightwalletdUrl: activeHealth.lightwalletdUrl,
    vaultAddress: activeHealth.vaultAddress,
    shieldedBalanceZatoshis: activeHealth.shieldedBalanceZatoshis,
    spendableShieldedZatoshis: activeHealth.spendableShieldedZatoshis,
    unconfirmedBalanceZatoshis: activeHealth.unconfirmedBalanceZatoshis,
    valueTransfersCount: activeHealth.valueTransfersCount,
    recentTxIds: activeHealth.recentTxIds,
    lastWalletReadSnippet: activeHealth.lastWalletReadSnippet,
    lastOutputSnippet: activeHealth.lastOutputSnippet,
    lastError:
      activeHealth.lastError ||
      (DATA_DIR_STATE.error ? sanitizeErrorMessage(DATA_DIR_STATE.error) : null),
    networks: {
      testnet: formatNetworkHealth(walletCache.testnet),
      mainnet: formatNetworkHealth(walletCache.mainnet),
    },
  });
});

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

  void performRescan(network, parsedBirthday).catch(() => { });

  return res.status(202).json({
    ok: true,
    success: true,
    rescanning: true,
    network,
    birthday: parsedBirthday || getNetworkConfig(network).birthday || null,
    message: `Triggered ${network} shielded wallet rescan in the background. Poll authenticated GET /api/diagnostics for live progress.`,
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

  // Refresh cleanly via single background sync loop if cache is stale or unsynced (never spawn competing HTTP syncs)
  if (!cache.synced || Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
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
      blockHeight: cache.walletScannedHeight ?? cache.blockHeight,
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
    blockHeight: cache.walletScannedHeight ?? cache.blockHeight,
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
      await readWalletStateIntoCache(network).catch(() => { });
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

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[trustpay-shielded-relayer] listening on port ${PORT}`);

    if (!DATA_DIR_STATE.available) {
      console.error(
        `[trustpay-shielded-relayer] Skipping background wallet sync: ${DATA_DIR_STATE.error}`
      );
      return;
    }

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
}

export {
  app,
  walletCache,
  resolveDataDir,
  computeSyncTimeoutMs,
  terminateChildSafely,
  ensureWalletInitialized,
  runPepperSyncSession,
  syncWallet,
  syncAndRefreshCache,
  triggerBackgroundSync,
  readWalletStateIntoCache,
  formatNetworkHealth,
  isPepperSyncComplete,
  isPlainTextSyncIncomplete,
  stripLeadingCommandEcho,
  extractCompletedJsonValues,
  extractCompletedJsonSpans,
  redactSensitiveText,
  sanitizeErrorMessage,
  shellQuoteArg,
};
