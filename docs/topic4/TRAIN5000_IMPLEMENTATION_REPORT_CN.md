# Train 5000 扩容、团队审核与检索复核报告

> 日期：2026-08-11  
> 结论：5,000 条历史已经全部处理完成，程序没有停在中途。资产规模显著扩大，但严格人工复核后，固定 Dev10 的有效覆盖为 1/10，独立 Frozen50 的有效覆盖为 1/50；因此“继续堆更多跨仓历史”本身不能解决有效性问题。

## 1. 本轮做了什么

1. 从固定 revision 的 SWE-bench Train 19,008 条中，以固定种子选取 5,000 条，覆盖 35 个仓库。
2. 复用 Train1000 已处理的 994 个来源，只新增处理剩余 4,006 条。
3. 使用 DeepSeek Flash 从问题描述和 accepted patch 中抽取项目资产。
4. 使用 `Qwen/Qwen3-Embedding-8B` 为抽象机制视图建立 2,048 维索引。
5. 对互为 Top 10 且余弦相似度不低于 0.7 的跨仓资产对做 DeepSeek 因果机制判断。
6. 对正向关系图分组，生成多源团队通用候选；候选先保持 `candidate`，再单独人工审核。
7. 冻结资产库，在与 Train1000 完全相同的 Dev10 上运行 `Qwen 重排 -> DeepSeek 最终判断 -> 注入 0～3 条`。

## 2. 数据与资产结果

| 项目 | 结果 |
| --- | ---: |
| 固定 Train 任务 | 5,000 |
| 覆盖仓库 | 35 |
| 与 Verified 500 任务重叠 | 0 |
| 与 Verified 500 仓库重叠 | 0 |
| 复用旧来源 | 994 |
| 新处理来源 | 4,006 |
| 抽取失败 | 0 |
| 形成项目资产 | 6,075 |
| 有资产的历史来源 | 4,981 |
| 旧已审核团队资产 | 19 |
| 新团队通用候选 | 81 |
| 新候选审核通过 | 56 |
| 新候选继续保留 candidate | 25 |
| 当前已审核团队资产合计 | 75 |

81 项模型生成结果最初都保持 `candidate`。随后按多源证据、机制一致性、跨仓可执行性、适用边界、去项目锚点和去重标准逐项复核：56 项通过并成为 `approved + reviewed`，25 项因过宽、混合机制、重复、过时或不安全继续保持 `candidate`。

抽取阶段实际报告：

- DeepSeek 调用 4,012 次；
- input 12,930,298 tokens；
- output 3,959,129 tokens；
- 合计 16,889,427 tokens；
- 按本轮执行前采用的官方单价估算，抽取费用约人民币 21 元；实际账单还会受缓存和汇率影响。

## 3. 跨仓机制图结果

为避免 6,075 项资产两两比较时保存全部候选对象导致内存过大，代码已改为扫描每个跨仓资产对时仅保留每项资产的精确 Top 10；结果顺序和判定语义不变。

| 项目 | 结果 |
| --- | ---: |
| 项目资产 Embedding | 6,075 / 6,075 |
| 互为 Top 10 候选对 | 9,164 |
| 相似度不低于 0.7 | 9,164 |
| `same_mechanism` | 1,877 |
| `related_but_different` | 5,631 |
| `unrelated` | 1,656 |
| 正向关系覆盖资产 | 1,750 |
| 连通分量 | 315 |
| 满足至少 3 个来源、2 个仓库的分量 | 125 |
| 组级判断接受的通用候选 | 81 |

`same_mechanism` 的余弦相似度范围为 0.729～0.983，中位数为 0.852。所有互为 Top 10 对都高于 0.7，说明在当前数据规模下，0.7 已经没有过滤作用；真正的过滤仍来自 DeepSeek 因果判断和多源证据门禁。

关系图的连通分量不能直接等同于一个通用机制，因为 `A≈B`、`B≈C` 不保证 `A≈C`。因此本轮仍保留组级 DeepSeek 检查，并新增并发执行但保持结果顺序稳定。

## 4. 固定 Dev10 结果

运行口径：

- 与 Train1000 使用同一批 10 个 Verified 任务；
- 每题从三池召回候选；
- Qwen3-Reranker-8B 只做相对 Top 20；
- DeepSeek Flash 选择 0～3 条，也允许零注入；
- 只做 `context-only` 检索审计，不让 CodeBuddy 解题。

自动结果：

| 指标 | Train1000 | Train5000 原始自动结果 |
| --- | ---: | ---: |
| 有资产注入的任务 | 1/10 | 3/10 |
| 注入资产数 | 1 | 4 |
| 资产上下文 tokens | 272 | 1,190 |

Train5000 的 4 条自动选择为：

1. Pylint：来自 Pip 的 `sys.path[0]` 清理经验。
2. Requests：来自 Pip 的 netrc / authentication truthiness 经验。
3. Astropy：来自 Pandas 的未知类型比较返回 `NotImplemented`。
4. Astropy：来自 google-cloud-python 的未知类型比较返回 `NotImplemented`。

## 5. 严格人工复核

不能把自动选择直接算成“有效资产”。逐条对照任务描述和目标 patch 后：

| 任务 | 结论 | 原因 |
| --- | --- | --- |
| Pylint | 不算有效增益 | 任务描述已经明确要求仅在首项为 `""`、`"."` 或当前目录时删除；资产只是复述已知动作，没有新增决策。 |
| Requests | 误判 | 目标修复是代理 URL 解析后恢复 `auth@netloc`；候选讲的是 netrc 回退和认证对象真值，不是同一根因。 |
| Astropy / Pandas | 有效 | 目标 patch 的关键机制正是未知类型比较返回 `NotImplemented`，让另一侧比较协议接管。 |
| Astropy / google-cloud-python | 内容有效但重复 | 与 Pandas 资产提供同一动作；最小上下文只应保留其中一条。 |

因此最终可信结论是：

```text
自动表面覆盖：3/10
严格有效覆盖：1/10
最小且充分注入：1 条，而不是 4 条
```

Train5000 没有提高固定 Dev10 的严格有效覆盖。它提高了候选数量，也暴露了两个选择器问题：

1. DeepSeek 会把“任务已经明确给出的动作”错误当成信息增量。
2. DeepSeek 会把“同属认证问题”错误当成“同一根因”，并可能重复选择同一机制。

## 6. 独立 Frozen50 检索审计

为避免继续在 Dev10 上调参后自我验证，又冻结了与 Dev10 无任务重叠的 50 道 Verified 题目。每题最多从已审核共享池和跨仓抽象池各召回 20 条，再经 Qwen 重排和 DeepSeek 最终判断。

| 指标 | 结果 |
| --- | ---: |
| 完成检索 | 50/50 |
| 候选资产事件 | 2,000 |
| 自动选择到资产的任务 | 6/50 |
| 自动选择资产 | 8 |
| 严格有效任务 | 1/50 |
| 最小有用资产 | 1 |
| 自动选择精确率 | 12.5% |

唯一严格正例是 `pydata__xarray-6744`：Pandas 的居中滚动窗口 offset / 截断边界经验与 Xarray 标准补丁属于同一机制。其余 7 条属于题目已给出答案、同主题不同根因或建议动作错误。完整逐条结论见 [`FROZEN50_RETRIEVAL_AUDIT_CN.md`](./FROZEN50_RETRIEVAL_AUDIT_CN.md)。

## 7. 本轮结论与下一步

这次扩容不是没用：它证明抽取、断点续跑、Embedding、全量关系图、分组和三池检索可以扩展到 5,000 条；也从 81 项候选中审核通过了 56 项团队通用资产。

但实验同时证明：当前瓶颈不是资产总量，而是**跨仓资产是否提供新增、同根因且不重复的行动信息**。下一步优先级应是：

1. 给最终判断增加三类明确负例：题目已给出答案、同领域不同根因、同机制重复资产。
2. 把 Frozen50 的 1 条正例和 7 条负例加入选择器校准集，并继续补足未被选中候选的人工标注以计算召回率。
3. 修复 Reranker 非法 JSON 的重试或结构化输出处理。
4. 选择器精度稳定后，再运行 CodeBuddy 的有资产 / 无资产配对实验。

在完成上述步骤前，不建议直接扩到更多 Train 数据，也不应宣称 Train5000 已提高任务完成率。

## 8. 主要产物

- 固定数据：`MemoryCore/benchmarks/topic4/train-assets-5000-v1/source-5000.jsonl`
- 数据清单：`MemoryCore/benchmarks/topic4/train-assets-5000-v1/manifest.json`
- 资产数据库：`topic4-train-assets-5000-v1-20260811/train-assets-5000-v1.sqlite`
- 抽取报告：`topic4-train-assets-5000-v1-20260811/extraction-report.json`
- 全量因果判断：`topic4-train-assets-5000-v1-20260811/mechanism-all-mutual-judgments-v1.jsonl`
- 机制组：`topic4-train-assets-5000-v1-20260811/mechanism-candidate-groups-v1.json`
- 团队候选报告：`topic4-train-assets-5000-v1-20260811/mechanism-group-generalization-v1-report.json`
- 团队候选审核：`topic4-train-assets-5000-v1-20260811/team-candidate-strict-review-v1.json`
- 团队批准报告：`topic4-train-assets-5000-v1-20260811/team-candidate-approval-strict-v1-report.json`
- Dev10 结果：`topic4-train5000-dev10-cascade-v1-20260811/context-v1/minimal_context/results.jsonl`
- Dev10 严格审计：`topic4-train5000-dev10-cascade-v1-20260811/strict-audit-v1.json`
- Frozen50 结果：`topic4-train5000-frozen50-cascade-v1-20260811/context-v1/minimal_context/results.jsonl`
- Frozen50 严格审计：`topic4-train5000-frozen50-cascade-v1-20260811/strict-audit-v1.json`

其中 `topic4-train-assets-5000-v1-20260811` 和 `topic4-train5000-dev10-cascade-v1-20260811` 位于：

`/Users/xiaomo/Projects/agent/TencentDB-Agent-Memory-eval-backups/`
