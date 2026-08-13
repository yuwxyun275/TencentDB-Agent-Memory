<div align="center">

<img src="./assets/images/team-memory-hero.jpg" alt="Coding Agent Team Memory: governed engineering evidence compressed into precise context for a coding agent" width="100%">

<br>

# Coding Agent Team Memory

### Production-oriented engineering memory and context orchestration for coding agents

<p>
  <a href="./README.md"><img alt="English README" src="https://img.shields.io/badge/English-README-2563EB?style=for-the-badge"></a>
  <a href="./README_CN.md"><img alt="简体中文 README" src="https://img.shields.io/badge/简体中文-README-E11D48?style=for-the-badge"></a>
</p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="MySQL" src="https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white">
  <img alt="Redis" src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white">
  <img alt="OpenTelemetry" src="https://img.shields.io/badge/OpenTelemetry-enabled-7B61FF?logo=opentelemetry&logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-16A34A">
</p>

<p>
  <img alt="Frozen50 resolved" src="https://img.shields.io/badge/Frozen50-68%25_resolved-22C55E?style=flat-square">
  <img alt="Token reduction" src="https://img.shields.io/badge/Total_Tokens-↓_40.54%25-06B6D4?style=flat-square">
  <img alt="Redis QPS" src="https://img.shields.io/badge/Redis_Hot_Path-8.8K_QPS-F97316?style=flat-square">
  <img alt="Fallback result" src="https://img.shields.io/badge/Fallback-1000%2F1000-EC4899?style=flat-square">
</p>

**Turn development history into governed engineering assets, then deliver the smallest sufficient context to CodeBuddy CLI with traceable evidence and safe fallbacks.**

<sub>Governed, budget-aware, evidence-native. More than another vector-search demo.</sub>

[Why](#why-this-project) · [Architecture](#system-architecture) · [Capabilities](#core-capabilities) · [Benchmarks](#evaluation) · [Quick Start](#quick-start) · [Documentation](#documentation)

</div>

---

## Overview

Coding agents rarely fail because no information exists. They fail because the right evidence is buried in old sessions, mixed with stale or incompatible knowledge, or injected at the wrong time with excessive token cost.

Coding Agent Team Memory is an external engineering-memory and context control plane for CodeBuddy CLI. It converts historical development sessions, tool traces, code diffs, test outcomes, and project knowledge into versioned assets, retrieves only compatible evidence under explicit token and latency budgets, and records whether an asset was recalled, selected, injected, used, validated, and ultimately contributed to the result.

The system extends the metadata store, asset governance, Gateway, and MemoryProxy foundations of [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory). CodeBuddy remains the execution agent; this project supplies and audits additional engineering context without modifying the model itself.

> This repository is an independently maintained engineering version developed through the Tencent Rhino-Bird Open Source Talent Program. It is not an official Tencent release.

## Results at a Glance

<table>
  <tr>
    <td align="center"><strong>68%</strong><br>Frozen50 resolved<br><sub>minimal context</sub></td>
    <td align="center"><strong>↓ 40.54%</strong><br>total tokens<br><sub>vs. repository-wide context</sub></td>
    <td align="center"><strong>8.8K QPS</strong><br>Redis hot path<br><sub>100k assets, concurrency 50</sub></td>
    <td align="center"><strong>1,000 / 1,000</strong><br>successful fallbacks<br><sub>Redis forced unavailable</sub></td>
  </tr>
</table>

The coding-task numbers come from 50 frozen SWE-bench Verified tasks evaluated with identical model, repository snapshots, and execution budgets. The serving numbers come from deterministic synthetic capacity tests and are not used as retrieval-quality evidence.

## How It Works

<div align="center">
  <img src="./assets/images/team-memory-flow.gif" alt="Animated flow from engineering evidence to verified CodeBuddy outcomes" width="100%">
  <br>
  <sub>Animated request path: evidence moves forward into minimal context; test outcomes flow back into asset revision.</sub>
</div>

<table>
  <tr>
    <td width="33%" valign="top"><strong>Governed, not merely embedded</strong><br><sub>Every asset carries provenance, scope, permissions, revision lineage, and validation state.</sub></td>
    <td width="33%" valign="top"><strong>Budgeted, not bulk-prompted</strong><br><sub>Compatibility filters and adaptive budgets decide when zero, one, or several assets are actually justified.</sub></td>
    <td width="33%" valign="top"><strong>Verified, not self-reported</strong><br><sub>Retrieval, use, validation, and contribution remain separate states backed by code and test evidence.</sub></td>
  </tr>
</table>

## Why This Project

| Engineering problem | System response |
| --- | --- |
| Full-history prompts create context inflation and distract the agent | Budgeted hybrid retrieval and minimal-context assembly |
| Retrieved content may be stale, unauthorized, or incompatible | Tenant, repository, version, time, and commit-lineage filters |
| Retrieval does not prove that an asset affected the result | Asset-to-decision-to-change-to-outcome evidence chain |
| New evidence appears only after files are read or tests fail | Event-driven JIT retrieval using runtime evidence |
| Cache or queue failures should not block coding tasks | Fail-open base-path fallback and bounded degradation |
| Team assets evolve continuously | Transactional outbox, idempotent workers, revisions, and invalidation |

## System Architecture

```mermaid
flowchart LR
    subgraph Sources["Engineering Evidence"]
        SESSION["Development Sessions"]
        TRACE["Tool Traces"]
        DIFF["Code Diffs"]
        TEST["Tests and Failures"]
        DOC["Code and Documents"]
    end

    subgraph Control["Asset Control Plane"]
        COMPILER["Asset Extraction and Validation"]
        LEDGER["Evidence Ledger and Revisions"]
        OUTBOX["MySQL Projection and Outbox"]
        STREAM["Redis Streams"]
        WORKER["Idempotent Workers"]
    end

    subgraph Online["Online Context Data Plane"]
        PROXY["MemoryProxy"]
        CORE["Team Assets API"]
        CACHE{"Redis Read-through Cache"}
        RETRIEVAL["Tenant Filter + Hybrid Retrieval + Rerank"]
        CONTEXT["Minimal Sufficient Context"]
    end

    SESSION --> COMPILER
    TRACE --> COMPILER
    DIFF --> COMPILER
    TEST --> COMPILER
    DOC --> COMPILER
    COMPILER --> LEDGER
    COMPILER --> OUTBOX
    OUTBOX --> STREAM --> WORKER
    WORKER --> LEDGER

    CODEBUDDY["CodeBuddy CLI"] --> PROXY --> CORE --> CACHE
    CACHE -->|"hit"| CONTEXT
    CACHE -->|"miss or unavailable"| RETRIEVAL
    LEDGER --> RETRIEVAL --> CONTEXT --> PROXY

    PROXY -. "W3C Trace Context" .-> OBS["OpenTelemetry + Jaeger + Prometheus + Langfuse"]
    CORE -.-> OBS
    STREAM -.-> OBS
    WORKER -.-> OBS
```

The architecture separates three responsibilities:

1. **Control plane:** compiles evidence into governed, versioned, reviewable assets.
2. **Data plane:** serves tenant-safe candidates and assembles minimal context under online budgets.
3. **Evaluation plane:** links assets to agent decisions, code changes, tests, cost, and final outcomes.

## End-to-End Asset Lifecycle

```mermaid
flowchart LR
    SOURCE["Source Evidence"] --> CANDIDATE["Candidate Asset"]
    CANDIDATE --> REVIEW["Validation and Governance"]
    REVIEW --> RECALLED["Recalled"]
    RECALLED --> SELECTED["Selected"]
    SELECTED --> INJECTED["Injected"]
    INJECTED --> USED["Used in Decision or Change"]
    USED --> VALIDATED["Validated by Test or Checker"]
    VALIDATED --> CONTRIBUTED["Contribution Confirmed"]
    VALIDATED --> FEEDBACK["Revision, Decay, or Correction"]
    FEEDBACK --> REVIEW
```

An asset is not reported as "used" merely because it was retrieved. It must be linked to a concrete decision, code change, tool action, or validation step. Positive contribution requires an independently verifiable outcome or a controlled counterfactual comparison.

## One Request, Step by Step

Assume CodeBuddy receives a bug report containing a failing test, a repository snapshot, and a suspected path:

1. **Task envelope:** MemoryProxy extracts the user query and attaches tenant, project, repository, branch, version, paths, token budget, and task ID.
2. **Authorization and compatibility:** MemoryCore rejects assets outside the Team/Project/User boundary or incompatible with the repository snapshot and source time.
3. **Three-pool recall:** the retriever searches current-project assets, approved shared assets, and cross-project abstractions with BM25 and optional embeddings.
4. **Ranking and abstention:** lexical, semantic, path, code-graph, symptom, trust, freshness, and historical-effect features are combined; weak candidates are rejected rather than injected.
5. **Budgeted assembly:** the adaptive policy chooses a tier, token budget, and maximum asset count. The context builder keeps only evidence-aligned action deltas and source references.
6. **CodeBuddy injection:** MemoryProxy appends the package to the stable task-context slot and emits `injected` lifecycle events for the selected asset revisions.
7. **Runtime refinement:** code reads, symbol discovery, or new test failures may trigger a bounded JIT lookup when the evidence fingerprint materially changes.
8. **Outcome feedback:** tool actions, code changes, and tests are linked back to asset IDs. Validated results update attribution and can create a revision candidate, never an unreviewed authoritative asset.

## What an Asset Contains

The asset registry separates a concise claim from its evidence and runtime playbook:

```json
{
  "kind": "failure_pattern",
  "title": "Invalidate session cache after auth-state updates",
  "claim": "Authentication state changes must invalidate derived session cache entries.",
  "applicability": {
    "scopeLevel": "project",
    "repositories": ["example/auth-service"],
    "paths": ["src/auth", "src/session"],
    "versions": ["v2.x"],
    "risks": ["Do not reuse across incompatible cache backends"]
  },
  "playbook": {
    "symptoms": ["stale authorization after credential refresh"],
    "steps": ["update state", "invalidate cache", "re-read session"],
    "tests": ["session cache invalidation regression test"],
    "avoid": ["global cache flush"]
  },
  "sourceEventIds": ["session-17:event-42"],
  "evidenceState": "test_validated"
}
```

The exact schema also supports historical accepted-change evidence, mechanism signatures, regression intersections, permissions, source lineage, and revision metadata. The example above is illustrative; evaluation assets keep their original source references.

## Retrieval and Decision Pipeline

| Stage | Input | Decision | Observable output |
| --- | --- | --- | --- |
| Task routing | Query, paths, symbols, errors, task type | Select relevant asset pools and feature weights | Parsed task signals |
| Hard gate | Tenant, repository, version, commit, source time | Reject unauthorized or incompatible assets | Rejection reasons |
| Hybrid recall | BM25, embeddings, code graph | Build a broad but bounded candidate set | Pool rank and RRF score |
| Semantic ranking | Candidate summaries and task signals | Rank relevance without claiming usefulness | Ranker score and usage |
| Actionability judgment | Novel evidence and proposed action change | Select, abstain, or reject | Confidence, utility type, reason |
| Context assembly | Selected revisions and token budget | Compress to evidence-aligned action deltas | Markdown package and token estimate |

The online path records a `selectionFunnel` from recalled candidates through every gate. This makes low recall, aggressive filtering, reranker errors, and budget pressure distinguishable instead of collapsing them into one final top-k.

## Runtime JIT Retrieval

Initial task text is often insufficient. The runtime gate therefore watches evidence produced by the agent itself:

```mermaid
stateDiagram-v2
    [*] --> InitialContext
    InitialContext --> Exploring: code or symbol read
    Exploring --> Diagnosing: stable error signature
    Diagnosing --> JITLookup: evidence strong + fingerprint changed
    JITLookup --> ContextUpdated: compatible non-duplicate asset found
    JITLookup --> Diagnosing: abstain or no new evidence
    ContextUpdated --> Validating: patch or test execution
    Validating --> Diagnosing: new failure mechanism
    Validating --> [*]: tests complete
```

The gate limits lookup count, requires stage-specific evidence strength, and fingerprints evidence plus injected asset revisions. Repeated error text therefore does not create repeated retrieval or duplicate context growth.

## Failure and Degradation Semantics

| Failure | Behavior | Why it is safe |
| --- | --- | --- |
| Embedding provider unavailable | Continue with BM25 in every retrieval pool | Semantic retrieval is optional, lexical evidence remains available |
| Semantic reranker unavailable | Minimal strategy abstains from uncertain injection | Wrong context is riskier than no extra context |
| Redis cache unavailable | Fall back to bounded MySQL/base retrieval | Cache is an accelerator, not the source of truth |
| Redis Streams publish fails | Relay invokes direct fallback and records the outcome | Asset update remains observable and recoverable |
| Worker processing fails | Bounded retry, pending recovery, then DLQ | Poison events do not block the consumer group |
| Memory service unavailable | CodeBuddy continues without optional team context | The coding task remains the primary availability boundary |

## Observability Model

One trace ID connects `MemoryProxy → MemoryCore → MySQL/Redis → Outbox Relay → Worker`. Spans and metrics record tenant-safe identifiers, cache status, candidate counts, selected assets, token estimates, policy tier, fallback path, queue outcome, and latency. Jaeger answers *where time was spent*, Prometheus answers *whether the service is healthy*, and optional Langfuse traces the AI-specific ranking and context decisions.

## Core Capabilities

### Governed engineering memory

- Extracts symptoms, implementation steps, failed attempts, validation methods, risk boundaries, and source spans from development evidence.
- Tracks repository, path, version, permission, applicability, validation state, and revision lineage.
- Supports candidate review, correction, conflict detection, supersession, expiration, and audit history.

### Constrained context decisions

- Combines task routing, BM25, vector retrieval, code-structure matching, and semantic reranking.
- Applies hard compatibility filters before ranking to prevent cross-tenant, cross-repository, and version-invalid reuse.
- Uses confidence gates, strict abstention, deduplication, and adaptive token budgets instead of always returning a fixed top-k.

### Event-driven runtime orchestration

- Builds a runtime evidence state from code reads, symbol discovery, test failures, and execution stage.
- Triggers JIT retrieval only when evidence becomes strong and materially changes.
- Uses asset version, phase state, and content fingerprints to prevent stale replacement, repeated retrieval, and duplicate injection.

### Multi-tenant online serving

- Enforces Team, Project, and User boundaries in MySQL candidate projections.
- Uses Redis read-through caching, singleflight, distributed locks, TTL/LRU, and generation-based invalidation.
- Preserves a bounded MySQL/base retrieval path when Redis is cold or unavailable.

### Reliable asynchronous updates

- Connects MySQL transactional outbox to Redis Streams consumer groups.
- Implements idempotent consumption, bounded retries, pending-entry recovery, dead-letter handling, and direct fallback.
- Keeps asset revisions and online indexes synchronized without coupling ingestion latency to task execution.

### Attribution and observability

- Records the lifecycle from recall through contribution and links assets to code changes, tool calls, and tests.
- Propagates one W3C trace context across Proxy, Core, HTTP, Outbox, Relay, and Worker boundaries.
- Exposes infrastructure traces and metrics through OpenTelemetry, Jaeger, and Prometheus, with optional Langfuse AI traces.

## Evaluation

### Protocol

- **Tasks:** 50 frozen SWE-bench Verified instances.
- **Controls:** identical model, repository snapshots, workspace isolation, and execution budgets.
- **Strategies:** no assets, repository-wide context, full Top-20 candidates, and minimal context.
- **Verification:** patches are judged independently by the SWE-bench Docker harness.
- **Reporting:** completion, total tokens, asset-body tokens, tool calls, latency, and infrastructure failures are stored separately.

### Coding-task results

| Strategy | Resolved | Total tokens | Asset-body tokens | Mean tool calls | P95 latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| No assets | 56% | 35.07M | 0 | 27.74 | 501.6s |
| Repository-wide context | 62% | 68.04M | 2.086M | 40.10 | 777.4s |
| Full Top-20 candidates | 68% | 53.20M | 468.7K | 32.36 | 668.6s |
| Minimal context | **68%** | **40.45M** | **7.4K** | **29.90** | **553.2s** |

Compared with repository-wide context, minimal context:

- resolved **3 additional tasks**;
- reduced total tokens by **40.54%**;
- reduced asset-body tokens by **99.64%**;
- reduced P95 latency by **28.84%**;
- reduced mean tool calls by **25.44%**.

Compared with full Top-20 candidates, minimal context preserved the same **68%** completion rate with **23.95%** fewer total tokens.

> This paired run demonstrates an efficiency advantage over broad context strategies. It does not, by itself, attribute the entire gap against the no-asset baseline to asset content. Statistical and attribution boundaries are documented in the [Frozen50 evaluation report](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md).

### Serving capacity and fallback

Synthetic assets are used only for deterministic capacity and failure-path tests.

| Scenario | Result |
| --- | --- |
| Redis hot path, 100k assets, concurrency 50 | **8.8K QPS**, P95 **2.08ms**, recorded hit rate **97.61%** |
| MySQL candidate projection, 100k assets, concurrency 50 | **143 QPS**, P95 **465.94ms**, zero errors |
| Redis cache forced unavailable | **1,000/1,000** requests fell back successfully |
| Four-service distributed trace | Proxy, Core, Relay, and Worker shared one trace ID; Jaeger returned **8 spans** |

Raw structured reports are versioned under [`benchmarks/production/results`](./benchmarks/production/results).

## Quick Start

### Prerequisites

- Docker Desktop with Docker Compose
- Node.js 22+ for source-level tests
- Approximately 8 GB of Docker memory for the complete local observability stack

### Start the platform

```bash
cp deploy/production/.env.example deploy/production/.env
docker compose \
  --env-file deploy/production/.env \
  -f deploy/production/docker-compose.platform.yml \
  up -d --build
```

Local endpoints:

| Service | URL | Purpose |
| --- | --- | --- |
| MemoryProxy | <http://127.0.0.1:18096> | CodeBuddy-facing injection gateway |
| MemoryCore | <http://127.0.0.1:18420> | Team asset and retrieval API |
| Jaeger | <http://127.0.0.1:16686> | Distributed trace inspection |
| Prometheus | <http://127.0.0.1:19090> | Metrics and alert queries |

Langfuse is optional and isolated from the core platform. See the [Langfuse deployment guide](./deploy/production/langfuse/README.md).

### Run verification

```bash
cd MemoryCore
npm install
npm test
npm run build:plugin
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

### Inspect a generated context package

The CodeBuddy-facing bridge calls `POST /v3/meta/team-assets/context`. A package contains the selected asset revisions, rejected candidates and reasons, adaptive-policy decision, selection funnel, cache status, token estimate, and the final Markdown injected into the task-context slot.

```json
{
  "taskId": "task-123",
  "tokenBudget": 1200,
  "estimatedTokens": 486,
  "recalled": 31,
  "selected": [
    {
      "assetId": "asset-auth-cache",
      "revision": 3,
      "kind": "failure_pattern",
      "evidenceState": "test_validated",
      "estimatedTokens": 214
    }
  ],
  "policyDecision": {
    "tier": "medium",
    "maxAssets": 3,
    "confidence": 0.86
  },
  "cache": { "status": "hit" }
}
```

### Reproduce serving benchmarks

```bash
cd MemoryCore
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

Detailed capacity and fault-injection commands are documented in [`benchmarks/production/README.md`](./benchmarks/production/README.md); committed JSON reports allow the published numbers to be audited without rerunning the full suite.

### Regenerate README animation

```bash
python3 scripts/docs/generate-readme-flow.py
```

The generator uses Pillow and writes deterministic English and Chinese GIF assets. No browser-side JavaScript is required, so the animation renders directly on GitHub.

## Repository Map

| Path | Responsibility |
| --- | --- |
| [`MemoryCore/src/team-assets`](./MemoryCore/src/team-assets) | Asset model, retrieval, ranking, attribution, and APIs |
| [`MemoryCore/src/team-assets/production`](./MemoryCore/src/team-assets/production) | MySQL, Redis, Streams, tenant projection, fallback, and telemetry |
| [`MemoryProxy/src/team-assets`](./MemoryProxy/src/team-assets) | CodeBuddy-facing asset bridge and injection integration |
| [`deploy/production`](./deploy/production) | Docker Compose, observability stack, Langfuse, and Kubernetes base |
| [`benchmarks/topic4`](./benchmarks/topic4) | Coding-task context-strategy evaluation |
| [`benchmarks/production`](./benchmarks/production) | Capacity, fallback, and reliability benchmarks |
| [`docs/production`](./docs/production) | Production architecture and implementation evidence |
| [`docs/topic4`](./docs/topic4) | Context-engineering design and evaluation protocol |

## Design Principles

1. **Correctness before compression:** reduce context only after preserving task outcomes.
2. **Compatibility before similarity:** authorization and version validity are hard constraints, not ranking hints.
3. **Abstention before noise:** returning no asset is better than injecting weak or incompatible evidence.
4. **Fail open for the coding task:** optional memory infrastructure must degrade to a safe base path.
5. **Evidence before claims:** recall, use, validation, and contribution are separate auditable states.

## Scope and Current Boundaries

- MySQL, Redis, Redis Streams, four-service tracing, and fallback paths have been validated with local Docker Compose.
- Kubernetes manifests include HPA, PDB, probes, and resource limits, but recovery time and availability have not yet been measured on a real cluster.
- The 100k-asset corpus is deterministic synthetic capacity data and does not replace real-team retrieval evaluation.
- Coding-task results use a public reproducible protocol and are not Tencent internal benchmark or production-traffic results.
- Automated candidate assets remain non-authoritative until their provenance and validation state satisfy the governance policy.

## Documentation

- [Production Architecture](./docs/production/ARCHITECTURE_CN.md)
- [Implementation and Verification Report](./docs/production/IMPLEMENTATION_REPORT_CN.md)
- [Production Benchmark Protocol](./benchmarks/production/README.md)
- [Topic 4 Design](./docs/topic4/README_CN.md)
- [Frozen50 Four-Arm Evaluation](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md)
- [Roadmap](./ROADMAP.md)

## Upstream and License

This repository preserves the commit history and MIT License of [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory). The personal extension focuses on engineering assets for coding agents, constrained context decisions, CodeBuddy integration, multi-tenant retrieval, reliable asynchronous updates, observability, and reproducible evaluation.

This is an independently maintained experimental version, not an official TencentDB Agent Memory release.
