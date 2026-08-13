<div align="center">

<img src="./assets/images/team-memory-hero.jpg" alt="Coding Agent Team Memory：将受治理的工程证据压缩为提供给 Coding Agent 的精确上下文" width="100%">

<br>

# Coding Agent Team Memory

### 面向 Coding Agent 的生产级团队工程记忆与上下文编排平台

<p>
  <a href="./README.md"><img alt="English README" src="https://img.shields.io/badge/English-README-2563EB?style=for-the-badge"></a>
  <a href="./README_CN.md"><img alt="简体中文 README" src="https://img.shields.io/badge/简体中文-README-E11D48?style=for-the-badge"></a>
</p>

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white">
  <img alt="MySQL" src="https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white">
  <img alt="Redis" src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white">
  <img alt="OpenTelemetry" src="https://img.shields.io/badge/OpenTelemetry-enabled-7B61FF?logo=opentelemetry&logoColor=white">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-16A34A">
</p>

<p>
  <img alt="Frozen50 完成率" src="https://img.shields.io/badge/Frozen50-68%25_完成率-22C55E?style=flat-square">
  <img alt="Token 降幅" src="https://img.shields.io/badge/总_Token-↓_40.54%25-06B6D4?style=flat-square">
  <img alt="Redis QPS" src="https://img.shields.io/badge/Redis_热路径-8.8K_QPS-F97316?style=flat-square">
  <img alt="故障回退" src="https://img.shields.io/badge/故障回退-1000%2F1000-EC4899?style=flat-square">
</p>

**将开发历史转化为可治理的工程资产，再以可追踪、可降级的方式向 CodeBuddy CLI 提供最小充分上下文。**

<sub>不是简单的向量检索，而是可治理、受预算约束、以证据为中心的工程上下文系统。</sub>

[问题背景](#为什么需要这个系统) · [系统架构](#系统架构) · [核心能力](#核心能力) · [效果评测](#效果评测) · [快速开始](#快速开始) · [详细文档](#详细文档)

</div>

---

## 项目概览

Coding Agent 失败往往不是因为信息不存在，而是因为正确证据埋在旧 Session 中，和过期或不兼容的知识混在一起，或者在错误时机以过高 Token 成本被塞进上下文。

Coding Agent Team Memory 是位于 CodeBuddy CLI 外部的团队工程记忆与上下文控制平面。系统将历史开发 Session、工具轨迹、代码 Diff、测试结果和项目知识转化为带版本的工程资产，在 Token 与时延预算内仅选择兼容证据，并持续记录资产是否被召回、筛选、注入、实际采用、测试验证以及最终产生贡献。

本项目基于 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 的元数据存储、资产治理、Gateway 与 MemoryProxy 能力扩展。CodeBuddy 仍然负责执行开发任务，本系统不修改模型本身，而是在外部负责工程上下文的供给、治理与审计。

> 本仓库源于腾讯犀牛鸟开源人才计划中的个人工程实践，是独立维护的实验版本，并非腾讯官方发行版。

## 核心结果

<table>
  <tr>
    <td align="center"><strong>68%</strong><br>Frozen50 完成率<br><sub>最小上下文策略</sub></td>
    <td align="center"><strong>↓ 40.54%</strong><br>总 Token<br><sub>相较仓库全量上下文</sub></td>
    <td align="center"><strong>8.8K QPS</strong><br>Redis 热路径<br><sub>10 万资产、50 并发</sub></td>
    <td align="center"><strong>1,000 / 1,000</strong><br>成功故障回退<br><sub>强制关闭 Redis</sub></td>
  </tr>
</table>

Coding 任务数据来自 50 个冻结的 SWE-bench Verified 任务，四组实验固定模型、代码快照与执行预算。服务性能数据来自确定性合成容量测试，不用于证明检索质量。

## 工作流程

<div align="center">
  <img src="./assets/images/team-memory-flow-cn.gif" alt="工程证据流向 CodeBuddy 并由验证结果回流资产治理的动态流程" width="100%">
  <br>
  <sub>动态请求链路：工程证据向前流动并组成最小上下文，测试结果沿反馈环回流资产修订。</sub>
</div>

<table>
  <tr>
    <td width="33%" valign="top"><strong>不仅向量化，更要可治理</strong><br><sub>每项资产都携带来源、适用范围、权限、修订谱系与验证状态。</sub></td>
    <td width="33%" valign="top"><strong>不是全量塞入，而是预算决策</strong><br><sub>通过兼容过滤与自适应预算判断当前任务应当注入零项、一项还是多项资产。</sub></td>
    <td width="33%" valign="top"><strong>不靠模型自述，而用结果验证</strong><br><sub>严格区分检索、采用、验证与贡献，并以代码和测试证据支撑结论。</sub></td>
  </tr>
</table>

## 为什么需要这个系统

| 工程问题 | 系统方案 |
| --- | --- |
| 把全部历史塞进 Prompt 会造成上下文膨胀和 Agent 干扰 | Token 预算约束下的混合检索与最小上下文编排 |
| 被检索的内容可能过期、越权或不兼容 | 租户、仓库、版本、时间与 Commit 谱系硬过滤 |
| “检索到了”不能证明资产影响了任务结果 | 资产到决策、代码变更和结果的可审计证据链 |
| 关键证据可能在读取代码或测试失败后才出现 | 基于运行时证据的事件驱动 JIT 检索 |
| 缓存或消息链路故障不应阻断开发任务 | Fail-open 基座回退与有界降级 |
| 团队资产持续新增、修订与失效 | 事务 Outbox、幂等 Worker、版本修订与缓存失效 |

## 系统架构

```mermaid
flowchart LR
    subgraph Sources["工程证据"]
        SESSION["开发 Session"]
        TRACE["工具轨迹"]
        DIFF["代码 Diff"]
        TEST["测试与失败"]
        DOC["代码与文档"]
    end

    subgraph Control["资产控制面"]
        COMPILER["资产提炼与验证"]
        LEDGER["证据账本与版本治理"]
        OUTBOX["MySQL 投影与 Outbox"]
        STREAM["Redis Streams"]
        WORKER["幂等 Worker"]
    end

    subgraph Online["在线上下文数据面"]
        PROXY["MemoryProxy"]
        CORE["Team Assets API"]
        CACHE{"Redis Read-through Cache"}
        RETRIEVAL["租户过滤 + 混合检索 + 重排"]
        CONTEXT["最小充分上下文"]
    end

    SESSION --> COMPILER
    TRACE --> COMPILER
    DIFF --> COMPILER
    TEST --> COMPILER
    DOC --> COMPILER
    COMPILER --> LEDGER
    COMPILER --> OUTBOX
    OUTBOX --> STREAM --> WORKER
    WORKER --> LEDGER

    CODEBUDDY["CodeBuddy CLI"] --> PROXY --> CORE --> CACHE
    CACHE -->|"命中"| CONTEXT
    CACHE -->|"未命中或不可用"| RETRIEVAL
    LEDGER --> RETRIEVAL --> CONTEXT --> PROXY

    PROXY -. "W3C Trace Context" .-> OBS["OpenTelemetry + Jaeger + Prometheus + Langfuse"]
    CORE -.-> OBS
    STREAM -.-> OBS
    WORKER -.-> OBS
```

架构划分为三个相互独立的职责面：

1. **资产控制面：**把原始证据编译成可治理、可审查、带版本的工程资产。
2. **在线数据面：**提供租户隔离的候选检索，并在预算内组织最小充分上下文。
3. **效果评测面：**把资产与 Agent 决策、代码变更、测试、成本和最终结果关联。

## 资产全生命周期

```mermaid
flowchart LR
    SOURCE["来源证据"] --> CANDIDATE["候选资产"]
    CANDIDATE --> REVIEW["验证与治理"]
    REVIEW --> RECALLED["召回"]
    RECALLED --> SELECTED["筛选"]
    SELECTED --> INJECTED["注入"]
    INJECTED --> USED["用于决策或修改"]
    USED --> VALIDATED["测试或检查验证"]
    VALIDATED --> CONTRIBUTED["贡献确认"]
    VALIDATED --> FEEDBACK["修订、降权或纠错"]
    FEEDBACK --> REVIEW
```

系统不会因为一项资产“被检索到”就宣称它“被使用”。资产必须关联到具体技术决策、代码修改、工具动作或验证步骤，才会进入采用状态。只有独立可验证结果或受控反事实比较能够证明正向作用时，系统才确认资产产生贡献。

## 一次请求如何执行

假设 CodeBuddy 收到一个包含失败测试、仓库快照和疑似代码路径的 Bug 任务：

1. **任务封装：**MemoryProxy 提取用户问题，并附加租户、项目、仓库、分支、版本、路径、Token 预算与任务 ID。
2. **权限与兼容检查：**MemoryCore 排除 Team、Project、User 权限边界之外，以及与仓库快照、来源时间不兼容的资产。
3. **三池召回：**分别检索当前项目资产、审核通过的团队共享资产和跨项目抽象资产，融合 BM25 与可选 Embedding。
4. **排序与弃权：**综合词法、语义、路径、CodeGraph、错误症状、可信度、新鲜度和历史效果。候选证据不足时直接弃权，不为了凑数量而注入。
5. **预算编排：**自适应策略决定上下文档位、Token 预算和最多资产数，Context Builder 仅保留与当前证据一致的行动增量和来源引用。
6. **注入 CodeBuddy：**MemoryProxy 将资产包追加到稳定的任务上下文槽位，并为选中版本记录 `injected` 生命周期事件。
7. **运行时增强：**读取代码、发现符号或出现新测试报错后，只有证据指纹发生实质变化才会触发有界 JIT 检索。
8. **结果回流：**工具调用、代码变更与测试结果关联回资产 ID。验证通过后可生成资产修订候选，但不会把模型推断直接发布为团队权威资产。

## 一项资产包含什么

资产注册表把简洁结论、来源证据和运行时 Playbook 分开保存：

```json
{
  "kind": "failure_pattern",
  "title": "认证状态更新后清理 Session Cache",
  "claim": "认证状态变化后必须使派生的 Session Cache 失效。",
  "applicability": {
    "scopeLevel": "project",
    "repositories": ["example/auth-service"],
    "paths": ["src/auth", "src/session"],
    "versions": ["v2.x"],
    "risks": ["不适用于缓存后端不兼容的项目"]
  },
  "playbook": {
    "symptoms": ["刷新凭证后仍使用旧权限"],
    "steps": ["更新状态", "清理缓存", "重新读取 Session"],
    "tests": ["Session Cache 失效回归测试"],
    "avoid": ["全局清空缓存"]
  },
  "sourceEventIds": ["session-17:event-42"],
  "evidenceState": "test_validated"
}
```

完整模型还支持历史已接受变更、机制签名、回归交集、权限、来源谱系与修订元数据。以上仅为格式示例，正式评测资产始终保留自身真实来源引用。

## 检索与决策流水线

| 阶段 | 输入 | 决策 | 可观测输出 |
| --- | --- | --- | --- |
| 任务路由 | Query、路径、符号、错误、任务类型 | 选择资产池与特征权重 | 结构化任务信号 |
| 硬过滤 | 租户、仓库、版本、Commit、来源时间 | 排除越权或不兼容资产 | 拒绝原因 |
| 混合召回 | BM25、Embedding、CodeGraph | 形成宽而有界的候选集合 | Pool Rank 与 RRF 分数 |
| 语义排序 | 候选摘要与任务信号 | 只判断相关顺序，不宣称有效 | Ranker 分数与 Token 用量 |
| 可行动判断 | 新增证据与预期行动变化 | 选择、弃权或拒绝 | 置信度、效用类型与理由 |
| 上下文编排 | 资产版本与 Token 预算 | 压缩为证据一致的行动增量 | Markdown 资产包与 Token 估算 |

在线路径记录从召回到最终选中的完整 `selectionFunnel`。因此，低召回、过滤过严、重排异常和预算不足可以分别定位，而不是全部被压成一个最终 Top-k 结果。

## 运行时 JIT 检索

任务初始描述通常不足以完成定位，因此运行时 Gate 会持续观察 Agent 自己产生的新证据：

```mermaid
stateDiagram-v2
    [*] --> 初始上下文
    初始上下文 --> 探索阶段: 读取代码或定位符号
    探索阶段 --> 诊断阶段: 形成稳定错误特征
    诊断阶段 --> JIT检索: 证据足够且指纹变化
    JIT检索 --> 上下文更新: 找到兼容且未重复资产
    JIT检索 --> 诊断阶段: 弃权或无新增证据
    上下文更新 --> 验证阶段: 修改代码或执行测试
    验证阶段 --> 诊断阶段: 出现新的失败机制
    验证阶段 --> [*]: 测试结束
```

Gate 会限制检索次数、要求当前阶段达到对应证据强度，并对证据与已注入资产版本生成哈希指纹。因此，相同报错重复出现不会反复检索，也不会让上下文无限增长。

## 故障与降级语义

| 故障 | 系统行为 | 安全性依据 |
| --- | --- | --- |
| Embedding 服务不可用 | 每个检索池继续使用 BM25 | 语义检索是增强项，词法证据仍然可用 |
| 语义重排不可用 | 最小上下文策略对不确定资产严格弃权 | 错误上下文比没有额外上下文风险更高 |
| Redis Cache 不可用 | 回退到有界 MySQL 与基座检索 | Cache 是加速层，不是事实来源 |
| Redis Streams 发布失败 | Relay 执行 Direct Fallback 并记录结果 | 资产更新仍可追踪与恢复 |
| Worker 消费失败 | 有限重试、Pending 恢复，最终进入 DLQ | 异常消息不会阻塞整个 Consumer Group |
| Memory 服务不可用 | CodeBuddy 在无团队资产模式下继续任务 | Coding 任务才是最高优先级可用性边界 |

## 可观测模型

同一个 Trace ID 串联 `MemoryProxy → MemoryCore → MySQL/Redis → Outbox Relay → Worker`。Span 与指标记录脱敏租户标识、缓存状态、候选数量、选中资产、Token 估算、策略档位、降级路径、队列结果与耗时。Jaeger 用于回答“时间花在哪里”，Prometheus 用于回答“服务是否健康”，可选 Langfuse 用于观察“模型如何参与排序与上下文决策”。

## 核心能力

### 可治理的团队工程记忆

- 从开发证据中提炼问题症状、实施步骤、失败尝试、验证方法、风险边界和原始引用。
- 记录仓库、路径、版本、权限、适用范围、验证状态和修订谱系。
- 支持候选审核、纠错、冲突检测、替代、过期和完整审计历史。

### 受约束上下文决策

- 融合任务路由、BM25、向量召回、代码结构匹配与语义重排。
- 在排序前执行硬兼容过滤，避免资产跨租户、跨仓库或跨不兼容版本误用。
- 通过置信度门控、严格弃权、去重与自适应 Token 预算替代固定 Top-k 全量返回。

### 事件驱动运行时编排

- 从代码读取、符号定位、测试报错和执行阶段构建运行时证据状态。
- 仅在证据达到强度要求且发生实质变化时触发 JIT 检索。
- 通过资产版本、阶段状态与内容指纹控制过期信息替换、重复检索和重复注入。

### 多租户在线检索服务

- 在 MySQL 候选投影中执行 Team、Project、User 三级权限边界。
- 使用 Redis Read-through Cache、Singleflight、分布式锁、TTL/LRU 与代际失效。
- Redis 冷启动或不可用时保留有界的 MySQL 与基座检索路径。

### 可靠异步更新

- 通过 MySQL 事务 Outbox 连接 Redis Streams Consumer Group。
- 实现幂等消费、有限重试、Pending 恢复、死信处理和直接回退。
- 在不阻塞 Agent 执行的情况下同步资产修订与在线索引。

### 可信归因与全链路观测

- 记录从召回到贡献确认的完整生命周期，并把资产与代码修改、工具调用和测试结果关联。
- 统一 W3C Trace Context 跨越 Proxy、Core、HTTP、MySQL Outbox、Relay 与 Worker。
- 通过 OpenTelemetry、Jaeger 和 Prometheus 观测基础设施链路，并可选接入 Langfuse AI Trace。

## 效果评测

### 评测协议

- **任务集合：**50 个冻结的 SWE-bench Verified 任务。
- **受控变量：**相同模型、仓库快照、独立工作区和执行预算。
- **对照策略：**无资产、仓库全量、Top-20 候选全量、最小上下文。
- **结果验证：**代码补丁由 SWE-bench Docker Harness 独立判定。
- **指标拆分：**分别记录完成率、总 Token、资产正文 Token、工具调用、时延和基础设施异常。

### Coding 任务结果

| 策略 | 完成率 | 总 Token | 资产正文 Token | 平均工具调用 | P95 时延 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 无资产 | 56% | 35.07M | 0 | 27.74 | 501.6s |
| 仓库全量 | 62% | 68.04M | 2.086M | 40.10 | 777.4s |
| Top-20 候选全量 | 68% | 53.20M | 468.7K | 32.36 | 668.6s |
| 最小上下文 | **68%** | **40.45M** | **7.4K** | **29.90** | **553.2s** |

相较仓库全量上下文，最小上下文：

- **多完成 3 个任务**；
- 总 Token 降低 **40.54%**；
- 资产正文 Token 降低 **99.64%**；
- P95 时延降低 **28.84%**；
- 平均工具调用降低 **25.44%**。

相较 Top-20 候选全量，最小上下文保持相同的 **68%** 完成率，总 Token 进一步降低 **23.95%**。

> 这组配对实验能够证明最小上下文相较宽泛上下文策略具有明显效率优势，但不足以把相对无资产的全部完成率差异归因于资产正文。统计方法与归因边界记录在 [Frozen50 评测报告](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md) 中。

### 服务容量与故障回退

以下合成资产仅用于确定性的容量和故障路径测试：

| 场景 | 结果 |
| --- | --- |
| Redis 热路径，10 万资产、50 并发 | **8.8K QPS**，P95 **2.08ms**，记录命中率 **97.61%** |
| MySQL 候选投影，10 万资产、50 并发 | **143 QPS**，P95 **465.94ms**，0 错误 |
| 强制关闭 Redis Cache | **1,000/1,000** 请求全部成功回退 |
| 四服务分布式 Trace | Proxy、Core、Relay、Worker 共用一个 Trace ID，Jaeger 查回 **8 个 Span** |

原始结构化结果保存在 [`benchmarks/production/results`](./benchmarks/production/results) 中。

## 快速开始

### 环境要求

- 支持 Docker Compose 的 Docker Desktop
- 源码测试建议使用 Node.js 22+
- 启动完整本地观测栈建议为 Docker 分配约 8 GB 内存

### 启动平台

```bash
cp deploy/production/.env.example deploy/production/.env
docker compose \
  --env-file deploy/production/.env \
  -f deploy/production/docker-compose.platform.yml \
  up -d --build
```

默认服务入口：

| 服务 | 地址 | 用途 |
| --- | --- | --- |
| MemoryProxy | <http://127.0.0.1:18096> | 面向 CodeBuddy 的上下文注入网关 |
| MemoryCore | <http://127.0.0.1:18420> | 团队资产与检索 API |
| Jaeger | <http://127.0.0.1:16686> | 分布式 Trace 查询 |
| Prometheus | <http://127.0.0.1:19090> | 指标与告警查询 |

Langfuse 与核心平台解耦，可按需启动，详见 [Langfuse 部署指南](./deploy/production/langfuse/README.md)。

### 运行验证

```bash
cd MemoryCore
npm install
npm test
npm run build:plugin
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

### 查看生成的上下文包

CodeBuddy Bridge 调用 `POST /v3/meta/team-assets/context`。返回内容包含选中的资产版本、被拒绝候选及原因、自适应策略、选择漏斗、缓存状态、Token 估算，以及最终写入任务上下文槽位的 Markdown。

```json
{
  "taskId": "task-123",
  "tokenBudget": 1200,
  "estimatedTokens": 486,
  "recalled": 31,
  "selected": [
    {
      "assetId": "asset-auth-cache",
      "revision": 3,
      "kind": "failure_pattern",
      "evidenceState": "test_validated",
      "estimatedTokens": 214
    }
  ],
  "policyDecision": {
    "tier": "medium",
    "maxAssets": 3,
    "confidence": 0.86
  },
  "cache": { "status": "hit" }
}
```

### 复现服务评测

```bash
cd MemoryCore
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

完整容量测试与故障注入命令记录在 [`benchmarks/production/README.md`](./benchmarks/production/README.md) 中。仓库同时提交结构化 JSON 报告，使读者无需重跑完整实验也能审计公开指标。

### 重新生成 README 动画

```bash
python3 scripts/docs/generate-readme-flow.py
```

生成器使用 Pillow 确定性输出中英文 GIF，不依赖浏览器 JavaScript，因此能够直接在 GitHub README 中播放。

## 代码目录

| 目录 | 职责 |
| --- | --- |
| [`MemoryCore/src/team-assets`](./MemoryCore/src/team-assets) | 资产模型、检索、排序、归因与 API |
| [`MemoryCore/src/team-assets/production`](./MemoryCore/src/team-assets/production) | MySQL、Redis、Streams、租户投影、回退与遥测 |
| [`MemoryProxy/src/team-assets`](./MemoryProxy/src/team-assets) | 面向 CodeBuddy 的资产桥接与注入集成 |
| [`deploy/production`](./deploy/production) | Docker Compose、观测栈、Langfuse 与 Kubernetes Base |
| [`benchmarks/topic4`](./benchmarks/topic4) | Coding 任务上下文策略评测 |
| [`benchmarks/production`](./benchmarks/production) | 容量、降级和可靠性测试 |
| [`docs/production`](./docs/production) | 生产化架构与实现证据 |
| [`docs/topic4`](./docs/topic4) | Context 工程方案与评测协议 |

## 设计原则

1. **先保证正确，再压缩上下文：**只有任务结果不退化，Token 优化才有意义。
2. **先判断兼容，再计算相似：**权限与版本有效性是硬约束，不是排序加分项。
3. **宁可弃权，不注入噪声：**没有可靠资产时返回空结果优于错误上下文。
4. **记忆故障不阻断主任务：**可选基础设施异常时必须回退到安全基座路径。
5. **先有证据，再声明效果：**召回、采用、验证和贡献是相互独立的审计状态。

## 当前实现边界

- 已完成本地 Docker Compose 下的 MySQL、Redis、Redis Streams、四服务 Trace 与故障回退验证。
- Kubernetes 清单已包含 HPA、PDB、探针和资源限制，但尚未在真实集群测量恢复时间和服务可用性。
- 10 万资产为确定性合成容量数据，不能替代真实团队资产效果评测。
- Coding 任务结果来自公开可复现协议，不代表腾讯内部 Benchmark 或生产流量结论。
- 模型自动生成的候选资产只有在来源和验证状态满足治理策略后，才能成为团队权威资产。

## 详细文档

- [生产化架构设计](./docs/production/ARCHITECTURE_CN.md)
- [实现与验证报告](./docs/production/IMPLEMENTATION_REPORT_CN.md)
- [生产容量测试协议](./benchmarks/production/README.md)
- [题目四完整方案](./docs/topic4/README_CN.md)
- [Frozen50 四策略评测](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md)
- [项目路线图](./ROADMAP_CN.md)

## 上游项目与许可证

本仓库基于 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 开发，并保留原项目提交历史与 MIT License。个人扩展主要集中在 Coding Agent 工程资产、受约束上下文决策、CodeBuddy 接入、多租户检索、可靠异步更新、可观测与可复现评测。

本仓库是个人维护的开源实践版本，不代表 TencentDB Agent Memory 官方路线或腾讯官方发布。
