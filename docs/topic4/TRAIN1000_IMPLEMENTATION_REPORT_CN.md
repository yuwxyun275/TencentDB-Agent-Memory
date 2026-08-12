# Train 1000 与四级资产检索实现报告

> 日期：2026-08-11  
> 结论：数据、资产抽取、双视图、三池召回、Qwen 索引、全量因果判断、团队候选生成和人工批准链路已经实现；19 项候选均已变为 `approved + reviewed`，尚未完成新的 CodeBuddy + SWE-bench Verified 端到端效果实验。

## 1. 完成了什么

### 四级资产治理

资产适用范围从原先“同仓 / 通用”扩展为：

1. `project`：项目专属历史。
2. `team`：经多源证据和人工审核的团队经验。
3. `product`：产品线知识与约定。
4. `organization`：组织级规范、安全和合规知识。

SWE-bench 历史只能直接生成 `project` 资产。`team/product/organization` 必须有相应证据并经过审核，不能由单条历史自动升级。

### 一项资产、两个视图

- 项目细节视图保留原仓库、路径、符号、具体修改与验证信息。
- 抽象机制视图只保留 `trigger/rootCause/action/validation/boundary`，供其他仓库检索。
- 跨仓上下文渲染不会暴露原仓库路径、函数名和项目 API。

这不是复制两份互不相干的资产；两个视图共用资产 ID、revision、来源和证据链。

### 三池召回与最终选择

```text
池 1 当前仓项目细节资产 Top 20
池 2 已审核共享资产 Top 20
池 3 其他仓项目抽象视图 Top 20
  -> 每池 BM25 + Embedding
  -> RRF(k=60)
  -> 合并最多 60 条
  -> Qwen3-Reranker-8B 只做相对 Top 20，不设绝对分门槛
  -> DeepSeek Flash 判断同问题/同机制、信息增量和行动变化
  -> 规则门禁、证据、去重、池多样性和 Token 预算
  -> 最终 0～3 条
```

池优先级不是“先把池 1 填满 6 条再停止”。三个池先各自召回，再统一竞争；项目适配度和证据强度会影响最终选择，但不会设置僵硬配额。

Qwen 重排只负责候选相对排序，不再用未经校准的绝对分一票否决。DeepSeek Flash 判断候选是否真正适用且能改变代码、测试或风险动作；可信度、新鲜度、历史效果、权限、版本、Token 成本和重复度继续由确定性规则负责。

## 2. Train 1000 数据与抽取结果

| 项目 | 结果 |
| --- | ---: |
| SWE-bench Train 原始任务 | 19,008 |
| 有 accepted patch 的可用任务 | 18,539 |
| 固定抽样 | 1,000 |
| 覆盖仓库 | 35 |
| 与 Verified 500 任务重叠 | 0 |
| 与 Verified 500 仓库重叠 | 0 |
| 生成项目资产 | 1,190 |
| 有资产的历史任务 | 994 |
| 无可靠资产的历史任务 | 6 |

代码只显式排除 Verified 500 的任务 ID。Train 与 Verified 的仓库重叠为 0 是官方 split 本身造成的，不是我们主动按仓库排除。

抽取模型为 DeepSeek Flash。第一次并发 32：936 次成功调用，64 次网络失败，共报告 3,816,464 tokens；随后并发 16 重试 71 条（包含失败与空产物复核），全部调用成功，报告 323,266 tokens。两轮成功调用合计报告 4,139,730 tokens。

这一步没有让 Agent 重新解题。模型读取历史问题和 accepted patch，把已经发生的修复编译成结构化经验。因此速度和费用远低于生成 1,000 条完整 Agent 轨迹，但也缺少过程中的失败尝试、工具轨迹和独立测试结果。

## 3. Qwen 索引结果

索引模型：`Qwen/Qwen3-Embedding-8B`，2,048 维；1,190/1,190 个机制视图已持久化。

| 指标 | 结果 |
| --- | ---: |
| 独立来源 | 994 |
| 跨仓资产对 | 685,665 |
| 每项跨仓 Top K | 10 |
| 有向邻接 | 11,900 |
| 互为 Top 10 的有向邻接 | 4,160 |
| 全量相似度范围 | 0.333～0.937 |
| P50 / P90 / P99 | 0.645 / 0.719 / 0.782 |
| 分层校准用高相似候选对 | 100 |

高相似候选中已经出现明确的跨仓共同机制，例如“可变默认值造成实例间共享状态”和“`locale.getpreferredencoding()` 返回空值时的回退”。但相似度只说明文本机制接近，不足以自动证明适用边界一致。因此系统只导出候选，不自动发布 `team` 资产。

## 4. 检索审计

初始各抽 10 个任务审计：

- 同仓模式：预期资产召回 10/10，进入最终上下文 9/10。
- 强制跨仓模式：预期资产召回 9/10，进入最终上下文 9/10。
- 跨仓抽象视图没有发现原路径或符号泄漏。

两个失败样例随后分别修复并回归：

- JAX 同仓任务：允许强 Qwen 相关性为带机制签名的项目资产提供具体任务依据；回归召回与选择均成功。
- youtube-dl 跨仓任务：跨仓检索改用紧凑机制查询，避免长 issue/log 噪声淹没关键信号；回归召回与选择均成功，且无路径泄漏。

这里验证的是检索链路能够找到并安全注入预期资产，不等于证明它提高 CodeBuddy 的 SWE-bench 完成率。

## 5. 相似度阈值校准

对完整互为 Top 10 图重新统计后，共有 2,080 个不重复资产对、4,160 条有向关系；最低相似度已经是 `0.7077`。因此 `0.7` 在当前数据上没有任何过滤作用。

从四个分数区间各确定性抽取 25 对，使用 DeepSeek Flash 严格判断触发条件、根因、修复原理和验证逻辑是否一致：

| 相似度区间 | 可用候选对 | 抽样 | 同机制 | 相关但不同 | 无关 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0.70～0.75 | 66 | 25 | 1 | 10 | 14 |
| 0.75～0.80 | 709 | 25 | 3 | 11 | 11 |
| 0.80～0.85 | 1,026 | 25 | 4 | 12 | 9 |
| 0.85 以上 | 279 | 25 | 5 | 20 | 0 |
| 合计 | 2,080 | 100 | 13 | 53 | 34 |

本轮 13 次批量调用消耗 54,246 input tokens、15,083 output tokens，合计 69,329 tokens。

结论：Embedding 分数越高，候选从“无关”变为“相关”的概率明显提高，但“同一因果机制”的精度仍然很低；即使 0.85 以上也只有 20%。因此不能设置一个相似度阈值后自动晋升。正确用法是用互为 Top K 和相似度缩小搜索空间，再由严格因果判断、组内一致性检查和人工审核决定是否形成团队资产。

这 13 个 `same_mechanism` 只是模型标注，不是已审核团队资产；其中仍可能存在抽象过宽的误判。原始产物：

- `mechanism-stratified-judgments-v1.jsonl`
- `mechanism-stratified-judgments-v1-report.json`

### 全量 2,080 对处理

分层校准只用于验证阈值，随后继续判断了全部 2,080 对：

| DeepSeek 标签 | 数量 | 占比 |
| --- | ---: | ---: |
| `same_mechanism` | 255 | 12.3% |
| `related_but_different` | 1,145 | 55.0% |
| `unrelated` | 680 | 32.7% |

前 100 对判断被断点复用；剩余 1,980 对新增 248 次批量调用、1,387,369 tokens。包含分层校准在内，完整 pairwise 判断共使用 1,456,698 tokens。

255 条正向边覆盖 293 项项目资产，形成 70 个连通分量。不能直接把连通分量当作团队资产，因为 `A≈B`、`B≈C` 不必然意味着 `A≈C`。系统因此执行第二轮组级 DeepSeek 检查：

- 27 个分量满足至少 3 条独立历史和 2 个仓库。
- 组级检查调用 27 次、消耗 68,855 tokens。
- 形成 19 项 `team candidate`，12 项建议因证据或一致性门禁被拒绝。
- 用户明确授权后，19 项候选均完成批量审核，当前为 `status=approved`、最新 revision `evidence_state=reviewed`。
- 审批前自动审计发现其中 1 项残留仓库名并生成清理 revision；清理后再次扫描，19 项公开视图均未发现来源仓库名。
- 使用 Qwen3-Reranker-8B 做共享池冒烟测试时，目标团队资产以 `approved_shared` 池第 1 名进入最终上下文；共选中 3 项、估算 933 tokens，证明审批后的在线可见性和注入链路已打通。

本阶段 DeepSeek 总用量为 1,525,553 tokens。原始产物：

- `mechanism-all-mutual-judgments-v1.jsonl`
- `mechanism-all-mutual-judgments-v1-report.json`
- `mechanism-candidate-groups-v1.json`
- `mechanism-group-generalization-v1-report.json`
- `team-candidate-approval-v1-report.json`

## 6. Dev10 自动检索与 Oracle 审计

冻结 1,190 项项目资产和 19 项已审核团队资产后，已在固定 Dev10 上实际运行 Qwen3-Embedding-8B + Qwen3-Reranker-8B 检索审计：

| 配置 | 每题平均可用候选 | 最终注入 | 零注入任务 |
| --- | ---: | ---: | ---: |
| 当前仓库项目资产 | 0 | 0 | 10/10 |
| 三池但排除共享资产 | 20 | 0 | 10/10 |
| 完整三池（含 19 项共享资产） | 39 | 0 | 10/10 |

当前仓库池为空是因为官方 SWE-bench Train 与 Verified 的仓库本来不重合；代码只显式排除目标任务 ID，没有按仓库过滤。第一版跨仓候选虽然召回，但 Qwen `Top 12 + 0.1` 门禁全部拒绝。

第一版人工审计把 3 个“机制相似”候选标为可用；严格区分信息增量和行动变化后，Django 候选复述题目已经给出的修改，Requests 候选与代理认证没有同根因证据，最终可行动正例仅保留 Astropy 的 `return NotImplemented` 经验。

随后已实现新级联：Qwen 只做相对 Top 20，不再用 `0.1` 否决；DeepSeek Flash 最多判断 20 项，并选择 0～3 项。最终版 Dev10 `context-only` 中 DeepSeek 共判断 136 个候选，使用 71,272 input tokens、18,204 output tokens；最终只在 Astropy 注入 1 项、272 tokens，另外 9 题零注入。该资产的 Qwen 分仅 `0.01087`，证明旧绝对门槛会误杀有效候选。

审计同时修复了跨仓来源误用 Git 祖先校验的问题：所有来源仍必须满足时间先后；只有同仓来源要求 commit ancestry；跨仓来源不再被无意义的 `merge-base` 误杀；未知来源仓库继续 fail-closed。相关测试 50/50 通过。

旧审计产物位于 `topic4-train1000-dev10-retrieval-v1-20260811/DEV10_RETRIEVAL_EXPERIMENT_CN.md`；新级联产物位于 `topic4-train1000-dev10-cascade-v1-20260811/DEV10_QWEN_DEEPSEEK_CASCADE_CN.md`。

## 7. 代码位置

- `MemoryCore/src/team-assets/retriever.ts`：三池候选、双视图、持久化机制向量。
- `MemoryCore/src/team-assets/rrf.ts`：BM25 与向量排名融合。
- `MemoryCore/src/team-assets/qwen-reranker.ts`：SiliconFlow Qwen3-Reranker-8B。
- `MemoryCore/src/team-assets/relevance-ranker-policy.ts`：Qwen 相对 Top K 和故障回退策略。
- `MemoryCore/src/team-assets/context-builder.ts`：最终 0～3 条、Token 预算、去重和安全渲染。
- `MemoryCore/src/team-assets/mechanism-similarity.ts`：机制签名 Embedding 输入与索引版本。
- `MemoryCore/src/team-assets/mechanism-judge.ts`：分层抽样和 DeepSeek 因果机制判断。
- `MemoryCore/scripts/team-assets/retrieval-audit.ts`：检索与泄漏审计。
- `MemoryCore/scripts/team-assets/prepare-swebench-source.ts`：Train 固定抽样与 Verified 排除。

## 8. 验证状态

- MemoryCore：20 个测试文件，124/124 通过。
- MemoryProxy：1 个测试文件，2/2 通过。
- `build:plugin` 成功。
- 完整上游 `build:scripts` 仍被仓库原有的 `scripts/seed-v2/tsconfig.json` 缺失阻断，不是本次修改引入。

## 9. 还没有证明什么

1. 19 项团队资产已经审核通过并能进入共享池，但尚未用固定开发集证明它们对 CodeBuddy 任务结果有净增益。
2. 尚无 SWE-bench 来源可构造权威 `product` 或 `organization` 资产；这两层需要官方文档、产品规范或组织制度。
3. 已冻结资产库并完成新级联 Dev10 审计，当前自动方案为 1/10 注入；尚未运行 CodeBuddy 资产/无资产配对实验。
4. 因此目前可以说“跨仓复用能力与数据基础已实现”，不能说“新方案已经提高任务完成率”。

## 10. 推荐下一步

下一步不再用 Dev10 继续调规则，避免对 10 题过拟合。先冻结当前级联，在独立开发任务上检查 DeepSeek 精度、成本和延迟；确认后再比较：

```text
no_assets
current_project_only
three_pool_without_shared
three_pool_with_reviewed_shared
```

开发集确认有增益后，再冻结代码、资产库、模型、Prompt 和任务，运行 SWE-bench Verified 50 题正式配对实验。
