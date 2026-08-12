#!/usr/bin/env bash

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MEMORY_CORE="$REPO_ROOT/MemoryCore"
TASKS="${TOPIC4_TASKS:-$REPO_ROOT/benchmarks/topic4/data/prepared/frozen-50.jsonl}"
DB="${TOPIC4_DB:-/private/tmp/topic4-frozen-50-eval-v3.sqlite}"
WORKSPACE_ROOT="${TOPIC4_WORKSPACE_ROOT:-/private/tmp/topic4-frozen-50-workspaces-v3}"
OUTPUT_ROOT="${TOPIC4_OUTPUT_ROOT:-/private/tmp/topic4-frozen-50-runs-v3}"
TEAM_ID="${TOPIC4_TEAM_ID:-team_topic4_local}"
MODEL="${TOPIC4_MODEL:-custom-local:deepseek-v4-flash}"
CONCURRENCY="${TOPIC4_PER_MODE_CONCURRENCY:-2}"
read -r -a MODES <<< "${TOPIC4_MODES:-no_assets repository_full_context full_context minimal_context}"

[[ -f "$TASKS" ]] || { echo "missing task manifest: $TASKS" >&2; exit 1; }
[[ -f "$DB" ]] || { echo "missing evaluation database: $DB" >&2; exit 1; }
[[ -f "$WORKSPACE_ROOT/workspace-manifest.json" ]] || {
  echo "missing workspace manifest: $WORKSPACE_ROOT/workspace-manifest.json" >&2
  exit 1
}

task_count="$(wc -l < "$TASKS" | tr -d ' ')"
mode_count="${#MODES[@]}"
expected_workspaces="$((task_count * mode_count))"
manifest_task_count="$(jq -r '.tasks' "$WORKSPACE_ROOT/workspace-manifest.json")"
workspace_count="$(jq -r '.workspaces' "$WORKSPACE_ROOT/workspace-manifest.json")"
manifest_modes="$(jq -r '.modes | join(" ")' "$WORKSPACE_ROOT/workspace-manifest.json")"
[[ "$task_count" == "50" ]] || { echo "expected 50 tasks, found $task_count" >&2; exit 1; }
[[ "$manifest_task_count" == "$task_count" ]] || {
  echo "workspace manifest task mismatch: $manifest_task_count != $task_count" >&2
  exit 1
}
[[ "$manifest_modes" == "${MODES[*]}" ]] || {
  echo "workspace manifest modes mismatch: '$manifest_modes' != '${MODES[*]}'" >&2
  exit 1
}
[[ "$workspace_count" == "$expected_workspaces" ]] || {
  echo "expected $expected_workspaces workspaces, found $workspace_count" >&2
  exit 1
}
asset_count="$(sqlite3 "$DB" "select count(*) from meta_assets where team_id = '$TEAM_ID';")"
[[ "$asset_count" -gt 0 ]] || {
  echo "no assets found for team_id=$TEAM_ID in $DB" >&2
  exit 1
}

mkdir -p "$OUTPUT_ROOT/logs" "$OUTPUT_ROOT/databases"

declare -a pids=()
for mode in "${MODES[@]}"; do
  log="$OUTPUT_ROOT/logs/$mode.log"
  mode_db="$OUTPUT_ROOT/databases/$mode.sqlite"
  if [[ ! -f "$mode_db" ]]; then
    sqlite3 "$DB" ".backup '$mode_db'"
  fi
  echo "starting mode=$mode db=$mode_db log=$log"
  (
    cd "$MEMORY_CORE" || exit 1
    pnpm team-assets:eval run \
      --db "$mode_db" \
      --tasks "$TASKS" \
      --workspace-root "$WORKSPACE_ROOT" \
      --output-dir "$OUTPUT_ROOT" \
      --team-id "$TEAM_ID" \
      --mode "$mode" \
      --model "$MODEL" \
      --embedding-provider local \
      --asset-reranker deepseek \
      --token-budget 400 \
      --max-assets 2 \
      --max-turns 30 \
      --timeout-ms 1800000 \
      --provider-attempts 3 \
      --concurrency "$CONCURRENCY" \
      --resume
  ) >"$log" 2>&1 &
  pids+=("$!")
done

terminate_children() {
  kill "${pids[@]}" 2>/dev/null || true
}
trap terminate_children INT TERM

status=0
for index in "${!pids[@]}"; do
  if wait "${pids[$index]}"; then
    echo "completed mode=${MODES[$index]}"
  else
    code=$?
    echo "failed mode=${MODES[$index]} exit=$code log=$OUTPUT_ROOT/logs/${MODES[$index]}.log" >&2
    status=1
  fi
done

exit "$status"
