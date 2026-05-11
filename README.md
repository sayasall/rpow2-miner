# RPOW2 CLI Miner

CLI miner for [rpow2.com](https://rpow2.com) — mines RPOW tokens using SHA-256 Proof-of-Work on your VPS/server.

**Authentication:** Uses browser session cookies (no captcha needed on CLI).

## Quick Start

```bash
# 1. Clone
git clone https://github.com/mrfunntastiic/rpow2-miner.git
cd rpow2-miner

# 2. Build native miner (10-50x faster than Node.js)
chmod +x build-native.sh
./build-native.sh

# 3. Set your session cookies (see below how to get them)
node rpow-cli.js set-cookies

# 4. Start mining!
node rpow-cli.js mine
```

## How to Get Session Cookies

Since rpow2.com uses Cloudflare Turnstile captcha for login, you need to login once in your browser and copy the session cookies:

1. Open **https://rpow2.com** in your browser
2. Login with your email (complete the captcha in browser)
3. Open **DevTools** (F12) → **Network** tab
4. Click on any request going to `api.rpow2.com`
5. In the request headers, find and copy the **Cookie** header value
6. Run on your VPS:

```bash
node rpow-cli.js set-cookies --cookies "connect.sid=s%3Axxx...; other=value"
```

Or run without `--cookies` to paste interactively:
```bash
node rpow-cli.js set-cookies
```

## Commands

| Command | Description |
|---------|-------------|
| `set-cookies` | Set session cookies from browser |
| `me` | Check session status & balance |
| `mine` | Start mining (runs until stopped) |
| `mine --count 10` | Mine exactly 10 tokens |
| `send --to email --amount N` | Send tokens |
| `ledger` | View public ledger |
| `activity` | View your activity |
| `logout` | Clear session |

## Mining Options

```bash
node rpow-cli.js mine \
  --engine native \       # native (C) or node (JS) - native is ~50x faster
  --workers 4 \           # CPU threads (default: auto-detect)
  --count 100 \           # Stop after N tokens (default: unlimited)
  --log-every-ms 1000     # Progress log interval
```

## Requirements

- **Node.js 18+**
- **C compiler** (for native miner): `sudo apt install build-essential`

## Mining Engines

| Engine | Speed | Setup |
|--------|-------|-------|
| `native` | ~50-100 MH/s per core | Requires `./build-native.sh` |
| `node` | ~1-3 MH/s per core | Works out of the box |

## Session Expiry

Sessions typically last several hours/days. When expired, the miner will tell you:
```
ERROR session expired - re-run: set-cookies
```

Just repeat the cookie extraction process from your browser.

## Tips for VPS

- Use `screen` or `tmux` to keep mining running after disconnect:
  ```bash
  screen -S miner
  node rpow-cli.js mine --engine native --workers $(nproc)
  # Ctrl+A, D to detach
  ```

- Monitor with: `screen -r miner`

## File Structure

```
rpow-cli.js          Main CLI script
rpow-miner-worker.js Node.js mining worker (multi-threaded)
rpow-native-miner.c  C source for native SHA-256 miner
build-native.sh      Build script for native miner
.rpow-session.json   Session state (auto-created, gitignored)
```
