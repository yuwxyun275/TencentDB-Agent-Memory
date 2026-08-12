# Qwen Top-K Frozen50 评测

## 实验目的

检验移除在线 DeepSeek 资产适用性判断和未校准置信度清零后，仅使用时序/权限硬门、Qwen3-Reranker 排序、去重、Token 预算和 Top-K 数量限制的效果。

## 实验设置

- 数据：与四策略正式实验相同的 Frozen50。
- 资产库：`Verified450 + 原始 SWE-bench test 公开轨迹` 的时序安全资产库，共 1,895 项。
- 解题模型：DeepSeek V4 Flash；DeepSeek 只负责解题，不参与资产筛选。
- 排序：SiliconFlow `Qwen/Qwen3-Reranker-8B`。
- 策略：Qwen Top 3 与 Qwen Top 6。
- 两组各 50 次独立 Agent 解题，总并发 8；结果由官方 SWE-bench Docker Harness 验证。

## 结果

| 策略 | 通过 | 注入任务 | 注入资产次数 | 资产正文 Token | 总 Token |
|---|---:|---:|---:|---:|---:|
| 无资产（既有对照） | 28/50 | 0 | 0 | 0 | 35.07M |
| 候选全量 Top 20（既有对照） | 34/50 | 49 | 956 | 468,722 | 53.20M |
| 旧最小上下文（既有对照） | 34/50 | 17 | 20 | 7,412 | 40.45M |
| Qwen Top 3 | **32/50** | 49 | 143 | 54,477 | 43.72M |
| Qwen Top 6 | **29/50** | 49 | 281 | 104,941 | 44.63M |

相对无资产：

- Top 3：新增通过 7 题、丢失 3 题，净增 4 题，McNemar `p=0.344`。
- Top 6：新增通过 6 题、丢失 5 题，净增 1 题，McNemar `p=1.0`。

Top 3 与 Top 6 直接配对：Top 6 新增 4 题、丢失 7 题，相对 Top 3 净减 3 题，`p=0.549`。

## 结论

1. 去掉 DeepSeek 和置信度清零后，Top 3 能让 49/50 题获得资产，且单次结果高于无资产 4 题，说明不应因旧门控的 17/50 覆盖率否定资产池。
2. Top 6 没有优于 Top 3；更多资产在本轮带来更高 Token 和更低通过数。因此若采用纯 Qwen 在线路线，Top 3 是当前更合理的默认值。
3. 本轮仍不足以宣称统计显著的资产增益。无资产与Top 3各需重复运行，才能区分资产效果和 Agent 运行波动。
4. 旧最小上下文的 34/50 不能与Top 3的32/50仅按总分断言DeepSeek门控更优，因为旧最小上下文的净增全部发生在零注入任务。严格资产贡献应比较真实注入任务的重复配对结果。

## 产物

- 机器分析：`/private/tmp/topic4-qwen-topk-frozen50-v2/analysis/topk-analysis.json`
- Top 3官方报告：`/private/tmp/topic4-qwen-topk-frozen50-v2/harness/codebuddy-deepseek-v4-flash-qwen_top3.topic4-50-qwen-top3-topk-v1.json`
- Top 6官方报告：`/private/tmp/topic4-qwen-topk-frozen50-v2/harness/codebuddy-deepseek-v4-flash-qwen_top6.topic4-50-qwen-top6-topk-v1.json`

