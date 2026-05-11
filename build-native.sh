#!/usr/bin/env sh
set -eu

cd "$(dirname "$0")"

cc_bin="${CC:-cc}"

if ! command -v "$cc_bin" >/dev/null 2>&1; then
  echo "ERROR: C compiler not found: $cc_bin" >&2
  echo "" >&2
  echo "Install with:" >&2
  echo "  Ubuntu/Debian: sudo apt install build-essential" >&2
  echo "  CentOS/RHEL:   sudo yum groupinstall 'Development Tools'" >&2
  echo "  macOS:         xcode-select --install" >&2
  exit 1
fi

echo "Compiling native SHA-256 miner..."
"$cc_bin" -O3 -march=native -pthread rpow-native-miner.c -o rpow-native-miner
chmod +x rpow-native-miner

echo "Done! Native miner built: ./rpow-native-miner"
echo ""
echo "Now run: node rpow-cli.js mine --engine native"
