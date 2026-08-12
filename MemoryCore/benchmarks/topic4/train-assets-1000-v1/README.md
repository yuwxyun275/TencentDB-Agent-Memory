# SWE-bench Train 1000 资产源快照

该目录保存 Topic 4 的可复现历史源样本，不是最终评测集。

## 冻结口径

- 源数据：`SWE-bench/SWE-bench`，`train` split，19,008 条。
- 选样：固定 seed 的仓库均衡确定性抽样，共 1,000 条、35 个仓库。
- 排除目标：`SWE-bench/SWE-bench_Verified` 的 500 个 test 任务及其全部仓库。
- 重叠审计：目标任务重叠 0，目标仓库重叠 0。
- Train parquet SHA-256：`0ee19c80623ebc6eeef483b597dd38f27c1dda22054e00210976d315cea87a69`。
- Verified parquet SHA-256：`43ed5a3d1d98da36472c1ade65ddd2085d7b4ff694fcaf6a023a07c5c1f32f21`。
- 选中任务 ID SHA-256：`69710587b8d27e253a590046be17530992a03151a3839dfa0f0e4e20c9da6b2b`。
- `source-1000.jsonl` SHA-256：`a1d24302100ece0f8cd50f0f96754b95d8d22e488729a6524e1d60238d46f99c`。

`source-1000.jsonl` 中每条记录包含历史问题、base commit 和 accepted patch。它不包含 Agent 完整解题轨迹，也没有可单独验证的 test patch。因此从它生成的资产只能标记为 `source_verified`，不能标记为 `test_validated`。

## 已生成产物

为避免覆盖正式评测资产，数据库和报告保存在独立实验目录：

```text
/Users/xiaomo/Projects/agent/TencentDB-Agent-Memory-eval-backups/
  topic4-train-assets-1000-v1-20260811/
```

主要结果：

- `train-assets-1000-v1.sqlite`：1,190 项项目资产，覆盖 994 个任务和 35 个仓库。
- `extraction-report.json`：并发 32 的主抽取报告。
- `extraction-retry1-report.json`：并发 16 的失败重试报告。
- `qwen-index-report.json`：1,190 项 Qwen3-Embedding-8B 索引统计。
- `qwen-neighbor-label-candidates.jsonl`：最初导出的 100 个高相似跨仓候选对；后续已扩展为全部 2,080 对因果判断。
- `mechanism-stratified-judgments-v1.jsonl`：四个相似度区间各 25 对的 DeepSeek 因果判断。
- `mechanism-stratified-judgments-v1-report.json`：分段标签、Token 使用与阈值校准统计。
- `mechanism-all-mutual-judgments-v1.jsonl`：全部 2,080 个互为 Top 10 候选对的 DeepSeek 判断。
- `mechanism-all-mutual-judgments-v1-report.json`：全量 pairwise 标签与用量统计。
- `mechanism-candidate-groups-v1.json`：255 条正向关系形成的候选连通组。
- `mechanism-group-generalization-v1-report.json`：组级拆分、19 项团队候选及拒绝原因。
- `team-candidate-approval-v1-report.json`：19 项候选的批量审核结果；全部为 `approved + reviewed`，其中 1 项在批准前生成了项目锚点清理 revision。
- `retrieval-audit-*.json`：三池召回与防路径泄漏审计。

API Key 只通过环境变量传入，不应写入仓库、报告或命令历史。
