#!/usr/bin/env bash
# Every measurement of reports/03-performance-1.md and 04-performance-2.md, each on a re-created stack
# (down -v + seed --size large). Output: one JSON file per step in $OUT (default scripts/bench/results/raw).
#   STEPS="a b c d o" (default "a b c d"); o = open loop at round 1's request rate, x2.
set -euo pipefail
cd "$(dirname "$0")/../.."
OUT="${OUT:-scripts/bench/results/raw}"
mkdir -p "$OUT"
R="node scripts/bench/run.mjs"
analyze_job_items() { scripts/bench/compose.sh exec -T db psql -U postgres -d bulk -qc 'ANALYZE job_items'; }
step() { local name="$1"; shift; echo "== $name"; "$@" > "$OUT/$name.json"; }

STEPS="${STEPS:-a b c d}"
for s in $STEPS; do case "$s" in
  a)
    for i in 1 2; do
      step "fresh-a-paced-$i" $R fresh --rows-per-sec 2000; step "a-paced-$i" $R bulk
      step "fresh-a-raw-$i" $R fresh --rows-per-sec 0;      step "a-raw-$i" $R bulk
    done
    # Same job when job_items statistics come from an earlier, finished job (normal state after a workspace's first job).
    for run in stale stale2; do for rps in 2000 0; do
      step "fresh-a-$run-$rps" $R fresh --rows-per-sec $rps; step "tiny-a-$run-$rps" $R tiny; analyze_job_items
      step "a-$run-$rps" $R bulk
    done; done ;;
  b)
    for rps in 2000 0; do for i in 1 2; do
      step "fresh-b-$rps-$i" $R fresh --rows-per-sec $rps
      step "b-baseline-$rps-$i" $R load --mode baseline --vus 8 --seconds 30
      step "b-during-$rps-$i" $R load --mode during --vus 8
    done; done ;;
  c)
    for i in 1 2; do step "fresh-c-$i" $R fresh --rows-per-sec 2000; step "c-kill-$i" $R kill --at 0.6 --down-ms 5000; done ;;
  d)
    # EXPLAIN on untouched data (its selection case needs the deals still in the filter stage). Its rolled-back
    # inserts leave dead space in job_items, so sizes are taken on a second fresh stack after one job.
    step "fresh-d" $R fresh --rows-per-sec 2000; step "d-explain" $R explain
    step "fresh-d2" $R fresh --rows-per-sec 2000; step "d-bulk" $R bulk; step "d-sizes" $R sizes ;;
  o)
    for i in 1 2; do
      step "fresh-o-$i" $R fresh --rows-per-sec 2000
      step "o-baseline-$i" $R openloop --mode baseline --seconds 30
      step "o-during-$i" $R openloop --mode during
    done ;;
esac; done
