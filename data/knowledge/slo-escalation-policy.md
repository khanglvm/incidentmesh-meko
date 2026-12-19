# SLO & Incident Escalation Policy

## Severity Classification

- **SEV-1 (Critical)**: Tier-1 service availability < 99.0% or error rate > 5% sustained for 2 minutes, or complete checkout/auth outage. Target mitigation: < 15 minutes.
- **SEV-2 (High)**: p99 latency > 3x SLO threshold, consumer lag > 5,000 messages, or localized 5xx spike (1% to 5%). Target mitigation: < 30 minutes.
- **SEV-3 (Medium)**: Single-zone degradation, elevated retry rate without customer-facing 5xx, or non-critical cache miss spike. Target mitigation: < 2 hours.

## Memory & Runbook Governance

1. Temporary workarounds (such as pod restarts or manual traffic shifts) must be tagged `status: "workaround"` in Meko memory.
2. Once a root-cause configuration or code fix is verified in production, the permanent fix supersedes the workaround (`status: "verified"`), and the stale workaround must be updated to `status: "superseded"`.
3. Every verified fix must be promoted to the shared Knowledge Base via `memory_promote` and linked to an immutable Markdown runbook stored via `artifact_put`.
4. Agents resolving repeat incidents must cite the Meko memory ID, Knowledge Base chunk, and runbook artifact SHA-256 hash in their decision trace.
