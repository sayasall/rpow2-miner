#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");
const { Worker } = require("worker_threads");

const DEFAULT_SITE_ORIGIN = "https://rpow2.com";
const DEFAULT_API_ORIGIN = "https://api.rpow2.com";
const DEFAULT_STATE = path.join(__dirname, ".rpow-session.json");
const ACCOUNTS_DIR = path.join(__dirname, "accounts");
const ACCOUNTS_CONFIG = path.join(ACCOUNTS_DIR, ".config.json");
const MINER_WORKER = path.join(__dirname, "rpow-miner-worker.js");
const NATIVE_MINER = path.join(__dirname, "rpow-native-miner");
const GPU_MINER = path.join(__dirname, "rpow-gpu-miner");
const SAFE_HOSTS = new Set(["api.rpow2.com", "rpow2.com", "www.rpow2.com"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const COLORS = { reset: "\x1b[0m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" };

// ─── Argument Parsing ───────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { out._.push(arg); continue; }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) { out[key] = next; i++; } else { out[key] = true; }
  }
  return out;
}

// ─── Logging ────────────────────────────────────────────────────────────────
function log(level, message, data) {
  const suffix = data === undefined ? "" : ` ${formatLogData(data)}`;
  const upper = level.toUpperCase().padEnd(7);
  const color = process.env.NO_COLOR ? ""
    : upper.startsWith("SUCCESS") ? COLORS.green
    : upper.startsWith("WARN") ? COLORS.yellow
    : upper.startsWith("ERROR") ? COLORS.red
    : COLORS.cyan;
  const reset = color ? COLORS.reset : "";
  console.log(`${new Date().toISOString()} ${color}${upper}${reset} ${message}${suffix}`);
}

function formatLogData(data) {
  if (data === null || typeof data !== "object") return String(data);
  return Object.entries(data).map(([k, v]) => {
    if (v === undefined) return null;
    if (v === null) return `${k}=null`;
    if (typeof v === "object") return `${k}=${JSON.stringify(v)}`;
    const text = String(v);
    return /^[A-Za-z0-9._:/?=\-]+$/.test(text) ? `${k}=${text}` : `${k}=${JSON.stringify(text)}`;
  }).filter(Boolean).join(" ");
}

// ─── Network Helpers ────────────────────────────────────────────────────────
function retryAfterMs(headers) {
  const value = headers.get("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

function errorCode(err) { return err?.code || err?.cause?.code; }

function isTransientNetworkError(err) {
  const code = errorCode(err);
  return err?.name === "AbortError" || err?.message === "fetch failed"
    || ["ECONNRESET","ECONNREFUSED","EPIPE","ETIMEDOUT","ENOTFOUND","EAI_AGAIN",
        "UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT","UND_ERR_BODY_TIMEOUT","UND_ERR_SOCKET"].includes(code);
}

function isRecoverableMineError(err) {
  return err?.retryable || isTransientNetworkError(err) || [408,425,429,500,502,503,504].includes(err?.status);
}

function cooldownDelayMs(err) {
  const m = /\bwait\s+(\d+(?:\.\d+)?)\s*s(?:econds?)?\b/i.exec(err?.message || "");
  return m ? Math.ceil(Number(m[1]) * 1000) + 250 : null;
}

function mineRetryDelayMs(failures, err) {
  const cd = cooldownDelayMs(err);
  if (err?.status === 429 && err?.code === "COOLDOWN" && cd) return cd;
  const retryAfter = Math.min(err?.retryAfterMs || 0, 15000);
  const backoff = Math.min(15000, 1000 * 2 ** Math.max(0, failures - 1));
  return Math.max(backoff, retryAfter || 0, 1000) + Math.floor(Math.random() * 250);
}

function postMintDelayMs() { return 5000 + Math.floor(Math.random() * 350); }

// ─── State Management ───────────────────────────────────────────────────────
function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw err; }
}

function saveState(file, state) {
  state.updated_at = new Date().toISOString();
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// ─── URL Safety ─────────────────────────────────────────────────────────────
function assertSafeUrl(rawUrl, apiOrigin) {
  const url = new URL(rawUrl, apiOrigin);
  if (!["https:", "http:"].includes(url.protocol)) throw new Error(`blocked: ${rawUrl}`);
  if (!SAFE_HOSTS.has(url.hostname)) throw new Error(`blocked host: ${url.hostname}`);
  return url;
}

// ─── Cookie Handling ────────────────────────────────────────────────────────
function cookieHeader(cookies = {}) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeSetCookies(state, setCookieHeaders) {
  if (!setCookieHeaders || setCookieHeaders.length === 0) return;
  state.cookies = state.cookies || {};
  for (const header of setCookieHeaders) {
    const first = header.split(";", 1)[0];
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (value) state.cookies[name] = value;
    else delete state.cookies[name];
  }
}

function responseSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function parseCookieString(cookieStr) {
  const cookies = {};
  for (const pair of String(cookieStr).split(";").map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return cookies;
}

// ─── Account Management ─────────────────────────────────────────────────────
function isValidAccountName(name) {
  return typeof name === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(name);
}

function ensureAccountsDir() {
  fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
}

function accountPath(name) {
  return path.join(ACCOUNTS_DIR, `${name}.json`);
}

function listAccountNames() {
  if (!fs.existsSync(ACCOUNTS_DIR)) return [];
  return fs.readdirSync(ACCOUNTS_DIR)
    .filter((f) => f.endsWith(".json") && !f.startsWith("."))
    .map((f) => f.slice(0, -5))
    .filter(isValidAccountName)
    .sort();
}

function loadAccountsConfig() {
  try { return JSON.parse(fs.readFileSync(ACCOUNTS_CONFIG, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw err; }
}

function saveAccountsConfig(config) {
  ensureAccountsDir();
  const tmp = `${ACCOUNTS_CONFIG}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  fs.renameSync(tmp, ACCOUNTS_CONFIG);
}

function resolveStateFile(args) {
  if (args.state) return args.state;
  const requested = args.account || args.a;
  if (requested === true) throw new Error("--account requires a name");
  if (requested) {
    if (!isValidAccountName(requested)) throw new Error(`invalid account name: ${requested} (allowed: letters/digits/._-)`);
    ensureAccountsDir();
    return accountPath(requested);
  }
  const config = loadAccountsConfig();
  if (config.default && isValidAccountName(config.default) && fs.existsSync(accountPath(config.default))) {
    return accountPath(config.default);
  }
  return DEFAULT_STATE;
}

function resolveAccountList(args) {
  if (typeof args.accounts === "string" && args.accounts) {
    return args.accounts.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return listAccountNames();
}

// ─── HTTP Client ────────────────────────────────────────────────────────────
class RpowClient {
  constructor(options) {
    this.apiOrigin = options.apiOrigin;
    this.siteOrigin = options.siteOrigin;
    this.stateFile = options.stateFile;
    this.state = loadState(this.stateFile);
    this.timeoutMs = Number(options.timeoutMs || 20000);
    this.maxRetries = Number(options.retries || 5);
  }

  save() { saveState(this.stateFile, this.state); }

  async request(method, urlOrPath, body, options = {}) {
    const url = assertSafeUrl(urlOrPath, this.apiOrigin);
    let attempt = 0;
    while (true) {
      attempt++;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
      const started = Date.now();
      try {
        const headers = {
          "accept": "*/*",
          "accept-language": "en-US,en;q=0.9",
          "origin": this.siteOrigin,
          "referer": `${this.siteOrigin}/`,
          "sec-ch-ua": '"Chromium";v="136", "Google Chrome";v="136"',
          "sec-ch-ua-mobile": "?0",
          "sec-ch-ua-platform": '"Linux"',
          "sec-fetch-dest": "empty",
          "sec-fetch-mode": "cors",
          "sec-fetch-site": "same-site",
          "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        };
        const cookies = cookieHeader(this.state.cookies);
        if (cookies) headers.cookie = cookies;
        let payload;
        if (body !== undefined) {
          headers["content-type"] = "application/json";
          payload = JSON.stringify(body);
        }
        const res = await fetch(url, { method, headers, body: payload, redirect: options.redirect || "manual", signal: controller.signal });
        storeSetCookies(this.state, responseSetCookies(res.headers));
        this.save();
        const text = await res.text();
        const parsed = text ? tryJson(text) : undefined;

        if (res.status === 401 && options.allowUnauthorized !== true) {
          const err = new Error(parsed?.message || "session expired - re-run: set-cookies");
          err.code = "UNAUTHORIZED"; err.status = res.status;
          throw err;
        }
        if (!res.ok && ![301,302,303,307,308].includes(res.status)) {
          const err = new Error(parsed?.message || `HTTP ${res.status}`);
          err.status = res.status; err.code = parsed?.error;
          err.retryable = [408,425,429,500,502,503,504].includes(res.status);
          err.retryAfterMs = retryAfterMs(res.headers);
          throw err;
        }
        return { res, data: parsed ?? text };
      } catch (err) {
        const retryable = err.retryable || isTransientNetworkError(err);
        if (!retryable || attempt > this.maxRetries) throw err;
        const backoff = Math.min(30000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
        const delay = Math.max(backoff, Math.min(err.retryAfterMs || 0, 60000));
        log("warn", `request failed, retry in ${delay}ms`, { attempt, status: err.status, error: err.message });
        await sleep(delay);
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  async api(method, pathName, body, options) {
    return (await this.request(method, pathName, body, options)).data;
  }
}

function tryJson(text) { try { return JSON.parse(text); } catch { return undefined; } }

// ─── Mining Helpers ─────────────────────────────────────────────────────────
function hexToBytes(hex) {
  if (!/^[0-9a-f]*$/i.test(hex) || hex.length % 2 !== 0) throw new Error(`bad hex: ${hex}`);
  return Buffer.from(hex, "hex");
}

function nonceLe64(nonce) {
  const out = Buffer.allocUnsafe(8);
  let n = BigInt(nonce);
  for (let i = 0; i < 8; i++) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

function trailingZeroBits(buf) {
  let bits = 0;
  for (let i = buf.length - 1; i >= 0; i--) {
    const byte = buf[i];
    if (byte === 0) { bits += 8; continue; }
    for (let bit = 0; bit < 8; bit++) { if ((byte & (1 << bit)) === 0) bits++; else return bits; }
  }
  return bits;
}

function defaultWorkerCount() { return Math.max(1, Math.min(os.cpus().length, 8)); }

// ─── Mining Engines ─────────────────────────────────────────────────────────
function mineSolutionParallel(challenge, state, stateFile, logEveryMs, workerCount) {
  return new Promise((resolve, reject) => {
    const difficulty = Number(challenge.difficulty_bits);
    const expiresAt = challenge.expires_at ? Date.parse(challenge.expires_at) : null;
    const cutoffAt = Number.isFinite(expiresAt) ? expiresAt - 5000 : null;
    const startNonce = BigInt(state.mining?.nonce || "0");
    const started = Date.now();
    const workers = [];
    const workerStats = new Map();
    let settled = false;

    function cleanup() { for (const w of workers) w.terminate().catch(() => {}); }
    function totalHashes() { let t = 0n; for (const s of workerStats.values()) t += BigInt(s.hashes || "0"); return t; }

    const progressTimer = setInterval(() => {
      if (settled) return;
      const hashes = totalHashes();
      const seconds = Math.max(1, (Date.now() - started) / 1000);
      const rate = Number(hashes) / seconds;
      log("info", "mining", { hashes: hashes.toString(), speed: `${(rate / 1e6).toFixed(2)} MH/s`, workers: workerCount });
    }, logEveryMs);

    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(MINER_WORKER, {
        workerData: { noncePrefix: challenge.nonce_prefix, difficultyBits: difficulty, startNonce: (startNonce + BigInt(i)).toString(), stride: String(workerCount), cutoffAt, progressEveryMs: Math.max(500, logEveryMs / 2) },
      });
      workers.push(worker);
      workerStats.set(i, { hashes: "0" });

      worker.on("message", (msg) => {
        if (settled) return;
        if (msg.hashes) workerStats.set(i, { hashes: msg.hashes });
        if (msg.type === "found") {
          settled = true; clearInterval(progressTimer); cleanup();
          const hashes = totalHashes();
          const seconds = Math.max(0.001, (Date.now() - started) / 1000);
          resolve({ solution_nonce: msg.solution_nonce, hashes: hashes.toString(), digest: msg.digest, speed: `${(Number(hashes) / seconds / 1e6).toFixed(2)} MH/s`, elapsed_ms: Date.now() - started });
        }
        if (msg.type === "expired") {
          settled = true; clearInterval(progressTimer); cleanup();
          const err = new Error("challenge expired"); err.code = "CHALLENGE_EXPIRED"; err.retryable = true; reject(err);
        }
      });
      worker.on("error", (err) => { if (!settled) { settled = true; clearInterval(progressTimer); cleanup(); reject(err); } });
      worker.on("exit", (code) => { if (!settled && code !== 0) { settled = true; clearInterval(progressTimer); cleanup(); reject(new Error(`worker exit ${code}`)); } });
    }
  });
}

async function mineOneToken(client, options) {
  let challenge = client.state.challenge;
  const expired = challenge?.expires_at && Date.now() >= Date.parse(challenge.expires_at) - 5000;
  if (!challenge || expired) {
    challenge = await client.api("POST", "/challenge");
    client.state.challenge = challenge;
    client.state.mining = { challenge_id: challenge.challenge_id, nonce: "0", hashes: "0" };
    client.save();
  }

  log("info", "challenge", { id: challenge.challenge_id, difficulty: `${challenge.difficulty_bits} bits`, expires: challenge.expires_at });

  let solution;
  try {
    solution = options.engine === "native"
      ? await mineSolutionNative(challenge, client.state, client.stateFile, options.logEveryMs, options.workers)
      : await mineSolutionParallel(challenge, client.state, client.stateFile, options.logEveryMs, options.workers);
  } catch (err) {
    if (err.code === "CHALLENGE_EXPIRED") {
      client.state.challenge = null; client.state.mining = null; client.save();
    }
    throw err;
  }

  log("info", "solution found", { nonce: solution.solution_nonce, speed: solution.speed, elapsed_ms: solution.elapsed_ms });

  let result;
  try {
    result = await client.api("POST", "/mint", { challenge_id: challenge.challenge_id, solution_nonce: solution.solution_nonce });
  } catch (err) {
    client.state.challenge = null; client.state.mining = null; client.save();
    throw err;
  }
  client.state.last_mint = result;
  client.state.challenge = null;
  client.state.mining = null;
  client.save();
  return result;
}

function mineSolutionNative(challenge, state, stateFile, logEveryMs, workerCount) {
  if (!fs.existsSync(NATIVE_MINER)) throw new Error(`native miner not built. Run: ./build-native.sh`);
  return new Promise((resolve, reject) => {
    const difficulty = Number(challenge.difficulty_bits);
    const expiresAt = challenge.expires_at ? Date.parse(challenge.expires_at) : null;
    const cutoffAt = Number.isFinite(expiresAt) ? expiresAt - 5000 : 0;
    const startNonce = BigInt(state.mining?.nonce || "0");
    const started = Date.now();
    let settled = false, stderr = "";

    const child = spawn(NATIVE_MINER, [
      "--prefix", challenge.nonce_prefix, "--difficulty", String(difficulty),
      "--workers", String(workerCount), "--start", startNonce.toString(),
      "--cutoff-ms", String(cutoffAt || 0), "--progress-ms", String(logEveryMs),
    ]);

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      while (buffer.includes("\n")) {
        const idx = buffer.indexOf("\n");
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type === "progress") {
          const hashes = BigInt(msg.hashes || "0");
          const rate = Number(hashes) / Math.max(1, (Date.now() - started) / 1000);
          log("info", "mining", { hashes: msg.hashes, nonce: msg.nonce, engine: "native", speed: `${(rate / 1e6).toFixed(2)} MH/s` });
        }
        if (msg.type === "found") {
          settled = true;
          const hashes = BigInt(msg.hashes || "0");
          const rate = Number(hashes) / Math.max(0.001, (Date.now() - started) / 1000);
          resolve({ solution_nonce: msg.solution_nonce, hashes: msg.hashes, digest: msg.digest, speed: `${(rate / 1e6).toFixed(2)} MH/s`, elapsed_ms: Date.now() - started });
        }
        if (msg.type === "expired") {
          settled = true;
          const err = new Error("challenge expired"); err.code = "CHALLENGE_EXPIRED"; err.retryable = true; reject(err);
        }
      }
    });
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    child.on("error", reject);
    child.on("exit", (code) => { if (!settled && code !== 0) reject(new Error(`native miner exit ${code}: ${stderr.trim()}`)); });
  });
}

// ─── Interactive Prompt ─────────────────────────────────────────────────────
async function promptLine(label) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(label, (ans) => { rl.close(); resolve(ans.trim()); }));
}

// ─── Mining Runners ─────────────────────────────────────────────────────────
function parseMineOptions(args) {
  const target = Number(args.count || args.tokens || Infinity);
  const workers = Number(args.workers || defaultWorkerCount());
  const engine = args.engine || (fs.existsSync(NATIVE_MINER) ? "native" : "node");
  const logEveryMs = Number(args["log-every-ms"] || (engine === "native" ? 1000 : 5000));
  if (!Number.isFinite(target) && target !== Infinity) throw new Error("--count must be a number");
  if (!Number.isInteger(workers) || workers < 1) throw new Error("--workers must be >= 1");
  if (!["native", "node"].includes(engine)) throw new Error("--engine must be native or node");
  return { target, workers, engine, logEveryMs };
}

async function runSingleAccountMine(client, args) {
  const { target, workers, engine, logEveryMs } = parseMineOptions(args);

  try { await client.api("GET", "/me"); }
  catch (err) {
    if (err.code === "UNAUTHORIZED") {
      log("error", "not logged in. Run: node rpow-cli.js set-cookies");
      process.exitCode = 1; return;
    }
    throw err;
  }

  log("success", "session valid, starting miner", { engine, workers, target: target === Infinity ? "unlimited" : target });

  let minted = 0, consecutiveFailures = 0;
  while (minted < target) {
    try {
      const result = await mineOneToken(client, { engine, workers, logEveryMs });
      minted++;
      consecutiveFailures = 0;
      log("success", "minted", { ...result, minted, target: target === Infinity ? "unlimited" : target });
      if (minted < target) {
        const delay = postMintDelayMs();
        log("info", `cooldown ${delay}ms`);
        await sleep(delay);
      }
    } catch (err) {
      if (err.code === "UNAUTHORIZED") {
        log("error", "session expired. Re-run: node rpow-cli.js set-cookies");
        break;
      }
      if (err.code === "CHALLENGE_EXPIRED") {
        log("warn", "challenge expired, getting fresh one");
        continue;
      }
      if (isRecoverableMineError(err)) {
        consecutiveFailures++;
        const delay = mineRetryDelayMs(consecutiveFailures, err);
        log("warn", `mine failed, retry in ${delay}ms`, { error: err.message });
        await sleep(delay); continue;
      }
      throw err;
    }
  }

  log("success", "mining complete", { minted });
}

async function runMultiAccountMine(args, names) {
  const { target, workers, engine, logEveryMs } = parseMineOptions(args);
  const apiOrigin = args.api || DEFAULT_API_ORIGIN;
  const siteOrigin = args.site || DEFAULT_SITE_ORIGIN;
  const timeoutMs = args.timeout || 20000;
  const retries = args.retries || 5;

  const accounts = [];
  for (const name of names) {
    if (!isValidAccountName(name)) { log("warn", "invalid account name, skipping", { name }); continue; }
    const stateFile = accountPath(name);
    if (!fs.existsSync(stateFile)) { log("warn", "account not found, skipping", { name, path: stateFile }); continue; }
    const client = new RpowClient({ apiOrigin, siteOrigin, stateFile, timeoutMs, retries });
    if (!client.state.cookies || Object.keys(client.state.cookies).length === 0) {
      log("warn", "account has no cookies, skipping", { name });
      continue;
    }
    try {
      await client.api("GET", "/me");
      accounts.push({ name, client, minted: 0, active: true, failures: 0 });
    } catch (err) {
      log("warn", "account session invalid, skipping", { name, error: err.message });
    }
  }

  if (accounts.length === 0) {
    log("error", "no valid accounts available. Add cookies via: node rpow-cli.js accounts add <name> --cookies \"...\"");
    process.exitCode = 1; return;
  }

  log("success", "multi-account miner ready", {
    accounts: accounts.map((a) => a.name),
    engine, workers,
    per_account_target: target === Infinity ? "unlimited" : target,
  });

  while (true) {
    let actedThisRound = 0;
    for (const a of accounts) {
      if (!a.active) continue;
      if (a.minted >= target) continue;

      log("info", "account turn", { account: a.name, minted: a.minted, target: target === Infinity ? "unlimited" : target });

      try {
        const result = await mineOneToken(a.client, { engine, workers, logEveryMs });
        a.minted++;
        a.failures = 0;
        actedThisRound++;
        log("success", "minted", { account: a.name, ...result, minted: a.minted, target: target === Infinity ? "unlimited" : target });
      } catch (err) {
        if (err.code === "UNAUTHORIZED") {
          log("warn", "account session expired, deactivating", { account: a.name });
          a.active = false; continue;
        }
        if (err.code === "CHALLENGE_EXPIRED") {
          log("warn", "challenge expired, getting fresh one", { account: a.name });
          continue;
        }
        if (isRecoverableMineError(err)) {
          a.failures++;
          const delay = mineRetryDelayMs(a.failures, err);
          log("warn", `mine failed, retry in ${delay}ms`, { account: a.name, error: err.message });
          await sleep(delay); continue;
        }
        log("warn", "unrecoverable error, deactivating account", { account: a.name, error: err.message });
        a.active = false;
      }

      const stillWorking = accounts.some((x) => x.active && x.minted < target);
      if (stillWorking) {
        const delay = postMintDelayMs();
        log("info", `cooldown ${delay}ms`);
        await sleep(delay);
      }
    }
    if (accounts.every((a) => !a.active || a.minted >= target)) break;
    if (actedThisRound === 0) {
      log("warn", "no account could mine this round, stopping");
      break;
    }
  }

  log("success", "multi-account mining complete", {
    results: accounts.map((a) => ({ name: a.name, minted: a.minted, active: a.active })),
  });
}

async function importLegacyState(name) {
  if (!isValidAccountName(name)) throw new Error(`invalid account name: ${name}`);
  if (!fs.existsSync(DEFAULT_STATE)) throw new Error(`legacy state not found: ${DEFAULT_STATE}`);
  ensureAccountsDir();
  const target = accountPath(name);
  if (fs.existsSync(target)) throw new Error(`account already exists: ${name}`);
  fs.copyFileSync(DEFAULT_STATE, target);
  return target;
}

// ─── Main ───────────────────────────────────────────────────────────────────
function buildClient(args) {
  return new RpowClient({
    apiOrigin: args.api || DEFAULT_API_ORIGIN,
    siteOrigin: args.site || DEFAULT_SITE_ORIGIN,
    stateFile: resolveStateFile(args),
    timeoutMs: args.timeout || 20000,
    retries: args.retries || 5,
  });
}

async function handleAccountsCommand(args) {
  const sub = args._[1] || "list";

  if (sub === "list") {
    const config = loadAccountsConfig();
    const names = listAccountNames();
    if (!names.length) {
      log("info", "no accounts configured. Add one with: node rpow-cli.js accounts add <name> --cookies \"...\"");
      if (fs.existsSync(DEFAULT_STATE)) log("info", "legacy session detected. Import with: node rpow-cli.js accounts import-legacy <name>", { path: DEFAULT_STATE });
      return;
    }
    for (const name of names) {
      const state = loadState(accountPath(name));
      const hasCookies = !!state.cookies && Object.keys(state.cookies).length > 0;
      log("info", "account", {
        name,
        default: config.default === name,
        cookies: hasCookies,
        updated_at: state.updated_at || null,
      });
    }
    return;
  }

  if (sub === "add") {
    const name = args._[2] || args.name;
    if (!name || name === true) { log("error", "missing account name. Usage: accounts add <name> [--cookies \"...\"]"); process.exitCode = 1; return; }
    if (!isValidAccountName(name)) { log("error", "invalid account name (allowed: letters/digits/._-, max 64)", { name }); process.exitCode = 1; return; }
    ensureAccountsDir();
    const stateFile = accountPath(name);
    const accountClient = new RpowClient({
      apiOrigin: args.api || DEFAULT_API_ORIGIN,
      siteOrigin: args.site || DEFAULT_SITE_ORIGIN,
      stateFile,
      timeoutMs: args.timeout || 20000,
      retries: args.retries || 5,
    });
    let cookieStr = args.cookies;
    if (cookieStr === true || !cookieStr) {
      if (args["cookies-file"]) cookieStr = fs.readFileSync(args["cookies-file"], "utf8").trim();
      else cookieStr = await promptLine(`Cookies for ${name}: `);
    }
    if (!cookieStr) { log("error", "no cookies provided"); process.exitCode = 1; return; }
    accountClient.state.cookies = parseCookieString(cookieStr);
    accountClient.save();
    log("success", "account saved", { name, path: stateFile });
    try { const me = await accountClient.api("GET", "/me"); log("success", "session active", me); }
    catch (err) { log("warn", "session validation failed - cookies may be expired", { error: err.message }); }
    const config = loadAccountsConfig();
    if (!config.default) { config.default = name; saveAccountsConfig(config); log("info", "set as default account", { name }); }
    return;
  }

  if (sub === "remove" || sub === "rm" || sub === "delete") {
    const name = args._[2] || args.name;
    if (!name || name === true) { log("error", "missing account name"); process.exitCode = 1; return; }
    if (!isValidAccountName(name)) { log("error", "invalid account name", { name }); process.exitCode = 1; return; }
    const stateFile = accountPath(name);
    if (!fs.existsSync(stateFile)) { log("error", "account not found", { name }); process.exitCode = 1; return; }
    fs.unlinkSync(stateFile);
    const config = loadAccountsConfig();
    if (config.default === name) { delete config.default; saveAccountsConfig(config); }
    log("success", "account removed", { name });
    return;
  }

  if (sub === "use" || sub === "set-default") {
    const name = args._[2] || args.name;
    if (!name || name === true) { log("error", "missing account name"); process.exitCode = 1; return; }
    if (!isValidAccountName(name)) { log("error", "invalid account name", { name }); process.exitCode = 1; return; }
    if (!fs.existsSync(accountPath(name))) { log("error", "account not found", { name }); process.exitCode = 1; return; }
    const config = loadAccountsConfig();
    config.default = name;
    saveAccountsConfig(config);
    log("success", "default account set", { name });
    return;
  }

  if (sub === "current") {
    const config = loadAccountsConfig();
    log("info", "current account", { default: config.default || null, state_file: resolveStateFile(args) });
    return;
  }

  if (sub === "import-legacy") {
    const name = args._[2] || args.name;
    if (!name || name === true) { log("error", "missing account name. Usage: accounts import-legacy <name>"); process.exitCode = 1; return; }
    try {
      const target = await importLegacyState(name);
      log("success", "legacy state imported", { name, path: target });
      const config = loadAccountsConfig();
      if (!config.default) { config.default = name; saveAccountsConfig(config); log("info", "set as default account", { name }); }
    } catch (err) {
      log("error", err.message);
      process.exitCode = 1;
    }
    return;
  }

  log("error", `unknown subcommand: accounts ${sub}`);
  log("info", "available: list | add <name> | remove <name> | use <name> | current | import-legacy <name>");
  process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || "help";

  // ─── ACCOUNTS: Multi-account management ───────────────────────────────────
  if (command === "accounts") {
    await handleAccountsCommand(args);
    return;
  }

  // ─── SET-COOKIES: Primary login method ────────────────────────────────────
  if (command === "set-cookies") {
    const client = buildClient(args);
    log("info", "Paste your session cookies from browser DevTools", { state_file: client.stateFile });
    log("info", "How: login at https://rpow2.com → F12 → Network tab → click any request to api.rpow2.com → copy Cookie header value");
    let cookieStr = args.cookies;
    if (cookieStr === true || !cookieStr) {
      if (args["cookies-file"]) cookieStr = fs.readFileSync(args["cookies-file"], "utf8").trim();
      else cookieStr = await promptLine("Cookies: ");
    }
    if (!cookieStr) { log("error", "no cookies provided"); process.exitCode = 1; return; }

    if (args.account || args.a) ensureAccountsDir();
    client.state.cookies = parseCookieString(cookieStr);
    client.save();

    try {
      const me = await client.api("GET", "/me");
      log("success", "session active", me);
    } catch (err) {
      log("error", "session validation failed - cookies may be expired", { error: err.message });
      process.exitCode = 1;
    }
    return;
  }

  // ─── STATUS ───────────────────────────────────────────────────────────────
  if (command === "me" || command === "status") {
    if (args.all || args.accounts) {
      const names = resolveAccountList(args);
      if (!names.length) { log("error", "no accounts configured"); process.exitCode = 1; return; }
      for (const name of names) {
        const stateFile = accountPath(name);
        if (!fs.existsSync(stateFile)) { log("warn", "account not found, skipping", { name }); continue; }
        const c = new RpowClient({
          apiOrigin: args.api || DEFAULT_API_ORIGIN,
          siteOrigin: args.site || DEFAULT_SITE_ORIGIN,
          stateFile,
          timeoutMs: args.timeout || 20000,
          retries: args.retries || 5,
        });
        try { const me = await c.api("GET", "/me"); log("info", "account", { name, ...me }); }
        catch (err) { log("warn", "account check failed", { name, error: err.message }); }
      }
      return;
    }
    const client = buildClient(args);
    const me = await client.api("GET", "/me");
    log("info", "account", me);
    return;
  }

  // ─── MINE ─────────────────────────────────────────────────────────────────
  if (command === "mine" || command === "run") {
    if (args.all || args.accounts) {
      const names = resolveAccountList(args);
      if (!names.length) {
        log("error", "no accounts configured. Add one with: node rpow-cli.js accounts add <name> --cookies \"...\"");
        process.exitCode = 1; return;
      }
      await runMultiAccountMine(args, names);
      return;
    }
    const client = buildClient(args);
    await runSingleAccountMine(client, args);
    return;
  }

  // ─── LEDGER ───────────────────────────────────────────────────────────────
  if (command === "ledger") {
    const client = buildClient(args);
    log("info", "ledger", await client.api("GET", "/ledger", undefined, { allowUnauthorized: true }));
    return;
  }
  if (command === "activity") {
    const client = buildClient(args);
    log("info", "activity", await client.api("GET", "/activity"));
    return;
  }

  // ─── SEND ─────────────────────────────────────────────────────────────────
  if (command === "send") {
    const client = buildClient(args);
    const to = args.to || await promptLine("recipient email: ");
    const amount = Number(args.amount || await promptLine("amount: "));
    const result = await client.api("POST", "/send", { recipient_email: to, amount, idempotency_key: crypto.randomUUID() });
    log("success", "sent", result);
    return;
  }

  // ─── LOGOUT ───────────────────────────────────────────────────────────────
  if (command === "logout") {
    const client = buildClient(args);
    try { await client.api("POST", "/auth/logout"); } catch {}
    client.state.cookies = {};
    client.save();
    log("success", "logged out", { state_file: client.stateFile });
    return;
  }

  // ─── HELP ─────────────────────────────────────────────────────────────────
  console.log(`
RPOW2 CLI Miner - Cookie-based Authentication (Multi-Account)

SETUP (single account, legacy):
  1. Open https://rpow2.com in your browser and login normally
  2. Open DevTools (F12) → Network tab → find any request to api.rpow2.com
  3. Copy the "Cookie" header value
  4. Run: node rpow-cli.js set-cookies --cookies "your_cookie_string_here"

SETUP (multi-account):
  node rpow-cli.js accounts add alice --cookies "..."
  node rpow-cli.js accounts add bob   --cookies "..."
  node rpow-cli.js accounts list
  node rpow-cli.js mine --all                 # round-robin mine all accounts
  node rpow-cli.js mine --account alice       # mine only one account
  node rpow-cli.js mine --accounts alice,bob  # mine a specific subset

ACCOUNT MANAGEMENT:
  accounts list                          List all accounts and which is default
  accounts add <name> --cookies "..."    Create account with cookies (or read interactively)
  accounts add <name> --cookies-file F   Create account, read cookies from file F
  accounts remove <name>                 Delete account state
  accounts use <name>                    Set default account
  accounts current                       Show current/default account
  accounts import-legacy <name>          Move .rpow-session.json into accounts/<name>.json

COMMANDS:
  set-cookies [--account NAME]              Set/refresh cookies for selected account
  me [--account NAME] [--all]               Check session & balance (single or all accounts)
  mine [--account NAME]                     Start mining for selected account (infinite)
  mine --count N                            Mine N tokens then stop
  mine --all                                Round-robin mine across all configured accounts
  mine --accounts a,b,c                     Round-robin mine across the listed accounts
  send [--account NAME] --to email --amount N   Send tokens
  ledger                                    View ledger
  activity [--account NAME]                 View activity for selected account
  logout [--account NAME]                   Clear session for selected account

GLOBAL OPTIONS:
  --account NAME         Use specific account from accounts/ directory
  --state FILE           Override state file path (legacy single-file mode)

MINING OPTIONS:
  --workers ${defaultWorkerCount()}              CPU threads (default: auto-detect)
  --engine native|node   Mining engine (default: native if built)
  --count N              Per-account token target (default: unlimited)
  --log-every-ms N       Progress log interval

BUILD NATIVE MINER (faster):
  ./build-native.sh
`);
}

main().catch((err) => {
  log("error", err.message, { code: err.code, status: err.status });
  process.exitCode = 1;
});
