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

# --check, --dry-run and --yes never install anything, Bun included. Flags are read first, in any order.
safe=0 dry=0
for a in "$@"; do
  [[ "$a" == "--check" || "$a" == "--dry-run" || "$a" == "--yes" ]] && safe=1
  [[ "$a" == "--dry-run" ]] && dry=1
done

if ! command -v bun >/dev/null 2>&1; then
  if [[ "$safe" -eq 1 ]]; then
    echo "Bun is not installed (setup would offer: brew install oven-sh/bun/bun). Install it, then run ./setup.sh again." >&2
    exit 1
  fi
  if ! command -v brew >/dev/null 2>&1; then
    echo "agent-talk runs on Bun. Install Homebrew (https://brew.sh) or Bun (https://bun.sh), then run ./setup.sh again." >&2
    exit 1
  fi
  read -r -p "Bun is not installed. Install it with Homebrew now? [Y/n] " answer
  case "${answer:-y}" in y|Y|yes|Yes|YES) ;; *) echo "Install Bun (https://bun.sh), then run ./setup.sh again." >&2; exit 1 ;; esac
  brew install oven-sh/bun/bun
fi

# Nothing is installed under --check, --dry-run or --yes, project dependencies included (setup.ts needs none).
if [[ "$safe" -eq 1 ]]; then
  [[ "$dry" -eq 1 ]] && echo "  $ bun install --frozen-lockfile    (skipped in a dry run)"
  exec bun setup.ts "$@"
fi
bun install --frozen-lockfile >/dev/null
exec bun setup.ts "$@"
