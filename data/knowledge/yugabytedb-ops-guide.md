# YugabyteDB & Infrastructure Operations Guide

## PgBouncer & YSQL Connection Pooling
- Default PgBouncer `default_pool_size` is 25 per database/user pair. Under schema migrations that acquire `ACCESS EXCLUSIVE` locks, queued queries rapidly saturate all 25 slots and trigger HTTP 503 `pool_timeout` errors in `checkout-api`.
- Recommended mitigation: run online DDL with `lock_timeout = '2s'`, set `statement_timeout = '3s'` on application sessions, and raise PgBouncer `default_pool_size` to `60` with `max_client_conn = 400`.

## Ingress TLS Rotation
- `ingress-nginx` watches Kubernetes secret `auth-edge-tls`. When cert-manager rotates the leaf certificate without refreshing the intermediate chain bundle, TLS handshakes fail with `x509: certificate signed by unknown authority` or `SSL_ERROR_BAD_CERT_DOMAIN`.
- Recommended mitigation: bundle fullchain (`tls.crt` = leaf + intermediate) in `auth-edge-tls`, verify with `openssl s_client -showcerts`, and trigger zero-downtime `ingress-nginx` reload.

## Redis Cache Stampede Protection
- Flash-sale hot keys expiring simultaneously cause thundering-herd fallback queries to `yugabytedb-catalog`, spiking CPU above 90%.
- Recommended mitigation: enable singleflight request coalescing (`singleflight_lock_ttl = 500ms`), apply +/- 15% jitter to key TTLs, and serve stale-while-revalidate for 30s.

## Kafka Consumer Rebalance Storms
- During rolling deploys of `payments-worker`, default eager rebalancing (`RangeAssignor`) with `max.poll.interval.ms=30000` causes repeated stop-the-world rebalances when batch commits take > 25s.
- Recommended mitigation: switch to `CooperativeStickyAssignor`, set `session.timeout.ms=45000`, `max.poll.interval.ms=120000`, and enable static group membership (`group.instance.id`).
