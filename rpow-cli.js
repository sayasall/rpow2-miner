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

// ─── Main ───────────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || "help";
  const client = new RpowClient({
    apiOrigin: args.api || DEFAULT_API_ORIGIN,
    siteOrigin: args.site || DEFAULT_SITE_ORIGIN,
    stateFile: args.state || DEFAULT_STATE,
    timeoutMs: args.timeout || 20000,
    retries: args.retries || 5,
  });

  // ─── SET-COOKIES: Primary login method ────────────────────────────────────
  if (command === "set-cookies") {
    log("info", "Paste your session cookies from browser DevTools");
    log("info", "How: login at https://rpow2.com → F12 → Network tab → click any request to api.rpow2.com → copy Cookie header value");
    const cookieStr = args.cookies || await promptLine("Cookies: ");
    if (!cookieStr) { log("error", "no cookies provided"); process.exitCode = 1; return; }

    const pairs = cookieStr.split(";").map(s => s.trim()).filter(Boolean);
    client.state.cookies = {};
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      client.state.cookies[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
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
    const me = await client.api("GET", "/me");
    log("info", "account", me);
    return;
  }

  // ─── MINE ─────────────────────────────────────────────────────────────────
  if (command === "mine" || command === "run") {
    const target = Number(args.count || args.tokens || Infinity);
    const workers = Number(args.workers || defaultWorkerCount());
    const engine = args.engine || (fs.existsSync(NATIVE_MINER) ? "native" : "node");
    const logEveryMs = Number(args["log-every-ms"] || (engine === "native" ? 1000 : 5000));

    if (!["native", "node"].includes(engine)) throw new Error("--engine must be native or node");
    if (!Number.isInteger(workers) || workers < 1) throw new Error("--workers must be >= 1");

    let minted = 0, consecutiveFailures = 0;

    // Validate session first
    try { await client.api("GET", "/me"); }
    catch (err) {
      if (err.code === "UNAUTHORIZED") { log("error", "not logged in. Run: node rpow-cli.js set-cookies"); process.exitCode = 1; return; }
      throw err;
    }

    log("success", "session valid, starting miner", { engine, workers, target: target === Infinity ? "unlimited" : target });

    while (minted < target) {
      // Get challenge
      let challenge = client.state.challenge;
      const expired = challenge?.expires_at && Date.now() >= Date.parse(challenge.expires_at) - 5000;
      if (!challenge || expired) {
        try {
          challenge = await client.api("POST", "/challenge");
          consecutiveFailures = 0;
        } catch (err) {
          if (err.code === "UNAUTHORIZED") { log("error", "session expired. Re-run: node rpow-cli.js set-cookies"); break; }
          if (!isRecoverableMineError(err)) throw err;
          consecutiveFailures++;
          const delay = mineRetryDelayMs(consecutiveFailures, err);
          log("warn", `challenge failed, retry in ${delay}ms`, { error: err.message });
          await sleep(delay); continue;
        }
        client.state.challenge = challenge;
        client.state.mining = { challenge_id: challenge.challenge_id, nonce: "0", hashes: "0" };
        client.save();
      }

      log("info", "challenge", { id: challenge.challenge_id, difficulty: `${challenge.difficulty_bits} bits`, expires: challenge.expires_at });

      // Mine
      let solution;
      try {
        solution = engine === "native"
          ? await mineSolutionNative(challenge, client.state, client.stateFile, logEveryMs, workers)
          : await mineSolutionParallel(challenge, client.state, client.stateFile, logEveryMs, workers);
      } catch (err) {
        if (err.code === "CHALLENGE_EXPIRED") {
          log("warn", "challenge expired, getting fresh one");
          client.state.challenge = null; client.state.mining = null; client.save(); continue;
        }
        throw err;
      }

      log("info", "solution found", { nonce: solution.solution_nonce, speed: solution.speed, elapsed_ms: solution.elapsed_ms });

      // Submit
      try {
        const result = await client.api("POST", "/mint", { challenge_id: challenge.challenge_id, solution_nonce: solution.solution_nonce });
        minted++;
        consecutiveFailures = 0;
        client.state.last_mint = result;
        client.state.challenge = null; client.state.mining = null;
        client.save();
        log("success", "minted", { ...result, minted, target: target === Infinity ? "unlimited" : target });

        if (minted < target) { const d = postMintDelayMs(); log("info", `cooldown ${d}ms`); await sleep(d); }
      } catch (err) {
        if (err.code === "UNAUTHORIZED") { log("error", "session expired during mint. Re-run: set-cookies"); break; }
        if (isRecoverableMineError(err)) {
          consecutiveFailures++;
          const delay = mineRetryDelayMs(consecutiveFailures, err);
          log("warn", `mint failed, retry in ${delay}ms`, { error: err.message });
          client.state.challenge = null; client.state.mining = null; client.save();
          await sleep(delay); continue;
        }
        client.state.challenge = null; client.state.mining = null; client.save();
        log("warn", "mint rejected, getting new challenge", { error: err.message });
      }
    }

    log("success", "mining complete", { minted });
    return;
  }

  // ─── LEDGER ───────────────────────────────────────────────────────────────
  if (command === "ledger") { log("info", "ledger", await client.api("GET", "/ledger", undefined, { allowUnauthorized: true })); return; }
  if (command === "activity") { log("info", "activity", await client.api("GET", "/activity")); return; }

  // ─── SEND ─────────────────────────────────────────────────────────────────
  if (command === "send") {
    const to = args.to || await promptLine("recipient email: ");
    const amount = Number(args.amount || await promptLine("amount: "));
    const result = await client.api("POST", "/send", { recipient_email: to, amount, idempotency_key: crypto.randomUUID() });
    log("success", "sent", result);
    return;
  }

  // ─── LOGOUT ───────────────────────────────────────────────────────────────
  if (command === "logout") {
    try { await client.api("POST", "/auth/logout"); } catch {}
    client.state.cookies = {};
    client.save();
    log("success", "logged out");
    return;
  }

  // ─── HELP ─────────────────────────────────────────────────────────────────
  console.log(`
RPOW2 CLI Miner - Cookie-based Authentication

SETUP:
  1. Open https://rpow2.com in your browser and login normally
  2. Open DevTools (F12) → Network tab → find any request to api.rpow2.com
  3. Copy the "Cookie" header value
  4. Run: node rpow-cli.js set-cookies --cookies "your_cookie_string_here"

COMMANDS:
  node rpow-cli.js set-cookies              Set session cookies from browser
  node rpow-cli.js me                       Check session & balance
  node rpow-cli.js mine                     Start mining (infinite)
  node rpow-cli.js mine --count 10          Mine 10 tokens then stop
  node rpow-cli.js send --to email --amount N   Send tokens
  node rpow-cli.js ledger                   View ledger
  node rpow-cli.js activity                 View activity
  node rpow-cli.js logout                   Clear session

MINING OPTIONS:
  --workers ${defaultWorkerCount()}    CPU threads (default: auto-detect)
  --engine native|node   Mining engine (default: native if built)
  --count N              Tokens to mine (default: unlimited)
  --state FILE           Session file (default: .rpow-session.json)
  --log-every-ms N       Progress log interval

BUILD NATIVE MINER (faster):
  ./build-native.sh
`);
}

main().catch((err) => {
  log("error", err.message, { code: err.code, status: err.status });
  process.exitCode = 1;
});
