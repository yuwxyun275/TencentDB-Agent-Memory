# Langfuse 本地可观测平台

该目录基于 Langfuse 官方 Docker Compose，并固定到 `v4.9.0`。它会启动 Web、Worker、PostgreSQL、ClickHouse、Redis 和 MinIO，并通过 `LANGFUSE_INIT_*` 自动创建本地组织、项目、管理员和 API Key。

## 启动

```bash
cp deploy/production/langfuse/.env.example deploy/production/langfuse/.env
# 替换所有 replace-me 和随机密钥后执行
docker compose \
  --env-file deploy/production/langfuse/.env \
  -f deploy/production/langfuse/docker-compose.yml \
  up -d
```

控制台：`http://127.0.0.1:3000`

健康检查：

```bash
curl -fsS http://127.0.0.1:3000/api/public/health
```

停止服务但保留数据：

```bash
docker compose \
  --env-file deploy/production/langfuse/.env \
  -f deploy/production/langfuse/docker-compose.yml \
  down
```

管理员邮箱、密码和项目 API Key 保存在被 Git 忽略的
`deploy/production/langfuse/.env`。本地 Docker Desktop 建议至少分配 7GB
内存；Web 初始化阶段需要约 1GB Node.js 堆。

## 接入关系

- MemoryProxy 使用 Langfuse 官方 SDK，上报每轮 Agent、模型、Token、缓存和资产注入信息。
- MemoryCore 使用 Langfuse OTLP Span Processor，上报 L1/L2/L3 抽取及 Team Assets 决策 Span。
- OpenTelemetry Collector/Jaeger 负责后端服务链路；Langfuse 负责 AI 调用和上下文效果。两者互补，不相互替代。

## 接入验证

以下测试不调用任何大模型，只分别通过 MemoryCore 的 OTLP Processor 和
MemoryProxy 的 Langfuse 官方 SDK 写入一条模拟 observation，再使用 Langfuse
v4 Observations API 反查：

```bash
cd MemoryCore
npm run team-assets:langfuse-smoke

cd ../MemoryProxy
npm run langfuse:smoke
```

两条命令都应输出 `"status": "passed"`。结构化验证结果保存在
`benchmarks/production/results/langfuse-smoke.json`。

Langfuse v4 不再提供旧版 `GET /api/public/traces`，读取验证使用
`GET /api/public/v2/observations`。MemoryCore 直接 OTLP 上报时携带
`x-langfuse-ingestion-version: 4`，避免 v2 查询出现最长约 10 分钟的可见性延迟。

后端工程链路由独立的 OpenTelemetry Collector、Jaeger 和 Prometheus 承担。
启动和验证命令见 `docs/production/IMPLEMENTATION_REPORT_CN.md`，可运行：

```bash
cd MemoryCore
npm run team-assets:observability-smoke
```

容器内访问宿主机 Langfuse 时，`LANGFUSE_HOST` 应配置为 `http://host.docker.internal:3000`。本地栈用于开发和评测；正式高可用部署应改用官方 Helm 方案或托管服务。
