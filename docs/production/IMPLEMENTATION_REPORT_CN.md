# Topic 4 生产化扩展实现与验证报告

## 1. 实现范围

本分支 `codex/topic4-production-platform` 从竞赛稳定快照 `topic4-baseline-v1` 创建，用于验证团队资产系统的服务化能力。竞赛分支 `codex/topic4-team-assets` 不受影响。

已实现四组生产化扩展：

1. Redis read-through 检索缓存、单飞、代际失效、LRU/TTL、熔断和 fail-open 回退。
2. MySQL Team/Project/User 租户边界、在线检索投影、项目成员校验和事务 Outbox。
3. MySQL Outbox -> Redis Streams -> Consumer Group Worker，包含重试、幂等、DLQ 和 Streams 故障时的直接回退。
4. OpenTelemetry 埋点、Langfuse v4 本地平台及双通道接入、Collector/Jaeger/Prometheus 配置、Proxy/Core/Relay/Worker 跨服务 Trace、Kubernetes Base、故障注入脚本与 10k/50k/100k 容量测试。

## 2. 关键代码

| 能力 | 主要实现 |
| --- | --- |
| 检索缓存 | `MemoryCore/src/team-assets/retrieval-cache.ts` |
| 生产运行时装配 | `MemoryCore/src/team-assets/production-runtime.ts` |
| MySQL 投影与 Outbox | `MemoryCore/src/team-assets/production/mysql-repository.ts` |
| Redis Streams | `MemoryCore/src/team-assets/production/event-bus.ts` |
| Outbox Relay | `MemoryCore/src/team-assets/production/outbox-relay.ts` |
| 幂等 Worker | `MemoryCore/src/team-assets/production/worker.ts` |
| Relay/Worker 进程 | `MemoryCore/scripts/team-assets/production-*.ts` |
| 数据库迁移 | `deploy/production/mysql/001_team_asset_platform.sql` |
| Compose/Kubernetes | `deploy/production/` |
| 容量与故障测试 | `benchmarks/production/` |
| Langfuse 本地平台 | `deploy/production/langfuse/` |
| Langfuse 双通道验证 | `benchmarks/production/langfuse-smoke.ts`、`MemoryProxy/scripts/langfuse-smoke.ts` |

## 3. 功能开关

所有扩展默认关闭，不配置时保持竞赛基线路径：

```bash
TEAM_ASSET_CACHE_ENABLED=true
TEAM_ASSET_CACHE_REDIS_URL=redis://127.0.0.1:16379
TEAM_ASSET_MYSQL_PROJECTION_ENABLED=true
TEAM_ASSET_MYSQL_URL=mysql://tdai:password@127.0.0.1:13306/tdai_assets
TEAM_ASSET_STREAM_REDIS_URL=redis://127.0.0.1:16380
```

完整示例见 `deploy/production/.env.example`。

## 4. 自动化验证

### 4.1 单元与回归测试

- MemoryCore：24 个测试文件，145 项测试通过。
- 生产组件专项测试覆盖缓存、MySQL SQL 约束、Outbox、Worker 重试、幂等和 DLQ。
- MemoryProxy：1 个测试文件，2 项注入器回归测试通过。
- MemoryCore Plugin 构建通过。
- Compose 配置、全部 YAML 和 `kubectl kustomize` 静态验证通过。

### 4.2 真实组件集成冒烟

本地 MySQL 与双 Redis 运行下，9 项断言全部通过：

- 有权限租户可检索自己的投影。
- 无项目成员权限的用户返回空结果。
- 跨项目请求在 SQL 检索前被拒绝。
- Redis read-through 从 miss 变为 hit，命中后不重复执行底层检索。
- Team generation 可使旧缓存失效。
- Outbox 事件发布到 Redis Streams。
- Worker 消费事件并更新派生状态。
- 重复事件被 processed-event ledger 抑制。

结构化结果：`benchmarks/production/results/integration-smoke.json`。

### 4.3 Langfuse v4 双通道验证

本地已启动 Langfuse `v4.9.0` 的 Web、Worker、PostgreSQL、ClickHouse、Redis
与 MinIO。健康接口返回 `status=OK`。不调用模型的两条接入测试均通过：

- MemoryCore 通过项目已有的 Langfuse OTLP Span Processor 写入并反查 observation。
- MemoryProxy 通过 `@langfuse/tracing` 与 `@langfuse/otel` 写入并反查 generation。
- 读取使用 v4 `GET /api/public/v2/observations`，MemoryCore 上报增加
  `x-langfuse-ingestion-version: 4` 以保证近实时可见。

结构化结果：`benchmarks/production/results/langfuse-smoke.json`。

### 4.4 OpenTelemetry、Jaeger 与 Prometheus 验证

本地已启动 OpenTelemetry Collector Contrib `0.123.0`、Jaeger all-in-one
`1.62.0` 和 Prometheus `3.2.1`。三项健康检查均通过，并完成不调用模型的
端到端验证：

- MemoryCore OTel SDK 将 `team_assets.context.build` Span 发送至 Collector。
- Collector 通过 OTLP/HTTP 转发，Jaeger 查询 API 成功查回同一 `trace_id`。
- 测试 Gauge 经 Collector Prometheus Exporter 暴露，Prometheus target 状态为
  `up`，查询 API 返回指标值 `1`。

结构化结果：`benchmarks/production/results/observability-smoke.json`。

### 4.5 Proxy、Core、Relay、Worker 四服务 Trace

隔离的 Compose 栈已启动四个常驻业务进程，并通过真实资产检索与生命周期事件完成跨 HTTP、MySQL Outbox 和 Redis Streams 的 W3C Trace Context 传播：

- Proxy：`proxy.request`、`proxy.team_assets.core`。
- Core：`core.request`、`team_assets.context.build`。
- Relay：`team_assets.outbox.publish`。
- Worker：`team_assets.worker.process`。
- Jaeger 查回 8 个 Span，四个服务及关键操作共享同一 `trace_id`。
- 冷路径正确返回 `cache_status=miss`，紧接着的相同请求返回 `cache_status=hit`；审计类生命周期事件不再误清缓存。

最终热路径报告的 `trace_id` 为 `2360241af418314e0d10e9b4aec7daaf`。结构化结果：`benchmarks/production/results/four-service-trace-smoke.json`；冷路径结果：`benchmarks/production/results/four-service-trace-cold.json`。

### 4.5 故障验证

| 故障 | 结果 |
| --- | --- |
| Redis Streams 不可用 | Relay 领取 1 个事件，直接回退 1 个，失败 0 个 |
| Redis Cache 不可用 | 1,000/1,000 请求成功，回退 1,000 次，失败 0 次 |
| Worker 重复消费 | 幂等账本阻止重复副作用 |
| Worker 处理失败 | 递增 attempt 并重新入流，超过阈值进入 DLQ |

Kubernetes Pod 删除脚本已经提供，但尚未在真实 Kubernetes 集群执行，因此不能声明集群级恢复时间或服务可用性。

## 5. 容量测试

测试环境为本地 Docker Desktop，资源上限 10 CPU、约 8GB 内存；当前隔离栈使用 MySQL 8.4。数据为固定种子的合成资产，仅用于容量和延迟，不用于证明召回质量。

### 5.1 MySQL 租户候选投影

每组 1,000 请求、并发 50、候选上限 200，全部 0 失败：

| 资产规模 | QPS | P50 | P95 | P99 |
| ---: | ---: | ---: | ---: | ---: |
| 10k | 892.78 | 48.08ms | 90.41ms | 167.64ms |
| 50k | 268.73 | 172.89ms | 259.98ms | 336.58ms |
| 100k | 143.13 | 325.75ms | 465.94ms | 561.14ms |

### 5.2 Redis read-through 热路径

每组 5,000 请求、并发 50、24 个固定检索键，全部 0 失败：

| 资产规模 | QPS | P50 | P95 | P99 | 记录命中率 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10k | 19,444.28 | 1.27ms | 2.10ms | 52.43ms | 98.59% |
| 50k | 11,885.95 | 1.41ms | 2.17ms | 83.89ms | 97.84% |
| 100k | 8,844.45 | 1.31ms | 2.08ms | 177.26ms | 97.61% |

命中率按缓存内部事件计算。并发 singleflight 等待者可能同时计入 miss，所以它不是简单的 `(请求数 - 24) / 请求数`。

### 5.3 缓存不可用回退

在 100k 投影、并发 50 下强制 Redis Cache 不可用：

- 1,000/1,000 请求成功，错误率 0%。
- 回退成功 1,000 次，QPS 60.04。
- P50 768.29ms，P95 1,166.00ms，P99 1,315.51ms。

该结果证明缓存故障不会导致在线检索不可用，同时也显示数据库回退路径仍需进一步索引和查询优化。

## 6. 实现中发现并修复的问题

1. **Redis 故障泄漏句柄**：ioredis 默认重连导致故障测试持续输出并阻止进程结束。改为 lazy connect、有限连接、禁用无限 retry、显式 error listener 与 close/reset。
2. **缓存写失败触发重复 loader**：Redis SET 失败时错误路径可能再次执行底层检索。调整为检索结果先保存，写缓存失败只记 fallback，不重复调用 loader。
3. **MySQL JSON 驱动差异**：mysql2 对 JSON 列返回对象而非字符串。增加兼容解析，避免投影读取失败。
4. **Worker 失败消息卡在 Pending**：旧消息处理失败后只记录错误，未形成可推进重试。现在以 `attempt + 1` 重新入流并 ACK 旧消息，达到上限后写入 DLQ。
5. **跨租户 Project ID 接管**：项目初始化时若只按主键 upsert，可能覆盖其他 Team 的 Project。现在事务内校验项目归属，并使用 Team/Project 复合外键。
6. **并发重复检索**：同一冷键在高并发下可能击穿数据库。增加进程内 singleflight 和 Redis 分布式锁，锁不可用时仍保留 fail-open。
7. **Langfuse Web 初始化 OOM**：1GB 容器限制使 Node.js 自动将堆上限压到约 512MB。为 Web 设置 1280MB Node 堆与 1536MB 容器上限后稳定启动。
8. **Langfuse v4 旧查询接口失效**：`GET /api/public/traces` 在 v4 返回 404。验证迁移到 Observations API v2，并为直接 OTLP 上报添加 ingestion v4 Header。
9. **MySQL 预筛选假阴性**：把任务中的每个词都设为 FULLTEXT 必选词，使额外自然语言描述导致候选归零。修正为宽召回，严格性继续由租户硬过滤、混合排序和策略门控承担。
10. **审计事件误清缓存**：`recalled/selected/injected/used` 原本也触发 Team 缓存失效，导致热查询始终 miss。现在只在投影更新、验证、贡献确认和纠错时失效。
11. **开源 Proxy 镜像无法构建**：Dockerfile 强制复制未初始化的私有 `cost-guard` gitlink，与源码的可选降级语义冲突。修正为由 npm 跳过缺失的 optional dependency，运行时走公开能力路径。
12. **MySQL 8.4 启动参数失效**：删除 8.4 已移除且无需显式设置的 `default-authentication-plugin` 参数。

## 7. 尚未完成和不能宣称的内容

1. 尚未在真实 Kubernetes 集群执行 HPA、PDB、Pod 删除和网络故障实验，不能填写集群可用性或恢复时间。
2. 当前 100k 数据是合成容量数据，不能替代官方 Session、SWE-bench 或人工标注资产的效果评测。
3. 当前 MySQL 与 Redis 指标是组件级负载测试，不等于 MemoryProxy -> MemoryCore 完整 HTTP 链路 QPS。
4. 尚未接入真实企业仓库和生产流量，不能填写真实租户数、日请求量或业务成本收益。

## 8. 下一步优先级

1. 优化 100k MySQL 候选查询，包括复合索引、FULLTEXT 查询计划和候选分桶，再重跑同一协议。
2. 在本地或测试 Kubernetes 集群执行故障注入，补充恢复时间、回退成功率和可用性数据。
3. 增加完整 Gateway HTTP 压测，将组件指标升级为端到端服务指标。
4. 官方 Session 开放后替换合成写入样本，并继续使用冻结协议评估任务完成率、Token 和时延。
