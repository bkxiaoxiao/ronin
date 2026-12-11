#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."

if ! command -v node >/dev/null 2>&1; then
  printf 'FitApp setup requires Node.js 24 on PATH.\n' >&2
  exit 1
fi

if ! node_version=$(node --version); then
  printf 'FitApp setup could not run node --version.\n' >&2
  exit 1
fi

if [[ "$node_version" != v24.* ]]; then
  printf 'FitApp setup requires Node.js 24. Found %s.\n' "$node_version" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  printf 'FitApp setup requires npm on PATH.\n' >&2
  exit 1
fi

npm ci --include=dev --include=optional
npm run build
