#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
(cd agent && bun install --frozen-lockfile)
(cd portal/server && bun install --frozen-lockfile)
