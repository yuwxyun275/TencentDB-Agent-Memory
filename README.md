# Coding Agent Team Memory

> A team engineering-memory and context platform for coding agents

[简体中文](./README_CN.md) | [Architecture](./docs/production/ARCHITECTURE_CN.md) | [Implementation report](./docs/production/IMPLEMENTATION_REPORT_CN.md) | [Topic 4 design](./docs/topic4/README_CN.md) | [Upstream roadmap](./ROADMAP.md)

Coding Agent Team Memory turns historical development sessions, tool traces, code diffs, test outcomes, and project knowledge into governed engineering assets. It then supplies CodeBuddy CLI with the **smallest sufficient context** for a task and records whether each asset was recalled, selected, injected, used, validated, and shown to contribute.

The project extends the metadata store, asset governance, Gateway, and MemoryProxy foundations of [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory). It was developed as an individual engineering project for the Tencent Rhino-Bird Open Source Talent Program and is not an official Tencent release.

## Architecture

```mermaid
flowchart LR
    SRC["Session / Tool Trace / Diff / Test"] --> COMPILER["Engineering Asset Pipeline"]
    COMPILER --> LEDGER["Evidence Ledger and Revisions"]
    COMPILER --> OUTBOX["MySQL Projection + Outbox"]
    OUTBOX --> STREAM["Redis Streams"]
    STREAM --> WORKER["Idempotent Workers"]
    CB["CodeBuddy CLI"] --> PROXY["MemoryProxy"]
    PROXY --> CORE["Team Assets API"]
    CORE --> CACHE{"Redis Cache"}
    CACHE -->|"hit"| CONTEXT["Minimal Sufficient Context"]
    CACHE -->|"miss / unavailable"| RETRIEVAL["Tenant Filter + Hybrid Retrieval + Rerank"]
    LEDGER --> RETRIEVAL
    RETRIEVAL --> CONTEXT
    CONTEXT --> PROXY

    PROXY -. "W3C Trace Context" .-> OBS["OpenTelemetry / Jaeger / Prometheus / Langfuse"]
    CORE -.-> OBS
    STREAM -.-> OBS
    WORKER -.-> OBS
```

## What is implemented

- **Engineering asset governance:** structured assets derived from sessions, tool calls, diffs, passing tests, and failed attempts, with provenance, scope, revision, permission, and validation metadata.
- **Constrained context decisions:** task routing, BM25, vector retrieval, code-structure matching, LLM reranking, hard compatibility filters, abstention, deduplication, and adaptive token budgets.
- **Runtime evidence orchestration:** JIT retrieval driven by code reads, symbol discovery, and test failures, with stage state and content fingerprints preventing repeated retrieval and injection.
- **Multi-tenant serving:** Team/Project/User boundaries in MySQL, bounded online projections, Redis read-through cache, singleflight, distributed locks, TTL/LRU, and generation invalidation.
- **Reliable asynchronous updates:** transactional outbox, Redis Streams consumer groups, idempotent workers, bounded retries, DLQ, and direct fallback when Streams is unavailable.
- **Auditable attribution and observability:** an asset-to-decision-to-outcome evidence chain and W3C Trace Context across Proxy, Core, Relay, and Worker, exported to OpenTelemetry, Jaeger, Prometheus, and Langfuse.

## Evaluation

Fifty frozen SWE-bench Verified tasks were executed with the same model, repository snapshots, and budgets. Outcomes were independently checked by the SWE-bench Docker harness.

| Strategy | Resolved | Total tokens | Asset-body tokens | Mean tool calls | P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| No assets | 56% | 35.07M | 0 | 27.74 | 501.6s |
| Repository-wide context | 62% | 68.04M | 2.086M | 40.10 | 777.4s |
| Full Top-20 candidates | 68% | 53.20M | 468.7K | 32.36 | 668.6s |
| Minimal context | **68%** | **40.45M** | **7.4K** | **29.90** | **553.2s** |

Against repository-wide context, minimal context reduced total tokens by **40.54%**, asset-body tokens by **99.64%**, P95 latency by **28.84%**, and mean tool calls by **25.44%**, while resolving three more tasks. Against the full Top-20 candidate set, it preserved the same 68% completion rate with **23.95%** fewer total tokens.

This single paired run supports the efficiency conclusion, but it is not sufficient to attribute the full difference against the no-asset baseline to asset content. See the [Frozen50 report](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md) for the statistical and attribution boundaries.

### Capacity and fallback

Synthetic assets are used only for serving-capacity tests, not retrieval-quality claims.

| Scenario | Result |
| --- | --- |
| Redis hot path, 100k assets, concurrency 50 | 8.8K QPS, P95 2.08ms, 97.61% recorded hit rate |
| MySQL candidate projection, 100k assets, concurrency 50 | 143 QPS, P95 465.94ms, zero errors |
| Redis cache forced unavailable | 1,000/1,000 requests fell back successfully |
| Four-service trace | Proxy, Core, Relay, and Worker shared one trace ID; Jaeger returned 8 spans |

Raw reports are versioned under [`benchmarks/production/results`](./benchmarks/production/results).

## Quick start

```bash
cp deploy/production/.env.example deploy/production/.env
docker compose \
  --env-file deploy/production/.env \
  -f deploy/production/docker-compose.platform.yml \
  up -d --build
```

Local endpoints:

- MemoryProxy: <http://127.0.0.1:18096>
- MemoryCore: <http://127.0.0.1:18420>
- Jaeger: <http://127.0.0.1:16686>
- Prometheus: <http://127.0.0.1:19090>

Langfuse is an optional observability backend. See [`deploy/production/langfuse/README.md`](./deploy/production/langfuse/README.md).

Core verification:

```bash
cd MemoryCore
npm install
npm test
npm run build:plugin
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

## Current boundaries

- MySQL, Redis, Redis Streams, four-service tracing, and fallback paths have been validated with local Docker Compose.
- Kubernetes manifests include HPA, PDB, and health checks, but recovery time and availability have not been measured on a real cluster.
- The 100k-asset corpus is synthetic capacity data and does not replace real-team retrieval evaluation.
- Public evaluation results are not Tencent internal benchmark or production-traffic results.

## Upstream and license

This repository preserves the commit history and MIT License of [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory). The personal extension focuses on engineering assets for coding agents, constrained context decisions, CodeBuddy integration, multi-tenant retrieval, reliable asynchronous updates, observability, and evaluation.

This is an independently maintained experimental version, not an official TencentDB Agent Memory release.
