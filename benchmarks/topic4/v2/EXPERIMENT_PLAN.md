# Topic 4 V2 Experiment Plan

## Objective

Answer three separate questions without mixing them:

1. **Asset ceiling:** can a human-reviewed asset set improve a task at all?
2. **Retrieval quality:** how close does automatic selection get to that ceiling?
3. **Causal contribution:** does removing one actually used asset change the outcome?

## Six implemented capabilities

| # | Capability | Implementation | Current evidence |
| --- | --- | --- | --- |
| 1 | Oracle upper bound | Reviewed JSONL assignments, candidate template generator, validator, `oracle` evaluator mode | End-to-end local smoke passed; labels still require review |
| 2 | Executable asset cards | Source-grounded symptoms, target paths/symbols, steps, tests, avoid list and expected outcome | Extraction and rendering tests passed; existing 739 assets must be recompiled to populate these fields |
| 3 | Code-structure-aware retrieval | Lightweight file/directory/stem/symbol/test graph, combined with BM25 and optional embeddings | Unit tests passed; no repository parser or graph database required |
| 4 | Lightweight learning to rank | Ledger-label exporter and deterministic pairwise logistic ranker with task-level holdout | Pipeline smoke passed; current ledger has only one trainable query, so no generalization claim |
| 5 | Adaptive context budget | Confidence tiers choose 0/1/2/3 assets and 0/200/400/600-token budgets | Ten-task local preflight passed |
| 6 | Counterfactual attribution | Freeze selected context, remove exactly one used asset, rerun independently | Formal-v2 history produced two targeted ablation runs; local smoke verified exact removal |

## Measured local preparation time

All rows below used local SQLite and deterministic code. They made **zero LLM API calls**.

| Step | Scale | Wall time |
| --- | ---: | ---: |
| Unit tests | 34 tests | 0.28 s |
| Plugin build | full plugin bundle | 0.09 s bundler time |
| Oracle candidate template | 10 tasks x 12 candidates | 1.61 s |
| Export ranking labels | 122,493 ledger events, 662 usable rows | 5.13 s |
| Train pairwise ranker | 662 rows, 661 pairs, 250 epochs | 0.24 s |
| Generate counterfactual plan | 50 formal task results | 0.19 s |
| Adaptive context preflight | 10 tasks, concurrency 2 | 4.64 s |

The ranker smoke data contains only one query group. Its output proves the software path works, not that the ranker generalizes. Formal ranking metrics require multiple task groups and a frozen task-level holdout.

## Expected time for the next experiments

| Phase | Work | Expected wall time | LLM usage |
| --- | --- | ---: | ---: |
| Recompile executable assets | 200 historical trajectories | 45-70 min | about 1.5-1.8M extraction tokens |
| Review Oracle labels | 10-task development set | 30-60 min human time | 0 |
| Review Oracle labels | 50-task formal set | 2.5-5 h human time | 0 |
| Dev gate | 10 tasks x 4 strategies | 1-1.5 h including Harness | roughly 40 agent runs |
| Formal model stage | 50 tasks x 4 strategies, four isolated workspaces in parallel | 3.5-5 h | roughly 240-300M total tokens |
| Formal Docker Harness | 200 patches, cached images | 2-4 h | 0 |
| Targeted counterfactual | only used + validated assets | 20-90 min for the current expected 2-10 runs | task dependent |

The complete formal V2 run is therefore expected to take **6-9 hours after labels and assets are ready**. The estimate is based on the prior frozen 50-task run: 150 model runs took 3 h 28 min wall clock, with the slowest strategy determining parallel completion. Currency is intentionally not estimated because cache billing has not been independently reconciled.

## Go/no-go gates

1. Run the 10-task development gate first.
2. Keep the ranker disabled unless it has at least five query groups and beats the static scorer on task-held-out pairwise accuracy.
3. If Oracle does not beat no-assets, improve asset quality; retrieval tuning cannot solve a missing-knowledge problem.
4. If Oracle wins but automatic minimal context does not, improve retrieval/ranking rather than changing the asset corpus.
5. Run an ablation only for an asset that is `used` and whose source run is independently `validated`.
6. Freeze code, labels, task IDs, model, concurrency and prompt before the 50-task formal run.

## Commands

```bash
# Candidate template for human Oracle review
npm run team-assets:oracle -- generate \
  --db /path/to/assets.sqlite \
  --tasks ../benchmarks/topic4/data/prepared/dev-10.jsonl \
  --team-id team_topic4_local \
  --output oracle-dev10.jsonl

# Validate reviewed labels
npm run team-assets:oracle -- validate \
  --db /path/to/assets.sqlite \
  --input oracle-dev10.reviewed.jsonl \
  --team-id team_topic4_local

# Export real feedback and train a task-held-out ranker
npm run team-assets:export-ranker-labels -- --db /path/to/eval.sqlite --output labels.jsonl
npm run team-assets:train-ranker -- --input labels.jsonl --output ranker.json

# Oracle upper bound
npm run team-assets:eval -- run ... --mode oracle --oracle-labels oracle-dev10.reviewed.jsonl

# Adaptive automatic retrieval
npm run team-assets:eval -- run ... --mode minimal_context \
  --adaptive-budget true --ranker-model ranker.json

# Freeze a successful source context and remove one used asset
npm run team-assets:counterfactual -- \
  --results minimal_context/results.jsonl \
  --validation official-harness-report.json \
  --output counterfactual-plan.jsonl
npm run team-assets:eval -- run ... --mode ablation \
  --ablation-plan counterfactual-plan.jsonl --ablate-asset ASSET_ID
```

## Resume claims after formal validation

- Built an executable team-asset compiler that converts coding trajectories into source-grounded symptoms, code locations, implementation steps, validation commands and failure boundaries; combined BM25, embeddings and a lightweight code graph with task-held-out learning-to-rank and adaptive token budgets.
- Designed an Oracle-to-automatic retrieval evaluation and frozen single-asset counterfactual protocol, connecting `recalled -> selected -> injected -> used -> validated -> contributed` to official SWE-bench outcomes instead of treating retrieval as evidence of value.

Do not attach new percentages to these statements until the frozen V2 formal run is complete.
