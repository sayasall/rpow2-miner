# RPOW2 CLI Miner

CLI miner for [rpow2.com](https://rpow2.com) — mines RPOW tokens using SHA-256 Proof-of-Work on your VPS/server.

**Authentication:** Uses browser session cookies (no captcha needed on CLI). Supports **multiple accounts** out of the box.

## Quick Start (Single Account)

```bash
# 1. Clone
git clone https://github.com/mrfunntastiic/rpow2-miner.git
cd rpow2-miner

# 2. Build native miner (10-50x faster than Node.js)
chmod +x build-native.sh
./build-native.sh

# 3. Set your session cookies (see "How to Get Session Cookies" below)
node rpow-cli.js set-cookies

# 4. Start mining!
node rpow-cli.js mine
```

## Quick Start (Multi-Account)

```bash
# 1. Add accounts (one entry per browser login)
node rpow-cli.js accounts add alice --cookies "connect.sid=s%3A...; other=..."
node rpow-cli.js accounts add bob   --cookies "connect.sid=s%3A...; other=..."

# 2. Verify all sessions
node rpow-cli.js accounts list
node rpow-cli.js me --all

# 3. Mine all accounts round-robin (1 mint per account per round)
node rpow-cli.js mine --all

# Or mine a subset
node rpow-cli.js mine --accounts alice,bob --count 10
```

Each account is stored in `accounts/<name>.json` (cookies + per-account challenge state). The directory is gitignored — never commit your cookies.

## How to Get Session Cookies

Since rpow2.com uses Cloudflare Turnstile captcha for login, you need to login once in your browser and copy the session cookies for each account:

1. Open **https://rpow2.com** in your browser
2. Login with your email (complete the captcha in browser)
3. Open **DevTools** (F12) → **Network** tab
4. Click on any request going to `api.rpow2.com`
5. In the request headers, find and copy the **Cookie** header value
6. Run on your VPS:

```bash
# Single account (legacy file .rpow-session.json):
node rpow-cli.js set-cookies --cookies "connect.sid=s%3Axxx...; other=value"

# Multi-account (preferred):
node rpow-cli.js accounts add alice --cookies "connect.sid=s%3Axxx...; other=value"
```

You can also pass cookies via a file:

```bash
node rpow-cli.js accounts add alice --cookies-file ./cookies/alice.txt
```

Or run interactively (omit `--cookies`/`--cookies-file`) and paste when prompted.

## Account Management

| Command | Description |
|---------|-------------|
| `accounts list` | List all accounts and which one is the default |
| `accounts add <name> [--cookies "..."]` | Create a new account from cookies |
| `accounts add <name> --cookies-file PATH` | Create account, read cookies from file |
| `accounts remove <name>` | Delete an account's state file |
| `accounts use <name>` | Set the default account |
| `accounts current` | Show the current/default account |
| `accounts import-legacy <name>` | Migrate `.rpow-session.json` into `accounts/<name>.json` |

`--account NAME` works as a global flag on **any** command (`me`, `mine`, `send`, `activity`, `logout`, `set-cookies`, …) to act on a specific account without changing the default:

```bash
node rpow-cli.js me      --account alice
node rpow-cli.js mine    --account alice --count 5
node rpow-cli.js send    --account alice --to friend@example.com --amount 1
node rpow-cli.js logout  --account alice
```

If `--account` is omitted, the CLI uses (in order): the default account, otherwise the legacy `.rpow-session.json` file.

## Commands

| Command | Description |
|---------|-------------|
| `set-cookies [--account NAME]` | Set/refresh session cookies for the selected account |
| `me [--account NAME] [--all]` | Check session & balance (single or all accounts) |
| `mine [--account NAME]` | Start mining (runs until stopped) |
| `mine --count 10` | Mine exactly 10 tokens (per-account target) |
| `mine --all` | Round-robin mine across **all** configured accounts |
| `mine --accounts a,b,c` | Round-robin mine across the listed accounts |
| `send [--account NAME] --to email --amount N` | Send tokens |
| `ledger` | View public ledger |
| `activity [--account NAME]` | View account activity |
| `logout [--account NAME]` | Clear session |

## Mining Options

```bash
node rpow-cli.js mine \
  --engine native \       # native (C) or node (JS) - native is ~50x faster
  --workers 4 \           # CPU threads (default: auto-detect)
  --count 100 \           # Per-account target (default: unlimited)
  --log-every-ms 1000     # Progress log interval
```

For multi-account mining (`--all` / `--accounts`), each account runs sequentially with its own challenge and full worker pool. `--count N` becomes the **per-account** target.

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

For multi-account runs the expired account is automatically deactivated and the loop continues with the rest. Refresh that account's cookies with:

```bash
node rpow-cli.js set-cookies --account alice --cookies "..."
```

## Tips for VPS

- Use `screen` or `tmux` to keep mining running after disconnect:
  ```bash
  screen -S miner
  node rpow-cli.js mine --all --engine native --workers $(nproc)
  # Ctrl+A, D to detach
  ```

- Monitor with: `screen -r miner`

- For maximum throughput across many accounts on a multi-core box, run **one process per account** in separate `screen`/`tmux` windows instead of `--all` (each gets full CPU):
  ```bash
  node rpow-cli.js mine --account alice &
  node rpow-cli.js mine --account bob   &
  ```

## File Structure

```
rpow-cli.js              Main CLI script
rpow-miner-worker.js     Node.js mining worker (multi-threaded)
rpow-native-miner.c      C source for native SHA-256 miner
build-native.sh          Build script for native miner
.rpow-session.json       Legacy single-account session state (auto-created, gitignored)
accounts/                Multi-account sessions (gitignored)
  alice.json             Per-account state (cookies + last challenge)
  bob.json
  .config.json           Tracks default account
```
