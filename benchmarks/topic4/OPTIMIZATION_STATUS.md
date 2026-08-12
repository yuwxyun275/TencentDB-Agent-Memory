# Topic 4 Optimization Status

## Current objective

Optimize in this order: official task success, total tokens, p95 latency, then
tool calls. A lower-cost strategy is accepted only when success does not fall.

## Stable assets and data

- Frozen target split: 10 development tasks and 50 evaluation tasks.
- Time-respecting source corpus: 200 public Coding Agent trajectories.
- Asset registry: 487 candidate assets and 1,573 provenance rows.
- Coverage: 54/60 targets have at least one time-legal historical source.
- Audits pass for source/target separation, timestamp order, commit ancestry,
  missing provenance, and forbidden target fields.
- Immutable backup:
  `/Users/xiaomo/Projects/agent/TencentDB-Agent-Memory-eval-backups/topic4-temporal-assets-v1-20260809`.

## Findings

1. The old 50-task matrix is unusable: uneven shared CodeBuddy quota failures
   confounded its modes.
2. A temporal Dev10 diagnostic found no truly relevant asset among nine strict
   reranker candidates. Abstaining was correct; forcing context would add noise.
3. Repository-path routing regressed the diagnostic from 8/10 to 6/10 and added
   13.4% model tokens. It anchored Django and Matplotlib on incomplete changes.
4. The apparent 8/10 no-assets result was web-tainted. Matplotlib looked up the
   future issue/PR and Requests used web tools, so it is not a valid baseline.

## Implemented after the findings

- Positive CodeBuddy tool allowlist instead of the ineffective
  `--disallowedTools` flag.
- Independent transcript audit for web tools, shell networking, dependency
  downloads, and Git-history/network access.
- Protocol violations are excluded, archived, and their workspaces restored.
- Minimal-context retrieval may use inferred paths for ranking, but guessed
  paths are no longer injected. Only selected asset paths may reach the agent.
- Safer execution policy: preserve sibling public modes, avoid reverting the
  final fix in place, validate against the checkout, and inspect the final diff.
- Strict semantic abstention remains enabled; unrelated history is not injected
  merely to increase asset utilization.

## Next experiment gate

Run a fresh, leakage-controlled Dev10 pair:

1. `no_assets` establishes the clean local-only baseline;
2. `minimal_context` must match or improve official success;
3. every accepted run must pass transcript audit and provider audit;
4. discordant tasks are repeated before attributing a gain or regression.

Only after this gate passes will the same frozen protocol run on all 50 tasks.
Every result is written to a new output directory and archived before the next
iteration.
