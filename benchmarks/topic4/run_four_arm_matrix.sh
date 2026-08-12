#!/usr/bin/env bash

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MEMORY_CORE="$REPO_ROOT/MemoryCore"
TASKS="${TOPIC4_TASKS:?set TOPIC4_TASKS to the frozen task JSONL}"
SOURCE_DB="${TOPIC4_DB:?set TOPIC4_DB to the frozen asset database}"
WORKSPACE_ROOT="${TOPIC4_WORKSPACE_ROOT:?set TOPIC4_WORKSPACE_ROOT to the clean workspace root}"
OUTPUT_ROOT="${TOPIC4_OUTPUT_ROOT:?set TOPIC4_OUTPUT_ROOT to a new or resumable output root}"
SOURCE_ELIGIBILITY_MANIFEST="${TOPIC4_SOURCE_ELIGIBILITY_MANIFEST:?set TOPIC4_SOURCE_ELIGIBILITY_MANIFEST}"
TEAM_ID="${TOPIC4_TEAM_ID:-team_topic4_local}"
MODEL="${TOPIC4_MODEL:-custom-local:deepseek-v4-flash}"
CONCURRENCY="${TOPIC4_PER_MODE_CONCURRENCY:-1}"
MAX_TURNS="${TOPIC4_MAX_TURNS:-30}"
read -r -a MODES <<< "${TOPIC4_MODES:-no_assets repository_full_context full_context minimal_context}"

EMBEDDING_PROVIDER="${TOPIC4_EMBEDDING_PROVIDER:-siliconflow}"
EMBEDDING_BASE_URL="${TOPIC4_EMBEDDING_BASE_URL:-https://api.siliconflow.cn/v1}"
EMBEDDING_MODEL="${TOPIC4_EMBEDDING_MODEL:-Qwen/Qwen3-Embedding-8B}"
EMBEDDING_DIMENSIONS="${TOPIC4_EMBEDDING_DIMENSIONS:-2048}"
RERANKER_MODEL="${TOPIC4_RERANKER_MODEL:-Qwen/Qwen3-Reranker-8B}"

[[ -f "$TASKS" ]] || { echo "missing tasks: $TASKS" >&2; exit 1; }
[[ -f "$SOURCE_DB" ]] || { echo "missing database: $SOURCE_DB" >&2; exit 1; }
[[ -f "$SOURCE_ELIGIBILITY_MANIFEST" ]] || {
  echo "missing source eligibility manifest: $SOURCE_ELIGIBILITY_MANIFEST" >&2
  exit 1
}
[[ -f "$WORKSPACE_ROOT/workspace-manifest.json" ]] || {
  echo "missing workspace manifest: $WORKSPACE_ROOT/workspace-manifest.json" >&2
  exit 1
}
[[ -n "${TEAM_ASSET_EMBEDDING_API_KEY:-}" ]] || {
  echo "TEAM_ASSET_EMBEDDING_API_KEY is required" >&2
  exit 1
}
[[ -n "${TEAM_ASSET_RERANKER_API_KEY:-}" ]] || {
  echo "TEAM_ASSET_RERANKER_API_KEY is required" >&2
  exit 1
}

mkdir -p "$OUTPUT_ROOT/logs" "$OUTPUT_ROOT/databases"

declare -a pids=()
for mode in "${MODES[@]}"; do
  mode_db="$OUTPUT_ROOT/databases/$mode.sqlite"
  log="$OUTPUT_ROOT/logs/$mode.log"
  if [[ ! -f "$mode_db" ]]; then
    sqlite3 "$SOURCE_DB" ".backup '$mode_db'"
  fi
  echo "starting mode=$mode log=$log"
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
      --embedding-provider "$EMBEDDING_PROVIDER" \
      --embedding-base-url "$EMBEDDING_BASE_URL" \
      --embedding-model "$EMBEDDING_MODEL" \
      --embedding-dimensions "$EMBEDDING_DIMENSIONS" \
      --relevance-reranker qwen \
      --relevance-reranker-model "$RERANKER_MODEL" \
      --asset-reranker deepseek \
      --token-budget 1200 \
      --max-assets 3 \
      --max-turns "$MAX_TURNS" \
      --timeout-ms 1800000 \
      --provider-attempts 3 \
      --source-eligibility-manifest "$SOURCE_ELIGIBILITY_MANIFEST" \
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
