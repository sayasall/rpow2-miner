// ==UserScript==
// @name         RPOW2 Auto-Miner
// @namespace    https://rpow2.com/
// @version      1.0.0
// @description  Auto-mine RPOW tokens directly inside rpow2.com (Cloudflare-safe). Multi-account via separate Chrome profiles.
// @author       devin (commissioned by Faisal)
// @match        https://rpow2.com/*
// @match        https://www.rpow2.com/*
// @icon         https://rpow2.com/favicon.ico
// @run-at       document-idle
// @grant        none
// @homepageURL  https://github.com/sayasall/rpow2-miner
// @supportURL   https://github.com/sayasall/rpow2-miner/issues
// ==/UserScript==

/*
 * RPOW2 Auto-Miner — runs INSIDE your real browser at rpow2.com so Cloudflare
 * sees a normal user, not a bot. Mines via the same /challenge + /mint API the
 * official "Mine" button uses.
 *
 * Multi-account: open each account in its own Chrome profile (chrome://settings
 * → "Add" profile). The userscript runs independently in each profile/window,
 * one account per profile.
 *
 * Install:
 *   1. Install Tampermonkey (or Violentmonkey) from the Chrome Web Store.
 *   2. Click the extension icon → "Create a new script" → paste this file.
 *   3. Open https://rpow2.com, login, then go to https://rpow2.com/#/mine.
 *   4. A floating "RPOW2 Auto-Miner" panel appears bottom-right. Click Start.
 */

(function () {
  'use strict';
  if (window.__rpow2AutoMinerLoaded) return;
  window.__rpow2AutoMinerLoaded = true;

  // ─── Constants ────────────────────────────────────────────────────────────
  const API_ORIGIN = 'https://api.rpow2.com';
  const STORE_KEY = 'rpow2-auto-miner-v1';
  const MAX_LOG_LINES = 80;

  const defaults = {
    autoStart: false,
    progressMs: 1000,
    cooldownMs: 5500,
  };

  // ─── State ────────────────────────────────────────────────────────────────
  let config = Object.assign({}, defaults, safeJson(localStorage.getItem(STORE_KEY)));

  const state = {
    running: false,
    stopRequested: false,
    minted: 0,
    failures: 0,
    lastError: null,
    currentSpeed: 0,
    challenge: null,
    worker: null,
    me: null,
    balance: null,
    miningStartedAt: 0,
    hashesThisChallenge: 0n,
  };
  const logs = [];
  let panel = null;

  // ─── Helpers ──────────────────────────────────────────────────────────────
  function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return {}; } }
  function saveConfig() { localStorage.setItem(STORE_KEY, JSON.stringify(config)); }
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function fmtSpeed(hps) {
    if (!hps || !Number.isFinite(hps)) return '0 H/s';
    if (hps >= 1e6) return (hps / 1e6).toFixed(2) + ' MH/s';
    if (hps >= 1e3) return (hps / 1e3).toFixed(2) + ' kH/s';
    return hps.toFixed(0) + ' H/s';
  }

  function pushLog(line) {
    logs.push(line);
    while (logs.length > MAX_LOG_LINES) logs.shift();
    renderLogs();
  }

  function log(msg, data) {
    const ts = new Date().toLocaleTimeString();
    const line = data ? `${ts} ${msg} ${JSON.stringify(data)}` : `${ts} ${msg}`;
    pushLog(line);
    try { console.log('[rpow2-bot]', msg, data || ''); } catch { /* ignore */ }
  }

  // ─── API client (runs in page origin, inherits cookies + CF clearance) ────
  async function api(method, path, body) {
    const res = await fetch(API_ORIGIN + path, {
      method,
      credentials: 'include',
      mode: 'cors',
      headers: Object.assign(
        { accept: '*/*' },
        body ? { 'content-type': 'application/json' } : {},
      ),
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) {
      const message = (data && data.message) || `HTTP ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      err.code = data && data.error;
      throw err;
    }
    return data;
  }

  // ─── Mining Worker ────────────────────────────────────────────────────────
  const workerSrc = `
    function hexToBytes(hex) {
      const out = new Uint8Array(hex.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
      return out;
    }
    function trailingZeroBits(buf) {
      let bits = 0;
      for (let i = buf.length - 1; i >= 0; i--) {
        const b = buf[i];
        if (b === 0) { bits += 8; continue; }
        for (let bit = 0; bit < 8; bit++) {
          if ((b & (1 << bit)) === 0) bits++;
          else return bits;
        }
      }
      return bits;
    }
    function bytesToHex(buf) {
      let s = '';
      for (const b of buf) s += b.toString(16).padStart(2, '0');
      return s;
    }

    self.onmessage = async function (e) {
      const { prefix, difficulty, cutoffAt, progressMs } = e.data;
      const prefixBytes = hexToBytes(prefix);
      const buf = new Uint8Array(prefixBytes.length + 8);
      buf.set(prefixBytes, 0);
      const view = new DataView(buf.buffer);
      const nonceOffset = prefixBytes.length;
      let nonce = 0n;
      let hashes = 0n;
      let lastProgress = Date.now();

      try {
        while (true) {
          if (cutoffAt && Date.now() >= cutoffAt) {
            self.postMessage({ type: 'expired', hashes: hashes.toString() });
            return;
          }
          view.setBigUint64(nonceOffset, nonce, true);
          const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
          if (trailingZeroBits(digest) >= difficulty) {
            self.postMessage({
              type: 'found',
              nonce: nonce.toString(),
              digest: bytesToHex(digest),
              hashes: hashes.toString(),
            });
            return;
          }
          nonce++;
          hashes++;
          const now = Date.now();
          if (now - lastProgress >= progressMs) {
            self.postMessage({ type: 'progress', hashes: hashes.toString() });
            lastProgress = now;
          }
        }
      } catch (err) {
        self.postMessage({ type: 'error', error: String(err && err.message || err) });
      }
    };
  `;
  const workerUrl = URL.createObjectURL(new Blob([workerSrc], { type: 'application/javascript' }));

  function mineChallenge(challenge) {
    return new Promise((resolve, reject) => {
      const cutoffAt = challenge.expires_at ? Date.parse(challenge.expires_at) - 3000 : 0;
      state.miningStartedAt = Date.now();
      state.hashesThisChallenge = 0n;
      const w = new Worker(workerUrl);
      state.worker = w;
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'progress') {
          state.hashesThisChallenge = BigInt(m.hashes);
          const seconds = Math.max(0.001, (Date.now() - state.miningStartedAt) / 1000);
          state.currentSpeed = Number(state.hashesThisChallenge) / seconds;
          render();
        } else if (m.type === 'found') {
          w.terminate();
          state.worker = null;
          state.hashesThisChallenge = BigInt(m.hashes);
          resolve({
            solution_nonce: m.nonce,
            hashes: m.hashes,
            digest: m.digest,
            elapsed_ms: Date.now() - state.miningStartedAt,
          });
        } else if (m.type === 'expired') {
          w.terminate();
          state.worker = null;
          const err = new Error('challenge expired during mining');
          err.code = 'CHALLENGE_EXPIRED';
          err.retryable = true;
          reject(err);
        } else if (m.type === 'error') {
          w.terminate();
          state.worker = null;
          reject(new Error(m.error));
        }
      };
      w.onerror = (err) => {
        w.terminate();
        state.worker = null;
        reject(err.error || new Error(err.message || 'worker error'));
      };
      w.postMessage({
        prefix: challenge.nonce_prefix,
        difficulty: Number(challenge.difficulty_bits),
        cutoffAt,
        progressMs: config.progressMs,
      });
    });
  }

  // ─── Bot main loop ────────────────────────────────────────────────────────
  async function botLoop() {
    state.running = true;
    state.stopRequested = false;
    state.lastError = null;
    render();
    try {
      try {
        state.me = await api('GET', '/me');
        if (state.me && state.me.balance !== undefined) state.balance = state.me.balance;
        log('session ok', { email: state.me && state.me.email });
        render();
      } catch (err) {
        state.lastError = err.status === 401
          ? 'Belum login. Login di tab ini dulu, baru klik Start.'
          : `Gagal cek sesi: ${err.message}`;
        log('me failed', { error: err.message, status: err.status });
        return;
      }

      while (!state.stopRequested) {
        try {
          if (!state.challenge
            || (state.challenge.expires_at && Date.now() >= Date.parse(state.challenge.expires_at) - 5000)) {
            const challenge = await api('POST', '/challenge');
            state.challenge = challenge;
            log('challenge', {
              id: challenge.challenge_id,
              difficulty: challenge.difficulty_bits,
              expires: challenge.expires_at,
            });
            render();
          }

          const solution = await mineChallenge(state.challenge);
          log('solution', {
            nonce: solution.solution_nonce,
            elapsed_ms: solution.elapsed_ms,
            hashes: solution.hashes,
          });

          const result = await api('POST', '/mint', {
            challenge_id: state.challenge.challenge_id,
            solution_nonce: solution.solution_nonce,
          });
          state.minted++;
          state.failures = 0;
          state.challenge = null;
          if (result && result.balance !== undefined) state.balance = result.balance;
          log('minted', result);
          render();

          if (!state.stopRequested) {
            const wait = config.cooldownMs + Math.floor(Math.random() * 400);
            log('cooldown', { ms: wait });
            await sleep(wait);
          }
        } catch (err) {
          state.failures++;
          state.challenge = null;
          state.lastError = err.message + (err.status ? ` (HTTP ${err.status})` : '');
          log('error', { error: err.message, status: err.status, code: err.code });
          render();

          if (err.status === 401 || /unauthorized|login/i.test(err.message || '')) {
            state.lastError = 'Sesi expired / belum login. Refresh halaman dan login lagi.';
            render();
            break;
          }
          if (err.code === 'CHALLENGE_EXPIRED') {
            continue;
          }
          if (err.status === 403 || /forbidden|cloudflare|challenge/i.test(err.message || '')) {
            state.lastError = 'Diblokir Cloudflare. Refresh halaman, selesaikan verifikasi, lalu Start lagi.';
            render();
            break;
          }
          const backoff = Math.min(30000, 1000 * 2 ** Math.min(state.failures, 5)) + Math.floor(Math.random() * 500);
          log('backoff', { ms: backoff });
          await sleep(backoff);
        }
      }
    } finally {
      state.running = false;
      if (state.worker) {
        state.worker.terminate();
        state.worker = null;
      }
      render();
    }
  }

  function start() {
    if (state.running) return;
    botLoop().catch((err) => {
      state.running = false;
      state.lastError = `crash: ${err && err.message || err}`;
      log('crash', { error: String(err && err.message || err) });
      render();
    });
  }

  function stop() {
    state.stopRequested = true;
    if (state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
    render();
  }

  // ─── UI ───────────────────────────────────────────────────────────────────
  function buildPanel() {
    const style = document.createElement('style');
    style.textContent = `
      #rpow2-bot-panel {
        position: fixed; right: 12px; bottom: 12px; z-index: 2147483647;
        font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
        font-size: 12px; line-height: 1.45;
        background: #0f1422; color: #e8edf5;
        border: 1px solid #2b3548; border-radius: 8px;
        width: 290px; box-shadow: 0 10px 28px rgba(0,0,0,.4);
      }
      #rpow2-bot-panel .rpow2-bot-head {
        display: flex; justify-content: space-between; align-items: center;
        padding: 6px 10px; background: #1a2334;
        border-radius: 8px 8px 0 0; cursor: move; user-select: none;
      }
      #rpow2-bot-panel .rpow2-bot-title { font-weight: 600; letter-spacing: .2px; }
      #rpow2-bot-panel .rpow2-bot-collapse {
        cursor: pointer; opacity: .65; padding: 0 6px; font-weight: 700;
      }
      #rpow2-bot-panel.collapsed .rpow2-bot-body { display: none; }
      #rpow2-bot-panel .rpow2-bot-body { padding: 8px 10px 10px; }
      #rpow2-bot-panel .rpow2-bot-row {
        display: flex; justify-content: space-between; gap: 8px; padding: 1px 0;
      }
      #rpow2-bot-panel .rpow2-bot-row b { font-weight: 600; opacity: .85; }
      #rpow2-bot-panel .rpow2-bot-actions {
        display: flex; gap: 6px; align-items: center; margin-top: 8px; flex-wrap: wrap;
      }
      #rpow2-bot-panel button {
        background: #3b82f6; color: white; border: 0; padding: 5px 12px;
        border-radius: 6px; cursor: pointer; font: inherit;
      }
      #rpow2-bot-panel button[data-act="stop"] { background: #ef4444; }
      #rpow2-bot-panel button:disabled { opacity: .35; cursor: not-allowed; }
      #rpow2-bot-panel label { font-size: 11px; opacity: .85; display: inline-flex; align-items: center; gap: 4px; }
      #rpow2-bot-panel details { margin-top: 8px; }
      #rpow2-bot-panel summary { cursor: pointer; opacity: .75; }
      #rpow2-bot-panel pre {
        max-height: 180px; overflow: auto;
        background: #060912; padding: 6px; border-radius: 6px;
        margin: 6px 0 0; white-space: pre-wrap; word-break: break-all;
        font-size: 11px;
      }
      #rpow2-bot-panel [data-bind="error"] { color: #f87171; max-width: 60%; text-align: right; }
      #rpow2-bot-panel [data-bind="status"][data-status="mining"] { color: #34d399; }
      #rpow2-bot-panel [data-bind="status"][data-status="idle"] { color: #94a3b8; }
      #rpow2-bot-panel [data-bind="status"][data-status="error"] { color: #f87171; }
    `;
    document.documentElement.appendChild(style);

    panel = document.createElement('div');
    panel.id = 'rpow2-bot-panel';
    panel.innerHTML = `
      <div class="rpow2-bot-head">
        <span class="rpow2-bot-title">RPOW2 Auto-Miner</span>
        <span class="rpow2-bot-collapse" data-act="collapse" title="Collapse">_</span>
      </div>
      <div class="rpow2-bot-body">
        <div class="rpow2-bot-row"><b>Status</b><span data-bind="status">idle</span></div>
        <div class="rpow2-bot-row"><b>Akun</b><span data-bind="email">-</span></div>
        <div class="rpow2-bot-row"><b>Saldo</b><span data-bind="balance">-</span></div>
        <div class="rpow2-bot-row"><b>Minted</b><span data-bind="minted">0</span></div>
        <div class="rpow2-bot-row"><b>Speed</b><span data-bind="speed">0 H/s</span></div>
        <div class="rpow2-bot-row"><b>Last error</b><span data-bind="error">-</span></div>
        <div class="rpow2-bot-actions">
          <button data-act="start">Start</button>
          <button data-act="stop" disabled>Stop</button>
          <label><input type="checkbox" data-act="autostart"> Auto-start</label>
        </div>
        <details class="rpow2-bot-log">
          <summary>Log</summary>
          <pre data-bind="logs"></pre>
        </details>
      </div>
    `;
    document.documentElement.appendChild(panel);

    panel.querySelector('[data-act="start"]').addEventListener('click', start);
    panel.querySelector('[data-act="stop"]').addEventListener('click', stop);
    panel.querySelector('[data-act="collapse"]').addEventListener('click', () => {
      panel.classList.toggle('collapsed');
    });

    const auto = panel.querySelector('[data-act="autostart"]');
    auto.checked = !!config.autoStart;
    auto.addEventListener('change', () => {
      config.autoStart = auto.checked;
      saveConfig();
    });

    // Drag the head
    const head = panel.querySelector('.rpow2-bot-head');
    let drag = null;
    head.addEventListener('mousedown', (e) => {
      const rect = panel.getBoundingClientRect();
      drag = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!drag) return;
      panel.style.left = (e.clientX - drag.x) + 'px';
      panel.style.top = (e.clientY - drag.y) + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
    });
    window.addEventListener('mouseup', () => { drag = null; });
  }

  function render() {
    if (!panel) return;
    const status = state.lastError && !state.running
      ? 'error'
      : state.running
        ? (state.worker ? 'mining' : 'pending')
        : 'idle';
    const statusEl = panel.querySelector('[data-bind="status"]');
    statusEl.textContent = status;
    statusEl.setAttribute('data-status', status);
    panel.querySelector('[data-bind="email"]').textContent = (state.me && state.me.email) || '-';
    panel.querySelector('[data-bind="balance"]').textContent = state.balance !== null && state.balance !== undefined
      ? String(state.balance)
      : '-';
    panel.querySelector('[data-bind="minted"]').textContent = String(state.minted);
    panel.querySelector('[data-bind="speed"]').textContent = fmtSpeed(state.currentSpeed);
    panel.querySelector('[data-bind="error"]').textContent = state.lastError || '-';
    panel.querySelector('[data-act="start"]').disabled = state.running;
    panel.querySelector('[data-act="stop"]').disabled = !state.running;
  }

  function renderLogs() {
    if (!panel) return;
    panel.querySelector('[data-bind="logs"]').textContent = logs.join('\n');
  }

  // ─── Init ─────────────────────────────────────────────────────────────────
  function init() {
    if (!document.body) {
      setTimeout(init, 100);
      return;
    }
    buildPanel();
    render();
    renderLogs();
    if (config.autoStart) {
      setTimeout(start, 1500);
    }
  }
  init();
})();
