#!/bin/bash
# One command to set up agent-talk on a Mac: makes sure Bun is installed, then hands over to setup.ts,
# which checks every other piece and offers options for anything missing.
#
#   ./setup.sh            (arguments are passed on, e.g. ./setup.sh --check or ./setup.sh --dry-run)
set -euo pipefail
cd "$(dirname "$0")"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "agent-talk needs macOS on Apple Silicon." >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "agent-talk runs on Bun. Install Homebrew (https://brew.sh) or Bun (https://bun.sh), then run ./setup.sh again." >&2
    exit 1
  fi
  read -r -p "Bun is not installed. Install it with Homebrew now? [Y/n] " answer
  [[ "${answer:-y}" =~ ^[Yy] ]] || { echo "Install Bun (https://bun.sh), then run ./setup.sh again." >&2; exit 1; }
  brew install oven-sh/bun/bun
fi

bun install --frozen-lockfile >/dev/null
exec bun setup.ts "$@"
