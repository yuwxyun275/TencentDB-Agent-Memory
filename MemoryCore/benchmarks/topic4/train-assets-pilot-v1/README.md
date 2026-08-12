# SWE-bench Train asset pilot v1

This pilot prepares 50 deterministic, repository-balanced records from the official SWE-bench Train split. Each record contains the issue and accepted reference patch. It does **not** claim to contain an agent trajectory or executed test result.

## Frozen data

- Source: `SWE-bench/SWE-bench`, Train, revision `b9ff0bab99879349dd827b7688e0b83b248acbd5`
- Evaluation exclusion: `SWE-bench/SWE-bench_Verified`, Test, revision `fd80552a1f66168960a36eb84c498a0d535eacfb`
- Selection seed: `20260810`
- Prepared input: `source-50.jsonl`
- Reproducibility and leakage audit: `manifest.json`

The pinned Train split has 19,008 rows, but no `test_patch`, `FAIL_TO_PASS`, or `PASS_TO_PASS` evidence. Extracted candidates must therefore remain `source_verified` unless independently reviewed or tested later.

## DeepSeek pilot

Run in an isolated database after setting `DEEPSEEK_API_KEY`:

```bash
node --import tsx scripts/team-assets/cli.ts bootstrap \
  --db /absolute/path/train-assets-pilot-v1.sqlite \
  --user-id usr_topic4_train_pilot \
  --team-id team_topic4_train_pilot

node --import tsx scripts/team-assets/cli.ts ingest \
  --db /absolute/path/train-assets-pilot-v1.sqlite \
  --input benchmarks/topic4/train-assets-pilot-v1/source-50.jsonl \
  --team-id team_topic4_train_pilot \
  --owner-user-id usr_topic4_train_pilot \
  --model deepseek-v4-flash \
  --concurrency 32 \
  --report-file /absolute/path/train-assets-pilot-v1-report.json
```

Use `--resume true` to continue safely after an interrupted provider run.
