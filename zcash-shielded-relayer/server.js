import { spawn } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

const PORT = Number(process.env.PORT || 7860);
const ZINGO_BIN = process.env.ZINGO_BIN || "zingo-cli";
const RELAYER_TOKEN = (process.env.ZCASH_SHIELDED_RELAYER_TOKEN || "").trim();

function resolveAdapterBin(env = process.env) {
  const configured = env.ZINGO_ADAPTER_BIN?.trim();
  if (configured) {
    return fs.existsSync(configured) ? configured : null;
  }
  const defaultPath = "/usr/local/bin/trustpay-zingo-adapter";
  return fs.existsSync(defaultPath) ? defaultPath : null;
}

const DEFAULT_OBSERVER_CONFIRMATIONS = Math.max(
  0,
  Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS ?? (process.env.ZCASH_ALLOW_UNCONFIRMED_UTXOS === "true" ? 0 : 1))
);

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
  process.env.ZINGO_COMMAND_RESPONSE_TIMEOUT_MS ||
  process.env.ZINGO_SYNC_POLL_RESPONSE_TIMEOUT_MS ||
  15_000
);
const SAVE_COMMAND_TIMEOUT_MS = Number(
  process.env.ZINGO_SAVE_TIMEOUT_MS ||
  Math.max(45_000, SYNC_POLL_RESPONSE_TIMEOUT_MS)
);
const SYNC_PROGRESS_STALL_TIMEOUT_MS = Number(
  process.env.ZINGO_SYNC_PROGRESS_STALL_TIMEOUT_MS || 120_000
);
const SYNC_SAFETY_TIMEOUT_MS = Number(
  process.env.ZINGO_SYNC_SAFETY_TIMEOUT_MS || 3_600_000
);
const SYNC_STOP_TIMEOUT_MS = Number(
  process.env.ZINGO_SYNC_STOP_TIMEOUT_MS || 20_000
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
    lastProgressAt: null,
    lastProgressMs: 0,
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
    derivedAddresses: [],
    balances: {
      spendableShieldedZatoshis: 0,
      totalShieldedZatoshis: 0,
      unconfirmedShieldedZatoshis: 0,
      spendableTransparentZatoshis: 0,
      raw: {},
    },
    transactions: [],
    incomingNotes: [],
    outgoingTransfers: [],
    observerCheckpoint: {
      checkpointEpoch: randomUUID(),
      lastScannedHeight: null,
      lastEventSeq: 0,
      reorgCount: 0,
      knownNotes: {},
      events: [],
      updatedAt: null,
    },
    payoutLedger: {},
  };
}

const walletCache = {
  testnet: createEmptyCache("testnet"),
  mainnet: createEmptyCache("mainnet"),
};

const activeQueueDepth = {
  testnet: 0,
  mainnet: 0,
};

function enqueueNetworkTask(network, fn) {
  const previous = networkQueues[network] || Promise.resolve();
  activeQueueDepth[network] = (activeQueueDepth[network] || 0) + 1;
  const runTask = previous.then(fn, fn).finally(() => {
    activeQueueDepth[network] = Math.max(0, (activeQueueDepth[network] || 1) - 1);
  });
  networkQueues[network] = runTask.catch(() => { });
  return runTask;
}

class RelayerBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = "RelayerBusyError";
    this.retryAfterSeconds = 5;
  }
}

async function enqueueNetworkTaskWithTimeout(network, timeoutMs, fn) {
  const previous = networkQueues[network] || Promise.resolve();
  if (activeQueueDepth[network] > 0 && timeoutMs > 0) {
    let timedOut = false;
    const lockResult = await Promise.race([
      previous.then(() => "ready", () => "ready"),
      new Promise((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve("timeout");
        }, timeoutMs)
      ),
    ]);
    if (lockResult === "timeout" && timedOut) {
      throw new RelayerBusyError(
        `Relayer ${network} wallet queue is busy syncing; retry shortly.`
      );
    }
  }
  return enqueueNetworkTask(network, fn);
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
  if (
    /(?:sync stop timed out|zingo-cli save|save failed|save task|quit timed out|no meaningful progress|exited before|exited unexpectedly)/i.test(
      msg
    )
  ) {
    return false;
  }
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
    child.stdin?.on("error", () => { });
    return { child, usingPty: true, detached: posixDetached };
  }

  const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(ZINGO_BIN);
  const child = spawn(ZINGO_BIN, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: spawnEnv,
    detached: posixDetached,
    shell: useShell,
  });
  child.stdin?.on("error", () => { });
  return { child, usingPty: false, detached: posixDetached };
}

function terminateChildSafely(
  child,
  detached = false,
  { killEscalationMs = 1_000, maxWaitMs = 3_000 } = {}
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
        console.warn(
          `[trustpay-shielded-relayer] Child pid=${child.pid ?? "unknown"} still unreaped after ${maxWaitMs}ms`
        );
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
          const initOut = await runZingoCli(
            [...attemptBaseArgs, "--seed", cfg.seed, ...birthdayArgs, "--nosync"],
            { stdinCommands: "save shutdown\nquit\n", network }
          );
          assertBatchPersistence(initOut, `${network} init`);
          if (initialBirthday) {
            writeRecordedBirthday(cfg.dataDir, initialBirthday);
            walletCache[network].walletBirthday = initialBirthday;
          }
          lastErr = null;
          break;
        } catch (err1) {
          try {
            const initOut2 = await runZingoCli(["--nosync", ...attemptBaseArgs, ...birthdayArgs], {
              env: childEnv,
              stdinCommands: "addresses\nsave shutdown\nquit\n",
              network,
            });
            assertBatchPersistence(initOut2, `${network} init`);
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

function assertBatchPersistence(out, contextLabel = "zingo-cli") {
  const combined = stripAnsiAndControl([out?.stdout, out?.stderr].filter(Boolean).join("\n"));
  if (
    /(?:\bsave failed\b|not saved|could not be saved|requires a subcommand|unrecognized subcommand 'shutdown'|unexpected argument 'shutdown')/i.test(
      combined
    )
  ) {
    throw new Error(`${contextLabel} save failed: ${formatOutputSnippet(combined)}`);
  }
  if (!/\bsave task shutdown successfully\b/i.test(combined)) {
    throw new Error(
      `${contextLabel} save could not be confirmed: ${formatOutputSnippet(combined)}`
    );
  }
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
  if (includeSave) lines.push("save shutdown");
  const batchCommands = `${lines.join("\n")}\nquit\n`;

  try {
    const res = await runZingoCli(fullArgs, { stdinCommands: batchCommands, timeoutMs, network });
    if (/^\s*(?:unknown|unrecognized)\s+command/im.test(`${res.stdout}\n${res.stderr}`)) {
      throw new Error(
        `zingo-cli rejected command '${cmdLine}': ${formatOutputSnippet(res.stdout || res.stderr)}`
      );
    }
    if (includeSave) {
      assertBatchPersistence(res, `${network} ${cmdLine}`);
    }
    return res;
  } catch (batchErr) {
    if (/timed out/i.test(batchErr?.message || "")) {
      throw batchErr;
    }
    try {
      const res2 = await runZingoCli([...fullArgs, ...commandArgs], {
        stdinCommands: includeSave ? "save shutdown\nquit\n" : "quit\n",
        timeoutMs,
        network,
      });
      if (includeSave) {
        assertBatchPersistence(res2, `${network} ${cmdLine}`);
      }
      return res2;
    } catch {
      throw batchErr;
    }
  }
}

const COMPLETED_SCAN_PRIORITY = "Scanned";
const NULLIFIER_PENDING_PRIORITIES = new Set([
  "ScannedWithoutMapping",
  "RefetchingNullifiers",
]);

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isSyncPollStatus(val) {
  return Boolean(
    val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    ("scan_ranges" in val ||
      "percentage_total_blocks_scanned" in val ||
      "percentage_total_outputs_scanned" in val ||
      "total_blocks_scanned" in val ||
      "total_outputs_scanned" in val ||
      "sync_id" in val)
  );
}

/**
 * Inspects a structured Zingo `sync status` (SyncProgress) or legacy poll JSON object,
 * separating completed `"Scanned"` ranges from active/pending `ScanPriority` ranges and
 * building a canonical progress fingerprint to detect stalled non-advancing loops.
 */
function evaluateSyncStatus(status) {
  const valid = Boolean(status && typeof status === "object" && !Array.isArray(status));
  const hasScanRanges = valid && Array.isArray(status.scan_ranges);
  const ranges = hasScanRanges ? status.scan_ranges : [];

  let scannedRangeCount = 0;
  let nonScannedRangeCount = 0;
  let invalidRangeBoundsCount = 0;
  let nullifierPendingCount = 0;
  let activeScanCount = 0;
  let highestScannedEndBlock = null;
  let highestRangeEndBlock = null;
  const priorityCounts = {};
  const pendingPrioritiesSet = new Set();
  let sawPriorityField = false;

  for (const r of ranges) {
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      nonScannedRangeCount += 1;
      invalidRangeBoundsCount += 1;
      pendingPrioritiesSet.add("InvalidRange");
      priorityCounts.InvalidRange = (priorityCounts.InvalidRange || 0) + 1;
      continue;
    }

    if ("priority" in r) sawPriorityField = true;
    const priority = typeof r.priority === "string" ? r.priority.trim() : "";
    const normalizedPriority = priority || "Unspecified";
    priorityCounts[normalizedPriority] = (priorityCounts[normalizedPriority] || 0) + 1;

    const startBlock = toFiniteNumberOrNull(r.start_block);
    const endBlock = toFiniteNumberOrNull(r.end_block);
    if (
      startBlock === null ||
      endBlock === null ||
      startBlock < 0 ||
      endBlock < 0 ||
      startBlock > endBlock
    ) {
      invalidRangeBoundsCount += 1;
    } else {
      highestRangeEndBlock =
        highestRangeEndBlock === null ? endBlock : Math.max(highestRangeEndBlock, endBlock);
    }

    if (normalizedPriority === COMPLETED_SCAN_PRIORITY) {
      scannedRangeCount += 1;
      if (endBlock !== null && endBlock >= 0) {
        highestScannedEndBlock =
          highestScannedEndBlock === null
            ? endBlock
            : Math.max(highestScannedEndBlock, endBlock);
      }
    } else {
      nonScannedRangeCount += 1;
      pendingPrioritiesSet.add(normalizedPriority);
      if (NULLIFIER_PENDING_PRIORITIES.has(normalizedPriority)) {
        nullifierPendingCount += 1;
      } else {
        activeScanCount += 1;
      }
    }
  }

  const syncStartHeight = valid ? toFiniteNumberOrNull(status.sync_start_height) : null;
  const pctBlocks = valid ? toFiniteNumberOrNull(status.percentage_total_blocks_scanned) : null;
  const pctOutputs = valid ? toFiniteNumberOrNull(status.percentage_total_outputs_scanned) : null;
  const totalBlocksScanned = valid
    ? toFiniteNumberOrNull(status.total_blocks_scanned ?? status.synced_blocks)
    : null;
  const totalBlocks = valid ? toFiniteNumberOrNull(status.total_blocks) : null;
  const sessionBlocksScanned = valid ? toFiniteNumberOrNull(status.session_blocks_scanned) : null;
  const totalOutputsScanned = valid ? toFiniteNumberOrNull(status.total_outputs_scanned) : null;
  const totalOutputs = valid ? toFiniteNumberOrNull(status.total_outputs) : null;

  let sessionOutputsScanned = null;
  if (valid) {
    const sSap = toFiniteNumberOrNull(status.session_sapling_outputs_scanned);
    const sOrc = toFiniteNumberOrNull(status.session_orchard_outputs_scanned);
    const sIrw = toFiniteNumberOrNull(status.session_ironwood_outputs_scanned);
    if (sSap !== null || sOrc !== null || sIrw !== null) {
      sessionOutputsScanned = (sSap ?? 0) + (sOrc ?? 0) + (sIrw ?? 0);
    }
  }

  const hasModernSyncProgressFields = Boolean(
    valid &&
    ("sync_start_height" in status ||
      "total_outputs" in status ||
      "total_outputs_scanned" in status ||
      "percentage_total_outputs_scanned" in status ||
      "total_blocks" in status ||
      "session_blocks_scanned" in status ||
      sawPriorityField)
  );
  const isLegacySyncIdFormat = Boolean(
    valid && "sync_id" in status && !hasModernSyncProgressFields
  );

  const rangeSignature = ranges
    .map((r) => {
      if (!r || typeof r !== "object" || Array.isArray(r)) return "invalid";
      return `${r.priority || "Unspecified"}:${r.start_block ?? ""}-${r.end_block ?? ""}`;
    })
    .join(",");

  const fingerprint = JSON.stringify({
    inProgress: valid ? status.in_progress ?? null : null,
    syncStartHeight,
    totalBlocksScanned,
    totalBlocks,
    sessionBlocksScanned,
    totalOutputsScanned,
    totalOutputs,
    sessionOutputsScanned,
    pctBlocks,
    pctOutputs,
    scannedRangeCount,
    nonScannedRangeCount,
    invalidRangeBoundsCount,
    rangeSignature,
  });

  return {
    valid,
    hasScanRanges,
    isLegacySyncIdFormat,
    rangeCount: ranges.length,
    scannedRangeCount,
    nonScannedRangeCount,
    invalidRangeBoundsCount,
    nullifierPendingCount,
    activeScanCount,
    pendingPriorities: Array.from(pendingPrioritiesSet),
    priorityCounts,
    syncStartHeight,
    pctBlocks,
    pctOutputs,
    totalBlocksScanned,
    totalBlocks,
    sessionBlocksScanned,
    totalOutputsScanned,
    totalOutputs,
    sessionOutputsScanned,
    highestScannedEndBlock,
    highestRangeEndBlock,
    fingerprint,
  };
}

function buildSyncProgressSummary(status, evalRes = evaluateSyncStatus(status), prev = null) {
  const prevSummary = prev && typeof prev === "object" ? prev : {};
  return {
    ...prevSummary,
    percent:
      evalRes.pctBlocks !== null
        ? Number(evalRes.pctBlocks.toFixed(2))
        : prevSummary.percent ?? null,
    outputPercent:
      evalRes.pctOutputs !== null
        ? Number(evalRes.pctOutputs.toFixed(2))
        : prevSummary.outputPercent ?? null,
    scannedBlocks:
      evalRes.totalBlocksScanned !== null
        ? evalRes.totalBlocksScanned
        : prevSummary.scannedBlocks ?? null,
    totalBlocks:
      evalRes.totalBlocks !== null
        ? evalRes.totalBlocks
        : prevSummary.totalBlocks ?? null,
    sessionBlocksScanned:
      evalRes.sessionBlocksScanned !== null
        ? evalRes.sessionBlocksScanned
        : prevSummary.sessionBlocksScanned ?? null,
    scannedOutputs:
      evalRes.totalOutputsScanned !== null
        ? evalRes.totalOutputsScanned
        : prevSummary.scannedOutputs ?? null,
    totalOutputs:
      evalRes.totalOutputs !== null
        ? evalRes.totalOutputs
        : prevSummary.totalOutputs ?? null,
    remainingRanges: evalRes.hasScanRanges
      ? evalRes.nonScannedRangeCount
      : prevSummary.remainingRanges ?? null,
    totalRanges: evalRes.hasScanRanges
      ? evalRes.rangeCount
      : prevSummary.totalRanges ?? null,
    pendingPriorities: evalRes.hasScanRanges
      ? evalRes.pendingPriorities
      : prevSummary.pendingPriorities ?? [],
    inProgress:
      status && typeof status === "object" && typeof status.in_progress === "boolean"
        ? status.in_progress
        : evalRes.hasScanRanges
          ? evalRes.nonScannedRangeCount > 0
          : prevSummary.inProgress ?? null,
  };
}

/**
 * Validates sync completion strictly fail-closed per upstream zingolib 423a99a7
 * (SyncStatus::is_complete & SyncProgress::from):
 * - Modern SyncProgress requires non-empty "Scanned" ranges with valid bounds,
 *   sync_start_height > 0, total_blocks > 0 with total_blocks_scanned === total_blocks,
 *   total_outputs >= 0 with total_outputs_scanned === total_outputs, and exact 100%
 *   for both blocks and outputs (upstream emits 100.0 even for 0/0 outputs once sync_start_height > 0).
 * - Legacy pre-SyncProgress mock payloads with `sync_id` require empty `scan_ranges`,
 *   exact 100% block percentage, consistent non-negative block counts, and explicit
 *   `in_progress: false` or >= 2 consecutive polls.
 */
function isPepperSyncComplete(
  status,
  elapsedMs = 0,
  { consecutiveEmptyPolls = 0, expectedChainTipHeight = null } = {}
) {
  const evalRes = evaluateSyncStatus(status);
  if (!evalRes.valid || !evalRes.hasScanRanges) return false;
  if (status.in_progress === true) return false;

  // Reject any pending/unscanned/nullifier-pending/unknown range or malformed bounds
  if (evalRes.nonScannedRangeCount > 0 || evalRes.invalidRangeBoundsCount > 0) return false;

  // Enforce tip height coverage when caller provides current chain tip height
  const tipTarget = toFiniteNumberOrNull(expectedChainTipHeight);
  if (
    tipTarget !== null &&
    tipTarget > 0 &&
    !evalRes.isLegacySyncIdFormat &&
    (evalRes.highestScannedEndBlock === null || evalRes.highestScannedEndBlock < tipTarget)
  ) {
    return false;
  }

  // Legacy sync_id mock compatibility (only when SyncProgress-specific fields are absent)
  if (evalRes.isLegacySyncIdFormat) {
    if (evalRes.rangeCount !== 0) return false;
    if (evalRes.pctBlocks === null || evalRes.pctBlocks !== 100) return false;
    if (evalRes.totalBlocksScanned !== null && evalRes.totalBlocksScanned < 0) return false;
    if (
      evalRes.totalBlocks !== null &&
      (evalRes.totalBlocks <= 0 ||
        evalRes.totalBlocksScanned === null ||
        evalRes.totalBlocksScanned !== evalRes.totalBlocks)
    ) {
      return false;
    }
    if (status.in_progress === false) return true;
    return (
      status.in_progress === undefined &&
      consecutiveEmptyPolls >= 2 &&
      elapsedMs >= 0
    );
  }

  // Modern zingolib SyncProgress: reject empty scan_ranges or any missing/null/inconsistent field
  if (evalRes.rangeCount === 0) return false;
  if (evalRes.syncStartHeight === null || evalRes.syncStartHeight <= 0) return false;

  if (evalRes.pctBlocks === null || evalRes.pctBlocks !== 100) return false;
  if (evalRes.pctOutputs === null || evalRes.pctOutputs !== 100) return false;

  if (
    evalRes.totalBlocks === null ||
    evalRes.totalBlocks <= 0 ||
    evalRes.totalBlocksScanned === null ||
    evalRes.totalBlocksScanned < 0 ||
    evalRes.totalBlocksScanned !== evalRes.totalBlocks
  ) {
    return false;
  }

  if (
    evalRes.totalOutputs === null ||
    evalRes.totalOutputs < 0 ||
    evalRes.totalOutputsScanned === null ||
    evalRes.totalOutputsScanned < 0 ||
    evalRes.totalOutputsScanned !== evalRes.totalOutputs
  ) {
    return false;
  }

  return true;
}

function areScanRangesSatisfied(
  syncStatus,
  remainingRanges,
  { expectedChainTipHeight = null } = {}
) {
  if (!syncStatus || typeof syncStatus !== "object" || Array.isArray(syncStatus)) {
    return false;
  }
  if (!Array.isArray(remainingRanges) || !Array.isArray(syncStatus.scan_ranges)) {
    return false;
  }
  return isPepperSyncComplete(syncStatus, 0, {
    consecutiveEmptyPolls: 2,
    expectedChainTipHeight,
  });
}

const REPL_PROMPT_PREFIX_RE =
  /^(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*>>\s*/i;
const REPL_BARE_PROMPT_RE =
  /^(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*$/i;
const REPL_RETURNED_PROMPT_RE =
  /(?:^|\n)(?:\([^)]*\)\s*|\[[^\]]*\]\s*|Block:\S+\s*|type\s+'help'\s*)*>>[ \t]*$/i;
const FINAL_STOPPED_PROMPT_RE =
  /(?:^|\n)(?:\([^)]*\)\s*|Block:\S+\s*)*\[(?:Synced\b|Sync\s+stopped\b)[^\]]*\][ \t]*(?:\([^)]*\)\s*|Block:\S+\s*|type\s+'help'\s*)*>>[ \t]*$/i;
const FINAL_SYNCING_PROMPT_RE =
  /(?:^|\n)(?:\([^)]*\)\s*|Block:\S+\s*)*\[Syncing\b[^\]]*\][ \t]*(?:\([^)]*\)\s*|Block:\S+\s*|type\s+'help'\s*)*>>[ \t]*$/i;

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

function isStopConfirmedFromOutput(
  stdoutTail,
  stderrTail = "",
  { stopAcked = false, activeCmd = null } = {}
) {
  if (!stopAcked) return false;

  const rawStdout = String(stdoutTail || "");
  const rawStderr = String(stderrTail || "");
  const cmdToStrip = activeCmd || "sync stop";
  const nonEchoStdout = stripLeadingCommandEcho(rawStdout, cmdToStrip);
  const nonEchoCombined = [nonEchoStdout, rawStderr].filter(Boolean).join("\n");

  const trimmedStdout = rawStdout.trimEnd();
  if (trimmedStdout && FINAL_SYNCING_PROMPT_RE.test(trimmedStdout)) {
    return false;
  }

  // Explicit not-running response from sync stop
  if (
    /\b(?:sync\s+is\s+not\s+running|sync\s+task\s+(?:is\s+)?not\s+running|SyncNotRunning)\b/i.test(
      nonEchoCombined
    ) &&
    (hasReturnedPtyPrompt(trimmedStdout) || /[\r\n]/.test(nonEchoCombined))
  ) {
    return true;
  }

  // Complete SessionReport emitted to stdout (via sync poll) or stderr (via prompt_indicator)
  if (/\bSync\s+result\s*:\s*\{[\s\S]*\}/i.test(nonEchoCombined)) {
    return true;
  }

  // PollReport::NoHandle ("Sync task has not been launched.") only valid when polling post-stop
  if (
    activeCmd === "sync poll" &&
    /\bsync\s+task\s+has\s+not\s+been\s+launched\.(?=\s|$)/i.test(nonEchoStdout) &&
    (hasReturnedPtyPrompt(trimmedStdout) || /[\r\n]/.test(rawStdout))
  ) {
    return true;
  }

  // Returned FINAL prompt explicitly showing [Synced ...] or [Sync stopped ...] after stopAcked
  if (trimmedStdout && FINAL_STOPPED_PROMPT_RE.test(trimmedStdout)) {
    return true;
  }

  return false;
}

async function runPepperSyncSession(
  network,
  baseArgs,
  timeoutMs,
  {
    inactivityTimeoutMs = SYNC_INACTIVITY_TIMEOUT_MS,
    pollResponseTimeoutMs = SYNC_POLL_RESPONSE_TIMEOUT_MS,
    progressStallTimeoutMs = SYNC_PROGRESS_STALL_TIMEOUT_MS,
    stopTimeoutMs = SYNC_STOP_TIMEOUT_MS,
    pollCooldownMs = SYNC_POLL_COOLDOWN_MS,
    pollCommand = "sync status",
    preSyncStatus = null,
    expectedChainTipHeight = null,
    usePty = Boolean(PTY_SCRIPT_BIN),
  } = {}
) {
  const cache = walletCache[network];
  const startedAt = Date.now();
  resetProcessDiagnostics(network);
  cache.lastProgressMs = 0;
  cache.lastProgressAt = null;
  cache.syncProgress = null;
  cache.scanRanges = null;
  cache.totalBlocksScanned = null;
  cache.processState = "spawning";

  const preSyncFingerprint = preSyncStatus ? evaluateSyncStatus(preSyncStatus).fingerprint : null;
  const targetTipHeight = toFiniteNumberOrNull(expectedChainTipHeight);

  return new Promise((resolve, reject) => {
    const { child, detached } = spawnZingoChild(["--nosync", ...baseArgs], {
      env: process.env,
      usePty,
    });

    let stdout = "";
    let cleanStdout = "";
    let stderr = "";
    let cleanStderr = "";
    let parseOffset = 0;
    let stderrParseOffset = 0;
    let finished = false;

    // Independent lifecycle stage proofs (never inferred from exit code alone)
    let syncRunAcked = false;
    let sessionReady = false;
    let scanCompleted = false;
    let stopAcked = false;
    let stopConfirmed = false;
    let saveConfirmed = false;
    let quitConfirmed = false;

    let consecutiveEmptyPolls = 0;
    let consecutiveCompletePolls = 0;
    let lastActivityAt = startedAt;
    let lastProgressAt = startedAt;
    let lastProgressFingerprint = null;
    let lastSyncStatus = null;

    let commandSequence = 0;
    let activeCommand = null; // { seq, cmd }
    let saveTaskRestartAttempted = false;
    let savePhaseStep = "shutdown"; // "shutdown" | "restart_run"

    let pollCooldownTimer = null;
    let commandResponseTimer = null;
    let stopDeadlineTimer = null;
    let inactivityTimer = null;
    let progressTimer = null;

    const clearCommandResponseTimer = () => {
      if (commandResponseTimer) {
        clearTimeout(commandResponseTimer);
        commandResponseTimer = null;
      }
    };

    const clearActiveCommand = () => {
      clearCommandResponseTimer();
      activeCommand = null;
    };

    const clearPollCooldownTimer = () => {
      if (pollCooldownTimer) {
        clearTimeout(pollCooldownTimer);
        pollCooldownTimer = null;
      }
    };

    const clearStopDeadlineTimer = () => {
      if (stopDeadlineTimer) {
        clearTimeout(stopDeadlineTimer);
        stopDeadlineTimer = null;
      }
    };

    const cleanupTimers = () => {
      clearPollCooldownTimer();
      clearActiveCommand();
      clearStopDeadlineTimer();
      if (inactivityTimer) {
        clearInterval(inactivityTimer);
        inactivityTimer = null;
      }
      if (progressTimer) {
        clearInterval(progressTimer);
        progressTimer = null;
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
      clearActiveCommand();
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

    progressTimer = setInterval(() => {
      if (finished || cache.processState !== "polling_status") return;
      const stalledMs = Date.now() - lastProgressAt;
      if (stalledMs > progressStallTimeoutMs) {
        failSession(
          "timed_out",
          `zingo-cli sync stalled (no meaningful progress for ${stalledMs}ms, state=${cache.processState})`
        );
      }
    }, Math.min(2_000, Math.max(200, Math.floor(progressStallTimeoutMs / 4))));

    const writeLine = (cmd) => {
      if (finished || !child.stdin || !child.stdin.writable) return false;
      cache.lastCommandSent = cmd;
      child.stdin.write(`${cmd}\n`);
      return true;
    };

    const sendSerializedCommand = (cmd, responseTimeout = pollResponseTimeoutMs, label = cmd) => {
      if (finished) return false;
      clearActiveCommand();
      commandSequence += 1;
      const expectedSeq = commandSequence;
      activeCommand = { seq: expectedSeq, cmd };
      if (!writeLine(cmd)) {
        activeCommand = null;
        failSession("failed", `Cannot write ${label}: zingo-cli stdin is not writable.`);
        return false;
      }
      commandResponseTimer = setTimeout(() => {
        if (finished || !activeCommand || activeCommand.seq !== expectedSeq) return;
        failSession(
          "timed_out",
          `zingo-cli ${label} timed out after ${responseTimeout}ms with no valid response (seq=${expectedSeq})`
        );
      }, responseTimeout);
      return true;
    };

    const sendQuitNow = () => {
      if (finished) return;
      if (!scanCompleted || !stopConfirmed || !saveConfirmed) {
        failSession(
          "failed",
          "Internal lifecycle error: refused quit before scan/stop/save confirmations."
        );
        return;
      }
      clearPollCooldownTimer();
      clearStopDeadlineTimer();
      clearActiveCommand();
      cache.processState = "exiting";
      commandSequence += 1;
      const expectedSeq = commandSequence;
      activeCommand = { seq: expectedSeq, cmd: "quit" };
      if (!writeLine("quit")) {
        activeCommand = null;
        failSession("failed", "Cannot write quit: zingo-cli stdin is not writable.");
        return;
      }
      if (child.stdin) {
        child.stdin.end();
      }
      commandResponseTimer = setTimeout(() => {
        if (finished || !activeCommand || activeCommand.seq !== expectedSeq) return;
        failSession(
          "timed_out",
          `zingo-cli quit timed out after ${pollResponseTimeoutMs}ms with no exit`
        );
      }, pollResponseTimeoutMs);
    };

    const beginSaving = () => {
      if (
        finished ||
        cache.processState === "saving" ||
        cache.processState === "exiting"
      ) {
        return;
      }
      if (!scanCompleted || !stopConfirmed) {
        failSession(
          "failed",
          "Internal lifecycle error: refused save before scan and stop confirmations."
        );
        return;
      }
      clearPollCooldownTimer();
      clearStopDeadlineTimer();
      clearActiveCommand();
      parseOffset = cleanStdout.length;
      stderrParseOffset = cleanStderr.length;
      saveTaskRestartAttempted = false;
      savePhaseStep = "shutdown";
      cache.processState = "saving";
      sendSerializedCommand("save shutdown", SAVE_COMMAND_TIMEOUT_MS, "save shutdown");
    };

    const sendStopConfirmPoll = () => {
      pollCooldownTimer = null;
      if (finished || cache.processState !== "stopping_sync" || activeCommand) return;
      sendSerializedCommand("sync poll", pollResponseTimeoutMs, "sync poll");
    };

    const beginStopSync = () => {
      if (
        finished ||
        cache.processState === "stopping_sync" ||
        cache.processState === "saving" ||
        cache.processState === "exiting"
      ) {
        return;
      }
      clearPollCooldownTimer();
      clearActiveCommand();
      scanCompleted = true;
      stopAcked = false;
      stopConfirmed = false;
      parseOffset = cleanStdout.length;
      stderrParseOffset = cleanStderr.length;
      cache.processState = "stopping_sync";
      stopDeadlineTimer = setTimeout(() => {
        if (finished || cache.processState !== "stopping_sync") return;
        failSession(
          "timed_out",
          `zingo-cli sync stop timed out after ${stopTimeoutMs}ms waiting for sync task to stop`
        );
      }, stopTimeoutMs);
      sendSerializedCommand("sync stop", pollResponseTimeoutMs, "sync stop");
    };

    const sendNextPoll = () => {
      pollCooldownTimer = null;
      if (finished || cache.processState !== "polling_status" || activeCommand) return;
      sendSerializedCommand(pollCommand, pollResponseTimeoutMs, pollCommand);
    };

    const recordProgressIfAdvanced = (evalRes) => {
      if (evalRes.fingerprint !== lastProgressFingerprint) {
        lastProgressFingerprint = evalRes.fingerprint;
        lastProgressAt = Date.now();
        cache.lastProgressMs = lastProgressAt;
        cache.lastProgressAt = new Date(lastProgressAt).toISOString();
      }
    };

    const applyStatusUpdate = (val) => {
      lastSyncStatus = val;
      const evalRes = evaluateSyncStatus(val);

      if (
        evalRes.hasScanRanges &&
        evalRes.nonScannedRangeCount === 0 &&
        evalRes.rangeCount === 0 &&
        val.in_progress !== true &&
        (evalRes.pctBlocks ?? 0) >= 100
      ) {
        consecutiveEmptyPolls += 1;
      } else {
        consecutiveEmptyPolls = 0;
      }

      const completeNow = isPepperSyncComplete(val, Date.now() - startedAt, {
        consecutiveEmptyPolls,
        expectedChainTipHeight: targetTipHeight,
      });

      // Establish genuine session readiness before allowing completion
      const hasActiveWorkSignal =
        evalRes.nonScannedRangeCount > 0 ||
        val.in_progress === true ||
        (evalRes.sessionBlocksScanned ?? 0) > 0 ||
        (evalRes.sessionOutputsScanned ?? 0) > 0;
      const divergedFromPreSync =
        preSyncFingerprint !== null &&
        evalRes.fingerprint !== preSyncFingerprint &&
        evalRes.valid &&
        (evalRes.syncStartHeight ?? 0) > 0;

      if (hasActiveWorkSignal || divergedFromPreSync) {
        sessionReady = true;
      }

      consecutiveCompletePolls = completeNow ? consecutiveCompletePolls + 1 : 0;

      // Only credit progress when status actually advanced (or first valid snapshot covering tip)
      if (
        lastProgressFingerprint === null
          ? preSyncFingerprint === null ||
          evalRes.fingerprint !== preSyncFingerprint ||
          hasActiveWorkSignal ||
          completeNow
          : evalRes.fingerprint !== lastProgressFingerprint
      ) {
        recordProgressIfAdvanced(evalRes);
      }

      if (evalRes.hasScanRanges) {
        cache.scanRanges = val.scan_ranges;
      }
      if (evalRes.totalBlocksScanned !== null) {
        cache.totalBlocksScanned = evalRes.totalBlocksScanned;
      }
      if (typeof val.synced_to_height === "number" && val.synced_to_height > 0) {
        cache.walletScannedHeight = val.synced_to_height;
      } else if (typeof val.wallet_height === "number" && val.wallet_height > 0) {
        cache.walletScannedHeight = val.wallet_height;
      } else if (
        evalRes.highestScannedEndBlock !== null &&
        evalRes.highestScannedEndBlock > 0 &&
        (cache.walletScannedHeight === null ||
          evalRes.highestScannedEndBlock > cache.walletScannedHeight)
      ) {
        cache.walletScannedHeight = evalRes.highestScannedEndBlock;
      }

      cache.syncProgress = buildSyncProgressSummary(val, evalRes, cache.syncProgress);
      cache.syncStateRange = {
        ...(cache.syncStateRange || {}),
        syncStatus: val,
      };

      // If preSyncStatus matched (already-at-tip idle wallet), require confirmed tip coverage AND >=2 polls
      const caughtUpAtTipConfirmed =
        completeNow &&
        consecutiveCompletePolls >= 2 &&
        (preSyncStatus === null ||
          (targetTipHeight !== null &&
            targetTipHeight > 0 &&
            evalRes.highestScannedEndBlock !== null &&
            evalRes.highestScannedEndBlock >= targetTipHeight));

      const readyForCompletion =
        completeNow &&
        (sessionReady
          ? val.in_progress === false ||
          evalRes.rangeCount === 0 ||
          consecutiveCompletePolls >= 2 ||
          (evalRes.sessionBlocksScanned ?? 0) > 0
          : caughtUpAtTipConfirmed);

      if (readyForCompletion) {
        beginStopSync();
        return true;
      }
      return false;
    };

    const inspectNewOutput = () => {
      if (finished) return;
      const tail = cleanStdout.slice(parseOffset);
      const stderrTail = cleanStderr.slice(stderrParseOffset);
      if (!tail && !stderrTail) return;

      const combinedRaw = [tail, stderrTail].filter(Boolean).join("\n");

      if (
        cache.processState !== "exiting" &&
        /^\s*(?:unknown|unrecognized)\s+command/im.test(combinedRaw)
      ) {
        const msg =
          cache.processState === "saving"
            ? `zingo-cli save command rejected: ${formatOutputSnippet(combinedRaw)}`
            : `UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(combinedRaw)}`;
        failSession("failed", msg);
        return;
      }

      if (cache.processState === "launching_sync") {
        const nonEchoTail = stripLeadingCommandEcho(tail, "sync run");
        const nonEchoCombined = [nonEchoTail, stderrTail].filter(Boolean).join("\n");
        if (!nonEchoCombined.trim()) return;

        const { values } = extractCompletedJsonValues(nonEchoTail);
        const sawPollPayload = values.some(isSyncPollStatus);
        const sawExplicitSyncAck =
          /(?:launching sync task|resuming sync task|sync task already running|sync started|already syncing|"sync_id"\s*:)/i.test(
            nonEchoCombined
          );
        if (!sawPollPayload && !sawExplicitSyncAck) return;

        syncRunAcked = true;
        clearActiveCommand();
        cache.lastCommandCompleted = "sync run";
        lastProgressAt = Date.now();
        cache.lastProgressMs = lastProgressAt;
        cache.lastProgressAt = new Date(lastProgressAt).toISOString();
        cache.processState = "polling_status";
        parseOffset = cleanStdout.length;
        stderrParseOffset = cleanStderr.length;

        let handledInlineStatus = false;
        for (const val of values) {
          if (!isSyncPollStatus(val)) continue;
          handledInlineStatus = true;
          if (applyStatusUpdate(val)) return;
        }
        if (!handledInlineStatus && !pollCooldownTimer) {
          pollCooldownTimer = setTimeout(sendNextPoll, Math.min(300, pollCooldownMs));
        }
        return;
      }

      if (cache.processState === "polling_status") {
        const activePollCmd = activeCommand?.cmd || pollCommand;
        const nonEchoTail = stripLeadingCommandEcho(tail, activePollCmd);
        const { values, lastConsumed } = extractCompletedJsonValues(nonEchoTail);
        if (lastConsumed > 0) {
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
        }

        let handledJsonPoll = false;
        for (const val of values) {
          if (!isSyncPollStatus(val)) continue;
          handledJsonPoll = true;
          clearActiveCommand();
          cache.lastCommandCompleted = activePollCmd;
          if (applyStatusUpdate(val)) return;
          if (!pollCooldownTimer) {
            pollCooldownTimer = setTimeout(sendNextPoll, pollCooldownMs);
          }
        }

        if (
          !handledJsonPoll &&
          activeCommand &&
          isPlainTextSyncIncomplete(nonEchoTail, tail)
        ) {
          clearActiveCommand();
          sessionReady = true;
          consecutiveEmptyPolls = 0;
          consecutiveCompletePolls = 0;
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          cache.lastCommandCompleted = activePollCmd;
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

      if (cache.processState === "stopping_sync") {
        const currentCmd = activeCommand?.cmd || "sync stop";
        const nonEchoTail = stripLeadingCommandEcho(tail, currentCmd);
        const nonEchoCombined = [nonEchoTail, stderrTail].filter(Boolean).join("\n");

        if (
          /^\s*Error:\s*(?:sync|the sync task panicked)/im.test(nonEchoCombined) &&
          !/not running|SyncNotRunning/i.test(nonEchoCombined)
        ) {
          failSession("failed", `sync stop failed: ${formatOutputSnippet(nonEchoCombined)}`);
          return;
        }

        if (
          activeCommand?.cmd === "sync stop" &&
          /(?:stopping sync task|sync is not running|not running|SyncNotRunning)/i.test(
            nonEchoCombined
          )
        ) {
          stopAcked = true;
          clearActiveCommand();
          cache.lastCommandCompleted = "sync stop";
        }

        if (
          isStopConfirmedFromOutput(tail, stderrTail, {
            stopAcked,
            activeCmd: currentCmd,
          })
        ) {
          stopConfirmed = true;
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          cache.lastCommandCompleted = currentCmd;
          beginSaving();
          return;
        }

        if (
          activeCommand?.cmd === "sync poll" &&
          isPlainTextSyncIncomplete(nonEchoTail, tail)
        ) {
          clearActiveCommand();
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          cache.lastCommandCompleted = "sync poll";
          if (!pollCooldownTimer) {
            pollCooldownTimer = setTimeout(sendStopConfirmPoll, Math.min(250, pollCooldownMs));
          }
          return;
        }

        // If `sync stop` ack returned to `[Syncing ...]` prompt without SessionReport yet, confirm via `sync poll`
        if (stopAcked && !activeCommand && hasReturnedPtyPrompt(tail)) {
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          if (!pollCooldownTimer) {
            pollCooldownTimer = setTimeout(sendStopConfirmPoll, Math.min(250, pollCooldownMs));
          }
        }
        return;
      }

      if (cache.processState === "saving") {
        const currentSaveCmd = activeCommand?.cmd || (savePhaseStep === "restart_run" ? "save run" : "save shutdown");
        const nonEchoTail = stripLeadingCommandEcho(tail, currentSaveCmd);
        const nonEchoCombined = [nonEchoTail, stderrTail].filter(Boolean).join("\n");
        if (!nonEchoCombined.trim()) return;

        // Fail closed on ANY save error or rejection (including phrases containing "saved")
        if (
          /(?:\bsave failed\b|\bnot saved\b|\bcould not be saved\b|\bfailed to save\b|permission denied|^\s*Error:|unexpected\s+argument|unrecognized\s+subcommand|requires\s+a\s+subcommand|(?:unknown|unrecognized)\s+command)/im.test(
            nonEchoCombined
          )
        ) {
          failSession("failed", `zingo-cli save failed: ${formatOutputSnippet(nonEchoCombined)}`);
          return;
        }

        if (savePhaseStep === "restart_run") {
          if (/\blaunching save task\b/i.test(nonEchoCombined)) {
            clearActiveCommand();
            cache.lastCommandCompleted = "save run";
            parseOffset = cleanStdout.length;
            stderrParseOffset = cleanStderr.length;
            savePhaseStep = "shutdown";
            sendSerializedCommand("save shutdown", SAVE_COMMAND_TIMEOUT_MS, "save shutdown");
          }
          return;
        }

        // savePhaseStep === "shutdown"
        if (/\bno save task was running\b/i.test(nonEchoCombined)) {
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          clearActiveCommand();
          if (!saveTaskRestartAttempted) {
            // Documented zingolib 423a99a7 path: start save_task then shutdown so dirty wallet state flushes cleanly
            saveTaskRestartAttempted = true;
            savePhaseStep = "restart_run";
            sendSerializedCommand("save run", SAVE_COMMAND_TIMEOUT_MS, "save run");
          } else {
            failSession(
              "failed",
              "zingo-cli save failed: save task did not run after `save run` recovery."
            );
          }
          return;
        }

        if (/\bsave task shutdown successfully\b/i.test(nonEchoCombined)) {
          clearActiveCommand();
          saveConfirmed = true;
          cache.lastCommandCompleted = "save shutdown";
          parseOffset = cleanStdout.length;
          stderrParseOffset = cleanStderr.length;
          sendQuitNow();
        }
      }
    };

    const appendBoundedClean = (current, incoming, offsetValue) => {
      const stripped = stripAnsiAndControl(incoming);
      const next = `${current}${stripped}`;
      if (Buffer.byteLength(next, "utf8") <= MAX_STDIO_BUFFER_BYTES) {
        return { text: next, offset: offsetValue };
      }
      const kept = next.slice(-MAX_STDIO_BUFFER_BYTES);
      const dropped = current.length + stripped.length - kept.length;
      return { text: kept, offset: Math.max(0, offsetValue - Math.max(0, dropped)) };
    };

    const onStdout = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      lastActivityAt = Date.now();
      cache.stdoutBytesReceived += Buffer.byteLength(text, "utf8");
      cache.lastStdoutMs = lastActivityAt;
      stdout = appendBoundedBuffer(stdout, text);
      const cleanUpdate = appendBoundedClean(cleanStdout, text, parseOffset);
      cleanStdout = cleanUpdate.text;
      parseOffset = cleanUpdate.offset;
      recordOutputSnippet(network, stdout, stderr);
      inspectNewOutput();
    };

    const onStderr = (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      lastActivityAt = Date.now();
      cache.stderrBytesReceived += Buffer.byteLength(text, "utf8");
      stderr = appendBoundedBuffer(stderr, text);
      const cleanUpdate = appendBoundedClean(cleanStderr, text, stderrParseOffset);
      cleanStderr = cleanUpdate.text;
      stderrParseOffset = cleanUpdate.offset;
      recordOutputSnippet(network, stdout, stderr);
      if (
        cache.processState !== "exiting" &&
        /^\s*(?:unknown|unrecognized)\s+command/im.test(text)
      ) {
        const msg =
          cache.processState === "saving"
            ? `zingo-cli save command rejected: ${formatOutputSnippet(text)}`
            : `UNSUPPORTED_SYNC_RUN: ${formatOutputSnippet(text)}`;
        failSession("failed", msg);
        return;
      }
      inspectNewOutput();
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);

    child.on("error", (err) => {
      cleanupTimers();
      cleanupListeners();
      if (!finished) {
        finished = true;
        clearActiveCommand();
        cache.processState = "failed";
        reject(err);
      }
    });

    child.on("close", (code, signal) => {
      cleanupTimers();
      cleanupListeners();
      if (finished) return;
      finished = true;
      clearActiveCommand();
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
      if (!syncRunAcked || !scanCompleted) {
        cache.processState = "failed";
        return reject(
          new Error("zingo-cli exited before PepperSync completed all scan_ranges.")
        );
      }
      if (!stopConfirmed) {
        cache.processState = "failed";
        return reject(
          new Error("zingo-cli exited before sync stop was explicitly confirmed.")
        );
      }
      if (!saveConfirmed) {
        cache.processState = "failed";
        return reject(
          new Error("zingo-cli exited before wallet save was explicitly confirmed.")
        );
      }
      if (cache.processState !== "exiting") {
        cache.processState = "failed";
        return reject(
          new Error(
            `zingo-cli exited unexpectedly during state=${cache.processState} before quit.`
          )
        );
      }

      quitConfirmed = true;
      cache.lastCommandCompleted = "quit";
      cache.processState = "completed";
      resolve({
        stdout,
        stderr,
        scanCompleted,
        stopConfirmed,
        saveConfirmed,
        quitConfirmed,
        lastSyncStatus,
        stdoutBytesReceived: cache.stdoutBytesReceived,
        stderrBytesReceived: cache.stderrBytesReceived,
      });
    });

    cache.processState = "launching_sync";
    const launchTimeoutMs = Math.max(
      pollResponseTimeoutMs,
      Math.min(inactivityTimeoutMs, COMMAND_TIMEOUT_MS)
    );
    sendSerializedCommand("sync run", launchTimeoutMs, "sync run");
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
    const batchRes = await execWalletCommand(network, ["sync"], {
      waitsync: true,
      includeSave: true,
      timeoutMs,
    });
    assertBatchPersistence(batchRes, `${network} sync`);
    return {
      scanCompleted: true,
      stopConfirmed: true,
      saveConfirmed: true,
      quitConfirmed: true,
      lastSyncStatus: null,
    };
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

  const ironwoodConfirmed = Number(
    b.confirmed_ironwood_balance ?? b.spendable_ironwood_balance ?? b.ironwood_balance ?? 0
  );
  const ironwoodSpendable = Number(b.spendable_ironwood_balance ?? ironwoodConfirmed);
  const ironwoodUnconfirmed = Number(
    b.unconfirmed_ironwood_balance ?? b.pending_ironwood_balance ?? 0
  );
  const ironwoodTotal = Number(
    b.total_ironwood_balance ?? ironwoodConfirmed + ironwoodUnconfirmed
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
    orchardUnconfirmed + ironwoodUnconfirmed + saplingUnconfirmed,
    Math.max(0, orchardTotal - orchardConfirmed) +
    Math.max(0, ironwoodTotal - ironwoodConfirmed) +
    Math.max(0, saplingTotal - saplingConfirmed)
  );
  const totalShielded = Math.max(
    orchardTotal + ironwoodTotal + saplingTotal,
    orchardConfirmed + ironwoodConfirmed + saplingConfirmed + unconfirmedShielded
  );

  return {
    spendableShieldedZatoshis: orchardSpendable + ironwoodSpendable + saplingSpendable,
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
    : Math.max(incomingNoteValue, Number.isFinite(numericDirect) && numericDirect > 0 ? Math.round(numericDirect) : 0);

  const blockHeight =
    Number(entry.blockheight ?? entry.block_height ?? entry.mined_height ?? entry.height ?? 0) || null;
  let confirmations = Number(entry.confirmations);
  const isUnconfirmedStatus =
    txStatus === "pending" ||
    txStatus === "mempool" ||
    txStatus === "transmitted" ||
    txStatus === "calculated" ||
    txStatus === "failed";
  if (!Number.isFinite(confirmations)) {
    if (isUnconfirmedStatus || entry.unconfirmed === true || entry.confirmed === false) {
      confirmations = 0;
    } else if (currentBlockHeight && blockHeight) {
      confirmations = Math.max(0, currentBlockHeight - blockHeight + 1);
    } else if (txStatus === "confirmed" || entry.confirmed === true) {
      confirmations = 1;
    } else {
      confirmations = 0;
    }
  }

  return {
    txid: rawTxid,
    kind: outgoingOnly ? rawKind || "sent" : rawKind || "received",
    status: txStatus || (confirmations > 0 ? "confirmed" : "mempool"),
    outgoing: outgoingOnly,
    value: valueZats,
    confirmations,
    blockHeight,
    datetime: Number(entry.datetime ?? 0) || 0,
    recipientAddress: entry.recipient_address ?? entry.recipientAddress ?? null,
    addressIndex:
      typeof entry.address_index === "number"
        ? entry.address_index
        : typeof entry.addressIndex === "number"
          ? entry.addressIndex
          : null,
    outputIndex:
      typeof entry.output_index === "number"
        ? entry.output_index
        : typeof entry.outputIndex === "number"
          ? entry.outputIndex
          : null,
    scope: entry.scope ?? null,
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
    existing.recipientAddress = existing.recipientAddress || norm.recipientAddress || null;
    existing.addressIndex =
      existing.addressIndex !== null && existing.addressIndex !== undefined
        ? existing.addressIndex
        : norm.addressIndex ?? null;
    existing.outputIndex =
      existing.outputIndex !== null && existing.outputIndex !== undefined
        ? existing.outputIndex
        : norm.outputIndex ?? null;
    existing.scope = existing.scope || norm.scope || null;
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
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const balanceKeys = [
    "confirmed_orchard_balance",
    "unconfirmed_orchard_balance",
    "spendable_orchard_balance",
    "total_orchard_balance",
    "confirmed_sapling_balance",
    "unconfirmed_sapling_balance",
    "total_sapling_balance",
    "confirmed_transparent_balance",
    "unconfirmed_transparent_balance",
    "total_transparent_balance",
  ];
  let matched = 0;
  for (const k of balanceKeys) {
    if (k in val) matched += 1;
  }
  return matched >= 2;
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

function parsePlainTextZatoshisToken(rawToken) {
  const token = String(rawToken || "").trim();
  if (/^no view capability$/i.test(token)) {
    return { value: 0, noViewCapability: true };
  }
  if (!/^(?:\d+|\d{1,3}(?:_\d{3})+)$/.test(token)) {
    return null;
  }
  const normalized = Number(token.replace(/_/g, ""));
  if (!Number.isSafeInteger(normalized) || normalized < 0) {
    return null;
  }
  return { value: normalized, noViewCapability: false };
}

const REQUIRED_BALANCE_DISPLAY_KEYS = new Set([
  "confirmed_orchard_balance",
  "unconfirmed_orchard_balance",
  "total_orchard_balance",
  "confirmed_sapling_balance",
  "unconfirmed_sapling_balance",
  "total_sapling_balance",
  "confirmed_transparent_balance",
  "unconfirmed_transparent_balance",
  "total_transparent_balance",
]);

const ALLOWED_BALANCE_DISPLAY_KEYS = new Set([
  ...REQUIRED_BALANCE_DISPLAY_KEYS,
  "confirmed_ironwood_balance",
  "unconfirmed_ironwood_balance",
  "total_ironwood_balance",
]);

/**
 * Parses upstream `AccountBalance::fmt` plain text emitted by `zingolib` (`balance` command):
 * ```text
 * [
 *     confirmed_ironwood_balance: 0
 *     ...
 * ]
 * ```
 * Returns `{ balanceObj, start, end }` or `null` if no strictly valid block exists.
 */
function parsePlainTextBalance(rawText) {
  const clean = stripAnsiAndControl(rawText || "");
  const lines = clean.split(/\r?\n/);

  let offset = 0;
  let blockStart = -1;
  let inBlock = false;
  let fields = null;
  let noViewKeys = null;
  let invalidBlock = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineEnd = offset + line.length;
    const trimmed = line.trim();

    if (!inBlock) {
      if (trimmed === "[") {
        inBlock = true;
        blockStart = offset;
        fields = {};
        noViewKeys = new Set();
        invalidBlock = false;
      }
    } else if (trimmed === "]") {
      if (!invalidBlock && fields) {
        const hasAllRequired = [...REQUIRED_BALANCE_DISPLAY_KEYS].every((k) =>
          Object.prototype.hasOwnProperty.call(fields, k)
        );
        if (hasAllRequired) {
          const lacksOrchardView = noViewKeys.has("confirmed_orchard_balance") || noViewKeys.has("total_orchard_balance");
          const lacksSaplingView = noViewKeys.has("confirmed_sapling_balance") || noViewKeys.has("total_sapling_balance");
          return {
            balanceObj: fields,
            start: blockStart,
            end: lineEnd,
            lacksShieldedView: lacksOrchardView && lacksSaplingView,
            noViewKeys: [...noViewKeys],
          };
        }
      }
      inBlock = false;
      fields = null;
      noViewKeys = null;
      blockStart = -1;
      invalidBlock = false;
    } else if (trimmed !== "") {
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) {
        invalidBlock = true;
      } else {
        const key = trimmed.slice(0, colonIdx).trim();
        const rawVal = trimmed.slice(colonIdx + 1).trim();
        if (
          !ALLOWED_BALANCE_DISPLAY_KEYS.has(key) ||
          Object.prototype.hasOwnProperty.call(fields, key)
        ) {
          invalidBlock = true;
        } else {
          const parsedTok = parsePlainTextZatoshisToken(rawVal);
          if (parsedTok === null) {
            invalidBlock = true;
          } else {
            fields[key] = parsedTok.value;
            if (parsedTok.noViewCapability) {
              noViewKeys.add(key);
            }
          }
        }
      }
    }

    offset = lineEnd + (clean[lineEnd] === "\r" ? 2 : 1);
  }

  return null;
}

function extractBalanceFromOutput(rawText, jsonSpans = null) {
  const spans = Array.isArray(jsonSpans) ? jsonSpans : extractCompletedJsonSpans(rawText).spans;
  const jsonIdx = spans.findIndex((s) => isBalancePayload(s.value));
  const plain = parsePlainTextBalance(rawText);

  const jsonSpan = jsonIdx >= 0 ? spans[jsonIdx] : null;
  // Choose whichever valid balance appears earliest in output so a memo JSON cannot shadow an earlier plain-text balance
  if (plain && (!jsonSpan || plain.start <= jsonSpan.start)) {
    return {
      balanceJson: plain.balanceObj,
      start: plain.start,
      end: plain.end,
      jsonIndex: -1,
      format: "text",
      lacksShieldedView: plain.lacksShieldedView,
      noViewKeys: plain.noViewKeys,
    };
  }
  if (jsonSpan) {
    const lackOrchard = jsonSpan.value.confirmed_orchard_balance === null && jsonSpan.value.total_orchard_balance === null;
    const lackSapling = jsonSpan.value.confirmed_sapling_balance === null && jsonSpan.value.total_sapling_balance === null;
    return {
      balanceJson: jsonSpan.value,
      start: jsonSpan.start,
      end: jsonSpan.end,
      jsonIndex: jsonIdx,
      format: "json",
      lacksShieldedView: lackOrchard && lackSapling,
      noViewKeys: [],
    };
  }
  return null;
}

function isNotesPayload(val) {
  return Boolean(
    val &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    ("orchard_notes" in val ||
      "sapling_notes" in val ||
      "ironwood_notes" in val ||
      "unspent_orchard_notes" in val)
  );
}

const VALUE_TRANSFER_DISPLAY_KEYS = new Set([
  "txid",
  "datetime",
  "status",
  "blockheight",
  "transaction fee",
  "zec price",
  "kind",
  "value",
  "recipient_address",
  "pools_sent_from",
  "pools_received",
  "memos",
  "op_return_data",
]);

function parseSinglePlainTextValueTransferBlock(lines) {
  const fields = {};
  const memos = [];
  let currentKey = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) continue;

    if (currentKey === "memos" && /^\tmemo \d+:\s*/.test(line)) {
      const memoText = line.replace(/^\tmemo \d+:\s*/, "").trim();
      memos.push(memoText);
      continue;
    }

    const fieldMatch = /^    ([a-z_ ]+):(.*)$/.exec(line);
    if (fieldMatch && VALUE_TRANSFER_DISPLAY_KEYS.has(fieldMatch[1].trim())) {
      const key = fieldMatch[1].trim();
      const val = fieldMatch[2].trim();
      // Only let op_return_data end memos (or if inside memos with repeated field, keep as memo continuation)
      if (currentKey === "memos" && key !== "op_return_data") {
        if (memos.length > 0) {
          memos[memos.length - 1] = memos[memos.length - 1]
            ? `${memos[memos.length - 1]}\n${line.trimEnd()}`
            : line.trimEnd();
          continue;
        }
        return null;
      }
      if (currentKey === "memos" && key === "op_return_data" && i !== lines.length - 1) {
        // Real op_return_data is the final line inside blockLines before `}`
        if (memos.length > 0) {
          memos[memos.length - 1] = memos[memos.length - 1]
            ? `${memos[memos.length - 1]}\n${line.trimEnd()}`
            : line.trimEnd();
          continue;
        }
        return null;
      }
      if (Object.prototype.hasOwnProperty.call(fields, key)) {
        return null;
      }
      fields[key] = val;
      currentKey = key;
      if (key === "memos" && val) {
        memos.push(val);
      }
      continue;
    }

    if (currentKey === "memos" && memos.length > 0) {
      const contText = line.replace(/^\t/, "").trimEnd();
      if (contText) {
        memos[memos.length - 1] = memos[memos.length - 1]
          ? `${memos[memos.length - 1]}\n${contText}`
          : contText;
        continue;
      }
    }

    return null;
  }

  const txid = String(fields.txid || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(txid)) return null;

  const status = String(fields.status || "").trim();
  if (!status) return null;

  const kind = String(fields.kind || "").trim();
  if (!kind) return null;

  if (!/^\d+$/.test(String(fields.blockheight ?? ""))) return null;
  const blockheight = Number(fields.blockheight);
  if (!Number.isSafeInteger(blockheight) || blockheight < 0) return null;

  if (!/^\d+$/.test(String(fields.value ?? ""))) return null;
  const value = Number(fields.value);
  if (!Number.isSafeInteger(value) || value < 0) return null;

  if (!Object.prototype.hasOwnProperty.call(fields, "op_return_data")) return null;

  let datetime = 0;
  const rawDt = String(fields.datetime || "").trim();
  if (rawDt && !/^not available$/i.test(rawDt)) {
    const parsedMs = Date.parse(rawDt);
    if (Number.isFinite(parsedMs)) {
      datetime = Math.max(0, Math.floor(parsedMs / 1000));
    }
  }

  return {
    txid,
    datetime,
    status,
    blockheight,
    kind,
    value,
    recipient_address:
      fields.recipient_address && !/^not available$/i.test(fields.recipient_address)
        ? fields.recipient_address
        : null,
    memos: memos.map((m) => m.trim()).filter(Boolean),
  };
}

/**
 * Strictly parses upstream `ValueTransfers::Display` text between `balance` and `notes`.
 * Rejects unclosed blocks, unrecognized non-empty text, or CLI error lines so an error
 * or malformed output is NEVER silently treated as a valid empty transfer list.
 */
function parsePlainTextValueTransfers(regionText) {
  const clean = stripAnsiAndControl(regionText || "");
  if (/^\s*(?:error\s*:|(?:unrecognized|unknown)\s+(?:command|subcommand)\b|panicked\b)/im.test(clean)) {
    return null;
  }

  const lines = clean.split(/\r?\n/);
  const transfers = [];
  let inBlock = false;
  let blockLines = [];
  let sawOpReturn = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!inBlock) {
      if (!trimmed) continue;
      if (trimmed === "{") {
        inBlock = true;
        blockLines = [];
        sawOpReturn = false;
        continue;
      }
      // Reject any stray/unrecognized text outside a `{ ... }` transfer block
      return null;
    }

    const nextTrimmed = i + 1 < lines.length ? lines[i + 1].trim() : "";
    if (rawLine === "}" && sawOpReturn && (i === lines.length - 1 || !nextTrimmed || nextTrimmed === "{")) {
      const parsed = parseSinglePlainTextValueTransferBlock(blockLines);
      if (!parsed) return null;
      transfers.push(parsed);
      inBlock = false;
      blockLines = [];
      sawOpReturn = false;
      continue;
    }

    if (/^    op_return_data:/.test(rawLine)) {
      sawOpReturn = true;
    }
    blockLines.push(rawLine);
  }

  if (inBlock) {
    return null;
  }

  return transfers;
}

async function readAddressesAndBalance(network) {
  const cache = walletCache[network];
  if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  const balOut = await execWalletCommand(network, ["balance"], { nosync: true });
  const balFound = extractBalanceFromOutput(balOut.stdout);
  if (balFound) {
    if (balFound.lacksShieldedView) {
      throw new Error("zingo-cli wallet lacks shielded viewing capability for Orchard and Sapling.");
    }
    const nextBalances = parseBalances(balFound.balanceJson);
    if (Number.isFinite(nextBalances.totalShieldedZatoshis)) {
      cache.balances = nextBalances;
      return true;
    }
  }
  return false;
}

function runStructuredAdapter(args, { timeoutMs = COMMAND_TIMEOUT_MS, network = null } = {}) {
  const adapterBin = resolveAdapterBin();
  if (!adapterBin) {
    return Promise.reject(new Error("Structured adapter binary is not available."));
  }
  return new Promise((resolve, reject) => {
    const cache = network ? walletCache[network] : null;
    const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(adapterBin);
    const child = spawn(adapterBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      shell: useShell,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      terminateChildSafely(child, false).finally(() => {
        reject(new Error(`trustpay-zingo-adapter timed out after ${timeoutMs}ms`));
      });
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      if (cache) {
        cache.stdoutBytesReceived += Buffer.byteLength(text, "utf8");
        cache.lastStdoutMs = Date.now();
      }
      stdout += text;
    });
    child.stderr.on("data", (chunk) => {
      if (finished) return;
      const text = chunk.toString("utf8");
      if (cache) cache.stderrBytesReceived += Buffer.byteLength(text, "utf8");
      stderr += text;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        reject(err);
      }
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (finished) return;
      finished = true;
      const parsed = extractJsonPayload(stdout);
      if (code !== 0 || !parsed || parsed.ok !== true) {
        const msg = parsed?.error || formatOutputSnippet(stderr || stdout) || `exit ${code ?? signal}`;
        return reject(new Error(`trustpay-zingo-adapter failed: ${msg}`));
      }
      return resolve(parsed);
    });
  });
}

// Persistent single-process LightClient daemon manager per network (eliminates PTY/CLI churn on constrained RAM)
const adapterDaemonState = {
  testnet: { child: null, buffer: "", seq: 0, pending: new Map(), supported: null, startingPromise: null },
  mainnet: { child: null, buffer: "", seq: 0, pending: new Map(), supported: null, startingPromise: null },
};

function isAdapterDaemonEnabled() {
  if (process.env.ZCASH_USE_ADAPTER_DAEMON === "false") return false;
  return Boolean(resolveAdapterBin());
}

function stopAdapterDaemon(network, flushFirst = false) {
  const st = adapterDaemonState[network];
  if (!st || !st.child) return Promise.resolve();
  const child = st.child;
  const finishKill = () => {
    st.child = null;
    for (const [, waiter] of st.pending.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Adapter daemon for ${network} stopped.`));
    }
    st.pending.clear();
  };
  if (flushFirst && child.stdin && child.stdin.writable) {
    return runAdapterDaemonCommandRaw(network, { cmd: "shutdown" }, 10_000)
      .catch(() => { })
      .finally(() => {
        finishKill();
        return terminateChildSafely(child, false);
      });
  }
  finishKill();
  return terminateChildSafely(child, false);
}

function runAdapterDaemonCommandRaw(network, payload, timeoutMs = COMMAND_TIMEOUT_MS) {
  const st = adapterDaemonState[network];
  const child = st?.child;
  if (!child || child.exitCode !== null || !child.stdin || !child.stdin.writable) {
    return Promise.reject(new Error(`Adapter daemon for ${network} is not running.`));
  }
  const reqId = ++st.seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      st.pending.delete(reqId);
      reject(new Error(`trustpay-zingo-adapter daemon timed out after ${timeoutMs}ms (${payload.cmd})`));
    }, timeoutMs);
    st.pending.set(reqId, { resolve, reject, timer, cmd: payload.cmd });
    try {
      child.stdin.write(`${JSON.stringify({ id: reqId, ...payload })}\n`);
    } catch (writeErr) {
      clearTimeout(timer);
      st.pending.delete(reqId);
      reject(writeErr);
    }
  });
}

async function ensureAdapterDaemon(network, cfg) {
  if (!isAdapterDaemonEnabled()) return false;
  const st = adapterDaemonState[network];
  if (st.supported === false) return false;
  if (st.child && st.child.exitCode === null && st.supported === true) {
    return true;
  }
  if (st.startingPromise) {
    return st.startingPromise;
  }

  st.startingPromise = (async () => {
    const adapterBin = resolveAdapterBin();
    if (!adapterBin) {
      st.supported = false;
      return false;
    }
    const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(adapterBin);
    const args = ["--chain", network, "--data-dir", cfg.dataDir];
    if (cfg.server) args.push("--server", cfg.server);
    args.push("daemon");

    const child = spawn(adapterBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      shell: useShell,
    });
    st.child = child;
    st.buffer = "";
    let stderrBuf = "";
    const cache = walletCache[network];

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (cache) {
        cache.stdoutBytesReceived += Buffer.byteLength(text, "utf8");
        cache.lastStdoutMs = Date.now();
      }
      st.buffer += text;
      let nlIdx;
      while ((nlIdx = st.buffer.indexOf("\n")) >= 0) {
        const line = st.buffer.slice(0, nlIdx).trim();
        st.buffer = st.buffer.slice(nlIdx + 1);
        if (!line) continue;
        let parsed = null;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        const reqId = parsed?.id;
        if (typeof reqId === "number" && st.pending.has(reqId)) {
          const waiter = st.pending.get(reqId);
          st.pending.delete(reqId);
          clearTimeout(waiter.timer);
          if (parsed.ok === true) {
            waiter.resolve(parsed);
          } else {
            waiter.reject(new Error(parsed.error || `daemon command '${waiter.cmd}' failed`));
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (cache) cache.stderrBytesReceived += Buffer.byteLength(text, "utf8");
      stderrBuf = appendBoundedBuffer(stderrBuf, text, 4096);
    });

    child.on("close", (code, signal) => {
      if (st.child === child) st.child = null;
      if (st.supported === null && /unknown adapter cmd|unrecognized subcommand|daemon/i.test(stderrBuf)) {
        st.supported = false;
      }
      for (const [, waiter] of st.pending.entries()) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `trustpay-zingo-adapter daemon exited (${code ?? signal}): ${formatOutputSnippet(stderrBuf) || "closed"}`
          )
        );
      }
      st.pending.clear();
    });

    try {
      await runAdapterDaemonCommandRaw(network, { cmd: "ping" }, 12_000);
      st.supported = true;
      return true;
    } catch (err) {
      if (/unknown adapter cmd|unrecognized subcommand|unexpected argument/i.test(`${err?.message || ""} ${stderrBuf}`)) {
        st.supported = false;
      }
      await terminateChildSafely(child, false).catch(() => { });
      if (st.child === child) st.child = null;
      return false;
    }
  })();

  try {
    return await st.startingPromise;
  } finally {
    st.startingPromise = null;
  }
}

async function runAdapterDaemonCommand(network, cfg, payload, timeoutMs = COMMAND_TIMEOUT_MS) {
  const ready = await ensureAdapterDaemon(network, cfg);
  if (!ready) return null;
  try {
    return await runAdapterDaemonCommandRaw(network, payload, timeoutMs);
  } catch (err) {
    // If daemon died mid-call, reset child handle so next call restarts cleanly
    const st = adapterDaemonState[network];
    if (st?.child && st.child.exitCode !== null) {
      st.child = null;
    }
    throw err;
  }
}

function getWebhookConfig() {
  const url = (
    process.env.TRUSTPAY_WEBHOOK_URL ||
    process.env.ZCASH_PAYMENT_WEBHOOK_URL ||
    ""
  ).trim();
  const secret = (
    process.env.TRUSTPAY_WEBHOOK_SECRET ||
    RELAYER_TOKEN ||
    ""
  ).trim();
  return { url, secret };
}

function notifyPaymentWebhook(network, cp, newEvents) {
  if (!Array.isArray(newEvents) || newEvents.length === 0) return;
  const { url, secret } = getWebhookConfig();
  if (!url || !secret) return;

  const payload = JSON.stringify({
    network,
    checkpointEpoch: cp.checkpointEpoch || null,
    lastEventSeq: cp.lastEventSeq,
    events: newEvents,
  });
  const sig = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret}`,
      "x-trustpay-signature": sig,
    },
    body: payload,
    signal: AbortSignal.timeout(8_000),
  }).catch((err) => {
    console.warn(
      `[trustpay-shielded-relayer] ${network} webhook dispatch warning:`,
      err instanceof Error ? err.message : String(err)
    );
  });
}

function getObserverCheckpointPath(network) {
  return path.join(DATA_DIR, `observer-checkpoint-${network}.json`);
}

function loadObserverCheckpoint(network) {
  const cache = walletCache[network];
  const filePath = getObserverCheckpointPath(network);
  try {
    if (!fs.existsSync(filePath)) return cache.observerCheckpoint;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.knownNotes && Array.isArray(parsed.events)) {
      cache.observerCheckpoint = {
        checkpointEpoch:
          typeof parsed.checkpointEpoch === "string" && parsed.checkpointEpoch.trim()
            ? parsed.checkpointEpoch.trim()
            : randomUUID(),
        lastScannedHeight: toFiniteNumberOrNull(parsed.lastScannedHeight),
        lastEventSeq: Number.isFinite(Number(parsed.lastEventSeq)) ? Number(parsed.lastEventSeq) : 0,
        reorgCount: Number.isFinite(Number(parsed.reorgCount)) ? Number(parsed.reorgCount) : 0,
        knownNotes: parsed.knownNotes,
        events: parsed.events.slice(-2000),
        updatedAt: parsed.updatedAt || null,
      };
    }
  } catch (err) {
    console.warn(`[trustpay-shielded-relayer] observer checkpoint load warning (${network}):`, err?.message || err);
  }
  return cache.observerCheckpoint;
}

function getPayoutLedgerPath(network) {
  return path.join(DATA_DIR, `payout-ledger-${network}.json`);
}

function loadPayoutLedger(network) {
  const cache = walletCache[network];
  const filePath = getPayoutLedgerPath(network);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cache.payoutLedger = parsed;
      }
    }
  } catch (err) {
    console.warn(`[trustpay-shielded-relayer] payout ledger load warning (${network}):`, err?.message || err);
  }
  return cache.payoutLedger || {};
}

function savePayoutLedger(network, ledger) {
  const cache = walletCache[network];
  cache.payoutLedger = ledger;
  if (!DATA_DIR_STATE.available) return;
  const filePath = getPayoutLedgerPath(network);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(ledger, null, 2));
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup
    }
    console.warn(`[trustpay-shielded-relayer] payout ledger save warning (${network}):`, err?.message || err);
  }
}

function getPayoutLedgerEntry(network, { idempotencyKey = null, orderId = null }) {
  const ledger = loadPayoutLedger(network);
  if (idempotencyKey && ledger[idempotencyKey]) {
    return ledger[idempotencyKey];
  }
  if (orderId) {
    const byOrder = ledger[`order:${orderId}`];
    if (byOrder) return byOrder;
    for (const val of Object.values(ledger)) {
      if (val && val.orderId === orderId) return val;
    }
  }
  return null;
}

function upsertPayoutLedgerEntry(network, payoutKey, patch) {
  const ledger = loadPayoutLedger(network);
  const existing = ledger[payoutKey] || {};
  const next = {
    ...existing,
    ...patch,
    payoutKey,
    updatedAt: new Date().toISOString(),
  };
  ledger[payoutKey] = next;
  if (next.orderId && `order:${next.orderId}` !== payoutKey) {
    ledger[`order:${next.orderId}`] = next;
  }
  savePayoutLedger(network, ledger);
  return next;
}

function reconcileOutgoingPayoutInCache(
  network,
  { recipient, payoutZats, memoArg = null, attemptStartedSec = null }
) {
  const cache = walletCache[network];
  const outgoing = Array.isArray(cache.outgoingTransfers) ? cache.outgoingTransfers : [];
  for (const tx of outgoing) {
    if (!tx || String(tx.status || "").toLowerCase() === "failed") continue;
    const txid = String(tx.txid || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid)) continue;

    if (memoArg) {
      const txMemos = Array.isArray(tx.memos) ? tx.memos.map(String) : [];
      if (txMemos.some((m) => m.includes(memoArg))) {
        return tx;
      }
    }

    const outputs = [
      ...(Array.isArray(tx.outgoingNotes) ? tx.outgoingNotes : []),
      ...(Array.isArray(tx.outgoingCoins) ? tx.outgoingCoins : []),
    ];
    const txTime = Number(tx.datetime || 0);
    const inAttemptWindow =
      !attemptStartedSec || !txTime || txTime >= attemptStartedSec - 180;
    if (
      inAttemptWindow &&
      outputs.some((o) => o && (o.recipient === recipient || o.recipient_address === recipient) && Number(o.value) === payoutZats)
    ) {
      return tx;
    }
  }

  // Fallback for legacy CLI normalized outgoing transactions
  for (const tx of cache.transactions || []) {
    if (!tx || tx.outgoing !== true || String(tx.status || "").toLowerCase() === "failed") continue;
    const txid = String(tx.txid || tx.transaction_id || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid)) continue;
    if (memoArg) {
      const txMemos = Array.isArray(tx.memos) ? tx.memos.map(String) : [];
      if (txMemos.some((m) => m.includes(memoArg))) {
        return tx;
      }
    }
    const txTime = Number(tx.datetime || 0);
    const val = Math.abs(Math.round(Number(tx.value ?? 0)));
    if (
      attemptStartedSec &&
      (!txTime || txTime >= attemptStartedSec - 180) &&
      val === payoutZats &&
      (!tx.recipientAddress || tx.recipientAddress === recipient)
    ) {
      return tx;
    }
  }
  return null;
}

function saveObserverCheckpoint(network) {
  const cache = walletCache[network];
  if (!DATA_DIR_STATE.available) return;
  const filePath = getObserverCheckpointPath(network);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(cache.observerCheckpoint, null, 2));
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup
    }
    console.warn(`[trustpay-shielded-relayer] observer checkpoint save warning (${network}):`, err?.message || err);
  }
}

function classifyObserverEventStatus(confirmations, txStatus, minConf = DEFAULT_OBSERVER_CONFIRMATIONS) {
  const statusLower = String(txStatus || "").toLowerCase();
  if (statusLower === "failed") return "REORGED";
  if (confirmations <= 0) return "PAYMENT_DETECTED";
  if (confirmations < minConf) return "CONFIRMING";
  return "CONFIRMED";
}

function reconcileObserverEvents(
  network,
  incomingNotes,
  { scannedHeight = null, completeSnapshot = true } = {}
) {
  const cache = walletCache[network];
  if (!cache.observerCheckpoint.updatedAt) {
    loadObserverCheckpoint(network);
  }
  const cp = cache.observerCheckpoint;
  let mutated = DATA_DIR_STATE.available && !fs.existsSync(getObserverCheckpointPath(network));
  if (!cp.checkpointEpoch) {
    cp.checkpointEpoch = randomUUID();
    mutated = true;
  }
  const known = cp.knownNotes || (cp.knownNotes = {});
  const seenKeys = new Set();
  const newEvents = [];
  const nowIso = new Date().toISOString();

  const pushEvent = (eventType, record) => {
    cp.lastEventSeq += 1;
    if (eventType === "REORGED") {
      cp.reorgCount = Number(cp.reorgCount || 0) + 1;
    }
    const evObj = {
      eventSeq: cp.lastEventSeq,
      eventType,
      network,
      txid: record.txid,
      outputIndex: record.outputIndex ?? 0,
      pool: record.pool || "orchard",
      recipientAddress: record.recipientAddress ?? null,
      addressIndex: record.addressIndex ?? null,
      scope: record.scope ?? null,
      amountZatoshis: record.valueZatoshis,
      blockHeight: record.blockHeight ?? null,
      confirmations: record.confirmations ?? 0,
      status: record.status,
      detectedAt: nowIso,
    };
    cp.events.push(evObj);
    newEvents.push(evObj);
    if (cp.events.length > 2000) {
      cp.events = cp.events.slice(-2000);
    }
    mutated = true;
  };

  for (const n of incomingNotes || []) {
    if (!n || !/^[a-f0-9]{64}$/.test(String(n.txid || ""))) continue;
    const key = `${n.txid}:${n.outputIndex ?? 0}`;
    seenKeys.add(key);

    const statusLower = String(n.status || "").toLowerCase();
    const conf = Number.isFinite(Number(n.confirmations)) ? Math.max(0, Math.floor(Number(n.confirmations))) : 0;
    const eventType = classifyObserverEventStatus(conf, statusLower);
    const prev = known[key];

    if (!prev) {
      const record = {
        txid: n.txid,
        outputIndex: n.outputIndex ?? 0,
        pool: n.pool || "orchard",
        recipientAddress: n.recipientAddress ?? null,
        addressIndex: n.addressIndex ?? null,
        scope: n.scope ?? null,
        valueZatoshis: Math.max(0, Math.round(Number(n.valueZatoshis ?? n.value ?? 0))),
        blockHeight: n.blockHeight ?? null,
        confirmations: conf,
        status: eventType,
        firstSeenAt: nowIso,
        lastUpdatedAt: nowIso,
      };
      known[key] = record;
      if (eventType !== "REORGED") {
        pushEvent(eventType, record);
      }
    } else {
      const blockChanged =
        prev.blockHeight !== null &&
        n.blockHeight !== null &&
        prev.blockHeight > 0 &&
        n.blockHeight > 0 &&
        prev.blockHeight !== n.blockHeight;
      const reorgedNow = eventType === "REORGED" && prev.status !== "REORGED";
      const upgraded = prev.status !== eventType || blockChanged;
      prev.confirmations = conf;
      prev.blockHeight = n.blockHeight ?? prev.blockHeight;
      prev.status = reorgedNow ? "REORGED" : eventType;
      prev.recipientAddress = prev.recipientAddress ?? n.recipientAddress ?? null;
      prev.addressIndex = prev.addressIndex ?? n.addressIndex ?? null;
      prev.lastUpdatedAt = nowIso;
      if (reorgedNow || blockChanged) {
        pushEvent("REORGED", prev);
      } else if (upgraded) {
        pushEvent(eventType, prev);
      }
    }
  }

  // Detect mined/pending incoming notes that disappeared after a reorg when we have a complete scan snapshot
  if (completeSnapshot && Array.isArray(incomingNotes) && scannedHeight !== null && scannedHeight > 0) {
    for (const [key, prev] of Object.entries(known)) {
      if (!seenKeys.has(key) && prev.status !== "REORGED") {
        prev.status = "REORGED";
        prev.confirmations = 0;
        prev.lastUpdatedAt = nowIso;
        pushEvent("REORGED", prev);
      }
    }
  }

  if (scannedHeight !== null && (cp.lastScannedHeight === null || scannedHeight !== cp.lastScannedHeight)) {
    cp.lastScannedHeight = scannedHeight;
    mutated = true;
  }
  if (mutated) {
    cp.updatedAt = nowIso;
    saveObserverCheckpoint(network);
    notifyPaymentWebhook(network, cp, newEvents);
  }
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
  let syncStatus = null;

  for (const s of spans) {
    const val = s.value;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    if (!syncStatus && isSyncPollStatus(val)) {
      syncStatus = val;
    }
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
  return { syncStatus, chainTipHeight: tipHeight, walletScannedHeight: scannedHeight, scanRanges };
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

async function applyAdapterWalletStateToCache(network, cfg, adapterData, sourceLabel = "adapter wallet-state") {
  const cache = walletCache[network];
  const bal = adapterData.balance || {};
  const lackOrchard = bal.confirmed_orchard_balance === null && bal.total_orchard_balance === null;
  const lackIronwood =
    (bal.confirmed_ironwood_balance === undefined && bal.total_ironwood_balance === undefined) ||
    (bal.confirmed_ironwood_balance === null && bal.total_ironwood_balance === null);
  const lackSapling = bal.confirmed_sapling_balance === null && bal.total_sapling_balance === null;
  if (lackOrchard && lackIronwood && lackSapling) {
    throw new Error("zingo-cli wallet lacks shielded viewing capability for Orchard, Ironwood, and Sapling.");
  }
  const nextBalances = parseBalances(bal);
  if (!Number.isFinite(nextBalances.totalShieldedZatoshis)) {
    throw new Error("trustpay-zingo-adapter wallet read failed: invalid numeric balance values.");
  }

  const unifiedAddrs = Array.isArray(adapterData.unifiedAddresses) ? adapterData.unifiedAddresses : [];
  if (unifiedAddrs.length > 0) {
    cache.derivedAddresses = unifiedAddrs;
    if (!cache.addresses.unifiedAddress) {
      cache.addresses = {
        unifiedAddress: unifiedAddrs[0].encodedAddress || null,
        saplingAddress: cache.addresses.saplingAddress || null,
        transparentAddress: cache.addresses.transparentAddress || null,
      };
    }
  } else if (!cache.addresses.unifiedAddress) {
    const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
    cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
  }

  const syncStatusJson = adapterData.syncStatus && isSyncPollStatus(adapterData.syncStatus)
    ? adapterData.syncStatus
    : null;
  const scannedHeight = toFiniteNumberOrNull(adapterData.lastKnownChainHeight);
  const txList = Array.isArray(adapterData.transactions) ? adapterData.transactions : [];
  const incomingNotes = [];
  const outgoingTransfers = [];
  const normalizedTxs = [];

  for (const tx of txList) {
    const txid = String(tx.txid || "").toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(txid)) continue;
    const statusStr = String(tx.status || "").toLowerCase();
    const blockHeight = toFiniteNumberOrNull(tx.blockHeight) || null;
    const confirmations =
      statusStr === "confirmed" && tx.confirmed !== false
        ? Math.max(1, Number(tx.confirmations ?? 1))
        : 0;
    const notes = Array.isArray(tx.incomingNotes) ? tx.incomingNotes : [];
    const externalNotes = notes.filter((n) => String(n.scope || "external").toLowerCase() !== "internal");
    const outNotes = Array.isArray(tx.outgoingNotes) ? tx.outgoingNotes : [];
    const outCoins = Array.isArray(tx.outgoingCoins) ? tx.outgoingCoins : [];

    for (const n of externalNotes) {
      incomingNotes.push({
        txid,
        outputIndex: Number(n.output_index ?? 0),
        pool: n.pool || "orchard",
        valueZatoshis: Math.max(0, Math.round(Number(n.value ?? 0))),
        recipientAddress: n.recipient_address ?? null,
        addressIndex: typeof n.address_index === "number" ? n.address_index : null,
        scope: n.scope ?? "external",
        memo: typeof n.memo === "string" ? n.memo : null,
        blockHeight,
        confirmations,
        status: statusStr || (confirmations > 0 ? "confirmed" : "mempool"),
        datetime: Number(tx.datetime ?? 0) || 0,
      });
    }

    if (outNotes.length > 0 || outCoins.length > 0) {
      outgoingTransfers.push({
        txid,
        status: statusStr,
        blockHeight,
        confirmations,
        datetime: Number(tx.datetime ?? 0) || 0,
        outgoingNotes: outNotes,
        outgoingCoins: outCoins,
        memos: outNotes.map((o) => o.memo).filter(Boolean),
      });
    }

    if (externalNotes.length > 0 || outNotes.length > 0 || outCoins.length > 0) {
      const totalIn = externalNotes.reduce((s, n) => s + Math.max(0, Math.round(Number(n.value ?? 0))), 0);
      const firstIn = externalNotes[0] || null;
      const memos = externalNotes.map((n) => n.memo).filter((m) => typeof m === "string" && m.trim());
      normalizedTxs.push({
        txid,
        kind: externalNotes.length > 0 ? "received" : "sent",
        status: statusStr || (confirmations > 0 ? "confirmed" : "mempool"),
        outgoing: externalNotes.length === 0 && (outNotes.length > 0 || outCoins.length > 0),
        value: totalIn,
        confirmations,
        blockHeight,
        datetime: Number(tx.datetime ?? 0) || 0,
        recipientAddress: firstIn?.recipient_address ?? null,
        addressIndex: firstIn && typeof firstIn.address_index === "number" ? firstIn.address_index : null,
        outputIndex: firstIn && typeof firstIn.output_index === "number" ? firstIn.output_index : null,
        scope: firstIn?.scope ?? null,
        incomingNotes: externalNotes.map((n) => ({
          outputIndex: Number(n.output_index ?? 0),
          pool: n.pool || "orchard",
          valueZatoshis: Math.max(0, Math.round(Number(n.value ?? 0))),
          recipientAddress: n.recipient_address ?? null,
          addressIndex: typeof n.address_index === "number" ? n.address_index : null,
          scope: n.scope ?? "external",
          memo: typeof n.memo === "string" ? n.memo : null,
        })),
        memos: [...new Set(memos)],
      });
    }
  }

  normalizedTxs.sort((a, b) => (b.blockHeight || 0) - (a.blockHeight || 0) || b.datetime - a.datetime);
  reconcileObserverEvents(network, incomingNotes, { scannedHeight });

  let nextScanRanges = cache.scanRanges;
  let nextTotalBlocksScanned = cache.totalBlocksScanned;
  let nextSyncProgress = cache.syncProgress;
  if (syncStatusJson) {
    const evalRes = evaluateSyncStatus(syncStatusJson);
    if (evalRes.hasScanRanges) nextScanRanges = syncStatusJson.scan_ranges;
    if (evalRes.totalBlocksScanned !== null) nextTotalBlocksScanned = evalRes.totalBlocksScanned;
    nextSyncProgress = buildSyncProgressSummary(syncStatusJson, evalRes, cache.syncProgress);
  }

  cache.balances = nextBalances;
  if (scannedHeight !== null && (cache.chainTipHeight === null || scannedHeight > cache.chainTipHeight)) {
    cache.chainTipHeight = scannedHeight;
  }
  if (scannedHeight !== null) {
    cache.walletScannedHeight = scannedHeight;
    cache.blockHeight = scannedHeight;
  }
  cache.scanRanges = nextScanRanges;
  cache.totalBlocksScanned = nextTotalBlocksScanned;
  cache.syncProgress = nextSyncProgress;
  cache.syncStateRange = { syncStatus: syncStatusJson, info: { latest_block_height: cache.chainTipHeight } };
  cache.walletBirthday = readRecordedBirthday(cfg.dataDir);
  cache.transactions = normalizedTxs;
  cache.incomingNotes = incomingNotes;
  cache.outgoingTransfers = outgoingTransfers;
  cache.valueTransfersCount = incomingNotes.length;
  cache.lastCommandCompleted = sourceLabel;
  cache.lastWalletReadSnippet = redactSensitiveText(
    JSON.stringify({ adapter: true, transfers: normalizedTxs.length, totalShielded: nextBalances.totalShieldedZatoshis })
  ).slice(0, 600);
  cache.lastWalletRefreshAt = new Date().toISOString();
  cache.cacheRefreshOk = true;
}

async function readWalletStateIntoCache(network) {
  const cache = walletCache[network];
  try {
    const { cfg, baseArgs } = await ensureWalletInitialized(network);

    const adapterBin = resolveAdapterBin();
    if (adapterBin) {
      const daemonState = await runAdapterDaemonCommand(network, cfg, { cmd: "wallet_state" }, COMMAND_TIMEOUT_MS).catch(() => null);
      const adapterData =
        daemonState ||
        (await runStructuredAdapter(
          ["--chain", network, "--data-dir", cfg.dataDir, "wallet-state"],
          { timeoutMs: COMMAND_TIMEOUT_MS, network }
        ));
      await applyAdapterWalletStateToCache(network, cfg, adapterData);
      return;
    }

    if (!cache.addresses.unifiedAddress) {
      const addrOut = await execWalletCommand(network, ["addresses"], { nosync: true });
      cache.addresses = parseAddresses(extractJsonPayload(addrOut.stdout), addrOut.stdout, network);
    }

    // Run fast single-process --nosync batch read (< 300ms) for balance, value_transfers, notes, sync status, info, and height
    const batchOut = await runZingoCli(["--nosync", ...baseArgs], {
      stdinCommands: "balance\nvalue_transfers\nnotes\nsync status\ninfo\nheight\nquit\n",
      timeoutMs: COMMAND_TIMEOUT_MS,
      network,
    });

    const { spans, clean } = extractCompletedJsonSpans(batchOut.stdout);
    const nonJsonAll = collectNonJsonText(clean, spans);
    if (
      /^\s*(?:unknown|unrecognized)\s+(?:command|subcommand)/im.test(
        `${nonJsonAll}\n${batchOut.stderr || ""}`
      ) ||
      /^\s*(?:Error\s*:|This session is deliberately offline|.*offline.*command|the .* command runs only)/im.test(
        batchOut.stderr || ""
      )
    ) {
      throw new Error(
        `zingo-cli rejected wallet state command: ${formatOutputSnippet(nonJsonAll || batchOut.stderr)}`
      );
    }

    const balanceFound = extractBalanceFromOutput(batchOut.stdout, spans);
    if (!balanceFound) {
      throw new Error("zingo-cli wallet read failed: missing valid balance output.");
    }
    if (balanceFound.lacksShieldedView) {
      throw new Error("zingo-cli wallet lacks shielded viewing capability for Orchard and Sapling.");
    }
    const balanceJson = balanceFound.balanceJson;
    const nextBalances = parseBalances(balanceJson);
    if (!Number.isFinite(nextBalances.totalShieldedZatoshis)) {
      throw new Error("zingo-cli wallet read failed: invalid numeric balance values.");
    }

    // Locate first JSON span strictly after balance (legacy JSON value_transfers OR zingolib `notes` JSON anchor)
    const afterBalanceSpans = spans.filter((s) => s.start >= balanceFound.end);
    const firstPostBalSpan = afterBalanceSpans[0] || null;

    let valueTransfersList = null;
    let remainingStartIdx = 0;

    if (
      balanceFound.format === "json" &&
      firstPostBalSpan &&
      isValueTransfersPayload(firstPostBalSpan.value)
    ) {
      const gapBetweenBalanceAndVt = clean.slice(balanceFound.end, firstPostBalSpan.start);
      if (
        /(?:^\s*error\b|error\s*:|failed\s+to|corrupt|invalid)/im.test(gapBetweenBalanceAndVt)
      ) {
        throw new Error("zingo-cli wallet read failed: invalid value_transfers output.");
      }
      valueTransfersList = Array.isArray(firstPostBalSpan.value)
        ? firstPostBalSpan.value
        : firstPostBalSpan.value.value_transfers;
      const vtIdxInSpans = spans.indexOf(firstPostBalSpan);
      remainingStartIdx = vtIdxInSpans >= 0 ? vtIdxInSpans + 1 : 0;
    } else {
      // Choose the LAST notes JSON span after balance that sits before sync status/info so a memo JSON cannot hijack notesAnchor
      const notesCandidates = afterBalanceSpans.filter((s) => isNotesPayload(s.value));
      const notesAnchor = notesCandidates[notesCandidates.length - 1] || null;
      if (!notesAnchor) {
        throw new Error(
          "zingo-cli wallet read failed: missing valid notes JSON anchor after value_transfers."
        );
      }
      const vtRegion = clean.slice(balanceFound.end, notesAnchor.start);
      const parsedPlainVt = parsePlainTextValueTransfers(vtRegion);
      if (parsedPlainVt === null) {
        throw new Error("zingo-cli wallet read failed: invalid value_transfers output.");
      }
      valueTransfersList = parsedPlainVt;
      const notesIdxInSpans = spans.indexOf(notesAnchor);
      remainingStartIdx = notesIdxInSpans >= 0 ? notesIdxInSpans : 0;
    }

    let syncStatusJson = null;
    let infoJson = null;
    let nextChainTipHeight = null;
    let scannedHeight = null;
    const rawEntries = [...valueTransfersList];

    for (let idx = remainingStartIdx; idx < spans.length; idx += 1) {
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

    if (!syncStatusJson) {
      throw new Error("zingo-cli wallet read failed: missing valid sync status JSON.");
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
      const evalRes = evaluateSyncStatus(syncStatusJson);
      if (evalRes.hasScanRanges) {
        nextScanRanges = syncStatusJson.scan_ranges;
      }
      if (evalRes.totalBlocksScanned !== null) {
        nextTotalBlocksScanned = evalRes.totalBlocksScanned;
      }
      nextSyncProgress = buildSyncProgressSummary(
        syncStatusJson,
        evalRes,
        cache.syncProgress
      );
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
    cache.incomingNotes = nextTransactions
      .filter((t) => !t.outgoing)
      .map((t, idx) => ({
        txid: t.txid,
        outputIndex: t.outputIndex ?? idx,
        pool: "orchard",
        valueZatoshis: t.value,
        recipientAddress: t.recipientAddress ?? null,
        addressIndex: t.addressIndex ?? null,
        scope: t.scope ?? null,
        memo: t.memos?.[0] ?? null,
        blockHeight: t.blockHeight,
        confirmations: t.confirmations,
        status: t.status,
      }));
    cache.valueTransfersCount = nextValueTransfersCount;
    reconcileObserverEvents(network, cache.incomingNotes, { scannedHeight });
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
        await readAddressesAndBalance(network).catch(() => { });
      }

      // Preferred fast path: persistent in-process Rust LightClient daemon (PerformanceLevel::Low, no PTY churn)
      if (await ensureAdapterDaemon(network, cfg)) {
        await replenishOrderAddressPool(network, cfg).catch(() => { });
        const candidates = serverCandidates[network];
        let daemonSyncData = null;
        let lastDaemonErr = null;
        for (let attempt = 0; attempt < candidates.length; attempt++) {
          const activeCfg = getNetworkConfig(network);
          cache.lightwalletdUrl = activeCfg.server;
          cache.processState = "polling_status";
          cache.lastCommandSent = "daemon sync";
          try {
            daemonSyncData = await runAdapterDaemonCommand(
              network,
              activeCfg,
              { cmd: "sync", server: activeCfg.server },
              Math.max(INITIAL_SYNC_TIMEOUT_MS, SYNC_SAFETY_TIMEOUT_MS)
            );
            lastDaemonErr = null;
            break;
          } catch (err) {
            lastDaemonErr = err;
            if (!isGrpcTransportError(err) || attempt === candidates.length - 1) {
              throw err;
            }
            const nextUrl = rotateLightwalletdServer(network);
            console.warn(
              `[trustpay-shielded-relayer] ${network} daemon sync gRPC error on ${activeCfg.server}; rotating to ${nextUrl}:`,
              err instanceof Error ? err.message : String(err)
            );
          }
        }
        if (lastDaemonErr) throw lastDaemonErr;
        if (daemonSyncData) {
          await applyAdapterWalletStateToCache(network, cfg, daemonSyncData, "daemon sync");
          cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
          cache.processState = "completed";
          cache.synced = cache.cacheRefreshOk === true;
          if (cache.synced) {
            cache.lastSyncedAt = new Date().toISOString();
            cache.lastSyncedMs = Date.now();
            cache.lastError = null;
          }
          await replenishOrderAddressPool(network, cfg).catch(() => { });
          return;
        }
      }

      let preSyncSnapshot = null;
      if (walletExistedBeforeSync && !recreated) {
        preSyncSnapshot = await readPreSyncStatusIntoCache(network).catch(() => null);
      }
      const baselineTimeoutMs = computeSyncTimeoutMs(network, {
        recreated,
        walletExistedBeforeSync,
        cache,
      });
      const effectiveTimeoutMs = Math.max(baselineTimeoutMs, SYNC_SAFETY_TIMEOUT_MS);
      const effectiveSyncOpts = {
        ...syncOpts,
        preSyncStatus:
          syncOpts.preSyncStatus !== undefined
            ? syncOpts.preSyncStatus
            : preSyncSnapshot?.syncStatus ?? null,
        expectedChainTipHeight:
          syncOpts.expectedChainTipHeight !== undefined
            ? syncOpts.expectedChainTipHeight
            : preSyncSnapshot?.chainTipHeight ?? null,
      };
      const syncResult = await syncWalletWithFallback(network, {
        timeoutMs: effectiveTimeoutMs,
        syncOpts: effectiveSyncOpts,
      });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const postSyncStatus = cache.syncStateRange?.syncStatus || null;
      const remainingRanges = cache.scanRanges ?? postSyncStatus?.scan_ranges;
      const scanRangesCleared = areScanRangesSatisfied(postSyncStatus, remainingRanges, {
        expectedChainTipHeight: cache.chainTipHeight,
      });
      const allDone =
        syncResult?.scanCompleted === true &&
        syncResult?.stopConfirmed === true &&
        syncResult?.saveConfirmed === true &&
        syncResult?.quitConfirmed === true &&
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
  syncScheduled[network] = true;
  try {
    await enqueueNetworkTask(network, async () => {
      cache.isSyncing = true;
      cache.syncStartedMs = Date.now();
      cache.syncStartedAt = new Date(cache.syncStartedMs).toISOString();
      cache.syncDurationMs = 0;

      // Strictly non-destructive: preserve persisted wallet files and execute in-place rescan + PepperSync
      await ensureWalletInitialized(network);
      if (!cache.addresses.unifiedAddress) {
        await readAddressesAndBalance(network).catch(() => { });
      }
      try {
        await execWalletCommand(network, ["rescan"], {
          nosync: true,
          timeoutMs: COMMAND_TIMEOUT_MS,
        });
      } catch (rescanErr) {
        if (/timed out/i.test(rescanErr?.message || "")) throw rescanErr;
      }
      const preRescan = await readPreSyncStatusIntoCache(network).catch(() => null);
      const syncResult = await syncWalletWithFallback(network, {
        timeoutMs: Math.max(INITIAL_SYNC_TIMEOUT_MS, SYNC_SAFETY_TIMEOUT_MS),
        syncOpts: {
          ...syncOpts,
          expectedChainTipHeight:
            syncOpts.expectedChainTipHeight !== undefined
              ? syncOpts.expectedChainTipHeight
              : preRescan?.chainTipHeight ?? null,
        },
      });
      await readWalletStateIntoCache(network);
      cache.walletPersisted = hasPersistedWallet(cfg.dataDir);
      const postSyncStatus = cache.syncStateRange?.syncStatus || null;
      const remainingRanges = cache.scanRanges ?? postSyncStatus?.scan_ranges;
      const scanRangesCleared = areScanRangesSatisfied(postSyncStatus, remainingRanges, {
        expectedChainTipHeight: cache.chainTipHeight,
      });
      const allDone =
        syncResult?.scanCompleted === true &&
        syncResult?.stopConfirmed === true &&
        syncResult?.saveConfirmed === true &&
        syncResult?.quitConfirmed === true &&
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

function findMatchingDepositInCache(
  network,
  {
    expectedZats,
    cleanTxid,
    expectedMemo,
    expectedAddress = null,
    expectedAddressIndex = null,
    tolerance = 0,
    minConfirmations = 0,
  }
) {
  const cache = walletCache[network];
  const reqAddr = typeof expectedAddress === "string" && expectedAddress.trim() ? expectedAddress.trim() : null;
  const reqAddrIdx =
    expectedAddressIndex !== null && expectedAddressIndex !== undefined && Number.isFinite(Number(expectedAddressIndex))
      ? Number(expectedAddressIndex)
      : null;

  for (const entry of cache.transactions) {
    const entryTxid = String(entry.txid || entry.transaction_id || "").toLowerCase();
    const reversedTxid = reverseHexBytes(entryTxid);
    const kind = String(entry.kind || entry.tx_type || "").toLowerCase();
    const statusLower = String(entry.status || "").toLowerCase();
    if (entry.outgoing === true || (kind && /^(?:sent|outgoing)$/.test(kind))) continue;
    if (cleanTxid && entryTxid !== cleanTxid && reversedTxid !== cleanTxid) continue;

    // Resolve recipient address & incoming value from per-note data when available
    let valueZats = Number(
      entry.value ??
      entry.amount ??
      entry.received_amount ??
      entry.orchard_value ??
      entry.sapling_value ??
      0
    );
    let matchedAddr = entry.recipientAddress ?? null;
    let matchedAddrIdx = entry.addressIndex ?? null;

    let addressVerified = false;
    let matchedOutputs = [];
    if ((reqAddr || reqAddrIdx !== null) && Array.isArray(entry.incomingNotes) && entry.incomingNotes.length > 0) {
      const matchingNotes = entry.incomingNotes.filter(
        (n) =>
          (reqAddr && n.recipientAddress === reqAddr) ||
          (reqAddrIdx !== null && n.addressIndex === reqAddrIdx)
      );
      if (matchingNotes.length === 0) {
        if (cleanTxid) {
          return {
            verified: false,
            found: true,
            wrongRecipient: true,
            txid: cleanTxid,
            receivedZatoshis: 0,
            confirmations: Number(entry.confirmations ?? 0),
            error: "Transaction does not pay this order's designated escrow receiving address.",
          };
        }
        continue;
      }
      addressVerified = true;
      matchedOutputs = matchingNotes.map((n) => ({
        outputIndex: Number.isInteger(n.outputIndex) ? n.outputIndex : Number(n.outputIndex ?? 0),
        valueZatoshis: Math.max(0, Math.round(Number(n.valueZatoshis ?? 0))),
        recipientAddress: n.recipientAddress ?? reqAddr,
        addressIndex: typeof n.addressIndex === "number" ? n.addressIndex : reqAddrIdx,
        pool: n.pool || "orchard",
      }));
      valueZats = matchedOutputs.reduce((s, o) => s + o.valueZatoshis, 0);
      matchedAddr = matchedOutputs[0].recipientAddress ?? reqAddr;
      matchedAddrIdx = matchedOutputs[0].addressIndex ?? reqAddrIdx;
    } else if (reqAddr || reqAddrIdx !== null) {
      const addrMatches =
        (reqAddr && matchedAddr === reqAddr) ||
        (reqAddrIdx !== null && matchedAddrIdx === reqAddrIdx);
      if (addrMatches) {
        addressVerified = true;
      } else {
        if (matchedAddr !== null || matchedAddrIdx !== null) {
          if (cleanTxid) {
            return {
              verified: false,
              found: true,
              wrongRecipient: true,
              txid: cleanTxid,
              receivedZatoshis: 0,
              confirmations: Number(entry.confirmations ?? 0),
              error: "Transaction paid a different escrow receiving address.",
            };
          }
          continue;
        }
        // When legacy zingo-cli cannot report incoming recipient address, require explicit expectedMemo OR cleanTxid
        if (!cleanTxid && !expectedMemo) {
          continue;
        }
      }
    }

    const entryMemos = Array.isArray(entry.memos)
      ? entry.memos.map(String).join(" ")
      : String(entry.memo || "");
    if (!addressVerified && expectedMemo && !entryMemos.includes(String(expectedMemo))) {
      continue;
    }

    const confirmations = Number(
      entry.confirmations ??
      (entry.unconfirmed === true ||
        statusLower === "pending" ||
        statusLower === "mempool" ||
        statusLower === "transmitted" ||
        statusLower === "calculated" ||
        statusLower === "failed"
        ? 0
        : 1)
    );
    const matchedTxid = cleanTxid || entryTxid;

    if (statusLower === "failed") {
      return {
        verified: false,
        found: true,
        reorged: true,
        txid: matchedTxid,
        receivedZatoshis: valueZats,
        confirmations: 0,
        status: "REORGED",
        error: "Transaction was failed or invalidated by a chain reorganization.",
      };
    }

    const primaryOutputIndex =
      matchedOutputs[0]?.outputIndex ??
      (Number.isInteger(entry.outputIndex) ? entry.outputIndex : 0);

    if (expectedZats > 0 && valueZats < expectedZats - tolerance) {
      return {
        verified: false,
        found: true,
        underpaid: true,
        txid: matchedTxid,
        outputIndex: primaryOutputIndex,
        matchedOutputs,
        receivedZatoshis: valueZats,
        expectedZatoshis: expectedZats,
        confirmations,
        blockHeight: entry.blockHeight ?? null,
        recipientAddress: matchedAddr,
        addressIndex: matchedAddrIdx,
        addressVerified,
        error: `Underpaid shielded deposit: received ${valueZats} zatoshis, expected ${expectedZats} zatoshis.`,
      };
    }

    if (confirmations < minConfirmations) {
      return {
        verified: false,
        found: true,
        txid: matchedTxid,
        outputIndex: primaryOutputIndex,
        matchedOutputs,
        receivedZatoshis: valueZats,
        expectedZatoshis: expectedZats,
        overpaid: expectedZats > 0 && valueZats > expectedZats + tolerance,
        excessZatoshis: expectedZats > 0 && valueZats > expectedZats ? valueZats - expectedZats : 0,
        confirmations,
        blockHeight: entry.blockHeight ?? null,
        recipientAddress: matchedAddr,
        addressIndex: matchedAddrIdx,
        addressVerified,
        status: entry.blockHeight ? "CONFIRMING" : "PAYMENT_DETECTED",
        error: `Deposit seen (${confirmations}/${minConfirmations} confirmations).`,
      };
    }

    if (matchedTxid) {
      return {
        verified: true,
        found: true,
        txid: matchedTxid,
        outputIndex: primaryOutputIndex,
        matchedOutputs,
        receivedZatoshis: valueZats,
        expectedZatoshis: expectedZats,
        overpaid: expectedZats > 0 && valueZats > expectedZats + tolerance,
        excessZatoshis: expectedZats > 0 && valueZats > expectedZats ? valueZats - expectedZats : 0,
        confirmations,
        blockHeight: entry.blockHeight ?? null,
        recipientAddress: matchedAddr,
        addressIndex: matchedAddrIdx,
        addressVerified,
        status: "CONFIRMED",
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
const TRUST_PROXY_HOPS = Math.max(
  0,
  Number.isFinite(Number(process.env.ZCASH_RELAYER_TRUST_PROXY_HOPS))
    ? Number(process.env.ZCASH_RELAYER_TRUST_PROXY_HOPS)
    : 1
);
app.set("trust proxy", TRUST_PROXY_HOPS);
app.use(express.json({ limit: "256kb" }));

const RATE_LIMIT_WINDOW_MS = Math.max(
  1_000,
  Number(process.env.ZCASH_RELAYER_RATE_LIMIT_WINDOW_MS || 60_000)
);
const GENERAL_RATE_LIMIT_MAX = Math.max(
  1,
  Number(process.env.ZCASH_RELAYER_RATE_LIMIT_MAX || 180)
);
const RELEASE_RATE_LIMIT_MAX = Math.max(
  1,
  Number(process.env.ZCASH_RELAYER_RELEASE_RATE_LIMIT_MAX || 20)
);
const RELEASE_ORDER_RATE_LIMIT_MAX = Math.max(
  1,
  Number(process.env.ZCASH_RELAYER_RELEASE_ORDER_RATE_LIMIT_MAX || 5)
);

function getClientIp(req) {
  // Rely strictly on Express `trust proxy` resolution (`req.ip`) and never
  // read client-supplied X-Forwarded-For[0] directly.
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function createRateLimiter({ windowMs, max, keyPrefix, getKey }) {
  const buckets = new Map();
  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    const rawKey = typeof getKey === "function" ? getKey(req) : getClientIp(req);
    if (!rawKey) return next();
    const bucketKey = `${keyPrefix}:${rawKey}`;
    let entry = buckets.get(bucketKey);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(bucketKey, entry);
    }
    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        error: "Rate limit exceeded. Slow down and retry shortly.",
        retryAfterSeconds: retryAfterSec,
      });
    }
    return next();
  };
}

const healthRateLimit = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: 120,
  keyPrefix: "health",
});
const generalApiRateLimit = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: GENERAL_RATE_LIMIT_MAX,
  keyPrefix: "api",
});
const releaseRateLimit = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RELEASE_RATE_LIMIT_MAX,
  keyPrefix: "release",
});
const releaseOrderRateLimit = createRateLimiter({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RELEASE_ORDER_RATE_LIMIT_MAX,
  keyPrefix: "release-order",
  getKey: (req) => {
    const raw = req.body?.orderId;
    return typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : null;
  },
});

function formatNetworkHealth(cache) {
  const liveDuration =
    cache.isSyncing && cache.syncStartedMs
      ? Date.now() - cache.syncStartedMs
      : cache.syncDurationMs;
  const msSinceLastStdout = cache.lastStdoutMs ? Math.max(0, Date.now() - cache.lastStdoutMs) : null;
  const msSinceLastProgress = cache.lastProgressMs
    ? Math.max(0, Date.now() - cache.lastProgressMs)
    : null;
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
    lastProgressAt: cache.lastProgressAt,
    msSinceLastProgress,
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
    derivedAddressesCount: Array.isArray(cache.derivedAddresses) ? cache.derivedAddresses.length : 0,
    adapterEnabled: Boolean(resolveAdapterBin()),
    observerCheckpoint: {
      checkpointEpoch: cache.observerCheckpoint?.checkpointEpoch || null,
      lastEventSeq: Number(cache.observerCheckpoint?.lastEventSeq ?? 0),
      reorgCount: Number(cache.observerCheckpoint?.reorgCount ?? 0),
      knownNotesCount: cache.observerCheckpoint?.knownNotes
        ? Object.keys(cache.observerCheckpoint.knownNotes).length
        : 0,
      updatedAt: cache.observerCheckpoint?.updatedAt || null,
    },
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
app.get("/health", healthRateLimit, (_req, res) => {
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

app.use("/api", checkBearerAuth, generalApiRateLimit);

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
    adapterEnabled: activeHealth.adapterEnabled,
    derivedAddressesCount: activeHealth.derivedAddressesCount,
    observerCheckpoint: activeHealth.observerCheckpoint,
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
app.get("/vault-info", checkBearerAuth, generalApiRateLimit, handleVaultInfo);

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
app.post("/rescan", checkBearerAuth, generalApiRateLimit, handleRescan);

const ADDRESS_POOL_TARGET = Math.max(0, Number(process.env.ZCASH_ADDRESS_POOL_SIZE ?? 8));

function getAddressPoolPath(network) {
  return path.join(DATA_DIR, `address-pool-${network}.json`);
}

function loadAddressPool(network) {
  const filePath = getAddressPoolPath(network);
  try {
    if (!fs.existsSync(filePath)) {
      return { assigned: [], available: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      assigned: Array.isArray(parsed?.assigned)
        ? parsed.assigned.filter((a) => typeof a === "string" && a.trim())
        : [],
      available: Array.isArray(parsed?.available)
        ? parsed.available.filter(
          (e) =>
            e &&
            typeof e.encodedAddress === "string" &&
            e.encodedAddress.trim() &&
            Number(e.addressIndex ?? 0) > 0
        )
        : [],
    };
  } catch {
    return { assigned: [], available: [] };
  }
}

function saveAddressPool(network, pool) {
  if (!DATA_DIR_STATE.available) return;
  const filePath = getAddressPoolPath(network);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(pool, null, 2));
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup
    }
    console.warn(
      `[trustpay-shielded-relayer] ${network} address pool write warning:`,
      err instanceof Error ? err.message : String(err)
    );
  }
}

function recordAssignedOrderAddress(network, addr) {
  if (typeof addr !== "string" || !addr.trim()) return;
  const clean = addr.trim();
  const pool = loadAddressPool(network);
  if (!pool.assigned.includes(clean)) {
    pool.assigned.push(clean);
  }
  pool.available = pool.available.filter((e) => e.encodedAddress !== clean);
  saveAddressPool(network, pool);
}

function popPooledOrderAddress(network) {
  const cache = walletCache[network];
  const pool = loadAddressPool(network);
  if (pool.available.length === 0) return null;

  const usedNotes = new Set(
    (cache.incomingNotes || [])
      .map((n) => (typeof n?.recipientAddress === "string" ? n.recipientAddress.trim() : ""))
      .filter(Boolean)
  );
  const assignedSet = new Set(pool.assigned);
  if (cache.addresses?.unifiedAddress) {
    assignedSet.add(cache.addresses.unifiedAddress.trim());
  }

  let chosen = null;
  const remaining = [];
  for (const item of pool.available) {
    const check = validateAddressForNetwork(item.encodedAddress, network);
    if (
      !chosen &&
      check.valid &&
      check.shielded &&
      Number(item.addressIndex ?? 0) > 0 &&
      !assignedSet.has(item.encodedAddress) &&
      !usedNotes.has(item.encodedAddress)
    ) {
      chosen = item;
      continue;
    }
    if (!assignedSet.has(item.encodedAddress) && !usedNotes.has(item.encodedAddress)) {
      remaining.push(item);
    }
  }

  if (!chosen) {
    saveAddressPool(network, { assigned: pool.assigned, available: remaining });
    return null;
  }

  pool.assigned.push(chosen.encodedAddress);
  pool.available = remaining;
  saveAddressPool(network, pool);

  if (!cache.derivedAddresses.some((d) => d.encodedAddress === chosen.encodedAddress)) {
    cache.derivedAddresses.push({
      encodedAddress: chosen.encodedAddress,
      addressIndex: chosen.addressIndex ?? null,
    });
  }
  return {
    address: chosen.encodedAddress,
    encodedAddress: chosen.encodedAddress,
    addressIndex: typeof chosen.addressIndex === "number" ? chosen.addressIndex : null,
    kind: chosen.kind || "orchard_unified",
    scope: chosen.scope || "external",
    pooled: true,
  };
}

async function replenishOrderAddressPool(network, cfg, targetCount = ADDRESS_POOL_TARGET) {
  if (targetCount <= 0) return;
  const pool = loadAddressPool(network);
  if (pool.available.length >= targetCount) return;

  const ready = await ensureAdapterDaemon(network, cfg).catch(() => false);
  if (!ready) return;

  const cache = walletCache[network];
  const knownAddresses = new Set([
    ...pool.assigned,
    ...pool.available.map((e) => e.encodedAddress),
    ...(cache.incomingNotes || []).map((n) => n?.recipientAddress).filter(Boolean),
  ]);
  if (cache.addresses?.unifiedAddress) {
    knownAddresses.add(cache.addresses.unifiedAddress);
  }

  let added = 0;
  while (pool.available.length < targetCount && added < targetCount) {
    const derived = await runAdapterDaemonCommand(
      network,
      cfg,
      { cmd: "derive_address" },
      Math.min(10_000, COMMAND_TIMEOUT_MS)
    ).catch(() => null);
    if (!derived) break;

    const rawAddress =
      typeof derived.encodedAddress === "string" && derived.encodedAddress.trim()
        ? derived.encodedAddress.trim()
        : typeof derived.address === "string" && derived.address.trim()
          ? derived.address.trim()
          : null;
    const addrCheck = validateAddressForNetwork(rawAddress, network);
    const addrIdx = typeof derived.addressIndex === "number" ? derived.addressIndex : null;
    if (!addrCheck.valid || !addrCheck.shielded || addrIdx === 0 || knownAddresses.has(rawAddress)) {
      if (rawAddress) knownAddresses.add(rawAddress);
      added += 1;
      continue;
    }

    knownAddresses.add(rawAddress);
    const entry = {
      encodedAddress: rawAddress,
      addressIndex: addrIdx,
      kind: derived.kind || "orchard_unified",
      scope: derived.scope || "external",
    };
    pool.available.push(entry);
    if (!cache.derivedAddresses.some((d) => d.encodedAddress === rawAddress)) {
      cache.derivedAddresses.push({
        encodedAddress: rawAddress,
        addressIndex: addrIdx,
      });
    }
    added += 1;
  }

  if (added > 0) {
    await runAdapterDaemonCommand(network, cfg, { cmd: "flush" }, 10_000).catch(() => { });
    saveAddressPool(network, pool);
  }
}

async function deriveOrderAddress(network) {
  const cache = walletCache[network];
  if (!cache?.configured) {
    throw new Error(`ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`);
  }

  // While background sync holds the network lock, hand out a pre-derived unused Orchard address in <5ms
  if (cache.isSyncing) {
    const pooled = popPooledOrderAddress(network);
    if (pooled) return pooled;
  }

  try {
    return await enqueueNetworkTaskWithTimeout(network, 8000, async () => {
      const { cfg } = await ensureWalletInitialized(network);
      const adapterBin = resolveAdapterBin();
      if (adapterBin) {
        const daemonDerived = await runAdapterDaemonCommand(
          network,
          cfg,
          { cmd: "derive_address" },
          COMMAND_TIMEOUT_MS
        ).catch(() => null);
        const derived =
          daemonDerived ||
          (await runStructuredAdapter(
            ["--chain", network, "--data-dir", cfg.dataDir, "derive-address"],
            { timeoutMs: COMMAND_TIMEOUT_MS, network }
          ));
        const rawAddress =
          typeof derived?.encodedAddress === "string" && derived.encodedAddress.trim()
            ? derived.encodedAddress.trim()
            : typeof derived?.address === "string" && derived.address.trim()
              ? derived.address.trim()
              : null;
        const addrCheck = validateAddressForNetwork(rawAddress, network);
        if (!addrCheck.valid || !addrCheck.shielded) {
          throw new Error(`Adapter derived invalid ${network} shielded address.`);
        }
        const entry = {
          address: rawAddress,
          encodedAddress: rawAddress,
          addressIndex:
            typeof derived.addressIndex === "number" ? derived.addressIndex : null,
          kind: derived.kind || "orchard_unified",
          scope: derived.scope || "external",
        };
        recordAssignedOrderAddress(network, entry.address);
        if (!cache.derivedAddresses.some((d) => d.encodedAddress === entry.address)) {
          cache.derivedAddresses.push({
            encodedAddress: entry.address,
            addressIndex: entry.addressIndex,
          });
        }
        await replenishOrderAddressPool(network, cfg).catch(() => { });
        return entry;
      }

      // Legacy CLI fallback: `new_address o`
      const out = await execWalletCommand(network, ["new_address", "o"], { nosync: true });
      const parsed = extractJsonPayload(out.stdout);
      const cleanText = stripAnsiAndControl(out.stdout || "");
      const uPattern = network === "mainnet" ? /u1[0-9a-z]{50,}/ : /utest1[0-9a-z]{50,}/;
      const candidate =
        parsed?.encoded_address ||
        parsed?.address ||
        (Array.isArray(parsed) && parsed[0]?.encoded_address) ||
        (cleanText.match(uPattern)?.[0] ?? null);
      const addrCheck = validateAddressForNetwork(candidate, network);
      if (!addrCheck.valid || !addrCheck.shielded) {
        throw new Error(
          `zingo-cli new_address o did not return a valid ${network} unified address.`
        );
      }
      const idx =
        typeof parsed?.address_index === "number"
          ? parsed.address_index
          : Array.isArray(parsed) && typeof parsed[0]?.address_index === "number"
            ? parsed[0].address_index
            : null;
      const cleanCandidate = String(candidate).trim();
      recordAssignedOrderAddress(network, cleanCandidate);
      if (!cache.derivedAddresses.some((d) => d.encodedAddress === cleanCandidate)) {
        cache.derivedAddresses.push({
          encodedAddress: cleanCandidate,
          addressIndex: idx,
        });
      }
      return {
        address: cleanCandidate,
        encodedAddress: cleanCandidate,
        addressIndex: idx,
        kind: "orchard_unified",
        scope: "external",
      };
    });
  } catch (err) {
    if (err instanceof RelayerBusyError || err?.name === "RelayerBusyError") {
      const pooled = popPooledOrderAddress(network);
      if (pooled) return pooled;
    }
    throw err;
  }
}

async function handleDeriveAddress(req, res) {
  const { network: rawNetwork, orderId } = req.body || {};
  const network = rawNetwork === "mainnet" ? "mainnet" : "testnet";
  const cache = walletCache[network];
  if (!cache.configured) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: `ZCASH_${network.toUpperCase()}_VAULT_SEED is not configured on the relayer.`,
    });
  }
  try {
    const derived = await deriveOrderAddress(network);
    return res.json({
      ok: true,
      success: true,
      network,
      orderId: typeof orderId === "string" ? orderId : null,
      ...derived,
    });
  } catch (err) {
    if (err instanceof RelayerBusyError || err?.name === "RelayerBusyError") {
      res.setHeader("Retry-After", String(err.retryAfterSeconds || 5));
      return res.status(503).json({
        ok: false,
        success: false,
        busy: true,
        retryAfterSeconds: err.retryAfterSeconds || 5,
        error: sanitizeErrorMessage(err),
      });
    }
    return res.status(502).json({
      ok: false,
      success: false,
      error: sanitizeErrorMessage(err),
    });
  }
}

app.post("/api/derive-address", handleDeriveAddress);
app.post("/derive-address", checkBearerAuth, generalApiRateLimit, handleDeriveAddress);

function handlePaymentEvents(req, res) {
  const network = req.query.network === "mainnet" ? "mainnet" : "testnet";
  const cache = walletCache[network];
  if (!cache.observerCheckpoint.updatedAt && cache.dataDir) {
    loadObserverCheckpoint(network);
  }
  const sinceSeqRaw = Number(req.query.sinceSeq ?? req.query.since ?? 0);
  const sinceSeq = Number.isFinite(sinceSeqRaw) && sinceSeqRaw >= 0 ? Math.floor(sinceSeqRaw) : 0;
  const limitRaw = Number(req.query.limit ?? 100);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;

  const cp = cache.observerCheckpoint || {
    checkpointEpoch: null,
    lastEventSeq: 0,
    reorgCount: 0,
    events: [],
    knownNotes: {},
  };
  const allEvents = Array.isArray(cp.events) ? cp.events : [];
  const filtered = allEvents.filter((ev) => Number(ev.eventSeq ?? 0) > sinceSeq).slice(0, limit);

  return res.json({
    ok: true,
    success: true,
    network,
    synced: cache.synced,
    isSyncing: cache.isSyncing,
    lastSyncedAt: cache.lastSyncedAt,
    chainTipHeight: cache.chainTipHeight,
    walletScannedHeight: cache.walletScannedHeight ?? cache.blockHeight,
    checkpointEpoch: cp.checkpointEpoch || null,
    lastEventSeq: Number(cp.lastEventSeq ?? 0),
    reorgCount: Number(cp.reorgCount ?? 0),
    knownNotesCount: cp.knownNotes ? Object.keys(cp.knownNotes).length : 0,
    events: filtered,
  });
}

app.get("/api/payments/events", handlePaymentEvents);
app.get("/payments/events", checkBearerAuth, generalApiRateLimit, handlePaymentEvents);

// Instant single-TXID read-only verification via gRPC GetTransaction + local note decryption
// Runs independently of the background sync queue so pasted TXIDs verify immediately (<300ms)
async function verifyTxidDirect(network, cleanTxid) {
  const adapterBin = resolveAdapterBin();
  if (!adapterBin || !/^[a-f0-9]{64}$/i.test(cleanTxid || "")) return null;
  const cfg = getNetworkConfig(network);
  if (!hasPersistedWallet(cfg.dataDir)) return null;

  const candidates = serverCandidates[network];
  for (let attempt = 0; attempt < candidates.length; attempt++) {
    const serverUrl = getNetworkConfig(network).server;
    try {
      const daemonRes = !walletCache[network]?.isSyncing
        ? await runAdapterDaemonCommand(
          network,
          cfg,
          { cmd: "verify_txid", txid: cleanTxid, server: serverUrl },
          Math.min(20_000, COMMAND_TIMEOUT_MS)
        )
        : null;
      const res =
        daemonRes !== null
          ? daemonRes
          : await runStructuredAdapter(
            [
              "--chain",
              network,
              "--server",
              serverUrl,
              "--data-dir",
              cfg.dataDir,
              "verify-txid",
              "--txid",
              cleanTxid,
            ],
            { timeoutMs: Math.min(20_000, COMMAND_TIMEOUT_MS), network }
          );
      if (!res || res.ok !== true) return null;
      if (!res.found) return { found: false, txid: cleanTxid, chainTipHeight: toFiniteNumberOrNull(res.chainTipHeight) };

      const cache = walletCache[network];
      const blockHeight = toFiniteNumberOrNull(res.blockHeight) || null;
      const tipHeight = toFiniteNumberOrNull(res.chainTipHeight);
      if (tipHeight !== null && (cache.chainTipHeight === null || tipHeight > cache.chainTipHeight)) {
        cache.chainTipHeight = tipHeight;
      }
      const statusStr = String(res.status || (blockHeight ? "confirmed" : "mempool")).toLowerCase();
      const confirmations = Math.max(0, Number(res.confirmations ?? (blockHeight ? 1 : 0)));
      const notes = [
        ...(Array.isArray(res.incomingNotes) ? res.incomingNotes : []),
        ...(Array.isArray(res.incomingCoins) ? res.incomingCoins : []),
      ].filter((n) => String(n.scope || "external").toLowerCase() !== "internal");

      const normalizedIncomingNotes = notes.map((n) => ({
        outputIndex: Number(n.output_index ?? 0),
        pool: n.pool || "orchard",
        valueZatoshis: Math.max(0, Math.round(Number(n.value ?? 0))),
        recipientAddress: n.recipient_address ?? null,
        addressIndex: typeof n.address_index === "number" ? n.address_index : null,
        scope: n.scope ?? "external",
        memo: typeof n.memo === "string" ? n.memo : null,
      }));
      const totalIn = normalizedIncomingNotes.reduce((s, n) => s + n.valueZatoshis, 0);
      const firstIn = normalizedIncomingNotes[0] || null;
      const memos = normalizedIncomingNotes.map((n) => n.memo).filter((m) => typeof m === "string" && m.trim());

      const txEntry = {
        txid: cleanTxid,
        kind: "received",
        status: statusStr,
        outgoing: false,
        value: totalIn,
        confirmations,
        blockHeight,
        datetime: Math.floor(Date.now() / 1000),
        recipientAddress: firstIn?.recipientAddress ?? null,
        addressIndex: firstIn?.addressIndex ?? null,
        outputIndex: firstIn?.outputIndex ?? null,
        scope: firstIn?.scope ?? null,
        incomingNotes: normalizedIncomingNotes,
        memos: [...new Set(memos)],
      };

      const existingIdx = cache.transactions.findIndex((t) => String(t.txid || "").toLowerCase() === cleanTxid);
      if (existingIdx >= 0) {
        cache.transactions[existingIdx] = txEntry;
      } else {
        cache.transactions.unshift(txEntry);
      }
      for (const n of normalizedIncomingNotes) {
        const obsNote = {
          txid: cleanTxid,
          ...n,
          blockHeight,
          confirmations,
          status: statusStr,
          datetime: txEntry.datetime,
        };
        const noteIdx = cache.incomingNotes.findIndex(
          (prev) => prev.txid === cleanTxid && Number(prev.outputIndex ?? 0) === n.outputIndex
        );
        if (noteIdx >= 0) cache.incomingNotes[noteIdx] = obsNote;
        else cache.incomingNotes.push(obsNote);
      }

      if (normalizedIncomingNotes.length > 0) {
        reconcileObserverEvents(
          network,
          normalizedIncomingNotes.map((n) => ({
            txid: cleanTxid,
            ...n,
            blockHeight,
            confirmations,
            status: statusStr,
            datetime: txEntry.datetime,
          })),
          { scannedHeight: cache.walletScannedHeight ?? blockHeight, completeSnapshot: false }
        );
      }

      return { found: true, txid: cleanTxid, incomingCount: normalizedIncomingNotes.length };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "");
      // Unsupported by older binary or mock adapter -> gracefully return null
      if (/unrecognized|unknown adapter cmd|unexpected argument/i.test(msg)) {
        return null;
      }
      if (isGrpcTransportError(err) && attempt < candidates.length - 1) {
        rotateLightwalletdServer(network);
        continue;
      }
      return null;
    }
  }
  return null;
}

// Non-blocking deposit verification reading from cached background-synced wallet state (< 50ms),
// with instant direct lightwalletd GetTransaction fallback whenever a manual txid is supplied!
async function handleVerifyDeposit(req, res) {
  const {
    network: rawNetwork,
    expectedAmountZatoshis,
    txid: rawTxid,
    memo: expectedMemo,
    expectedAddress,
    expectedAddressIndex,
    toleranceZatoshis = 0,
    minConfirmations: rawMinConfirmations,
  } = req.body || {};

  const envMinConfirmations =
    process.env.ZCASH_ALLOW_UNCONFIRMED_UTXOS === "true"
      ? 0
      : Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS ?? DEFAULT_OBSERVER_CONFIRMATIONS);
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
    expectedAddress,
    expectedAddressIndex,
    tolerance,
    minConfirmations,
  });

  // If caller provided a specific 64-hex txid and cache doesn't confirm it yet (e.g. syncing / 0-conf),
  // perform instant single-tx lookup & decryption directly from lightwalletd without blocking on sync!
  if (cleanTxid && (!match || !match.verified)) {
    const directCheck = await verifyTxidDirect(network, cleanTxid).catch(() => null);
    if (directCheck?.found) {
      match = findMatchingDepositInCache(network, {
        expectedZats,
        cleanTxid,
        expectedMemo,
        expectedAddress,
        expectedAddressIndex,
        tolerance,
        minConfirmations,
      });
      if (!match && directCheck.incomingCount === 0) {
        return res.json({
          ok: true,
          success: true,
          verified: false,
          found: true,
          wrongRecipient: true,
          txid: cleanTxid,
          receivedZatoshis: 0,
          confirmations: 0,
          error: `Transaction ${cleanTxid.slice(0, 12)}… does not decrypt to any address in the ${network} Escrow Vault.`,
        });
      }
    }
  }

  if (match) {
    if (Date.now() - cache.lastSyncedMs > SYNC_INTERVAL_MS) {
      triggerBackgroundSync(network);
    }
    return res.json({
      ok: true,
      success: true,
      ...match,
      syncing: cache.isSyncing,
      synced: cache.synced,
      lastSyncedAt: cache.lastSyncedAt,
      chainTipHeight: cache.chainTipHeight,
      walletScannedHeight: cache.walletScannedHeight ?? cache.blockHeight,
      blockHeight: match.blockHeight ?? cache.walletScannedHeight ?? cache.blockHeight,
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
app.post("/verify-deposit", checkBearerAuth, generalApiRateLimit, handleVerifyDeposit);

function isReleaseDbVerificationEnabled() {
  return String(process.env.ZCASH_RELAYER_VERIFY_DB || "").trim().toLowerCase() === "true";
}

function inferOrderNetworkFromDbRow(row) {
  if (row?.network === "mainnet" || row?.network === "testnet") {
    return row.network;
  }
  const addr = String(row?.escrow_vault_address || row?.vendor_address || "").trim();
  if (/^(?:utest1|ztestsapling1|tm|t2)/i.test(addr)) return "testnet";
  if (/^(?:u1|zs1|t1|t3)/i.test(addr)) return "mainnet";
  return "testnet";
}

async function verifyReleaseAgainstDatabase({ network, orderId, toAddress, payoutZats }) {
  if (!isReleaseDbVerificationEnabled()) {
    return {
      verified: false,
      statusCode: 503,
      error:
        "Release refused: ZCASH_RELAYER_VERIFY_DB must be set to 'true' alongside SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
    };
  }

  const supabaseUrl = (process.env.SUPABASE_URL || "").trim().replace(/\/$/, "");
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return {
      verified: false,
      statusCode: 503,
      error:
        "Release refused: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for release database verification.",
    };
  }

  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    Accept: "application/json",
  };

  let orderRes;
  try {
    orderRes = await fetch(
      `${supabaseUrl}/rest/v1/escrow_orders?id=eq.${encodeURIComponent(orderId)}&select=id,status,payment_status,network,vendor_address,amount,delivery_fee,expected_amount_zatoshis,release_txid,escrow_vault_address&limit=1`,
      { headers, signal: AbortSignal.timeout(10_000) }
    );
  } catch (err) {
    return {
      verified: false,
      statusCode: 503,
      error: `Failed to reach Supabase for release verification: ${sanitizeErrorMessage(err)}`,
    };
  }

  if (!orderRes.ok) {
    return {
      verified: false,
      statusCode: 503,
      error: `Supabase order verification returned HTTP ${orderRes.status}.`,
    };
  }

  const orderRows = await orderRes.json().catch(() => null);
  const orderRow = Array.isArray(orderRows) ? orderRows[0] : null;
  if (!orderRow) {
    return {
      verified: false,
      statusCode: 404,
      error: `Escrow order ${orderId} was not found in database.`,
    };
  }

  if (orderRow.release_txid || orderRow.status === "FUNDS_RELEASED") {
    return {
      verified: false,
      statusCode: 409,
      error: `Escrow order ${orderId} has already been released.`,
    };
  }

  if (orderRow.status !== "DISPATCHED") {
    return {
      verified: false,
      statusCode: 409,
      error: `Escrow order ${orderId} cannot be released in status '${String(orderRow.status)}'.`,
    };
  }

  const dbNetwork = inferOrderNetworkFromDbRow(orderRow);
  if (dbNetwork !== network) {
    return {
      verified: false,
      statusCode: 409,
      error: `Order ${orderId} belongs to Zcash ${dbNetwork}, not ${network}.`,
    };
  }

  if (String(orderRow.vendor_address || "").trim() !== toAddress.trim()) {
    return {
      verified: false,
      statusCode: 403,
      error: "Release destination does not match the order vendor_address in database.",
    };
  }

  const dbExpectedZats =
    typeof orderRow.expected_amount_zatoshis === "number" &&
    Number.isSafeInteger(orderRow.expected_amount_zatoshis) &&
    orderRow.expected_amount_zatoshis > 0
      ? orderRow.expected_amount_zatoshis
      : Math.round(Number(orderRow.amount || 0) * 1e8) +
        (Number(orderRow.delivery_fee || 0) > 0
          ? Math.round(Number(orderRow.delivery_fee) * 1e8)
          : 0);

  if (!Number.isSafeInteger(dbExpectedZats) || dbExpectedZats <= 0 || payoutZats !== dbExpectedZats) {
    return {
      verified: false,
      statusCode: 403,
      error: `Release amount (${payoutZats} zatoshis) does not match database order total (${dbExpectedZats} zatoshis).`,
    };
  }

  // Also cross-check payout_releases ledger if migrated
  try {
    const prRes = await fetch(
      `${supabaseUrl}/rest/v1/payout_releases?order_id=eq.${encodeURIComponent(orderId)}&select=status,txid,amount_zatoshis,destination_address&limit=1`,
      { headers, signal: AbortSignal.timeout(8_000) }
    );
    if (prRes.ok) {
      const prRows = await prRes.json().catch(() => null);
      const prRow = Array.isArray(prRows) ? prRows[0] : null;
      if (prRow) {
        if (
          prRow.txid ||
          prRow.status === "BROADCAST" ||
          prRow.status === "MINED" ||
          prRow.status === "CONFIRMED"
        ) {
          return {
            verified: false,
            statusCode: 409,
            error: `Payout release for order ${orderId} is already broadcast or confirmed.`,
          };
        }
        if (
          Number(prRow.amount_zatoshis) !== payoutZats ||
          String(prRow.destination_address || "").trim() !== toAddress.trim()
        ) {
          return {
            verified: false,
            statusCode: 403,
            error: "Release payload mismatches locked payout_releases row.",
          };
        }
      }
    }
  } catch {
    // Non-fatal if payout_releases table isn't migrated yet
  }

  return { verified: true, skipped: false };
}

async function handleRelease(req, res) {
  const { network: rawNetwork, orderId, idempotencyKey, toAddress, amountZatoshis, memo } = req.body || {};
  const network = rawNetwork === "mainnet" ? "mainnet" : rawNetwork === "testnet" ? "testnet" : null;

  if (!network) {
    return res.status(400).json({ success: false, error: "network must be 'testnet' or 'mainnet'." });
  }

  const cleanOrderId = typeof orderId === "string" && orderId.trim() ? orderId.trim() : null;
  if (!cleanOrderId) {
    return res.status(400).json({ success: false, error: "orderId is required." });
  }

  const addrCheck = validateAddressForNetwork(toAddress, network);
  if (!addrCheck.valid) {
    return res.status(400).json({
      success: false,
      error: `Invalid Zcash ${network} recipient address: ${String(toAddress || "")}`,
    });
  }

  const rawAmountStr =
    typeof amountZatoshis === "string"
      ? amountZatoshis.trim()
      : Number.isSafeInteger(amountZatoshis)
        ? String(amountZatoshis)
        : "";
  if (!/^\d+$/.test(rawAmountStr)) {
    return res.status(400).json({
      success: false,
      error: "amountZatoshis must be an exact positive integer (zatoshis).",
    });
  }
  const payoutZats = Number(rawAmountStr);
  if (!Number.isSafeInteger(payoutZats) || payoutZats <= 0) {
    return res.status(400).json({
      success: false,
      error: "amountZatoshis must be a positive safe integer.",
    });
  }

  const recipient = toAddress.trim();
  const cleanIdempotencyKey =
    typeof idempotencyKey === "string" && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : `order:${cleanOrderId}`;
  const memoArg =
    addrCheck.shielded && typeof memo === "string" && memo.trim()
      ? memo.trim().slice(0, 500)
      : addrCheck.shielded && cleanOrderId
        ? `TrustPay Escrow Payout (${cleanOrderId})`
        : null;

  const dbCheck = await verifyReleaseAgainstDatabase({
    network,
    orderId: cleanOrderId,
    toAddress: recipient,
    payoutZats,
  });
  if (!dbCheck.verified) {
    return res.status(dbCheck.statusCode || 403).json({
      success: false,
      error: dbCheck.error || "Database verification failed for release.",
    });
  }

  // Fast pre-queue check: if durable payout ledger already confirmed a broadcast txid, return idempotently
  const preExisting = getPayoutLedgerEntry(network, {
    idempotencyKey: cleanIdempotencyKey,
    orderId: cleanOrderId,
  });
  if (preExisting?.status === "BROADCAST" && /^[a-f0-9]{64}$/i.test(String(preExisting.txid || ""))) {
    const prevTxid = String(preExisting.txid).toLowerCase();
    return res.json({
      success: true,
      reconciled: true,
      txid: prevTxid,
      network,
      explorerUrl: `${EXPLORER_BASES[network]}/${prevTxid}`,
      amountZatoshis: payoutZats,
      shielded: addrCheck.shielded,
      status: "confirmed",
    });
  }

  if (
    preExisting?.status === "PREPARED" &&
    preExisting.updatedAt &&
    Date.now() - Date.parse(preExisting.updatedAt) < 25_000 &&
    activeQueueDepth[network] > 0
  ) {
    return res.status(202).json({
      success: true,
      pending: true,
      status: "RELEASE_PENDING",
      idempotencyKey: cleanIdempotencyKey,
      message: "Payout broadcast is already queued or in progress.",
    });
  }

  try {
    const result = await enqueueNetworkTask(network, async () => {
      const ledgerEntry = getPayoutLedgerEntry(network, {
        idempotencyKey: cleanIdempotencyKey,
        orderId: cleanOrderId,
      });
      if (ledgerEntry?.status === "BROADCAST" && /^[a-f0-9]{64}$/i.test(String(ledgerEntry.txid || ""))) {
        const prevTxid = String(ledgerEntry.txid).toLowerCase();
        return {
          success: true,
          reconciled: true,
          txid: prevTxid,
          network,
          explorerUrl: `${EXPLORER_BASES[network]}/${prevTxid}`,
          amountZatoshis: payoutZats,
          shielded: addrCheck.shielded,
          status: "confirmed",
        };
      }

      if (!walletCache[network].synced || Date.now() - walletCache[network].lastSyncedMs > 20_000) {
        await syncWalletWithFallback(network);
      }
      await readWalletStateIntoCache(network);

      // Reconcile existing outgoing payout (shielded memo OR transparent/shielded recipient + amount within attempt window) BEFORE broadcasting again
      const attemptStartedSec = ledgerEntry?.attemptStartedSec ?? null;
      const existingOut = reconcileOutgoingPayoutInCache(network, {
        recipient,
        payoutZats,
        memoArg,
        attemptStartedSec,
      });
      if (existingOut && /^[a-f0-9]{64}$/i.test(String(existingOut.txid || ""))) {
        const recTxid = String(existingOut.txid).toLowerCase();
        upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
          orderId: cleanOrderId,
          toAddress: recipient,
          amountZatoshis: payoutZats,
          memo: memoArg,
          status: "BROADCAST",
          txid: recTxid,
          attemptStartedSec: attemptStartedSec || Math.floor(Date.now() / 1000),
        });
        return {
          success: true,
          reconciled: true,
          txid: recTxid,
          network,
          explorerUrl: `${EXPLORER_BASES[network]}/${recTxid}`,
          amountZatoshis: payoutZats,
          shielded: addrCheck.shielded,
          confirmations: Number(existingOut.confirmations ?? 0),
          status: existingOut.status || "confirmed",
        };
      }

      const cfg = getNetworkConfig(network);
      const balances = walletCache[network].balances;
      const spendableTotal =
        balances.spendableShieldedZatoshis + balances.spendableTransparentZatoshis;

      if (balances.spendableShieldedZatoshis < payoutZats + ZIP317_FEE_ZATOSHIS) {
        if (spendableTotal >= payoutZats + ZIP317_FEE_ZATOSHIS) {
          const daemonShield = await runAdapterDaemonCommand(
            network,
            cfg,
            { cmd: "quickshield", server: cfg.server },
            COMMAND_TIMEOUT_MS
          ).catch(() => null);
          if (!daemonShield) {
            await execWalletCommand(network, ["shield", "all"], { waitsync: true });
          }
          await syncWalletWithFallback(network);
          await readWalletStateIntoCache(network);
        } else {
          throw new Error(
            `Insufficient spendable shielded balance on ${network}: need ${payoutZats + ZIP317_FEE_ZATOSHIS} zatoshis, have ${balances.spendableShieldedZatoshis} shielded zatoshis.`
          );
        }
      }

      const currentAttemptSec = Math.floor(Date.now() / 1000);
      upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
        orderId: cleanOrderId,
        toAddress: recipient,
        amountZatoshis: payoutZats,
        memo: memoArg,
        status: "PREPARED",
        txid: null,
        attemptStartedSec: currentAttemptSec,
      });

      let txid = null;
      const daemonSend = await runAdapterDaemonCommand(
        network,
        cfg,
        { cmd: "quicksend", to: recipient, amount: payoutZats, memo: memoArg || undefined, server: cfg.server },
        COMMAND_TIMEOUT_MS
      ).catch((daemonErr) => {
        if (adapterDaemonState[network]?.supported === true) {
          upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
            orderId: cleanOrderId,
            toAddress: recipient,
            amountZatoshis: payoutZats,
            status: "FAILED",
            error: sanitizeErrorMessage(daemonErr),
            attemptStartedSec: currentAttemptSec,
          });
          throw daemonErr;
        }
        return null;
      });

      if (daemonSend?.txid && /^[a-f0-9]{64}$/i.test(String(daemonSend.txid))) {
        txid = String(daemonSend.txid).toLowerCase();
      } else {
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
          } catch (sendErr) {
            upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
              orderId: cleanOrderId,
              toAddress: recipient,
              amountZatoshis: payoutZats,
              status: "FAILED",
              error: sanitizeErrorMessage(sendErr || quickErr),
              attemptStartedSec: currentAttemptSec,
            });
            throw quickErr;
          }
        }

        const parsedSend = extractJsonPayload(sendOut.stdout);
        txid = extractTxidFromOutput(sendOut.stdout, parsedSend);
        if (!txid) {
          upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
            orderId: cleanOrderId,
            toAddress: recipient,
            amountZatoshis: payoutZats,
            status: "FAILED",
            error: "zingo-cli did not return a valid 64-hex txid",
            attemptStartedSec: currentAttemptSec,
          });
          throw new Error(
            `zingo-cli did not return a valid 64-hex txid. Output: ${sendOut.stdout.slice(0, 300)}`
          );
        }
      }

      upsertPayoutLedgerEntry(network, cleanIdempotencyKey, {
        orderId: cleanOrderId,
        toAddress: recipient,
        amountZatoshis: payoutZats,
        memo: memoArg,
        status: "BROADCAST",
        txid,
        attemptStartedSec: currentAttemptSec,
      });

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

function handleReleaseStatus(req, res) {
  const network = req.query.network === "mainnet" ? "mainnet" : "testnet";
  const orderId = typeof req.query.orderId === "string" && req.query.orderId.trim() ? req.query.orderId.trim() : null;
  const idempotencyKey =
    typeof req.query.idempotencyKey === "string" && req.query.idempotencyKey.trim()
      ? req.query.idempotencyKey.trim()
      : null;

  if (!orderId && !idempotencyKey) {
    return res.status(400).json({ success: false, error: "orderId or idempotencyKey is required." });
  }

  const entry = getPayoutLedgerEntry(network, { idempotencyKey, orderId });
  if (entry?.status === "BROADCAST" && /^[a-f0-9]{64}$/i.test(String(entry.txid || ""))) {
    const prevTxid = String(entry.txid).toLowerCase();
    return res.json({
      success: true,
      reconciled: true,
      status: "BROADCAST",
      txid: prevTxid,
      explorerUrl: `${EXPLORER_BASES[network]}/${prevTxid}`,
      network,
    });
  }

  if (entry?.toAddress && entry?.amountZatoshis) {
    const matched = reconcileOutgoingPayoutInCache(network, {
      recipient: entry.toAddress,
      payoutZats: Number(entry.amountZatoshis),
      memoArg: entry.memo || null,
      attemptStartedSec: entry.attemptStartedSec || null,
    });
    if (matched && /^[a-f0-9]{64}$/i.test(String(matched.txid || ""))) {
      const recTxid = String(matched.txid).toLowerCase();
      upsertPayoutLedgerEntry(network, entry.payoutKey, {
        status: "BROADCAST",
        txid: recTxid,
      });
      return res.json({
        success: true,
        reconciled: true,
        status: "BROADCAST",
        txid: recTxid,
        explorerUrl: `${EXPLORER_BASES[network]}/${recTxid}`,
        network,
      });
    }
  }

  return res.json({
    success: true,
    reconciled: false,
    status: entry?.status || "NOT_FOUND",
    error: entry?.error || null,
    network,
  });
}

app.post("/api/release", releaseRateLimit, releaseOrderRateLimit, handleRelease);
app.post(
  "/release",
  checkBearerAuth,
  generalApiRateLimit,
  releaseRateLimit,
  releaseOrderRateLimit,
  handleRelease
);
app.get("/api/release/status", handleReleaseStatus);
app.get("/release/status", checkBearerAuth, generalApiRateLimit, handleReleaseStatus);

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`[trustpay-shielded-relayer] listening on port ${PORT}`);
    const hasSupabaseUrl = Boolean((process.env.SUPABASE_URL || "").trim());
    const hasServiceKey = Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim());
    console.log(
      `[trustpay-shielded-relayer] release DB verification: ${isReleaseDbVerificationEnabled() && hasSupabaseUrl && hasServiceKey ? "ENABLED" : "REFUSING RELEASES (set ZCASH_RELAYER_VERIFY_DB=true, SUPABASE_URL, and SUPABASE_SERVICE_ROLE_KEY)"}`
    );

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

  const gracefulShutdown = async (signalName) => {
    console.log(`[trustpay-shielded-relayer] received ${signalName}; flushing daemons...`);
    await Promise.all([
      stopAdapterDaemon("testnet", true),
      stopAdapterDaemon("mainnet", true),
    ]).catch(() => { });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));
}

export {
  app,
  walletCache,
  resolveDataDir,
  computeSyncTimeoutMs,
  terminateChildSafely,
  ensureWalletInitialized,
  execWalletCommand,
  assertBatchPersistence,
  runPepperSyncSession,
  syncWallet,
  syncAndRefreshCache,
  triggerBackgroundSync,
  readAddressesAndBalance,
  readWalletStateIntoCache,
  applyAdapterWalletStateToCache,
  reconcileObserverEvents,
  loadObserverCheckpoint,
  loadPayoutLedger,
  reconcileOutgoingPayoutInCache,
  findMatchingDepositInCache,
  resolveAdapterBin,
  deriveOrderAddress,
  verifyTxidDirect,
  runAdapterDaemonCommand,
  stopAdapterDaemon,
  notifyPaymentWebhook,
  formatNetworkHealth,
  parsePlainTextBalance,
  parsePlainTextValueTransfers,
  extractBalanceFromOutput,
  isNotesPayload,
  evaluateSyncStatus,
  buildSyncProgressSummary,
  areScanRangesSatisfied,
  isStopConfirmedFromOutput,
  isPepperSyncComplete,
  isPlainTextSyncIncomplete,
  stripLeadingCommandEcho,
  extractCompletedJsonValues,
  extractCompletedJsonSpans,
  redactSensitiveText,
  sanitizeErrorMessage,
  shellQuoteArg,
};
