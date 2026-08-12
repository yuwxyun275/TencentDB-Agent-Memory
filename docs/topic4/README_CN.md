# 题目四：面向 AI Coding 的团队资产可感知复用系统

## 一句话说明

系统把历史开发轨迹转换为**带来源、适用范围和验证状态的候选资产**，为新任务选择最小上下文，并记录资产是否真的影响了代码与测试。

它不把“检索到”误写成“产生效果”。完整证据链是：

```mermaid
flowchart LR
  A["历史 Session / 代码 / 文档"] --> B["候选资产抽取"]
  B --> C["来源与测试证据核验"]
  C --> D["团队资产库"]
  D --> E["新 Coding 任务检索"]
  E --> F["最小上下文注入 CodeBuddy"]
  F --> G["决策 / 代码修改 / 测试"]
  G --> H["独立 SWE-bench 验证"]
  H --> I["资产使用回执与候选经验回流"]
```

## 第一性原理

一个团队经验要有价值，至少要回答四个问题：

1. **它从哪里来？** 必须能追溯到 Session 事件、代码位置或文档段落。
2. **它何时适用？** 仓库、路径、版本和前置条件不能丢。
3. **Agent 真的用了它吗？** 只有资产影响了明确决策、代码或工具调用，才记为 `used`。
4. **它真的有效吗？** 只有独立测试或反事实对照支持，才记为 `validated` 或 `contributed`。

因此系统复用原有 `meta_assets` 作为资产主表，并增加五张证据表：

| 表 | 解决的问题 |
| --- | --- |
| `meta_asset_sources` | 资产原文和精确来源在哪里 |
| `meta_asset_revisions` | 资产内容、适用范围、证据状态如何演进 |
| `meta_asset_events` | recalled → selected → injected → used → validated 的事件轨迹 |
| `meta_asset_action_links` | 资产具体影响了哪个决策、补丁、工具调用或测试 |
| `meta_asset_eval_runs` | 不同上下文策略的任务结果、Token、时延和工具调用 |

这些表同时支持 SQLite 和 MongoDB。迁移文件是幂等的：

```text
MemoryCore/scripts/db/migrations/001-team-asset-evidence.sql
```

## 资产是怎样生成的

`DeepSeekAssetExtractor` 使用 `deepseek-v4-flash`，但模型只负责语义提炼，不负责宣布事实成立。它从轨迹中提炼：

- 资产类型：项目约定、历史方案、失败模式、测试方法、代码知识、产品知识、Skill 或 Workflow；
- 简短标题和可执行结论；
- 适用仓库、路径、版本、任务类型、前置条件与风险；
- 支撑结论的原始事件 ID；
- 声称通过的测试事件；
- 忠实度、具体性、适用性、可执行性四项 0～4 的抽取质量评分。

随后 `AssetVerifier` 用程序检查模型输出：

- 引用的事件必须真实存在；
- 测试证据必须对应轨迹中的成功工具结果；
- 可选代码路径必须真实存在；
- 内容按哈希去重；
- 没有足够证据的内容只能进入 `candidate`，不能成为权威资产。

这里的抽取评分不是概率，也不是最终选择分。最终选择分由透明规则计算：相关性 40%、来源可信度 25%、代码路径 15%、新鲜度 10%、历史效果 10%，再扣除 Token 成本。权重只允许在 10 个开发任务上调整，50 个冻结任务不能参与调参。

## 新任务怎样获得最小上下文

检索分两路：

1. BM25 找关键词和标识符相近的资产；
2. 配置 Embedding 时计算语义相似度，按 BM25 60% + 向量 40% 融合。

生产 HTTP 路由直接复用 MemoryCore 已配置的 `EmbeddingService`。独立 CLI 和评测器可传 `--embedding-provider local`；向量模型不可用时硬回退到 BM25。

召回后依次执行权限、仓库、版本和状态硬过滤，再按选择分排序。`minimal_context` 还会去重、过滤低边际价值，并受 Token 与资产数量预算约束；`full_context` 保留所有通过硬过滤的候选，作为对照组。

## CodeBuddy 接入

### Proxy 自动注入

`MemoryProxy` 新增 `TeamAssetsInjector`。它在每轮任务开始时：

1. 从当前 Session 读取 `team_id`、`task_id` 和 `user_key`；
2. 调用 `POST /v3/meta/team-assets/context`；
3. 把返回的最小上下文放入 CodeBuddy 的 `task_context`；
4. 对实际注入的资产记录 `asset_injected`；
5. 网络错误或服务超时返回空上下文，不阻断 CodeBuddy。

配置示例：

```yaml
injection:
  teamAssets:
    enabled: true
    tokenBudget: 400
    maxAssets: 2
```

### 独立 CLI

所有命令都强制要求 `--db`，避免误写正在运行的正式数据库。

```bash
cd MemoryCore
DB=/tmp/topic4-assets.sqlite

pnpm team-assets bootstrap --db "$DB"

export DEEPSEEK_API_KEY='...'
pnpm team-assets ingest \
  --db "$DB" \
  --input ../benchmarks/topic4/data/prepared/source-trajectories.jsonl \
  --team-id team_topic4_local \
  --owner-user-id usr_topic4_local \
  --model deepseek-v4-flash

pnpm team-assets context \
  --db "$DB" \
  --task-id demo-task \
  --team-id team_topic4_local \
  --query 'Fix stale authentication session cache' \
  --repository org/repo \
  --paths src/auth/session.ts \
  --embedding-provider local \
  --token-budget 1200 \
  --max-assets 5
```

`mark-used` 支持 CodeBuddy 明确输出的 `[asset:ID]` 引用。评测运行器还支持独立动作采用验证：只有补丁同时命中资产的精确适用文件和至少 3 个非通用内容指纹，才记为 `used`；仅路径相同不算采用。`validate` 需要独立测试证据；`receipt` 和 `report` 分别生成 CLI 回执与 HTML 报告。

## 公共评测

评测只改变一个变量：提供给 CodeBuddy 的团队资产上下文。模型、任务、代码快照、权限、超时和重试策略保持一致。

| 模式 | 作用 |
| --- | --- |
| `no_assets` | 没有团队资产的真实基线 |
| `full_context` | 所有通过硬过滤的资产，观察上下文膨胀 |
| `minimal_context` | 检索、评分、去重和 Token 预算后的方案 |
| `ablation` | 从最小上下文移除一项关键资产，验证单项贡献 |

数据协议、固定版本、哈希和防泄漏规则见 [PROTOCOL.md](../../benchmarks/topic4/PROTOCOL.md)。当前候选协议使用 OpenHands 与 SWE-agent 在 SWE-bench Verified 上的公开轨迹；固定的 60 个目标任务与 200 条历史轨迹按任务 ID 严格隔离，并保持仓库覆盖。历史任务优先选择公开结果中已成功解题且轨迹可直接审计的记录。

```bash
cd benchmarks/topic4
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python prepare_public_data.py \
  --root /tmp/topic4-public-200-multirun-v1 \
  --source-count 200 \
  --trajectory-run 20241029_OpenHands-CodeAct-2.1-sonnet-20241022 \
  --trajectory-run 20240620_sweagent_claude3.5sonnet \
  --prefer-resolved \
  --reuse-targets-from /tmp/topic4-public-200/data/prepared

.venv/bin/python prepare_workspaces.py \
  --tasks data/prepared/dev-10.jsonl \
  --workspace-root /tmp/topic4-dev-workspaces
```

四种模式使用独立、相同提交的工作区：

```bash
cd ../../MemoryCore
for MODE in no_assets full_context minimal_context ablation; do
  pnpm team-assets:eval run \
    --db /tmp/topic4-assets.sqlite \
    --tasks ../benchmarks/topic4/data/prepared/dev-10.jsonl \
    --workspace-root /tmp/topic4-dev-workspaces \
    --output-dir /tmp/topic4-dev-runs \
    --team-id team_topic4_local \
    --mode "$MODE" \
    --model deepseek-v4-flash \
    --embedding-provider local
done
```

正式矩阵可用脚本并行执行四种策略；每种策略内部默认并发 2 个任务，总并发为 8：

```bash
TOPIC4_DB=/private/tmp/topic4-frozen-50-eval-v2.sqlite \
TOPIC4_WORKSPACE_ROOT=/private/tmp/topic4-frozen-50-workspaces-v2 \
TOPIC4_OUTPUT_ROOT=/private/tmp/topic4-frozen-50-runs-v2 \
./benchmarks/topic4/run_frozen_matrix.sh

TOPIC4_OUTPUT_ROOT=/private/tmp/topic4-frozen-50-runs-v2 \
./benchmarks/topic4/run_official_matrix.sh
```

运行器会关闭 CodeBuddy 自带的自动记忆，保存原始响应、上下文包、模型补丁和精确 Token 用量，并生成 SWE-bench `predictions.jsonl`。任务成功率必须由独立 SWE-bench harness 验证后再导入，Agent 自报成功不计分：

```bash
pnpm team-assets:eval import \
  --db /tmp/topic4-assets.sqlite \
  --mode minimal_context \
  --results /path/to/swe-bench-outcomes.json

pnpm team-assets:eval summary --db /tmp/topic4-assets.sqlite
pnpm team-assets report \
  --db /tmp/topic4-assets.sqlite \
  --tasks ../benchmarks/topic4/data/prepared/dev-10.jsonl \
  --output /tmp/topic4-report.html
```

### 当前 10 任务开发实验

当前结果来自固定的 10 个 SWE-bench Verified 开发任务、40 条隔离历史轨迹、184 项候选资产，以及同一 `deepseek-v4-flash` CodeBuddy 配置。任务通过与否由官方 SWE-bench harness 判断，四组均无基础设施错误。

| 上下文策略 | 通过任务 | 严格通过率 | 总 Token | 平均 Token | 平均工具调用 | 注入上下文 Token |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 无团队资产 | 5 / 10 | 50% | 11,917,806 | 1,191,781 | 27.8 | 0 |
| 全量上下文 | 5 / 10 | 50% | 12,114,715 | 1,211,472 | 30.3 | 6,779 |
| 最小上下文 | **7 / 10** | **70%** | **10,888,337** | **1,088,834** | **25.8** | 4,991 |
| 关键资产消融 | 6 / 10 | 60% | 12,159,850 | 1,215,985 | 26.6 | 3,668 |

在这组开发任务上，最小上下文相对无资产基线多通过 2 个任务，同时总 Token 减少 **8.64%**；相对全量上下文多通过 2 个任务，总 Token 减少 **10.12%**。移除关键资产后通过率从 70% 降至 60%，Token 反而增加 11.68%，说明“注入更少文字”不等于 Agent 整体消耗更少。

严格归因下只有 `django__django-14404` 被记为 `contributed`：无资产基线失败、最小上下文通过，并且 CodeBuddy 明确引用了对应资产。另一个新增通过任务没有明确资产引用，因此只计任务增益，不宣称资产贡献。

- 结构化结果：[topic4-dev10-results.json](../../benchmarks/topic4/topic4-dev10-results.json)
- 可视化回执：[topic4-dev10-report.html](../../benchmarks/topic4/topic4-dev10-report.html)
- Django 贡献证据：[topic4-django-contribution-report.html](../../benchmarks/topic4/topic4-django-contribution-report.html)

这只是用于选择方案和排查工程问题的开发集结果，样本量不足以作为最终泛化结论。正式结果必须冻结策略后，在预先声明的 50 个任务上完整重跑，不能继续根据测试结果调权重。

### 冻结 50 任务历史实验（已隔离，不作为正式结论）

该实验沿用同一 `deepseek-v4-flash`、40 条隔离历史轨迹、184 项候选资产和官方 SWE-bench Harness。四种策略在 200 个独立工作区中并行执行，50 个目标任务与资产来源任务 ID 零重合。

后续审计发现，旧运行器把 CodeBuddy 共享额度返回的 `429` 当作普通预测提交。200 次运行中有 36 次最终结果包含额度错误：无资产 10 次、全量上下文 7 次、最小上下文 6 次、关键资产消融 13 次。四组污染比例不同，因此下面的完成率和 Token 只能作为故障复盘数据，不能用于证明策略优劣。原始产物已冻结保存，未被新实验覆盖。

| 上下文策略 | 原始通过任务 | 原始严格通过率 | 原始总 Token | 平均工具调用 | 注入上下文 Token | 估算模型费用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 无团队资产 | **27 / 50** | **54%** | **43,878,899** | **22.52** | 0 | ¥3.61 |
| 全量上下文 | 23 / 50 | 46% | 48,613,382 | 25.04 | 48,216 | ¥3.98 |
| 最小上下文 | **27 / 50** | **54%** | 48,902,601 | 24.72 | **28,367** | ¥4.01 |
| 关键资产消融 | 21 / 50 | 42% | 40,341,471 | 19.88 | 21,535 | ¥3.35 |

模型阶段共记录 181,736,353 Token；此前给出的 ¥14.94 是按公开单价计算的理论估值，不是用户 DeepSeek 账户的实际扣款。由于存在 429 污染，不再对这些数字做效果归因。

旧表中最小上下文与无资产都显示 27 题通过，但这个相等结果同样不能解读，因为两组受到的额度错误不同。必须在同一自有 API、零基础设施错误的新协议下重跑后再比较。

严格证据链下，旧实验没有资产被标为 `contributed`。系统只记录“结果发生变化”，不把相关性自动解释成因果贡献。

- 结构化结果：[topic4-frozen50-results.json](../../benchmarks/topic4/topic4-frozen50-results.json)
- 可视化报告：[topic4-frozen50-report.html](../../benchmarks/topic4/topic4-frozen50-report.html)
- 可复现运行清单：[topic4-frozen50-run-manifest.json](../../benchmarks/topic4/topic4-frozen50-run-manifest.json)
- 四组官方 Harness 报告位于 [`benchmarks/topic4`](../../benchmarks/topic4/)

### v3 高精度覆盖实验

新实验使用用户自己的 `api.deepseek.com` 配置，并由运行器校验 provider host 与 API key 指纹，避免再次使用 CodeBuddy 共享额度。200 条公开历史开发轨迹经过结果优先的证据抽取后生成 662 项资产：141 项候选、449 项来源已核验、72 项由历史成功结果或测试支持。抽取共调用 DeepSeek 201 次，记录 1,441,194 Token。

检索采用“宁可不注入，也不注入错误经验”的策略：候选资产必须依次通过仓库、证据状态、版本、异常症状、路径/领域匹配、LLM 边际信息增益和 Token 预算门控。对 100 个与历史来源任务 ID 零重合的 SWE-bench Verified 任务进行纯检索筛查时：

- 100 / 100 次运行无 provider 或 runner 错误；
- 仅 `pytest-dev__pytest-7236` 选择 1 项资产，其余 99 题主动零注入；
- 100 题 LLM 重排共消耗 88,040 Token；被选上下文为 166 Token；
- 筛查过程不读取目标任务的 gold patch、test patch 或隐藏测试。

随后对该覆盖任务使用独立工作区进行真实反事实 A/B：

| 策略 | 官方 SWE-bench | Agent Token | 工具调用 | 注入上下文 | 证据状态 |
| --- | ---: | ---: | ---: | ---: | --- |
| 无团队资产 | 0 / 1，空补丁 | 973,071 | 30 | 0 | 未完成 |
| 最小上下文 | **1 / 1** | 2,133,055 | 53 | 170 | `used → validated → contributed` |

最小包只提供了来自另一历史任务的精确回归测试方法；CodeBuddy 明确引用该资产，修改 `src/_pytest/unittest.py` 与 `testing/test_debugging.py`，补丁通过官方 Harness。第二次独立最小上下文运行也通过官方 Harness，说明修复方向可复现；但该次轨迹消耗 3,416,911 Token 且未显式引用资产，因此不计为新的 `contributed` 证据。

这个结果证明了一条真实资产能够把同任务从失败变成成功，但样本量只有 1，且成功组 Token 高于失败基线，不能据此宣称整体完成率或 Token 已优化。当前可成立的结论是：错误注入已得到有效抑制，严格贡献链已跑通；下一步需要扩大高质量历史覆盖，再进行预注册、多次重复的正式 A/B。

归因数据使用运行级 `eval_run_id` 隔离。评测导入必须显式绑定被验证运行与无资产基线；`recalled`、`selected`、`injected`、`used`、`validated`、`contributed` 六个阶段均绑定同一次运行。重复导入具有幂等性，不会重复生成验证或贡献事件。HTML 报告也按运行过滤，只展示本次最小上下文运行及其指定基线，避免同一任务的后续重跑污染证据链。

### v4 路径导航与成本优化

对成功轨迹复盘后发现，主要 Token 浪费不是 166 Token 的资产包，而是 Agent 重复定位文件、扫描文档和调试本地依赖。v4 增加两项通用约束：仓库路径推断只返回 Git 已跟踪文件并优先实现代码；Prompt 注入最多 8 个候选路径，并限制无关环境排查和宽泛搜索。

在相同任务、相同历史资产、相同 `deepseek-v4-flash` 和相同官方 Harness 下：

| 运行 | 官方结果 | 总 Token | 工具调用 | 耗时 | 严格贡献链 |
| --- | ---: | ---: | ---: | ---: | --- |
| 无资产基线 | 0 / 1，空补丁 | 973,071 | 30 | 98.0s | 无 |
| 原始成功最小上下文 v1 | 1 / 1 | 2,133,055 | 53 | 352.2s | 显式引用 |
| **优化最小上下文 v4** | **1 / 1** | **1,097,915** | **29** | **145.7s** | 独立动作验证 |
| 独立重复 v5 | 1 / 1 | 1,369,550 | 38 | 280.7s | 独立动作验证 |

v4 相比原始成功最小上下文减少 **48.5% Token**、**45.3% 工具调用**和 **58.6% 耗时**；v5 也通过官方 Harness，说明优化方向不是单次偶然。v4 的 CodeBuddy 在 25 轮上限处未输出最终总结，但已产生完整正确补丁，官方 Harness 判定通过；资产采用由独立动作验证器根据测试文件与内容指纹确认，而不是依赖 Agent 自报。

这些仍是单任务诊断结果，只能证明“同一成功任务的成本得到降低”，不能外推为全体 SWE-bench 的完成率或 Token 改善。无资产基线虽然 Token 更低，但没有完成任务，因此不能作为成功成本基线。

- 结构化 A/B 结果：[topic4-pytest-contribution-v1-results.json](../../benchmarks/topic4/topic4-pytest-contribution-v1-results.json)
- 本轮可复现清单：[topic4-covered-v2-run-manifest.json](../../benchmarks/topic4/topic4-covered-v2-run-manifest.json)
- 可展开证据链报告：[topic4-pytest-contribution-v2-report.html](../../benchmarks/topic4/topic4-pytest-contribution-v2-report.html)
- 归因修复与备份清单：[topic4-covered-v3-provenance-manifest.json](../../benchmarks/topic4/topic4-covered-v3-provenance-manifest.json)
- 优化结构化结果：[topic4-pytest-optimization-v4-results.json](../../benchmarks/topic4/topic4-pytest-optimization-v4-results.json)
- 优化产物校验清单：[topic4-optimized-v4-v5-manifest.json](../../benchmarks/topic4/topic4-optimized-v4-v5-manifest.json)
- 优化证据链报告：[topic4-pytest-contribution-v4-optimized-report.html](../../benchmarks/topic4/topic4-pytest-contribution-v4-optimized-report.html)
- v4 官方报告：[codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v4-optimized.json](../../benchmarks/topic4/codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v4-optimized.json)
- v5 独立重复官方报告：[codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v5-attributed.json](../../benchmarks/topic4/codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v5-attributed.json)
- 无资产官方报告：[codebuddy-deepseek-v4-flash-no_assets.topic4-pytest-noassets-v1.json](../../benchmarks/topic4/codebuddy-deepseek-v4-flash-no_assets.topic4-pytest-noassets-v1.json)
- 最小上下文官方报告：[codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v1.json](../../benchmarks/topic4/codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v1.json)
- 第二次最小上下文官方报告：[codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v3.json](../../benchmarks/topic4/codebuddy-deepseek-v4-flash-minimal_context.topic4-pytest-minimal-v3.json)

## V2：可执行资产、自适应检索与因果评测

V2 在原证据链上增加六项能力：人工审核的 Oracle 上界、可执行资产卡、轻量代码结构图、任务级隔离的轻量排序器、自适应 Token 预算，以及冻结上下文后一次只移除一项资产的反事实消融。

这些能力已通过本地单元测试和端到端冒烟，但尚未完成新的 50 题正式模型实验。完整设计、命令、实测准备耗时和正式实验时间估计见 [`benchmarks/topic4/v2/EXPERIMENT_PLAN.md`](../../benchmarks/topic4/v2/EXPERIMENT_PLAN.md)。

必须区分三个结果：Oracle 判断资产库是否存在可用知识；自动最小上下文判断系统能否找到知识；精准消融判断被采用的知识是否真正改变结果。三者不能互相替代。

## 归因边界

- `recalled`：进入候选集，不代表有用。
- `selected`：通过过滤并进入最小包，不代表 Agent 采用。
- `injected`：进入 CodeBuddy 上下文，不代表影响结果。
- `used`：CodeBuddy 明确引用资产，或独立动作验证器同时确认精确路径与内容指纹，并关联到补丁或动作。
- `validated`：独立验证器证明相关结果通过。
- `contributed`：同任务无资产基线失败、资产模式成功，并且该资产在资产模式中被实际使用。
- `corrected`：资产本身被证据证明错误或过期。运行器故障、任务失败都不会自动把资产标成错误。

当前实现不会把召回当使用、把 Agent 自报成功当任务通过，也不会把受额度错误污染的旧实验继续包装成正式结论。正式汇总结果必须来自自有 provider、独立 Harness、零基础设施错误和同协议配对实验。
