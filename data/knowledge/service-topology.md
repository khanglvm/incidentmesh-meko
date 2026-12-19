# Production Service Topology

## Tier-1 Services

### checkout-api
- Owner: Commerce Platform
- Upstream: api-gateway (Envoy)
- Downstream: yugabytedb-orders (YSQL via PgBouncer, default max_pool_size=25), redis-cart-cluster, payments-worker
- SLO: 99.95% availability, p99 latency < 400 ms
- Common failure domains: DDL lock contention during schema migrations, PgBouncer pool saturation, downstream payment webhook timeouts

### payments-worker
- Owner: Billing Infrastructure
- Upstream: kafka-payments-events (12 partitions, consumer group `payments-ledger-cg`)
- Downstream: stripe-gateway, yugabytedb-ledger
- SLO: Processing lag < 500 messages, p95 commit latency < 250 ms
- Common failure domains: Kafka partition rebalance storms during rolling deploys, idempotency key collisions, dead-letter queue spikes

### auth-edge
- Owner: Identity & Security
- Upstream: cloudflare-waf, ingress-nginx
- Downstream: yugabytedb-sessions, jwks-signer
- SLO: 99.99% availability, p99 latency < 120 ms
- Common failure domains: TLS certificate rotation mismatch on ingress secret reload, JWKS cache expiry race, credential stuffing bursts

### catalog-search
- Owner: Discovery Team
- Upstream: web-storefront, mobile-bff
- Downstream: redis-catalog-cache, opensearch-products, yugabytedb-catalog
- SLO: 99.9% availability, p99 latency < 300 ms
- Common failure domains: Redis hot-key cache stampede on flash sales, stale TTL expiration waves, connection reset under burst traffic
