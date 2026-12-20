#!/usr/bin/env bash
# Runs docker compose with the benchmark override and project name (default bsmperf1).
# BENCH_EXTRA_COMPOSE adds one more override file (e.g. scripts/bench/docker-compose.autoexplain.yml).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FILES=(-f "$ROOT/docker-compose.yml" -f "$ROOT/scripts/bench/docker-compose.bench.yml")
if [[ -n "${BENCH_EXTRA_COMPOSE:-}" ]]; then FILES+=(-f "$ROOT/$BENCH_EXTRA_COMPOSE"); fi
exec docker compose -p "${BENCH_PROJECT:-bsmperf1}" "${FILES[@]}" "$@"
