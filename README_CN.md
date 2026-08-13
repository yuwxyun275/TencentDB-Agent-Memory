# Coding Agent Team Memory

> 面向 Coding Agent 的团队工程记忆与上下文平台

[English](./README.md) | [架构设计](./docs/production/ARCHITECTURE_CN.md) | [实现与验证报告](./docs/production/IMPLEMENTATION_REPORT_CN.md) | [竞赛方案](./docs/topic4/README_CN.md) | [上游路线图](./ROADMAP_CN.md)

Coding Agent Team Memory 将历史开发 Session、工具轨迹、代码 Diff、测试结果与项目知识沉淀为可治理的工程资产，再为 CodeBuddy CLI 选择**最小但充分**的任务上下文。系统不仅记录“检索到了什么”，还追踪资产是否被筛选、注入、实际采用、测试验证并最终产生贡献。

本项目基于 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 的元数据存储、资产治理、Gateway 与 MemoryProxy 能力扩展，源于腾讯犀牛鸟开源人才计划的工程实践。当前仓库是个人维护的实验版本，并非腾讯官方发行版。

## 为什么需要它

AI Coding 面临的核心问题不是信息不足，而是**如何在正确的时间提供正确且足够少的信息**：

- 全量注入历史内容会增加 Token、时延和 Agent 干扰。
- 仅做 RAG 无法证明检索结果被 Agent 实际采用。
- 团队资产存在仓库、版本、权限和时效边界，不能跨项目误用。
- 缓存、消息队列或观测系统故障时，不应阻断 Agent 的主任务。

因此，本项目把资产选择建模为一个正确率优先、Token 与时延受限的决策问题，并建立从资产来源到任务结果的可审计证据链。

## 系统架构

```mermaid
flowchart LR
    SRC["Session / Tool Trace / Diff / Test"] --> COMPILER["工程资产沉淀"]
    COMPILER --> LEDGER["证据账本与版本治理"]
    COMPILER --> OUTBOX["MySQL Projection + Outbox"]
    OUTBOX --> STREAM["Redis Streams"]
    STREAM --> WORKER["Idempotent Workers"]

    CB["CodeBuddy CLI"] --> PROXY["MemoryProxy"]
    PROXY --> CORE["Team Assets API"]
    CORE --> CACHE{"Redis Cache"}
    CACHE -->|"hit"| CONTEXT["最小充分上下文"]
    CACHE -->|"miss / unavailable"| RETRIEVAL["Tenant Filter + Hybrid Retrieval + Rerank"]
    LEDGER --> RETRIEVAL
    RETRIEVAL --> CONTEXT
    CONTEXT --> PROXY

    PROXY -. "W3C Trace Context" .-> OBS["OpenTelemetry / Jaeger / Prometheus / Langfuse"]
    CORE -.-> OBS
    STREAM -.-> OBS
    WORKER -.-> OBS
```

## 核心能力

### 1. 团队工程记忆

解析历史 Session、工具调用、代码 Diff、成功测试与失败尝试，生成包含问题症状、实施步骤、验证方法、风险边界和来源证据的工程资产。资产保存适用仓库、路径、版本、权限和验证状态，支持候选审核、修订、纠错与过期治理。

### 2. 受约束上下文决策

融合任务路由、BM25、向量召回、代码结构匹配与 LLM 重排，并在仓库、权限、时间和 Commit 祖先关系上执行硬过滤。通过置信度门控、严格弃权、去重和自适应 Token 预算，为 CodeBuddy CLI 输出最小充分上下文。

### 3. 运行时证据增强

除任务开始前的上下文外，系统还能从代码读取、符号定位和测试报错中提取新证据，按任务阶段触发 JIT 检索。资产版本、阶段状态和内容指纹共同控制重复检索与重复注入。

### 4. 多租户与可靠异步链路

MySQL 提供 Team、Project、User 权限边界、在线检索投影与事务 Outbox。Redis 提供 read-through 缓存、Singleflight、分布式锁、TTL/LRU 与代际失效。Redis Streams Consumer Group 负责异步更新，并具备幂等消费、有限重试和 DLQ。

### 5. 可观测与可信归因

建立“召回 → 筛选 → 注入 → 采用 → 验证 → 贡献确认”的资产证据链。统一 Trace ID 跨越 Proxy、Core、HTTP、MySQL Outbox、Relay 与 Worker，并接入 OpenTelemetry、Jaeger、Prometheus 和 Langfuse。

## 评测结果

### Coding 任务效果

在固定的 50 个 SWE-bench Verified 任务上，四种策略使用相同模型、代码快照和执行预算，并由 SWE-bench Docker Harness 独立判定结果：

| 策略 | 完成率 | 总 Token | 资产正文 Token | 平均工具调用 | P95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 无资产 | 56% | 35.07M | 0 | 27.74 | 501.6s |
| 仓库全量 | 62% | 68.04M | 2.086M | 40.10 | 777.4s |
| Top-20 候选全量 | 68% | 53.20M | 468.7K | 32.36 | 668.6s |
| 最小上下文 | **68%** | **40.45M** | **7.4K** | **29.90** | **553.2s** |

相较仓库全量，最小上下文在完成率提高 6 个百分点的同时，总 Token 降低 **40.54%**、资产正文 Token 降低 **99.64%**、P95 降低 **28.84%**、平均工具调用降低 **25.44%**。相较 Top-20 候选全量，最小上下文保持相同的 68% 完成率，总 Token 降低 **23.95%**。

> 这组单次配对实验能够证明“最小上下文以更低成本维持候选全量的总体效果”，但不足以把相对无资产的完成率差异全部归因于资产内容。详细统计边界见 [Frozen50 评测报告](./docs/topic4/FOUR_ARM_FROZEN50_EVAL_CN.md)。

### 服务容量与降级

以下数据来自固定种子的合成资产，只用于验证容量、延迟和故障回退，不用于证明检索质量：

| 场景 | 结果 |
| --- | --- |
| Redis 热检索，100k 资产、50 并发 | 8.8K QPS，P95 2.08ms，缓存命中率 97.61% |
| MySQL 候选投影，100k 资产、50 并发 | 143 QPS，P95 465.94ms，0 错误 |
| Redis Cache 强制不可用 | 1,000/1,000 请求成功回退，0 错误 |
| 四服务 Trace | Proxy、Core、Relay、Worker 共用同一 Trace ID，Jaeger 查回 8 个 Span |

原始结构化结果位于 [`benchmarks/production/results`](./benchmarks/production/results)。

## 快速开始

### 1. 启动生产化基础组件

```bash
cp deploy/production/.env.example deploy/production/.env
docker compose \
  --env-file deploy/production/.env \
  -f deploy/production/docker-compose.platform.yml \
  up -d --build
```

默认入口：

- MemoryProxy: <http://127.0.0.1:18096>
- MemoryCore: <http://127.0.0.1:18420>
- Jaeger: <http://127.0.0.1:16686>
- Prometheus: <http://127.0.0.1:19090>

Langfuse 为可选观测后端，单独启动方式见 [`deploy/production/langfuse/README.md`](./deploy/production/langfuse/README.md)。

### 2. 运行核心测试

```bash
cd MemoryCore
npm install
npm test
npm run build:plugin
```

### 3. 运行生产链路验证

```bash
cd MemoryCore
npm run team-assets:integration-smoke
npm run team-assets:observability-smoke
npm run team-assets:four-service-trace-smoke
```

更多部署、压测和故障验证命令见：

- [生产化架构](./docs/production/ARCHITECTURE_CN.md)
- [实现与验证报告](./docs/production/IMPLEMENTATION_REPORT_CN.md)
- [容量测试协议](./benchmarks/production/README.md)
- [题目四完整方案](./docs/topic4/README_CN.md)

## 实现边界

- 已完成本地 Docker Compose 下的 MySQL、Redis、Redis Streams、四服务 Trace 与故障回退验证。
- Kubernetes Base 已提供 HPA、PDB 和健康检查配置，但尚未在真实集群完成恢复时间与可用性实验。
- 100k 资产为合成容量数据，不能替代真实团队资产的效果评测。
- 当前结果来自公开数据协议，不代表腾讯内部 Benchmark 或生产流量结论。

## 上游与许可证

本项目基于 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory) 开发，保留原项目提交历史与 MIT License。个人扩展主要集中在团队工程资产、上下文决策、CodeBuddy 接入、多租户检索、可靠异步更新、可观测与评测链路。

本仓库为个人维护的开源实践版本，不代表 TencentDB Agent Memory 官方路线或腾讯官方发布。
