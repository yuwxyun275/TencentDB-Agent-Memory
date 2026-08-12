# Verified 450 + 原始 Test 非 Verified 1,794：Frozen50 检索审计

> 结论：在相同 Frozen50、相同检索器和相同自动选择标准下，把资产来源从 Verified 剩余 450 条公开轨迹扩展到“Verified 450 + 原始 SWE-bench test 中排除全部 Verified 后的 1,794 条公开轨迹”，自动选中资产的任务从 6/50 提升到 18/50。该结果证明严格时序的同仓历史能提高自动检索覆盖，但尚不等于解题成功率提升。

## 1. 冻结协议

- 目标：固定的 50 道 SWE-bench Verified 任务，两轮完全相同。
- 第一层来源：目标外的 Verified 450 条公开 SWE-agent / OpenHands 轨迹。
- 第二层来源：OpenHands 在原始 SWE-bench test 2,294 题上的公开轨迹，排除全部 Verified 500 后剩余 1,794 条。
- 泄漏控制：来源任务与目标任务 ID 零重叠；同仓来源必须同时满足 Issue 时间更早、来源 `base_commit` 是目标 `base_commit` 的祖先。
- 失败轨迹：代码强制只允许生成 `failure_pattern`，不能发布为成功方案。
- 检索链：Qwen3-Embedding-8B → Qwen3-Reranker-8B 相对 Top 20 → DeepSeek V4 Flash 最终选择 0～3 条。
- 本轮是 `context-only`：没有让 CodeBuddy 解题，没有读取目标标准补丁，也没有人工决定注入与否。

公开数据来源：

- [SWE-bench 原始数据集](https://huggingface.co/datasets/SWE-bench/SWE-bench)
- [SWE-bench Experiments](https://github.com/SWE-bench/experiments/tree/main/evaluation/test)
- [公开轨迹下载实现](https://github.com/SWE-bench/experiments/blob/main/analysis/download_logs.py)

## 2. 数据与资产

| 指标 | Verified 450 | 加入原始 Test 非 Verified 后 |
|---|---:|---:|
| 来源轨迹 | 450 | 2,244 |
| 成功轨迹 | 256 | 668 |
| 同仓历史覆盖 | 46/50 | 50/50 |
| 资产总数 | 426 | 1,895 |

原始 test 增量层为 1,794 条轨迹，其中 412 条成功；1,580 条至少对一道 Frozen50 目标满足同仓严格时序条件。

## 3. 自动检索结果

| 指标 | Verified 450 | 合并资产库 | 增量 |
|---|---:|---:|---:|
| 完成检索 | 50/50 | 50/50 | 0 |
| 自动选中资产的任务 | 6/50 | 18/50 | +12 题 |
| 自动选择资产次数 | 6 | 25 | +19 |
| 当前项目具体资产 | 4 | 16 | +12 |
| 跨项目抽象视图 | 2 | 9 | +7 |
| 注入上下文 Token | 2,516 | 9,223 | +6,707 |
| DeepSeek 判断候选 | 659 | 722 | +63 |
| 检索错误 | 0 | 0 | 0 |

任务集合变化：

- 新增覆盖 13 题；
- 第一轮已有任务中保留 5 题；
- 1 题在第二轮改为零选择；
- 因此净增加 12 题，即 6/50 → 18/50。

第二轮 25 次资产选择中：

- 21 次来自新增的原始 test 非 Verified 轨迹；
- 4 次来自原 Verified 450；
- 12 次是 `historical_solution`，13 次是 `failure_pattern`；
- 16 次使用同仓项目细节，9 次只使用跨仓抽象视图。

## 4. 能证明什么、不能证明什么

本实验能证明：

1. 先前覆盖低的一个主要原因确实是缺少目标仓库的合法历史，而不只是排序器失效；
2. 加入更多同仓、时间合法的公开历史后，自动选择覆盖率从 12% 提升到 36%；
3. 新增选中主要由第二层来源贡献，不是随机重复第一层结果。

本实验不能证明：

1. 18 道题最终都能被 CodeBuddy 解对；
2. 25 条自动选择全部真正有益；
3. 资产相对无资产一定提高成功率。

这些问题必须通过固定任务上的三组运行回答：`no_assets`、`full_context`、`minimal_context`，并使用官方 SWE-bench Harness 验证结果。自动选择过程不应加入逐题人工注入判断。

## 5. 成本

- Verified 450 抽取约 317.7 万 Token，加单条重试约 0.6 万 Token；
- 原始 test 增量抽取主批次约 1,295.3 万 Token，另有格式异常重试；
- 两轮 DeepSeek 检索判断合计约 102.9 万 Token；
- 按 DeepSeek V4 Flash 输入 `$0.14/M`、输出 `$0.28/M` 估算，DeepSeek 总费用约 `$2.73`，折合约 `¥19.5`；
- SiliconFlow 未在响应中返回可用于本地汇总的计费 Token，Embedding/Reranker 费用需以硅基流动账单为准。

## 6. 关键产物

- 数据准备脚本：`benchmarks/topic4/prepare_public_test_data.py`
- 第一层数据库：`assets-verified450.sqlite`
- 合并数据库：`assets-verified450-plus-test.sqlite`
- 第一轮结果：`context-verified450-v1/minimal_context/results.jsonl`
- 第二轮结果：`context-combined-v1/minimal_context/results.jsonl`
- 合并时序清单：`combined-source-eligibility-manifest.json`

大体积公开原始轨迹是可重新下载缓存，不作为必要实验交付物；固定版本、哈希、资产数据库、提取报告和检索结果应持久化保存。
