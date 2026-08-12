# AI Coding 团队资产复用系统：项目完整交接文档

> 更新时间：2026-08-12  
> 用途：把本文件交给新的 AI 对话，模型应先完整阅读，再讨论设计、优化、实验或简历。  
> 可信度原则：代码、结构化审计和正式实验产物高于聊天总结。若本文与旧文档冲突，以本文标注的“当前状态”和对应原始产物为准。

## 0. 新对话先读这里

项目的本质不是修改 CodeBuddy 的模型或原生 Memory，而是在 CodeBuddy CLI 外部增加一层**团队工程记忆与上下文控制层**：

1. 从历史开发 Session、工具轨迹、代码 Diff、测试结果、项目代码和文档中生成可复用资产。
2. 面对新任务时，只选择少量真正相关、可信且版本兼容的资产。
3. 在任务开始前或执行过程中，把资产作为上下文提供给 CodeBuddy。
4. 记录资产是否经历“召回、筛选、注入、采用、验证、贡献确认”。
5. 用真实代码补丁和隔离回归测试判断任务是否完成，而不是相信 Agent 自报成功。

最低层的数据流确实属于 RAG，但完整系统不只是向量检索。它还包括资产生产、来源治理、版本与权限过滤、Token 预算、运行时证据触发、使用归因、反事实评测和候选经验回流。更准确的定位是：

> **以混合检索为底座的团队工程记忆、上下文编排与可信归因系统。**

当前最可靠的正式结论来自 2026-08-12 的新四策略 Frozen50 实验：无资产、仓库全量、候选全量、最小上下文分别完成 28/50、31/50、34/50、34/50。最小上下文相较候选全量减少 23.95% 总 Token 和 98.42% 资产正文 Token，并保持相同完成率。但是最小上下文相对无资产的净增 6 题来自零资产注入任务，`p=0.109`，不能归因给资产内容。旧的 33/50、32/50 结果保留为历史实验，不再作为当前主结论。

### 2026-08-12：Frozen50 四策略正式评测已完成

使用 Verified 剩余 450 条轨迹和原始 SWE-bench test 排除全部 Verified 后的 1,794 条轨迹，共形成 1,895 项候选资产。固定 Frozen50 覆盖 10 个仓库、每仓库 5 题，来源与目标题 ID 重叠为 0，未导出目标题 gold patch 或 test patch；同仓来源额外执行时间与 Commit 祖先过滤。

四组各运行 50 次 CodeBuddy，全部为 DeepSeek V4 Flash 直连且 provider-clean，并由 SWE-bench 4.1.0 官方 Docker Harness 验证，最终均为 0 基础设施错误：

| 策略 | 通过 | 总 Token | 资产正文 Token | 平均工具调用 | P50 | P95 |
|---|---:|---:|---:|---:|---:|---:|
| 无资产 | 28/50 | 35.07M | 0 | 27.74 | 112.8s | 501.6s |
| 仓库全量 | 31/50 | 68.04M | 2.086M | 40.10 | 171.5s | 777.4s |
| 候选全量 | 34/50 | 53.20M | 468.7K | 32.36 | 156.9s | 668.6s |
| 最小上下文 | 34/50 | 40.45M | 7.4K | 29.90 | 159.5s | 553.2s |

最小上下文相对候选全量保持 34/50，总 Token 下降 23.95%、资产正文下降 98.42%、平均工具调用下降 7.60%、P95 下降 17.26%，但 P50 略慢 1.65%。相对无资产新增通过 8 题、丢失 2 题，McNemar `p=0.109`。严格归因复核发现：17 道实际注入资产的题目两组均为 7/17；8 道明确采用资产的题目没有新增通过，反而丢失 1 题；总体净增 6 题全部来自零资产注入组。因此本轮证明了最小化的效率价值，但没有证明资产内容提高完成率。完整报告见 [`FOUR_ARM_FROZEN50_EVAL_CN.md`](./FOUR_ARM_FROZEN50_EVAL_CN.md)。

### 2026-08-11：Train 1000 与三池检索已经落地

本次实现解决的是“资产只能在原仓库使用”的结构性问题，但没有把跨仓经验直接升级成团队权威知识：

```text
同一项历史资产
  ├─ 项目细节视图：保留仓库、路径、符号和具体改法，只服务当前仓库
  └─ 抽象机制视图：只保留触发、根因、动作、验证和边界，可参与跨仓召回

在线检索
  ├─ 池 1：当前仓库项目资产
  ├─ 池 2：已审核的团队 / 产品 / 组织共享资产
  └─ 池 3：其他仓库项目资产的抽象机制视图
       -> 每池 BM25 + Qwen Embedding Top 20
       -> RRF 融合
       -> Qwen3-Reranker-8B 只做相对 Top 20
       -> DeepSeek Flash 判断同问题/同机制与行动价值
       -> 可信门禁、去重和 Token 预算后注入 0～3 项
```

四级治理含义：

- `project`：项目专属历史，可同时保存细节视图和抽象视图。
- `team`：至少有多条独立历史支持、经模型归纳并由人工审核的团队经验。
- `product`：特定产品线适用的权威知识或约定。
- `organization`：组织级安全、合规和工程规范。

后三级不是从 SWE-bench 单条历史自动发布出来的。自动归纳只能产生 `candidate`；人工审核后才能进入共享资产池。

数据侧已从固定 revision 的 SWE-bench Train 19,008 条中，按仓库均衡且可复现地抽取 1,000 条历史，覆盖 35 个仓库。代码只显式排除 Verified 任务 ID；Train 与 Verified 仓库为 0 重叠是官方 split 自身的性质，不是我们按仓库过滤。DeepSeek Flash 共生成 1,190 项 `project` 资产，覆盖 994 个历史任务；6 个任务没有可靠产物。这里使用的是历史问题描述和 accepted patch，不是让 Agent 重新解 1,000 道题，也不是完整解题轨迹。因此证据状态统一为 `source_verified`，不能宣称已在目标仓库或测试中验证。

Qwen3-Embedding-8B 已为 1,190 项机制视图建立 2,048 维持久化索引。跨仓共计算 685,665 对相似度，并用 100 对分层样本校准 Embedding 分数与因果一致性的关系。完整实现与实验口径见 [`TRAIN1000_IMPLEMENTATION_REPORT_CN.md`](./TRAIN1000_IMPLEMENTATION_REPORT_CN.md)。

随后对完整互为 Top 10 图做了分层校准：2,080 个不重复候选对全部高于 0.7，但四个分数区间各抽 25 对后，DeepSeek 只将 13/100 判为同一因果机制；0.85 以上也只有 5/25。因此 0.7 不能作为自动晋升线，相似度只能用于候选召回。

校准后已继续处理全部 2,080 对：DeepSeek 判定 255 对为 `same_mechanism`、1,145 对为 `related_but_different`、680 对为 `unrelated`。255 条正向边覆盖 293 项资产，形成 70 个连通分量；其中 27 个满足至少 3 条独立历史、2 个仓库。经过第二轮组级拆分与一致性检查，生成 19 项 `team candidate`。用户明确授权后，19 项均已完成审核并变为 `approved + reviewed`；其中 1 项在审批前自动清除了残留仓库名。共享池冒烟测试确认目标团队资产能经 Qwen 重排成为第 1 名并进入最终上下文。

### 2026-08-11：Dev10 检索审计结论

固定 Dev10 的真实 Qwen 检索审计已经完成。当前仓库池因 Train/Verified 仓库完全隔离而为空；跨仓抽象池每题平均 20 项，加入 19 项共享资产后平均 39 项，但三种自动资产配置最终都为 0 注入（10/10 零注入）。因此没有继续重复运行输入完全相同的四组 CodeBuddy。

第一版人工 Oracle 曾标出 3 条“机制相似”经验，但严格复核后只有 Astropy ↔ Pandas 的 `return NotImplemented` 对当前任务提供新增行动；Django 资产复述题目已有修改，Requests 资产没有同根因证据。当前严格可行动正例为 1/10。

已实现 `Qwen 相对 Top 20 → DeepSeek Flash 最终判断 → 规则复核 → 注入 0～3 项`。Qwen 不再使用未经校准的 `0.1` 一票否决。最终版 Dev10 `context-only` 中 DeepSeek 判断 136 个候选，最终只在 Astropy 注入正确资产（272 tokens），其 Qwen 分为 `0.01087`；另外 9 题零注入，19 项团队资产没有一项被选中。判断详情已写入资产事件，可供后续蒸馏使用，但当前不训练轻量排序器。

审计还发现并修复了跨仓来源被 Git commit ancestry 误杀的问题。现在所有来源都检查时间，同仓来源额外检查 ancestry，跨仓来源跳过无意义的 ancestry，未知仓库元数据仍 fail-closed。相关测试 50/50 通过。完整报告见隔离评测目录中的 `DEV10_RETRIEVAL_EXPERIMENT_CN.md`。

### 2026-08-11：Train 5000 扩容已完成

固定 Train 样本已从 1,000 扩到 5,000，覆盖同样的 35 个仓库。复用旧的 994 个来源后，DeepSeek Flash 新处理 4,006 条且 0 失败，最终形成 6,075 项项目资产，覆盖 4,981 个历史来源。抽取阶段报告 16,889,427 tokens，按本轮采用的单价估算约人民币 21 元。

Qwen3-Embedding-8B 已完成 6,075/6,075 项索引。跨仓互为 Top 10 的 9,164 对全部高于 0.7；DeepSeek 判定其中 1,877 对为同一机制，形成 315 个连通分量。125 个分量满足至少 3 个来源和 2 个仓库，组级检查最终生成 81 项新的团队通用候选。严格人工审核后，56 项成为 `approved + reviewed`，25 项因过宽、混合机制、重复、过时或不安全继续保持 `candidate`；加上旧 19 项，当前共享池共有 75 项已审核团队资产。

使用与 Train1000 完全相同的固定 Dev10 运行新资产库后，自动结果从 1/10 注入变成 3/10、共 4 条资产。但逐条对照任务和目标 patch 后：Pylint 资产只复述题目已有动作；Requests 资产属于认证领域但根因错误；Astropy 的两条 `NotImplemented` 经验有效但重复。因此严格有效覆盖仍为 1/10，最小上下文应只保留 Astropy 的一条。

这个结果说明当前瓶颈已经从“资产数量”转为“最终适用性判断精度与语义去重”。在继续扩数据或运行 CodeBuddy 配对实验前，应先针对“题目已给出答案、同领域不同根因、同机制重复”建立负例评测。完整报告见 [`TRAIN5000_IMPLEMENTATION_REPORT_CN.md`](./TRAIN5000_IMPLEMENTATION_REPORT_CN.md)。

### 2026-08-11：独立 Frozen50 检索审计已完成

在与 Dev10 无任务重叠的 50 道冻结 Verified 题目上，检索链完整运行 50/50。每题最多从已审核共享池和跨仓抽象池各取 20 条，共记录 2,000 个候选事件；自动选择器在 6/50 题中选出 8 条资产，44/50 零选择。

逐条对照题目和标准补丁后，只有 `pydata__xarray-6744` 的 Pandas 居中滚动窗口经验严格有效：其 offset / 截断窗口机制与目标补丁一致。其余 7 条属于题目已有信息、同主题不同根因或错误动作。严格覆盖为 1/50，选择精确率为 1/8。另有 `django__django-16899` 一次 Reranker JSON 解析异常。完整报告见 [`FROZEN50_RETRIEVAL_AUDIT_CN.md`](./FROZEN50_RETRIEVAL_AUDIT_CN.md)。这进一步确认下一瓶颈是最终适用性判断，而不是继续增加资产数量。

## 1. 当前仓库状态

- 工作区：`/Users/xiaomo/Projects/agent/TencentDB-Agent-Memory-topic4`
- 当前分支：`codex/topic4-team-assets`
- 当前 HEAD：`0aff21a2d9f2b8a0354aaa80a2e586aab4054562`
- HEAD 对应 Git tag：`v2.0.0`
- `v2.0.0-beta.1` 是祖先提交 `41444344ce11467a5b5ad6aa032f5e261da1f4d2`
- 题目四没有像题目三一样指定必须基于 `v2.0.0-beta.1`，因此当前 Topic 4 工作区基于 `v2.0.0` 开发是合理的。
- `MemoryCore/package.json` 内部版本仍写作 `2.0.0-beta.1`，这是上游仓库自身的版本标记，与 Git 基线 tag 不同。
- 工作区存在大量未提交改动和实验产物。不要执行 `git reset --hard`、`git clean` 或覆盖式切分支。
- 旧的 Topic 3 实现和当前 Topic 4 实现不是同一个目标，不应继续混在一起讨论或评测。

### 当前验证状态

2026-08-11 重新执行了相关测试：

| 模块 | 测试结果 |
| --- | ---: |
| MemoryCore（含 team-assets） | 20 个测试文件，125/125 通过 |
| MemoryProxy TeamAssetsInjector | 1 个测试文件，2/2 通过 |
| 合计 | 127/127 通过 |

`pnpm build` 的插件主体与多个脚本能够编译，但完整命令最终失败，因为上游 `v2.0.0` 的 `MemoryCore/package.json` 引用了不存在的 `scripts/seed-v2/tsconfig.json`。该问题在基线 tag 中已经存在，不是 Topic 4 修改引入。当前结论应写成：

- `build:plugin` 成功。
- Topic 4 相关测试全部通过。
- 完整上游 `build:scripts` 被缺失的 `seed-v2` 目录阻断。

## 2. 竞赛题目要解决什么

题目四要求构建“面向 AI Coding 的团队资产可感知复用系统”。核心证据链是：

```text
资产来源
  -> 任务相关性判断
  -> 注入或调用
  -> 具体决策、代码变更或验证动作
  -> 测试或任务结果
  -> 资产效果回执
```

官方关注的不是“检索到多少条”，而是：

- 资产是否真的被 Agent 采用。
- 用户能否看懂资产影响了什么。
- 测试或反事实对照能否证明资产带来价值。
- 新任务能否生成带来源和验证状态的候选资产，而不是直接写成团队权威知识。

当前本地工作区尚未包含比赛最终使用的腾讯数据库 200 个历史人工 Session 和 10 个官方 Benchmark 任务，因此本项目先使用公开 Coding Agent 轨迹和 SWE-bench Verified 建立可替换的数据协议。官方数据到来后主要替换输入适配器、仓库信息和评测任务，不需要推翻资产表、检索服务、注入协议和证据链。

## 3. 第一性原理

Coding Agent 完成任务至少需要三类信息：

1. 当前任务要求什么。
2. 当前代码实际上是什么状态。
3. 过去是否存在能减少试错的经验、约定、测试方法或失败模式。

直接把全部历史内容塞给模型会产生三个问题：

- 输入 Token 增长。
- 无关经验会干扰定位和决策。
- 即使任务通过，也无法证明是哪一项资产起作用。

因此系统必须同时优化两个目标：

```text
第一优先级：任务正确完成
第二优先级：在完成率不下降时，减少 Token、时延和工具调用
```

系统需要回答四个不可跳过的问题：

1. **来源**：资产来自哪个 Session 事件、Commit、文件或文档段落。
2. **适用性**：资产适用于哪个仓库、版本、路径、任务类型和前置条件。
3. **采用**：Agent 是否让资产影响了实际决策、代码或工具动作。
4. **效果**：测试或同任务反事实对照是否支持它产生正向贡献。

## 4. 系统边界

### 系统做了什么

- 在 CodeBuddy 外部维护团队工程资产。
- 将历史开发内容转成结构化资产及来源证据。
- 根据新任务检索、过滤、排序和压缩资产。
- 通过 Proxy、CLI 或运行时 Hook 向 CodeBuddy 提供上下文。
- 将资产与代码修改、工具调用和测试结果建立关联。
- 生成 JSON、CLI 摘要和 HTML 资产使用回执。
- 通过 SWE-bench Docker Harness 验证最终补丁。

### 系统没有做什么

- 没有修改 CodeBuddy 模型参数。
- 没有微调 DeepSeek 或 CodeBuddy。
- 没有使用强化学习。
- 没有直接修改 CodeBuddy 原生 Memory。
- 没有把每次召回都宣称为“资产有效”。
- 没有把 Agent 自己说“已完成”当作任务通过。
- 没有要求必须使用 MCP。当前主路径是 CLI、HTTP、MemoryProxy 和 Hook。

### 与原有 L0-L3 Memory 的关系

原项目的 L0-L3 主要面向 OpenClaw/Hermes 对话记忆：

- L0 保存原始对话。
- L1 抽取事实、事件和指令。
- L2 聚合场景或任务结构。
- L3 总结长期画像。

Topic 4 没有删除或破坏这些能力，而是在旁路新增团队开发资产域。复用了原项目的 `meta_assets`、元数据存储、Gateway、权限模型和 MemoryProxy 注入框架，但没有把 L0-L3 直接当作 Coding 资产 schema。原因是 Coding 资产还必须表达代码路径、Commit、补丁、测试、失败尝试和任务结果。

## 5. 总体架构

```mermaid
flowchart TD
  A["历史 Session / 工具轨迹 / 代码 Diff / 测试 / 文档"] --> B["开发知识提炼"]
  B --> C["来源、路径、Commit、测试证据校验"]
  C --> D["候选团队资产库"]

  E["新 Bug Fix 或 Feature 任务"] --> F["任务分类与信号提取"]
  D --> G["BM25 / 可选向量召回 / 代码结构匹配"]
  F --> G
  G --> H["仓库、权限、时间、Commit 祖先关系硬过滤"]
  H --> I["规则评分 / 可选 LLM 重排 / Token 预算 / 弃权"]

  I --> J["任务前最小上下文"]
  I --> K["运行时 JIT 上下文"]
  J --> L["CodeBuddy CLI"]
  K --> L

  L --> M["工具调用 / 代码修改 / 测试"]
  M --> N["SWE-bench 隔离容器验证"]
  N --> O["资产生命周期与效果回执"]
  O --> P["候选新资产 / 修订 / 过期或降权建议"]
```

一个更简单的理解是：

```text
历史经验 -> 资产库 -> 当前任务筛选 -> 给 CodeBuddy -> 修改代码 -> 独立测试 -> 回写证据
```

## 6. 资产如何生成

### 输入

系统支持或规划支持以下来源：

- 历史人工开发 Session。
- Coding Agent 对话及工具调用轨迹。
- 代码 Diff、Commit 和文件位置。
- 测试命令、测试结果和失败输出。
- 项目代码、项目文档和产品知识。
- 已有 Skill、Workflow 或团队约定。

当前公开替代数据主要来自 SWE-agent 和 OpenHands 的公开轨迹。公开轨迹不等于全部正确经验，因此优先使用已成功解题的轨迹，并继续由程序验证来源和测试证据。

### LLM 的职责

LLM 只负责把非结构化历史内容提炼为固定结构，例如：

```json
{
  "kind": "failure_pattern",
  "claim": "更新认证状态后需要清理 session cache",
  "scope": ["auth", "session"],
  "applicable_versions": ["v2.x"],
  "source_spans": ["session_17:event_42"],
  "evidence": ["test_session_cache passed"],
  "extraction_quality": {
    "faithfulness": 4,
    "specificity": 4,
    "applicability": 3,
    "actionability": 4
  }
}
```

可提炼的资产类型包括：

- 项目约定。
- 历史方案。
- 失败模式或反模式。
- 测试方法。
- 代码知识。
- 产品知识。
- Skill 或 Workflow。

LLM 给出的抽取分不是事实概率，也不是最终选择分。它只表示抽取内容的忠实度、具体性、适用性和可执行性。资产是否可信，仍由来源和测试证据决定。

### 程序验证

`AssetVerifier` 等确定性逻辑负责检查：

- 引用的 Session、事件、文件和 Commit 是否存在。
- 声称的测试是否真的执行并成功。
- 资产是否错误引用目标任务的 gold patch、test patch 或未来信息。
- 来源时间是否早于目标任务。
- 来源 Commit 是否为目标 `base_commit` 的祖先。
- 内容是否重复或与既有资产冲突。
- 版本是否过期。
- 路径是否属于声明仓库。

自动生成资产默认进入 `candidate`，不会直接成为团队权威资产。更高证据状态需要来源核验、测试验证或人工审核。

### 四级治理与资产双视图（2026-08-11 已实现）

资产的治理范围分为 `project/team/product/organization` 四级。历史任务首先形成 `project` 资产；一项项目资产同时可以有项目细节视图和去项目锚点的机制视图。旧字段 `project_specific/team_general` 继续兼容，但不再是完整模型。

```text
历史任务
  -> project：保留原仓库、路径、符号和具体操作，直接服务同仓任务
  -> mechanism_signature：去掉项目锚点，只保留触发条件、根因、动作、验证和边界
  -> 按稳定机制族离线分组
  -> 至少 3 条独立历史且覆盖至少 2 个仓库
  -> DeepSeek 判断是否为同一因果机制
  -> team candidate
  -> 人工明确审核
  -> reviewed + approved 后才允许跨仓检索和注入
```

关键约束：

- `mechanism_signature` 是聚类和跨仓检索特征；跨仓注入时只能渲染经过清洗的抽象视图，不能暴露原项目路径和 API。
- 没有形成跨仓证据的资产继续作为 `project` 使用，不强行晋升为共享权威资产；它的抽象视图仍可作为低信任跨仓候选参加检索。
- 相同主题、技术栈相似或泛泛常识不算同一机制。
- 通用候选必须无仓库名、路径、类名、函数名和项目 API，并带可执行步骤、验证方法、风险边界及来源资产链。
- 自动归纳结果一律为 `candidate`；`candidate` 会被上下文门禁拒绝。
- 只有显式执行人工审核后，系统才创建新的不可变 `reviewed` revision，并把主资产状态改为 `approved`。

实现位置：

- `MemoryCore/src/team-assets/mechanism.ts`：签名规范化、固定机制族和旧资产回退。
- `MemoryCore/src/team-assets/mechanism-generalizer.ts`：签名回填、跨仓分组、候选生成、来源链和审核晋升。
- `MemoryCore/scripts/team-assets/cli.ts`：`generalize` 与 `approve-general` 命令。
- `MemoryCore/src/team-assets/mechanism-generalizer.test.ts`：阈值、去项目锚点、不可变 revision 和审核门禁测试。

操作示例：

```bash
DEEPSEEK_API_KEY=... npm run team-assets -- generalize \
  --db /absolute/path/assets.sqlite \
  --team-id TEAM \
  --owner-user-id USER \
  --min-sources 3 \
  --min-repositories 2 \
  --report-file /absolute/path/generalization-report.json

npm run team-assets -- approve-general \
  --db /absolute/path/assets.sqlite \
  --asset-id ASSET \
  --reviewer-id USER \
  --rationale "人工确认的适用条件与原因" \
  --approved true
```

在 50 条固定 SWE-bench Train 来源形成的 68 项项目资产上，第一轮已成功回填 68/68 项机制签名，消耗 32,799 tokens。按“3 条独立历史、2 个仓库”执行后没有可靠通用候选；这是当前小样本任务高度分散的结果，不是把阈值降下来或用泛泛经验凑数。报告位于：

- `train-assets-generalization-v1-report.json`：机制签名回填。
- `train-assets-generalization-v2-report.json`：稳定机制族归并后的通用候选检查。

此后已扩展到 1,000 条 Train 历史，生成 1,190 项项目资产，并完成 2,080 个互为 Top 10 候选对的因果判断、27 个证据充分机制组的组级检查和 19 项团队候选生成。19 项现均已人工审核为 `approved + reviewed`，能够进入三池检索的共享资产池。

## 7. 数据模型与存储

系统复用原有 `meta_assets` 作为资产主表，并新增五张证据表：

| 表 | 作用 |
| --- | --- |
| `meta_asset_sources` | 保存 Session、文档、代码、Commit、事件 ID 等精确来源 |
| `meta_asset_revisions` | 保存资产版本、正文、适用范围和证据状态的变化 |
| `meta_asset_events` | 保存 recalled、selected、injected、used、validated、contributed、corrected 事件 |
| `meta_asset_action_links` | 关联资产与决策、代码补丁、工具调用、测试和用户反馈 |
| `meta_asset_eval_runs` | 保存任务、策略、Token、时延、工具调用和验证结果 |

迁移文件：[`MemoryCore/scripts/db/migrations/001-team-asset-evidence.sql`](../../MemoryCore/scripts/db/migrations/001-team-asset-evidence.sql)

存储同时支持：

- SQLite：适合本地开发、单机部署和可复现实验。
- MongoDB：适合团队服务器、多用户和集中式资产管理。

因此项目并不要求云端 CodeBuddy 连接用户本机 SQLite。生产形态可以把 MemoryCore 与 MongoDB 部署为团队服务，CodeBuddy 通过 HTTP 或 Proxy 获取上下文。

## 8. 检索与上下文决策

### 检索不是“直接取 Top-K”

当前流程是：

```text
任务解析
  -> 池 1：当前仓项目细节资产
  -> 池 2：已审核的 team/product/organization 共享资产
  -> 池 3：其他仓项目资产的抽象机制视图
  -> 每池 BM25 + Embedding，RRF(k=60) 取 Top 20
  -> 合并最多 60 条，Qwen3-Reranker-8B 只做相对 Top 20
  -> DeepSeek Flash 判断同问题/同机制、信息增量和行动变化
  -> 权限、证据、版本、时间、Commit 和安全门禁
  -> 规则评分、去重、池多样性与 Token 预算
  -> 最终 0～3 项
```

各阶段的意义：

- 任务分类判断需要项目约定、历史方案、失败经验、测试方法还是代码知识。
- BM25 擅长文件名、错误码、函数名和精确术语。
- Embedding 擅长措辞不同但语义相近的问题。
- 代码结构匹配利用目录、文件 stem、符号和测试文件关系。
- 硬过滤先删除无权限、过期、未来来源或 Commit 不兼容的资产；跨仓项目资产只能走清洗后的抽象视图。
- Qwen 重排只负责候选与任务的相关性；可信度、版本、成本和重复度由规则处理。
- 可选 DeepSeek 严格语义验证器只在少量候选上判断是否同问题或同机制，以及是否真的改变下一步动作。
- Token 预算限制最终资产数量和内容长度。
- 严格弃权意味着没有足够证据时返回空上下文。

### BM25 与向量的关系

Embedding 对同仓和已审核共享池可以降级，但跨仓抽象池采取更保守策略：

- 静态检索可使用 BM25 加向量召回。
- 生产 HTTP 路由复用 MemoryCore 的 `EmbeddingService`。
- 独立 CLI 和 HTTP 路由都可使用持久化的机制向量。
- 同仓和共享池在模型不可用时可回退 BM25；跨仓抽象池缺少 Qwen 重排时默认关闭，避免低质量经验污染上下文。
- 运行时 JIT 默认只使用 BM25，避免额外模型、延迟和不稳定性。

### 当前规则评分

当前代码中的默认评分权重为：

| 特征 | 权重 |
| --- | ---: |
| 相关性 | 0.20 |
| 来源可信度 | 0.12 |
| 精确路径匹配 | 0.07 |
| 代码结构匹配 | 0.15 |
| 可执行性 | 0.08 |
| 症状或任务信号匹配 | 0.08 |
| 领域匹配 | 0.12 |
| 区分性领域词匹配 | 0.10 |
| 任务类型匹配 | 0.03 |
| 版本兼容性 | 0.05 |
| 新鲜度 | 0.01 |
| 历史效果 | 0.01 |
| Token 成本惩罚 | -0.08 |

旧文档中“相关性 40、来源 25、路径 15”等是早期概念版本，不再代表当前实现。当前默认权重仍是人工可解释规则，不是模型微调。可选轻量排序器是任务级 pairwise logistic ranker，也不属于大模型微调或强化学习。

### 可选 DeepSeek 语义验证的严格条件

候选只有同时满足以下条件才能被语义重排批准：

- 与当前任务是 `exact_problem` 或 `same_mechanism`。
- 置信度至少 `0.80`。
- 能提供任务描述中没有的新信息。
- 会改变下一步具体动作。
- 给出非空的 `expectedActionChange`。
- 至少包含一个可解释的新要点。

重排超时、失败或证据不足时，最小上下文可以直接零注入。

### 三种核心策略

| 策略 | 含义 |
| --- | --- |
| `no_assets` | CodeBuddy 只得到任务与代码仓库，不得到团队资产 |
| `full_context` | 注入所有通过基础硬过滤的资产，用作成本和噪声对照 |
| `minimal_context` | 经检索、过滤、重排、去重和预算后注入最小上下文 |

其他诊断模式：

- `runtime_context`：开始时零资产，执行过程中按证据触发 JIT 检索。
- `routing_only`：只给猜测路径，已因负面结果被排除为正式策略。
- `oracle`：人工标注相关资产，用作资产库上界，不是生产方案。
- `ablation`：冻结上下文后只移除一项已采用资产，测试单资产贡献。

## 9. CodeBuddy 如何接入

### 任务前注入

MemoryProxy 新增 `TeamAssetsInjector`：

- 调用 `POST /v3/meta/team-assets/context`。
- 默认预算 `400 Token`。
- 默认最多 `2` 项资产。
- 注入点为 `system.suffix` 中的 `task_context`。
- 注入后记录 `asset_injected`。
- 网络错误、超时或服务异常时返回空上下文，不阻断 CodeBuddy。

评测器中的静态上下文使用 CodeBuddy CLI 的 `--append-system-prompt` 参数。它与生产 Proxy 的目标相同，但接入点不同。

### 运行时 JIT 注入

`runtime_context` 在任务开始时不注入资产。CodeBuddy 正常读取代码、搜索符号和运行测试后，`PostToolUse` Hook 从真实工具输出中提取：

- 文件路径。
- 函数、类或搜索符号。
- Traceback、AssertionError、FAILED 等错误。
- 关键诊断片段。

随后确定性状态机决定是否重新检索，并通过 `hookSpecificOutput.additionalContext` 把资产增量放入下一轮上下文。不是模型直接调用“检索资产”工具，也不是每次工具调用都注入。

默认运行时参数：

- `runtime-token-budget = 640`
- `runtime-max-assets = 1`
- `maxRetrievalAttempts = 2`

第一次机会通常是定位阶段：

- `Read`、`Grep` 或 `LSP` 同时观察到路径和符号。
- 证据强度为 2。

第二次机会通常是诊断阶段：

- `Bash` 输出真实测试失败、异常或断言信息。
- 证据强度为 3。

只有满足以下条件才检索：

1. 当前任务尚未成功注入资产。
2. 检索次数小于上限。
3. 证据强度至少为 2。
4. 当前阶段此前没有检索过。
5. 累积证据指纹已经变化。
6. 至少观察到真实路径或错误。

证据指纹是 paths、symbols、errors 和 excerpts 的 SHA-256 摘要前 16 位。同样的错误重复出现不会反复检索。成功注入后，当前实现停止继续检索其他资产，但可在后续长时间无代码变更时发送一次动作提醒，或在缺少关键回归用例时发送一次验证契约提醒。

### 注入数量是否合理

- 静态最小上下文默认最多 2 项，目标是“一项主要方案加一项互补测试或约定”。
- 运行时默认最多 1 项，目的是让单资产归因更清晰。
- 这两个固定上限是保守工程选择，不是理论最优。
- V2 已实现按置信度选择 0、1、2、3 项资产以及 0、200、400、600 Token 的自适应预算，但只通过本地冒烟，尚未完成新的 50 题正式实验。

### 重复注入与 Prompt Cache

必须区分两个场景：

1. **不同任务**：A 任务和 B 任务都需要同一资产时，可以各自注入，因为两个独立任务的模型上下文互不共享。这是复用，不是同一上下文内重复。
2. **同一任务**：运行时状态保存 `injectedAssetIds`、已尝试阶段和证据指纹，避免同一资产重复注入。

当前限制：

- 如果生产环境把多个任务放进同一个超长 Session，尚未完整实现跨任务可见资产去重。
- 动态资产放入 `system.suffix` 会降低稳定系统提示词的 Prompt Cache 复用。

更合理的后续方案是保持 System Prompt 稳定，只声明资产使用规则，把动态资产作为独立 task context、tool message 或 `additionalContext` 注入，并用 `(session_id, task_id, asset_id, revision)` 记录可见范围。

## 10. 资产可信归因

资产生命周期为：

```text
recalled -> selected -> injected -> used -> validated -> contributed
召回       筛选       注入       采用     验证        贡献确认
```

严格含义如下：

| 状态 | 含义 |
| --- | --- |
| `recalled` | 进入候选集，不代表相关或有用 |
| `selected` | 通过过滤并进入上下文包，不代表 Agent 使用 |
| `injected` | 已放进 CodeBuddy 上下文，不代表改变结果 |
| `used` | 明确引用资产，或独立动作验证器确认资产影响了具体补丁或工具动作 |
| `validated` | 相关补丁、测试或静态检查经独立验证通过 |
| `contributed` | 同任务反事实支持资产带来成功增益，或在成功不下降时带来可验证成本收益 |
| `corrected` | 新证据证明资产错误、过期或不适用 |

`used` 的高精度自动判定要求资产命中精确适用路径，并在补丁中匹配至少 3 个非通用内容指纹。只有路径相同不算采用。

`validated` 不能由 Agent 自报。正式任务使用 SWE-bench Docker Harness 在隔离容器中应用补丁并执行 `FAIL_TO_PASS` 与 `PASS_TO_PASS` 测试。

`contributed` 不能由“召回后任务通过”直接推出。它至少需要：

- 同任务对照。
- 资产模式实际 `used`。
- 结果经过独立验证。
- 无资产失败而资产模式成功，或成功保持不变但成本显著下降。

## 11. HTTP、Proxy 与 CLI 接口

主要 HTTP 接口：

- `POST /v3/meta/team-assets/context`
- `POST /v3/meta/team-assets/event/append`

主要 CLI 命令位于 `MemoryCore/package.json`：

- `pnpm team-assets`
- `pnpm team-assets:eval`
- `pnpm team-assets:diagnose`
- `pnpm team-assets:oracle`
- `pnpm team-assets:counterfactual`
- `pnpm team-assets:export-ranker-labels`
- `pnpm team-assets:train-ranker`

基础示例：

```bash
cd /Users/xiaomo/Projects/agent/TencentDB-Agent-Memory-topic4/MemoryCore

DB=/tmp/topic4-assets.sqlite
pnpm team-assets bootstrap --db "$DB"

pnpm team-assets context \
  --db "$DB" \
  --task-id demo-task \
  --team-id team_topic4_local \
  --query "Fix stale authentication session cache" \
  --repository org/repo \
  --paths src/auth/session.ts \
  --embedding-provider local \
  --token-budget 1200 \
  --max-assets 5
```

MCP 不是必需接入方式。当前 CLI、HTTP、Proxy 和 Hook 更直接，也更容易控制 Token 和可观测性。未来只有在评测环境明确要求 MCP 时才需要增加 MCP 适配层。

## 12. 数据与防泄漏协议

当前公开协议见 [`benchmarks/topic4/PROTOCOL.md`](../../benchmarks/topic4/PROTOCOL.md)。关键输入为：

- 历史轨迹：`zt6c3mxv8q/logs_and_trajs`
- 历史轨迹 revision：`8628d589cfd0d33c2adb7dde4be11517a7ca742e`
- 目标数据：`SWE-bench/SWE-bench_Verified`
- 目标数据 revision：`91aa3ed51b709be6457e12d00300a6a596d4c6a3`
- 固定随机种子：`20260807`
- 开发集：10 题
- 冻结评测集：50 题

防泄漏要求：

- 历史来源任务 ID 与目标任务 ID 零重合。
- 不向 Agent 暴露 gold patch、test patch、隐藏测试或未来答案。
- 历史来源时间必须早于目标任务。
- 来源 Commit 必须是目标 `base_commit` 的祖先。
- 每个任务和策略使用独立干净工作区。
- 只允许本地代码工具。
- PreToolUse Hook 阻止联网、依赖安装、Git 历史搜索和非白名单工具。
- Transcript 结束后再次审计实际执行命令。
- 429、鉴权、传输、超时等基础设施错误不能当作任务失败。

当前白名单：

```text
Bash, Edit, Read, Write, Glob, Grep, LSP, NotebookEdit
```

## 13. 正式 50 题实验

正式可信实验位于：[`benchmarks/topic4/formal-multirun-v2`](../../benchmarks/topic4/formal-multirun-v2/)

实验条件：

- 50 个固定 SWE-bench Verified 任务。
- 3 种策略，共 150 次独立 CodeBuddy 运行。
- 同一模型 `custom-local:deepseek-v4-flash`。
- 直接请求 `api.deepseek.com`。
- 只记录 API key 指纹 `d30bc2b0fdf4`，不在仓库保存明文 key。
- 200 条历史来源轨迹。
- 正式快照包含 739 项编译资产。
- 150 次运行无 provider 重试和基础设施错误。
- 模型阶段累计记录 197,978,391 Token。
- 模型阶段从 09:33 到 13:01，墙钟时间约 3 小时 28 分。
- 最终结果由 SWE-bench 官方 Docker Harness 判断。

### 原始结果

| 策略 | 完成率 | 总 Token | 资产上下文 Token | 平均工具调用 | P50 | P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 无资产 | 32/50，64% | 51,438,061 | 0 | 28.26 | 139.64s | 474.53s |
| 全量上下文 | 33/50，66% | 90,499,131 | 876,487 | 38.74 | 297.18s | 629.18s |
| 最小上下文 | 33/50，66% | 56,041,199 | 769 | 30.40 | 154.03s | 605.19s |

补充资产行为：

- 全量上下文产生 3,630 次资产选择，只记录到 1 次采用。
- 最小上下文只产生 5 次资产选择，覆盖 3 个任务，记录到 2 次采用事件，实际涉及 1 个任务。
- 这解释了为什么资产上下文 Token 能减少 99.91%。最小策略在多数任务上选择主动零注入。

### 最小上下文相对全量上下文

- 任务完成率相同：33/50，66%。
- 总 Token：90.50M -> 56.04M，减少 38.08%。
- 资产上下文 Token：876.5K -> 769，减少 99.91%，约压缩 1,140 倍。
- P50：297.18s -> 154.03s，减少 48.17%。
- P95：629.18s -> 605.19s，只减少约 3.81%。不要把 P50 的 48.2% 写成 P95 改善。
- 平均工具调用：38.74 -> 30.40，按原始值减少约 21.5%。简历若显示 38.7 -> 30.4，写 21.4% 也与展示精度一致。
- 两种策略各有 6 个独有通过和 6 个独有失败任务，McNemar `p=1.0`。相同的总通过数不代表逐题结果完全相同。

### 最小上下文相对无资产

- 完成率从 32/50 到 33/50，只增加 1 题或 2 个百分点。
- McNemar 精确检验 `p=1.0`，不能宣称显著提升完成率。
- 总 Token 反而增加约 8.95%。
- P50 从 139.64s 增至 154.03s。
- 平均工具调用从 28.26 增至 30.40。

所以最可靠的正式结论是：

> 最小上下文在保持全量上下文完成率的同时，显著降低了全量注入造成的 Token、P50 延迟和工具调用成本。

不能宣称：

- 已显著提高相对无资产的整体完成率。
- 99.91% 是整个模型上下文的降幅。
- P95 延迟降低了 48.2%。
- 所有 33 个成功任务都使用了资产。
- 当前实验已经证明了跨模型、跨随机种子的稳定泛化。

### P50 的通俗解释

对 50 个任务分别记录完成时间，再从短到长排序。P50 约等于中间第 25、26 个任务的耗时。最小上下文的 P50 为 154 秒，表示约一半任务在 154 秒以内完成，另一半超过 154 秒。它不是原始执行顺序中的第 25 个任务，也不是前 25 个任务的累计时间。

### 正式产物

- 可读报告：[`topic4-formal-report.html`](../../benchmarks/topic4/formal-multirun-v2/topic4-formal-report.html)
- 机器分析：[`topic4-formal-analysis.json`](../../benchmarks/topic4/formal-multirun-v2/topic4-formal-analysis.json)
- 运行审计：[`formal-run-audit.json`](../../benchmarks/topic4/formal-multirun-v2/formal-run-audit.json)
- 正式说明：[`README.md`](../../benchmarks/topic4/formal-multirun-v2/README.md)

## 14. 历史尝试、问题与避坑

### 14.1 开发集 10 题实验

早期开发集使用 10 个任务进行方案选择，曾得到最小上下文 7/10、无资产 5/10、全量 5/10、消融 6/10。这个结果用于开发和排错，不是冻结泛化结论，不能与正式 50 题结果混写。

教训：开发集可以调规则，但不能在看到正式测试结果后继续改协议而不重跑基线。

### 14.2 旧 50 题乘 4 策略实验已经失效

旧实验共 200 次运行，实际走腾讯共享 CodeBuddy/Copilot 额度。审计发现 36 次运行包含不均匀的 429 或额度耗尽：

- 无资产 10 次。
- 全量上下文 7 次。
- 最小上下文 6 次。
- 消融 13 次。

旧运行器把这些错误当成普通预测交给 Harness，导致各策略失败比例不同。旧表中的 54%、46%、54%、42% 不能用于策略比较，也不能写进简历。原始文件保留用于审计，不应删除或覆盖。

修复：

- 改用用户自己的 DeepSeek provider。
- 校验真实 host 和 API key 指纹。
- 把 429、鉴权、传输和超时标记为基础设施错误。
- 基础设施错误不进入任务失败统计。
- 每次新实验写入独立目录。

### 14.3 费用判断错误

旧实验虽然命令行显示 `deepseek-v4-flash`，但实际调用链经过腾讯 CodeBuddy/Copilot 共享网关，因此用户 DeepSeek 开放平台没有扣款。旧 ¥14.94 只是按公开价格做的理论估值，不是实际账单。

正式 50 题实验已由 provider audit 确认请求 `api.deepseek.com`。由于缓存 Token 计费与账户账单未独立对齐，项目没有对正式实验声明人民币费用。

教训：模型名称不能证明真正的 provider。必须记录 endpoint、host、key fingerprint、请求次数和 provider audit。

### 14.4 全量上下文会伤害 Agent

全量方案平均每题注入约 17.5K 资产 Token，产生 3,630 次资产选择，但只有极少采用证据。它增加模型 Token、P50 延迟和工具调用，并未提高总完成率。

教训：上下文不是越多越好。系统需要高精度弃权，不应该为了提高资产利用率强行注入。

### 14.5 只根据仓库路径路由会产生锚定

后续时序 Dev10 诊断中，仓库路径路由把结果从 8/10 降到 6/10，并增加 13.4% 模型 Token。Django 和 Matplotlib 等任务被不完整历史变更带偏。

修复：

- 推断路径只用于候选排序。
- 猜测路径不能直接注入给 Agent。
- 只有属于最终选中资产的路径才允许进入最小上下文。
- 保留严格语义弃权。

### 14.6 Web 泄漏污染基线

某次看似 8/10 的无资产结果实际被 Web 搜索污染。Matplotlib 运行查找了未来 issue/PR，Requests 运行也使用了网络工具。

修复：

- 使用正向本地工具白名单。
- 增加 PreToolUse Hook 硬阻断。
- 审计 shell 网络、依赖下载、Git 历史和 Web 工具。
- 违反协议的运行标记为 `protocol_violation`，不计成功也不计失败。

### 14.7 高精度筛选覆盖太低

在一次 100 题纯检索筛查中，严格策略只有 1 题选择资产，其余 99 题主动零注入。它成功抑制错误上下文，但暴露出两个问题：

- 历史资产对目标任务的真实覆盖不足。
- 资产结构和检索门控可能过于保守。

不能简单降低阈值，因为这会重新引入噪声。正确顺序是先用 Oracle 判断“资产库里是否存在正确知识”，再区分是资产质量问题还是自动检索问题。

### 14.8 单任务正向案例

一个 pytest 缺陷修复案例中：

- 无资产运行失败并产生空补丁，973,071 Token、30 次工具调用、98.0s。
- 原始成功最小上下文运行通过，2,133,055 Token、53 次工具调用、352.2s。
- 优化后 v4 通过，1,097,915 Token、29 次工具调用、145.7s。
- 独立重复 v5 继续通过，1,369,550 Token、38 次工具调用、280.7s。

v4 相较原始成功方案减少 48.5% Token、45.3% 工具调用和 58.6% 耗时。这个案例证明严格贡献链可以跑通，也证明成功任务的成本可继续优化，但样本只有 1，不能外推为整体完成率提升。

相关产物：[`topic4-pytest-optimization-v4-results.json`](../../benchmarks/topic4/topic4-pytest-optimization-v4-results.json)

### 14.9 运行时 JIT 正向案例不稳定

在一个 xarray 运行时注入配对案例中，无资产失败而 runtime context 通过。成功运行约消耗 3.71M Token、116 次工具调用、714s，并注入 569 Token 资产上下文。

但后续 v15、v16 重复没有稳定通过，因此它只能证明运行时 JIT 有潜力，不能证明已经稳定提升总体结果。简历可以写“实现运行时机制并支持反事实验证”，不应把该案例包装成稳定泛化指标。

### 14.10 ARM64 Docker Harness 问题

本机 Docker Desktop 为 ARM64，而部分 SWE-bench 镜像要求 `linux/amd64`。正式评测通过显式拉取 amd64 镜像、打 Harness 本地标签和分批恢复完成，共记录 20 个 recovery batch。

教训：模型生成完成不等于评测完成。必须保存补丁并让 Harness 可恢复、可分批、可重复执行。

## 15. 当前时序语料与正式快照不能混用

正式 50 题实验冻结的是：

- 200 条历史轨迹。
- 739 项编译资产。
- 对应的任务、数据库和工作区哈希。

之后又建立了更严格的时序语料：

- 200 条公开 Coding Agent 轨迹。
- 487 项候选资产。
- 1,573 条 provenance 记录。
- 60 个目标任务中 54 个至少有一个时间合法来源。

487 不是从 739 中简单删除后的同一实验数据库，而是更严格协议下重新组织的资产注册表。它尚未完成新的正式 50 题模型评测。因此：

- 38.08%、99.91%、66% 等正式指标只属于 739 资产冻结快照。
- 不能声称当前 487 资产 V2 代码已经复现这些指标。
- 后续若使用 487 资产或 V2 代码，必须重新跑相同基线和正式矩阵。

当前优化状态见 [`OPTIMIZATION_STATUS.md`](../../benchmarks/topic4/OPTIMIZATION_STATUS.md)。

2026-08-11 又新增了第三套完全隔离的数据资产：

- 1,000 条 SWE-bench Train 历史。
- 1,190 项 `source_verified` 项目资产。
- 1,190 项 Qwen 机制向量。
- 与 SWE-bench Verified 500 的任务重叠和仓库重叠均为 0。

这套 Train 1000 数据用于建设资产库和检索基础，尚未进入正式 CodeBuddy 结果评测，也不能继承 739 资产快照的 66% 等指标。

## 16. V2 六项能力的真实状态

| 能力 | 已实现内容 | 当前证据 | 能否写成正式量化提升 |
| --- | --- | --- | --- |
| Oracle 上界 | 人工审核 assignment、模板生成、校验、oracle 模式 | 本地端到端冒烟通过 | 否，标签仍需人工审核 |
| 可执行资产卡 | 症状、路径、符号、步骤、测试、Avoid、预期结果 | 抽取和渲染测试通过 | 否，现有资产需重编译 |
| 代码结构检索 | 目录、文件、stem、符号、测试关系轻量图 | 单元测试通过 | 否，未正式重跑 |
| 轻量排序器 | Ledger 标签导出与 pairwise logistic ranker | 软件链路通过，但只有 1 个 query group | 否，不能宣称泛化 |
| 自适应预算 | 0/1/2/3 项资产与 0/200/400/600 Token | 10 题本地 preflight 通过 | 否，未做模型正式实验 |
| 单资产反事实 | 冻结上下文并移除一项 used 资产 | 计划生成与本地冒烟通过 | 只能用于具体案例 |

V2 离线 smoke 没有调用 LLM API：

- 34/34 离线测试通过。
- Oracle 模板覆盖 10 个任务，每题 12 个候选。
- 排序标签扫描 122,493 个事件，导出 662 行。
- 训练 661 个 pair，250 epochs。
- 由于只有一个 query group，没有验证集准确率，排序器默认不应启用。
- 自适应预检 10 题中 4 题有上下文，共选 6 项资产、1,089 Token。

详细计划：[`benchmarks/topic4/v2/EXPERIMENT_PLAN.md`](../../benchmarks/topic4/v2/EXPERIMENT_PLAN.md)

## 17. 当前已知限制

1. 正式 50 题每种策略只运行一次，模型具有随机性，12 个最小与全量任务结果不一致。
2. 没有完成多模型泛化实验。
3. 相对无资产的 +1 题不显著，不能声称总体完成率提升。
4. 最小上下文正式实验只在 3 个任务选择资产，覆盖率仍低。
5. 当前自动 `used` 判断是保守启发式，可能存在误报或漏报。
6. `contributed` 的严格因果证明仍依赖配对或消融，不能从单次成功推断。
7. 运行时默认只注入 1 项，成功注入后停止检索，可能漏掉互补测试或项目约定。
8. 静态动态内容位于 System Prompt 后缀，可能影响 Prompt Cache。
9. 同一个长 Session 内跨任务资产可见性去重尚未完整实现。
10. 公开 Agent 轨迹只是官方历史人工 Session 的替代数据。
11. 当前 V2 代码、487 资产时序库与正式 739 资产结果之间尚未完成重新对齐。
12. 完整上游 build 受缺失 `scripts/seed-v2/tsconfig.json` 阻断。

## 18. 下一步优化优先级

目标函数必须按字典序执行：

```text
任务完成率 > 总 Token > P95 > 工具调用 > 资产注入量
```

不能为了减少 Token 接受完成率下降。

### P0：保护现有可信结果

- 不覆盖 `formal-multirun-v2`。
- 保留旧 429 污染实验作为审计，不参与结论。
- 所有新实验使用新目录、新 run ID 和新哈希。
- 固定 provider、模型、任务、代码、超时、并发、Prompt 和 Harness。

### P1：跨仓机制生产链（已完成）

- 已完成 100 对分层校准、全部 2,080 对 DeepSeek 因果判断和 27 个候选组的组级检查。
- 已生成并审核 19 项团队资产；1 项在批准前完成项目锚点清理。
- 已确认审核资产可从 `approved_shared` 池经 Qwen 重排进入最终上下文。

### P2：先在 10 题开发集判断新资产库是否有用

- 比较 `no_assets`、`current_project_only`、`three_pool_without_shared` 和 `three_pool_with_reviewed_shared`。
- 同时检查完成率、召回、采用、Token、时延和工具调用。
- 如果人工 Oracle 也不提升，优先改资产内容；如果 Oracle 提升而自动检索不提升，再改召回和排序。
- 不覆盖旧 739、487 和 Train 1000 数据库。

### P3：提升高精度覆盖

- 在开发集建立人工 relevance 标签。
- 分别评估 BM25、BM25+Embedding、代码结构、LLM rerank 的候选覆盖与准确率。
- 保持硬过滤不变，优先改资产内容和候选生成，不直接放宽最终安全门槛。
- 记录每个 gate 的漏斗，知道资产在哪一步被拒绝。

### P4：自适应 0 到 3～6 项资产

- 低置信度零注入或 1 项试探。
- 中置信度允许 2～4 项互补资产。
- 高置信度在 1,400 Token 预算内最多 6 项；默认 Proxy 预算为 1,200 Token、最多 6 项。
- 每新增一项都必须证明边际信息增益大于 Token 成本。

### P5：运行时 JIT 稳定性

- 先在开发集选择多个有真实历史覆盖的任务。
- 同任务、同模型、同预算重复运行至少 3 次。
- 比较静态最小、运行时最小和无资产。
- 把 localization 与 diagnostic 两阶段分别消融。
- 只有重复稳定后，才将运行时增益写成量化简历成果。

### P6：排序器启用门槛

- 至少积累 5 个独立 query group。
- 使用 task-level holdout，禁止同任务泄漏到训练和验证。
- 只有 pairwise accuracy 超过静态评分器才启用。
- 当前不需要微调大模型，也不需要强化学习。

### P7：冻结后正式重跑

- 先跑 10 题开发门槛。
- 再冻结代码、资产、标签、任务、模型和协议。
- 运行 50 题 `no_assets`、`full_context`、`minimal_context`，需要时加 `oracle`。
- 对 discordant tasks 做预注册重复，而不是看到结果后挑任务。
- 使用 McNemar、Wilson CI、Token bootstrap CI、P50/P95 和工具调用。

### P8：生产接入优化

- 保持 System Prompt 稳定。
- 把动态资产放入独立 context/tool message。
- 实现长 Session 下按 task 和 revision 去重。
- 团队服务使用 MongoDB，单机与评测继续使用 SQLite。
- 官方数据发布后增加 importer，不改核心资产和证据 schema。

## 19. 推荐的实验决策树

```mermaid
flowchart TD
  A["Oracle 是否优于无资产"] -->|否| B["改进历史覆盖与资产质量"]
  A -->|是| C["自动最小上下文是否接近 Oracle"]
  C -->|否| D["改进召回、过滤和排序"]
  C -->|是| E["完成率是否不低于无资产和全量"]
  E -->|否| F["收紧错误资产或修正注入时机"]
  E -->|是| G["优化 Token、P95 和工具调用"]
  G --> H["对 used 资产做单资产反事实"]
  H --> I["冻结并运行 50 题正式实验"]
```

## 20. 简历与面试表述

### 推荐项目名称

**AI Coding 团队资产复用系统｜腾讯犀牛鸟开源人才计划（TencentDB Agent Memory）**

### 技术栈

TypeScript、Node.js、SQLite、MongoDB、BM25、Embedding、LLM Reranker、CodeBuddy CLI、Docker、SWE-bench

### 项目介绍

面向企业级 AI Coding 中历史经验难复用、上下文膨胀和资产效果难归因的问题，构建 CodeBuddy CLI 外部的团队工程记忆与上下文编排系统。将历史开发 Session、工具轨迹、代码 Diff 和测试证据转化为可执行资产，通过任务前最小上下文与运行时 JIT 注入支持代码决策，并基于代码变更和回归测试建立可审计的资产贡献闭环。

### 推荐五点

- **开发知识建模：**设计多源开发知识建模流水线，解析历史 Session、工具轨迹、代码 Diff、测试结果及失败尝试，结合规则校验与 LLM 语义提炼，生成包含问题症状、实施步骤、验证方法和风险边界的可执行资产，并建立来源、版本、权限及证据状态等治理元数据。

- **上下文决策引擎：**构建 Token 预算约束下的多阶段检索与编排链路，融合任务分类、BM25、向量召回、代码结构匹配和 LLM 重排，基于仓库、版本、时间及 Commit 祖先关系过滤候选，并通过置信度门控、严格弃权和自适应预算，为 CodeBuddy CLI 生成最小充分上下文。

- **运行时上下文增强：**构建工具调用后置事件驱动的 JIT 检索与注入机制，从代码读取、符号定位和测试报错中提取运行时证据，通过阶段状态、证据强度和哈希指纹控制检索时机与重复注入，并支持同模型、同任务的反事实重放，追踪资产对代码决策及测试结果的实际影响。

- **资产可信归因：**建立“召回 -> 筛选 -> 注入 -> 采用 -> 验证 -> 贡献确认”的资产生命周期证据链，将资产与具体代码修改、工具调用和测试结果关联，区分资产被召回、实际采用与产生贡献。

- **量化评测体系：**基于 50 个 SWE-bench Verified 任务构建无资产、全量上下文与最小上下文三策略配对评测，并在隔离容器中执行代码补丁与回归测试。相较全量方案，最小上下文将总 Token 从 90.50M 降至 56.04M（下降 38.08%）、资产上下文 Token 从 876.5K 压缩至 0.8K（下降 99.9%）、P50 延迟从 297s 降至 154s（下降 48.2%）、单任务平均工具调用从 38.7 次降至 30.4 次（下降 21.4%），任务完成率持平（33/50，66%）。

### 面试时必须能解释

1. 为什么 99.9% 只指资产上下文，而总 Token 只下降 38.08%。
2. 为什么 P50 是排序后的中位耗时，不是第 25 个执行任务。
3. 为什么完成率 66% 不能证明优于无资产 64%。
4. 为什么“召回”和“产生贡献”之间需要多级证据。
5. 为什么全量上下文会增加工具调用和 Agent 试错。
6. 为什么运行时二次检索由确定性证据状态机触发，而不是模型随意决定。
7. 为什么当前不需要大模型微调或强化学习。
8. 为什么 SQLite 适合本地而 MongoDB 适合团队服务。

## 21. 常见问题

### 这是不是只是给 CodeBuddy 做了一个 RAG

检索与注入部分是 RAG，但完整项目还包括资产生产、来源治理、版本过滤、Token 决策、运行时触发、使用归因、反事实和真实代码评测。因此面试中应回答“以 RAG 为检索底座，但系统目标是团队工程记忆与可信复用”。

### CodeBuddy 会自己决定是否调用资产吗

当前有两种路径：

- 任务前路径由外部检索器根据任务描述自动决定，可返回零资产。
- 运行时路径由 CodeBuddy 的工具行为产生证据，再由确定性 Hook 判断是否检索和注入。

不是每次任务都必须注入，也不是模型直接控制最终选择。

### 资产加到 System Prompt 吗

当前 Proxy 静态路径加到 `system.suffix/task_context`，运行时路径使用下一轮 `additionalContext`。2026-08-12 的四策略评测已把任务与动态资产组成单个 stdin user message，不再使用 `--append-system-prompt`，既避免超长命令行限制，也让四组输入通道保持一致。长期生产仍应把动态内容从稳定 System Prompt 中拆出，以提高缓存复用。

### 为什么最终只放 3～6 项

这是为了让“方案、验证和风险”能够互补，同时控制噪声、Token 和归因难度。3～6 是当前工程默认上限，不是硬保底：证据不足时仍可只选 1～2 项或零注入，最终范围还要由开发集和正式实验校准。

### Oracle 是什么

Oracle 是人工提前标出当前任务真正相关的历史资产，用来测量“资产库理论上能提供多少帮助”。它不是生产策略，也不是把正确补丁直接给 Agent。

### 轻量排序器是不是微调

不是大模型微调。它是基于已有资产事件训练的简单 pairwise logistic 排序器，只调整候选排序。当前训练数据只有一个 query group，因此不能启用或宣称有效。

### 为什么不直接跑全量 500 题

每个任务需要 CodeBuddy 多轮生成、独立工作区和 Docker Harness。正确流程是先用 10 题开发集完成方案选择，再冻结并跑 50 题验证。只有策略稳定且预算允许时才扩展到 500 题。

## 22. 关键文件地图

### 核心实现

- [`MemoryCore/src/team-assets/compiler.ts`](../../MemoryCore/src/team-assets/compiler.ts)：资产编排入口。
- [`MemoryCore/src/team-assets/extractor.ts`](../../MemoryCore/src/team-assets/extractor.ts)：LLM 语义抽取。
- [`MemoryCore/src/team-assets/verifier.ts`](../../MemoryCore/src/team-assets/verifier.ts)：来源和测试证据验证。
- [`MemoryCore/src/team-assets/retriever.ts`](../../MemoryCore/src/team-assets/retriever.ts)：BM25、Embedding 与候选特征。
- [`MemoryCore/src/team-assets/rrf.ts`](../../MemoryCore/src/team-assets/rrf.ts)：三池内 BM25 与向量排名融合。
- [`MemoryCore/src/team-assets/qwen-reranker.ts`](../../MemoryCore/src/team-assets/qwen-reranker.ts)：Qwen3-Reranker-8B 相关性重排。
- [`MemoryCore/src/team-assets/relevance-ranker-policy.ts`](../../MemoryCore/src/team-assets/relevance-ranker-policy.ts)：Qwen 相对 Top K、分数融合与故障策略。
- [`MemoryCore/src/team-assets/mechanism-similarity.ts`](../../MemoryCore/src/team-assets/mechanism-similarity.ts)：机制视图、持久化向量和跨仓邻居。
- [`MemoryCore/src/team-assets/scoring.ts`](../../MemoryCore/src/team-assets/scoring.ts)：可解释规则评分。
- [`MemoryCore/src/team-assets/context-builder.ts`](../../MemoryCore/src/team-assets/context-builder.ts)：最小上下文裁剪与渲染。
- [`MemoryCore/src/team-assets/llm-reranker.ts`](../../MemoryCore/src/team-assets/llm-reranker.ts)：DeepSeek 最终适用性判断。
- [`MemoryCore/src/team-assets/code-graph.ts`](../../MemoryCore/src/team-assets/code-graph.ts)：轻量代码结构。
- [`MemoryCore/src/team-assets/adaptive-policy.ts`](../../MemoryCore/src/team-assets/adaptive-policy.ts)：自适应预算。
- [`MemoryCore/src/team-assets/usage-attribution.ts`](../../MemoryCore/src/team-assets/usage-attribution.ts)：资产采用判断。
- [`MemoryCore/src/team-assets/counterfactual.ts`](../../MemoryCore/src/team-assets/counterfactual.ts)：反事实逻辑。
- [`MemoryCore/src/team-assets/receipt.ts`](../../MemoryCore/src/team-assets/receipt.ts)：资产使用回执。

### CodeBuddy 接入

- [`MemoryProxy/src/injection/injectors/team-assets-injector.ts`](../../MemoryProxy/src/injection/injectors/team-assets-injector.ts)：Proxy 任务前注入。
- [`MemoryCore/scripts/team-assets/eval-runner.ts`](../../MemoryCore/scripts/team-assets/eval-runner.ts)：CodeBuddy 与评测运行器。
- [`MemoryCore/scripts/team-assets/runtime-asset-hook.ts`](../../MemoryCore/scripts/team-assets/runtime-asset-hook.ts)：PostToolUse 运行时注入。
- [`MemoryCore/scripts/team-assets/runtime-hook-core.ts`](../../MemoryCore/scripts/team-assets/runtime-hook-core.ts)：运行时证据与状态机。
- [`MemoryCore/src/metadata/router/v3-meta-router.ts`](../../MemoryCore/src/metadata/router/v3-meta-router.ts)：HTTP 路由。

### 评测与审计

- [`benchmarks/topic4/PROTOCOL.md`](../../benchmarks/topic4/PROTOCOL.md)：当前协议。
- [`benchmarks/topic4/OPTIMIZATION_STATUS.md`](../../benchmarks/topic4/OPTIMIZATION_STATUS.md)：最新优化状态。
- [`benchmarks/topic4/formal-multirun-v2/topic4-formal-report.html`](../../benchmarks/topic4/formal-multirun-v2/topic4-formal-report.html)：正式报告。
- [`benchmarks/topic4/formal-multirun-v2/topic4-formal-analysis.json`](../../benchmarks/topic4/formal-multirun-v2/topic4-formal-analysis.json)：正式机器分析。
- [`benchmarks/topic4/formal-multirun-v2/formal-run-audit.json`](../../benchmarks/topic4/formal-multirun-v2/formal-run-audit.json)：正式审计。
- [`benchmarks/topic4/v2/EXPERIMENT_PLAN.md`](../../benchmarks/topic4/v2/EXPERIMENT_PLAN.md)：V2 计划与门槛。
- [`docs/topic4/TRAIN1000_IMPLEMENTATION_REPORT_CN.md`](./TRAIN1000_IMPLEMENTATION_REPORT_CN.md)：Train 1000、四级治理和三池检索报告。
- [`docs/topic4/TRAIN5000_IMPLEMENTATION_REPORT_CN.md`](./TRAIN5000_IMPLEMENTATION_REPORT_CN.md)：Train 5000 扩容、机制图、团队候选和严格 Dev10 复核报告。
- [`docs/topic4/FROZEN50_RETRIEVAL_AUDIT_CN.md`](./FROZEN50_RETRIEVAL_AUDIT_CN.md)：Train 5000 资产库在独立 50 题上的自动选择与严格人工审计。
- [`docs/topic4/VERIFIED450_PLUS_TEST1794_RETRIEVAL_AUDIT_CN.md`](./VERIFIED450_PLUS_TEST1794_RETRIEVAL_AUDIT_CN.md)：严格时序的 Verified 450 与原始 test 非 Verified 1,794 轨迹，在同一 Frozen50 上的两轮纯检索对比。
- [`docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md`](./FOUR_ARM_FROZEN50_EVAL_CN.md)：1,895 项时序资产上的无资产、仓库全量、候选全量、最小上下文四策略正式 CodeBuddy + Harness 评测。
- [`MemoryCore/benchmarks/topic4/train-assets-1000-v1/README.md`](../../MemoryCore/benchmarks/topic4/train-assets-1000-v1/README.md)：冻结样本口径与产物索引。
- [`docs/topic4/README_CN.md`](./README_CN.md)：详细历史说明，部分早期数值已被本文更新。

## 23. 给新 AI 对话的建议开场白

可以在新窗口发送：

```text
请先完整阅读 docs/topic4/PROJECT_HANDOFF_CN.md，再阅读其中链接的 PROTOCOL.md、OPTIMIZATION_STATUS.md 和 formal-run-audit.json。

后续讨论必须区分：
1. 正式 739 资产冻结快照的 50 题结果。
2. 当前 487 资产时序库与 V2 本地能力。
3. Train 5000 形成的 6,075 项项目资产、75 项已审核团队资产、25 项待审候选与三池检索能力。
4. 旧 429 或 Web 泄漏污染实验。

不要把召回当使用，不要把单案例当总体提升，不要覆盖已有正式产物。任何新优化都先跑开发集，再冻结协议，最后重跑配对基线。
```

## 24. 一句话交接结论

项目已经完成团队 Coding 资产从生成、四级治理、双视图、三池检索、CodeBuddy 注入、运行时证据增强到可信归因和 SWE-bench 评测的工程闭环。Train 5000 已形成 6,075 项项目资产；81 项新团队候选经审核后 56 项通过、25 项保留候选，连同旧资产共有 75 项已审核团队资产。固定 Dev10 的严格有效覆盖为 1/10，独立 Frozen50 为 1/50，说明当前瓶颈是最终适用性判断和语义去重，而不是资产总量。旧正式 50 题证明最小上下文可在维持 66% 完成率时显著减少 Token 和 P50 延迟，但尚未证明相对无资产显著提高完成率；下一阶段应先用独立人工标注集校准选择器，再运行 CodeBuddy 配对实验。

2026-08-12 已在该 1,895 项时序资产库上完成四策略正式验证：无资产 28/50、仓库全量 31/50、候选全量 34/50、最小上下文 34/50。最小上下文相对候选全量减少 23.95% 总 Token 和 98.42% 资产正文 Token，证明了上下文最小化的效率价值。但最小上下文总体净增 6 题全部来自零资产注入组，明确采用资产的 8 题没有新增通过，因此当前仍不能宣称资产内容提高完成率。下一阶段必须冻结 17 道真实注入题做重复配对，并对 8 道 used 任务做单资产消融。
