# Coding Agent 团队资产平台生产化架构

本目录记录 Topic 4 竞赛基线之上的生产化扩展。扩展能力均由环境变量控制，默认关闭；关闭后继续执行冻结竞赛版本的原始路径。

## 第一性原理

系统解决两个不同问题：

1. **正确性问题**：当前任务只能看到当前 Team、Project、User 有权使用且版本兼容的资产。
2. **工程性问题**：资产规模和并发增加后，检索仍然足够快；Redis、Worker 等辅助组件故障时，主路径仍可运行。

MySQL、Redis 和 Redis Streams 不负责替代原有资产账本或检索算法。它们分别承担租户边界与候选投影、读缓存、异步派生状态更新。

## 在线读链路

```mermaid
flowchart LR
    CB["CodeBuddy CLI"] --> MP["MemoryProxy"]
    MP --> MC["MemoryCore Team Assets API"]
    MC --> RC{"Redis read-through cache"}
    RC -->|hit| PKG["最小上下文包"]
    RC -->|miss / unavailable| SQL["MySQL tenant projection"]
    SQL -->|bounded asset ids| LEDGER["SQLite / MongoDB evidence ledger"]
    LEDGER --> POLICY["ACL + hard filters + hybrid retrieval + rerank + token policy"]
    POLICY --> RC
    POLICY --> PKG
    PKG --> MP
    MP --> CB
```

- Redis 命中时直接返回已计算结果。
- Redis 不可用时采用 fail-open，回到 MySQL 候选投影和现有检索链路，不把缓存故障升级为任务失败。
- MySQL 查询强制携带 Team、Project、User 边界，只返回有限数量的候选 ID。
- 最终资产正文、来源证据、ACL 和选择策略仍由现有 Metadata Store 与 Team Asset Retriever 负责。

## 资产写入与异步更新

```mermaid
flowchart LR
    SRC["Session / Diff / Test"] --> COMPILER["TeamAssetCompiler"]
    COMPILER --> LEDGER["Evidence ledger + revisions + events"]
    COMPILER --> TX["MySQL transaction"]
    TX --> PROJ["Tenant search projection"]
    TX --> OUTBOX["Outbox event"]
    OUTBOX --> RELAY["Outbox Relay"]
    RELAY --> STREAM["Redis Streams"]
    STREAM --> WORKERS["Consumer-group workers"]
    WORKERS --> DEDUP["Processed-event ledger"]
    DEDUP --> DERIVED["Cache invalidation / derived state"]
    RELAY -->|stream unavailable| FALLBACK["Direct cache invalidation"]
```

现有证据账本与 MySQL 不属于同一个数据库事务。因此实现采用以下语义：

1. 先保存不可丢失的资产证据、修订和事件。
2. 再以单个 MySQL 事务提交在线检索投影和 Outbox。
3. 投影失败会作为 `projectionFailures` 返回，证据资产仍保留，可由后续对账任务补偿。
4. Relay 只发布已提交的 Outbox 事件；发布失败会重试，超过阈值标为 dead。
5. Worker 使用 `event_id` 幂等，重复投递不会重复执行副作用；处理失败会递增尝试次数并重新入流，最终进入 DLQ。

## 可观测性

- MemoryCore 的 `team_assets.context.build` Span 记录策略、Token 预算、召回数、筛选数和缓存状态。
- Relay 与 Worker 记录 claimed、published、fallback、processed、duplicate、retry 和 dead 状态。
- OpenTelemetry Collector 将基础链路转发到 Jaeger，并暴露 Prometheus 指标。
- Langfuse v4.9.0 本地平台已通过 Compose 部署。MemoryCore 使用 OTLP Processor，MemoryProxy 使用官方 SDK，分别记录 Agent、模型调用、资产注入和评测相关 AI observation；Langfuse 是可选后端，不是在线检索依赖。

### 四服务 Trace 传播

```mermaid
sequenceDiagram
    participant P as MemoryProxy
    participant C as MemoryCore
    participant M as MySQL Outbox
    participant R as Outbox Relay
    participant S as Redis Streams
    participant W as Asset Worker
    P->>C: HTTP + W3C traceparent
    C->>M: lifecycle event + trace context
    R->>M: claim committed event
    R->>S: publish + relay span context
    W->>S: consumer-group read
    W->>W: restore context + process event
```

- Proxy 创建入口 Server Span，并在调用 Core 时注入 W3C `traceparent`。
- Core 提取上游上下文，将资产生命周期事件与当前 Trace 一起写入事务 Outbox。
- Relay 恢复 Outbox 中的上下文，创建发布 Span，并把新的上下文随事件写入 Redis Streams。
- Worker 提取事件上下文并创建处理 Span，因此 HTTP 与异步消息阶段属于同一个 `trace_id`。
- `recalled`、`selected`、`injected`、`used` 只用于审计，不清空检索缓存；只有投影更新、验证、贡献确认和纠错会触发缓存失效。

## 部署边界

- Docker Compose 用于本地 MySQL、双 Redis、OTel Collector、Jaeger 和 Prometheus 联调。
- Kubernetes Base 包含 Proxy、Core、Relay、Worker、Service、HPA 和 PDB；数据库与 Redis 按外部有状态服务接入。
- Relay 和 Worker 提供健康检查并支持优雅退出。
- 生产化能力默认关闭：
  - `TEAM_ASSET_CACHE_ENABLED=false`
  - `TEAM_ASSET_MYSQL_PROJECTION_ENABLED=false`

## 不变量

1. 原有 SQLite/MongoDB 继续保存资产证据账本，MySQL 保存 Team/Project/User 边界、在线检索投影与 Outbox。
2. Redis Cache 只负责加速，故障时必须回退基座检索。
3. Redis Streams 只传事件与数据引用，权威状态可从 MySQL Outbox 重放。
4. Worker 按 `event_id` 幂等处理，超过重试阈值后进入死信流。
5. MySQL 候选只负责缩小范围，MemoryCore 仍执行 ACL、证据校验、混合检索和语义判断。
6. 所有生产化能力默认关闭，关闭后回到冻结竞赛基线路径。
