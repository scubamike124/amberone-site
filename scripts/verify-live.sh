#!/usr/bin/env bash
# Read-only verification of a deployed AmberOne site: see scripts/verify-live.mjs for what it checks. Needs Node 22+.
#   scripts/verify-live.sh [BASE_URL] [--round2] [--static-only] [--local DIR]
set -euo pipefail
exec node "$(dirname "${BASH_SOURCE[0]}")/verify-live.mjs" "$@"
