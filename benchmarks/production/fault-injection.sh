#!/usr/bin/env bash
set -euo pipefail

NAMESPACE="${NAMESPACE:-tdai-memory}"
DEPLOYMENT="${DEPLOYMENT:-team-assets-core}"
BASE_URL="${BASE_URL:-http://127.0.0.1:8420}"
OUTPUT="${OUTPUT:-team-assets-fault-report.json}"
INTERVAL="${INTERVAL:-0.2}"
TIMEOUT_SECONDS="${TIMEOUT_SECONDS:-60}"

curl -fsS "$BASE_URL/health" >/dev/null
pod=$(kubectl -n "$NAMESPACE" get pod -l "app=$DEPLOYMENT" -o jsonpath='{.items[0].metadata.name}')
started_ms=$(node -e 'console.log(Date.now())')
kubectl -n "$NAMESPACE" delete pod "$pod" --wait=false >/dev/null

failed=0
recovered=0
deadline=$((SECONDS + TIMEOUT_SECONDS))
while (( SECONDS < deadline )); do
  if curl -fsS --max-time 1 "$BASE_URL/health" >/dev/null 2>&1; then
    recovered=1
    break
  fi
  failed=$((failed + 1))
  sleep "$INTERVAL"
done
ended_ms=$(node -e 'console.log(Date.now())')

node -e '
const fs=require("fs");
const report={
  protocol:"team-assets-fault-injection-v1",
  generatedAt:new Date().toISOString(),
  fault:"delete_one_core_pod",
  namespace:process.argv[1], deployment:process.argv[2], deletedPod:process.argv[3],
  recovered:process.argv[4]==="1", failedProbes:Number(process.argv[5]),
  observedDowntimeMs:Number(process.argv[7])-Number(process.argv[6])
};
fs.writeFileSync(process.argv[8],JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify(report,null,2));
if(!report.recovered) process.exit(1);
' "$NAMESPACE" "$DEPLOYMENT" "$pod" "$recovered" "$failed" "$started_ms" "$ended_ms" "$OUTPUT"
