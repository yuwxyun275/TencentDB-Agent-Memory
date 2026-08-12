# Topic 4 Public Evaluation Protocol v5

## Objective

The experiment uses a lexicographic objective:

1. maximize official SWE-bench task success;
2. when success does not decrease, minimize total model tokens;
3. then minimize p95 wall-clock latency and tool calls.

The only intended treatment is the team-asset context. Model, task, repository
snapshot, local tools, turn limit, timeout, retry policy, and official Harness
remain identical across paired modes.

## Public, time-respecting data

- Historical trajectories: `zt6c3mxv8q/logs_and_trajs`, revision
  `8628d589cfd0d33c2adb7dde4be11517a7ca742e`, using the public SWE-agent and
  OpenHands runs recorded in the prepared manifest.
- Targets: `SWE-bench/SWE-bench_Verified`, revision
  `91aa3ed51b709be6457e12d00300a6a596d4c6a3`, 500-task `test` split.
- Deterministic seed: `20260807`.
- Development set: 10 tasks. Frozen evaluation set: 50 tasks.
- Source and target task IDs have zero overlap. Target records exposed to the
  agent contain no gold patch, test patch, hidden tests, or future solution.

The frozen temporal corpus contains 200 historical trajectories and 487
candidate assets with 1,573 source-evidence rows. Every usable source must:

1. have a timestamp strictly earlier than the target task; and
2. reference a commit that is an ancestor of the target `base_commit`.

Fifty-four of the 60 targets have at least one selected time-legal historical
source. The six uncovered targets are retained rather than replaced. The data
audit, hashes, and immutable database backup are part of the experiment record.

## Agent isolation and leakage guard

Each task and mode receives a dedicated clean checkout at the exact
`base_commit`. Dirty or mismatched workspaces are rejected.

The runner requests this positive local-tool allowlist:

`Bash, Edit, Read, Write, Glob, Grep, LSP, NotebookEdit`

CodeBuddy 2.132.0 still advertises tools outside the CLI allowlist, so an
authoritative `PreToolUse` hook denies every non-allowlisted tool and blocks
network, dependency-install, and Git-history Bash commands before execution.
The prompt independently forbids the same actions. Every transcript is then
audited for commands that actually executed; attempts rejected by the hook are
recorded separately and are not leakage. A violating run:

- is labelled `protocol_violation`, not task failure;
- is excluded from predictions and aggregate metrics;
- preserves its transcript and rejected patch for audit; and
- restores its dedicated checkout before any retry.

Only runs with a passing `protocol-audit.json` may enter the official Harness.
Provider quota, authentication, rate-limit, timeout, and transport errors are
infrastructure failures and never count as failed patches.

## Paired modes

| Mode | Context available to CodeBuddy |
| --- | --- |
| `no_assets` | Task and repository only |
| `minimal_context` | Permission-filtered, time-legal, semantically gated assets under a token budget |
| `full_context` | Eligible assets with broad inclusion, used only as a cost/noise control |
| `routing_only` | Inferred repository paths only; diagnostic mode, excluded after negative Dev10 evidence |
| `ablation` | A minimal package with one actually used asset removed |
| `oracle` | Human-labelled relevant assets; diagnostic upper bound, never a production strategy |

Repository path inference remains retrieval evidence. Guessed paths are not
injected into `minimal_context`; only paths belonging to selected assets can
reach that mode. This prevents routing hints from becoming a hidden treatment.

Minimal context uses high-precision abstention. An asset must pass repository,
provenance, version, symptom/mechanism, concrete action, novelty, and token
budget gates. The semantic reranker may inject only `exact_problem` or
`same_mechanism` evidence with confidence at least `0.80`. Reranker failure or
insufficient evidence yields zero injection.

## Measurements and claims

Primary metrics:

- official SWE-bench resolved rate and paired task outcomes;
- total input/output tokens, p50/p95 latency, tool calls, and retries;
- recalled, selected, injected, used, validated, contributed, and corrected
  asset counts;
- protocol and infrastructure failure counts.

An asset is `used` only when an explicit asset citation is linked to a concrete
decision/action, or a high-precision matcher verifies both an exact applicable
path and at least three non-generic content fingerprints in the patch. It is
`validated` only after an independent check succeeds. It is `contributed` only
when a paired counterfactual improves the official outcome or preserves success
with lower cost.

The 10-task development set may tune prompts, gates, budgets, and fixed weights.
The 50-task set is frozen: no asset extraction, weight tuning, task replacement,
or gold inspection is allowed after results are observed. Protocol changes
increment the version and require a complete paired baseline rerun.

## Quarantined experiments

- The old 50-task matrix is invalid because 36 of 200 runs suffered uneven
  shared-quota 429 failures.
- Temporal Dev10 v1 is web-tainted: the no-assets Matplotlib run searched the
  future issue/PR and Requests also used web tools. Its observed 8/10 versus
  routing-only 6/10 is retained only as diagnostic evidence that routing can
  anchor the agent; neither success rate is a valid benchmark result.

All new outputs use fresh paths and never overwrite these artifacts.
