# Production capacity protocol

This protocol answers a narrow question: can the online retrieval service stay
fast and available as the asset registry grows? Synthetic assets must never be
used to claim retrieval quality.

## Matrix

1. Seed 10k, 50k and 100k projection rows with a fixed schema and seed.
2. Run 1,000 requests at concurrency 1, 10 and 50.
3. Repeat with Redis cache enabled, disabled and unavailable.
4. Record QPS, P50/P95/P99, cache hit rate, error rate and fallback rate.
5. Keep the request body, host resources and code revision fixed.

```bash
docker compose -f deploy/production/docker-compose.platform.yml up -d
cd MemoryCore
npx tsx ../benchmarks/production/seed-synthetic-assets.ts --assets 10000
npm run team-assets:load -- --requests 1000 --concurrency 50 --user-key "$USER_KEY"
```

`load-candidate-provider.ts` measures the MySQL tenant projection in isolation.
`load-cache-provider.ts` measures the Redis read-through path. `load-team-assets.ts`
measures the complete HTTP retrieval path when a Gateway is running.

SWE-bench and reviewed team assets remain the quality protocol. Capacity
reports and task-completion reports are stored separately.

## Four-service trace protocol

This check starts with one Proxy request, crosses the Core HTTP boundary, then
continues through MySQL Outbox, Redis Streams Relay and Worker. It succeeds only
when Jaeger returns all four service names and all required operations under the
same trace id.

```bash
docker compose -f deploy/production/docker-compose.platform.yml up -d --build core proxy relay worker
docker compose -f deploy/production/docker-compose.platform.yml exec -T core npm run team-assets:trace-seed
cd MemoryCore
npm run team-assets:four-service-trace-smoke -- ../benchmarks/production/results/four-service-trace-smoke.json
```

Local endpoints:

- Proxy: `http://127.0.0.1:18096`
- Core: `http://127.0.0.1:18420`
- Jaeger: `http://127.0.0.1:16686`
- Prometheus: `http://127.0.0.1:19090`

The report records the returned context, selected asset ids, cache status,
service names, operation names, span count, assertions and a direct Jaeger URL.
