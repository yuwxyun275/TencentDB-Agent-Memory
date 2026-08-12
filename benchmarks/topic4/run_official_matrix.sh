#!/usr/bin/env bash

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PREDICTIONS_ROOT="${TOPIC4_OUTPUT_ROOT:-/private/tmp/topic4-frozen-50-runs-v3}"
REPORT_DIR="${TOPIC4_REPORT_DIR:-$REPO_ROOT/benchmarks/topic4}"
PYTHON="${TOPIC4_SWEBENCH_PYTHON:-/private/tmp/topic4-swebench-venv/bin/python}"
DATASET="${TOPIC4_SWEBENCH_DATASET:-SWE-bench/SWE-bench_Verified}"
SPLIT="${TOPIC4_SWEBENCH_SPLIT:-test}"
NAMESPACE="${TOPIC4_SWEBENCH_NAMESPACE:-swebench}"
TIMEOUT="${TOPIC4_HARNESS_TIMEOUT_SECONDS:-1800}"
MAX_WORKERS="${TOPIC4_HARNESS_WORKERS_PER_MODE:-1}"
CACHE_LEVEL="${TOPIC4_HARNESS_CACHE_LEVEL:-env}"
RUN_SUFFIX="${TOPIC4_RUN_SUFFIX:-v3}"
EXPECTED_TASKS="${TOPIC4_EXPECTED_TASKS:-50}"
HARNESS_LOCK_DIR="${TOPIC4_HARNESS_LOCK_DIR:-/private/tmp/topic4-swebench-harness.lock}"
read -r -a MODES <<< "${TOPIC4_MODES:-no_assets repository_full_context full_context minimal_context}"

acquire_harness_lock() {
  while ! mkdir "$HARNESS_LOCK_DIR" 2>/dev/null; do
    owner="$(cat "$HARNESS_LOCK_DIR/pid" 2>/dev/null || true)"
    if [[ "$owner" =~ ^[0-9]+$ ]] && ! kill -0 "$owner" 2>/dev/null; then
      rm -f "$HARNESS_LOCK_DIR/pid"
      rmdir "$HARNESS_LOCK_DIR" 2>/dev/null || true
      continue
    fi
    echo "waiting for official Harness lock: $HARNESS_LOCK_DIR owner=${owner:-unknown}"
    sleep 2
  done
  printf '%s\n' "$$" > "$HARNESS_LOCK_DIR/pid"
}

release_harness_lock() {
  rm -f "$HARNESS_LOCK_DIR/pid"
  rmdir "$HARNESS_LOCK_DIR" 2>/dev/null || true
}

acquire_harness_lock
trap release_harness_lock EXIT

[[ -x "$PYTHON" ]] || { echo "missing SWE-bench Python: $PYTHON" >&2; exit 1; }
mkdir -p "$REPORT_DIR/harness-logs"

for mode in "${MODES[@]}"; do
  predictions="$PREDICTIONS_ROOT/$mode/predictions.jsonl"
  results="$PREDICTIONS_ROOT/$mode/results.jsonl"
  [[ -f "$predictions" ]] || { echo "missing predictions: $predictions" >&2; exit 1; }
  [[ -f "$results" ]] || { echo "missing runner results: $results" >&2; exit 1; }
  count="$(wc -l < "$predictions" | tr -d ' ')"
  [[ "$count" == "$EXPECTED_TASKS" ]] || {
    echo "expected $EXPECTED_TASKS predictions for $mode, found $count" >&2
    exit 1
  }
  valid_count="$(jq -r 'select(.status == "pending_official_validation" or .status == "completed") | .instance_id' "$results" | sort -u | wc -l | tr -d ' ')"
  [[ "$valid_count" == "$EXPECTED_TASKS" ]] || {
    echo "refusing official evaluation: $mode has only $valid_count provider-clean runs" >&2
    exit 1
  }
done

for mode in "${MODES[@]}"; do
  predictions="$PREDICTIONS_ROOT/$mode/predictions.jsonl"
  run_id="topic4-${EXPECTED_TASKS}-${mode//_/-}-$RUN_SUFFIX"
  log="$REPORT_DIR/harness-logs/$run_id.log"
  echo "started mode=$mode log=$log"
  (
    cd "$REPORT_DIR" || exit 1
    "$PYTHON" -m swebench.harness.run_evaluation \
      -d "$DATASET" \
      -s "$SPLIT" \
      -p "$predictions" \
      --max_workers "$MAX_WORKERS" \
      --timeout "$TIMEOUT" \
      --cache_level "$CACHE_LEVEL" \
      --namespace "$NAMESPACE" \
      -id "$run_id"
  ) >"$log" 2>&1
  code=$?
  if [[ "$code" -ne 0 ]]; then
    echo "failed mode=$mode exit=$code" >&2
    exit "$code"
  fi
  echo "completed mode=$mode"
done

exit 0
