import { execFile, spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";

const PORT = Number(process.env.PORT || 7860);
const ZINGO_BIN = process.env.ZINGO_BIN || "zingo-cli";
const DATA_DIR = process.env.ZINGO_DATA_DIR || "/data";
const RELAYER_TOKEN = (process.env.ZCASH_SHIELDED_RELAYER_TOKEN || "").trim();

const DEFAULT_SERVERS = {
  testnet: process.env.ZCASH_TESTNET_LIGHTWALLETD_URL || "https://testnet.lightwalletd.com:9067",
  mainnet: process.env.ZCASH_MAINNET_LIGHTWALLETD_URL || "https://mainnet.lightwalletd.com:9067",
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

const COMMAND_TIMEOUT_MS = Number(process.env.ZINGO_CMD_TIMEOUT_MS || 180_000);
const ZIP317_FEE_ZATOSHIS = Number(process.env.ZCASH_MINER_FEE_ZATOSHIS || 10_000);

// Per-network mutex queue so concurrent HTTP requests never collide on wallet files
const networkQueues = {
  testnet: Promise.resolve(),
  mainnet: Promise.resolve(),
};

const initializedNetworks = {
  testnet: false,
  mainnet: false,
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
  const server = (
    isTestnet
      ? process.env.ZCASH_TESTNET_LIGHTWALLETD_URL
      : process.env.ZCASH_MAINNET_LIGHTWALLETD_URL
  )?.trim() || DEFAULT_SERVERS[network];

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

function runZingoCli(args, { stdinCommands, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!stdinCommands) {
      execFile(
        ZINGO_BIN,
        args,
        { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
        (error, stdout, stderr) => {
          if (error) {
            return reject(
              new Error(
                `zingo-cli failed (${error.code ?? "err"}): ${(stderr || stdout || error.message).trim()}`
              )
            );
          }
          resolve({ stdout: stdout || "", stderr: stderr || "" });
        }
      );
      return;
    }

    const child = spawn(ZINGO_BIN, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill("SIGKILL");
        reject(new Error(`zingo-cli timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        reject(err);
      }
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        if (code !== 0) {
          reject(new Error(`zingo-cli exited ${code}: ${(stderr || stdout).trim()}`));
        } else {
          resolve({ stdout, stderr });
        }
      }
    });

    child.stdin.write(stdinCommands);
    child.stdin.end();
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

async function ensureWalletInitialized(network) {
  const cfg = getNetworkConfig(network);
  fs.mkdirSync(cfg.dataDir, { recursive: true });

  const baseArgs = ["--chain", cfg.chain, "--server", cfg.server, "--data-dir", cfg.dataDir];

  if (!hasPersistedWallet(cfg.dataDir)) {
    if (!cfg.seed) {
      throw new Error(
        `Wallet for ${network} is not initialized and ZCASH_${network.toUpperCase()}_VAULT_SEED is missing.`
      );
    }
    const initArgs = [...baseArgs, "--seed", cfg.seed];
    if (cfg.birthday) {
      initArgs.push("--birthday", cfg.birthday);
    }
    try {
      await runZingoCli([...initArgs, "balance"]);
    } catch {
      await runZingoCli(initArgs, { stdinCommands: "save\nquit\n" });
    }
  }

  initializedNetworks[network] = true;
  return { cfg, baseArgs };
}

async function execWalletCommand(network, commandArgs) {
  const { baseArgs } = await ensureWalletInitialized(network);
  try {
    return await runZingoCli([...baseArgs, ...commandArgs]);
  } catch (cliErr) {
    // Fallback to stdin interactive mode if CLI single-shot flags differ on a zingo-cli build
    const cmdLine = commandArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
    try {
      return await runZingoCli(baseArgs, { stdinCommands: `${cmdLine}\nsave\nquit\n` });
    } catch {
      throw cliErr;
    }
  }
}

async function syncWallet(network) {
  try {
    await execWalletCommand(network, ["sync", "run"]);
  } catch {
    await execWalletCommand(network, ["sync"]);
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

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "trustpay-zcash-shielded-relayer",
    networks: {
      testnet: {
        configured: Boolean(process.env.ZCASH_TESTNET_VAULT_SEED?.trim()),
        initialized: initializedNetworks.testnet,
      },
      mainnet: {
        configured: Boolean(process.env.ZCASH_MAINNET_VAULT_SEED?.trim()),
        initialized: initializedNetworks.mainnet,
      },
    },
  });
});

app.use("/api", checkBearerAuth);

app.get("/api/vault-info", async (req, res) => {
  const network = req.query.network === "mainnet" ? "mainnet" : "testnet";
  try {
    const result = await enqueueNetworkTask(network, async () => {
      await syncWallet(network);
      const addrOut = await execWalletCommand(network, ["addresses"]);
      const balOut = await execWalletCommand(network, ["balance"]);
      const addresses = parseAddresses(
        extractJsonPayload(addrOut.stdout),
        addrOut.stdout,
        network
      );
      const balances = parseBalances(extractJsonPayload(balOut.stdout));

      return {
        success: true,
        network,
        ...addresses,
        ...balances,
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

app.post("/api/verify-deposit", async (req, res) => {
  const {
    network: rawNetwork,
    expectedAmountZatoshis,
    txid: rawTxid,
    memo: expectedMemo,
    toleranceZatoshis = 1000,
    minConfirmations = Number(process.env.ZCASH_MIN_DEPOSIT_CONFIRMATIONS || 0),
  } = req.body || {};

  const network = rawNetwork === "mainnet" ? "mainnet" : "testnet";
  const expectedZats = Number(expectedAmountZatoshis || 0);
  const tolerance = Math.max(0, Number(toleranceZatoshis || 0));
  const cleanTxid = typeof rawTxid === "string" && rawTxid.trim() ? rawTxid.trim().toLowerCase() : null;

  try {
    const verification = await enqueueNetworkTask(network, async () => {
      await syncWallet(network);

      // Query summaries / list / notes from zingo-cli
      let entries = [];
      for (const cmd of [["summaries"], ["list"], ["notes"]]) {
        try {
          const out = await execWalletCommand(network, cmd);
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

      for (const entry of entries) {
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
            txid: entryTxid,
            receivedZatoshis: valueZats,
            confirmations,
            error: `Deposit seen (${confirmations}/${minConfirmations} confirmations).`,
          };
        }

        if (entryTxid) {
          return {
            verified: true,
            txid: entryTxid,
            receivedZatoshis: valueZats,
            confirmations,
            network,
          };
        }
      }

      return {
        verified: false,
        confirmations: 0,
        network,
        error: cleanTxid
          ? `Shielded transaction ${cleanTxid.slice(0, 12)}… was not received by the ${network} Escrow Vault.`
          : "No matching incoming shielded deposit detected yet.",
      };
    });

    res.json({ success: true, ...verification });
  } catch (err) {
    res.status(502).json({
      success: false,
      verified: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post("/api/release", async (req, res) => {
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
      await syncWallet(network);

      const balOut = await execWalletCommand(network, ["balance"]);
      const balances = parseBalances(extractJsonPayload(balOut.stdout));
      const spendableTotal =
        balances.spendableShieldedZatoshis + balances.spendableTransparentZatoshis;

      if (balances.spendableShieldedZatoshis < payoutZats + ZIP317_FEE_ZATOSHIS) {
        if (spendableTotal >= payoutZats + ZIP317_FEE_ZATOSHIS) {
          // Shield any transparent balance before sending
          await execWalletCommand(network, ["shield", "all"]);
          await syncWallet(network);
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
        // Fallback for zingo-cli builds requiring two-step send + confirm
        try {
          const sendArgs = ["send", recipient, String(payoutZats)];
          if (memoArg) sendArgs.push(memoArg);
          const { baseArgs } = await ensureWalletInitialized(network);
          const cmdLine = sendArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ");
          sendOut = await runZingoCli(baseArgs, {
            stdinCommands: `${cmdLine}\nconfirm\nsave\nquit\n`,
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
});

app.listen(PORT, "0.0.0.0", async () => {
  console.log(`[trustpay-shielded-relayer] listening on port ${PORT}`);
  for (const net of ["testnet", "mainnet"]) {
    const seed =
      net === "testnet"
        ? process.env.ZCASH_TESTNET_VAULT_SEED
        : process.env.ZCASH_MAINNET_VAULT_SEED;
    if (seed && seed.trim()) {
      enqueueNetworkTask(net, async () => {
        await ensureWalletInitialized(net);
        console.log(`[trustpay-shielded-relayer] initialized ${net} vault wallet`);
      }).catch((err) => {
        console.warn(`[trustpay-shielded-relayer] ${net} startup init warning:`, err.message);
      });
    }
  }
});
