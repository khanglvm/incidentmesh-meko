# IncidentMesh

[![Meko context](https://raw.githubusercontent.com/yugabyte/meko/main/assets/badges/meko-context.svg)](https://mekodata.ai)

IncidentMesh is a multi-agent incident triage, root-cause debugging, and runbook system built on [Meko by YugabyteDB](https://github.com/yugabyte/meko) over its Streamable HTTP MCP endpoint. Three separate agents (`triage-agent`, `debugger-agent`, and `runbook-agent`) share one Meko datapack so a fix discovered and verified in one session is recalled, cited, and applied in one turn by future sessions across separate processes.

## Quick start

Prerequisites: Node.js 22+, `pnpm`, and a running [Meko](https://github.com/yugabyte/meko) server (local binary or Meko Cloud).

1. Install and start Meko locally on Apple Silicon macOS or Linux (`x64`/`arm64`):

   ```sh
   curl -fsSL https://mekodata.ai/install.sh | sh
   meko start
   meko status
   ```

   Wait until `meko status` reports the context engine and reranker ready.

2. Clone this repository and install dependencies:

   ```sh
   git clone https://github.com/khanglvm/incidentmesh-meko.git
   cd incidentmesh-meko
   pnpm install
   ```

3. Run the end-to-end test suite against the live Meko server:

   ```sh
   pnpm test
   ```

   All 3 test files (5 live tests) verify Meko MCP tool discovery, knowledge base indexing, metadata-filtered search, workaround superseding, cross-process warm recall, SHA-256 artifact round-trip, and benchmark thresholds.

4. Run the live cold-to-warm demo, decision trace audit, and 8-incident benchmark:

   ```sh
   pnpm demo
   pnpm audit INC-201
   pnpm benchmark
   ```

5. Open the local Decision Trace Inspector dashboard:

   ```sh
   pnpm dashboard
   ```

   Visit `http://127.0.0.1:4173` to inspect live Meko traces, promoted memories, runbook artifacts, and benchmark numbers.

## Architecture

IncidentMesh separates inference from the context data plane. All cross-agent memory, knowledge base retrieval, decision traces, and content-addressed runbook artifacts live in Meko and are accessed strictly through MCP tool calls (`/mcp`).

```mermaid
flowchart LR
    subgraph agents["Independent Agents (Zero Shared In-Process State)"]
        T["triage-agent"]
        D["debugger-agent"]
        R["runbook-agent"]
        A["trace-auditor / Dashboard"]
    end

    subgraph meko["Meko Context Engine (Streamable HTTP /mcp)"]
        CS["context_search\nHybrid + Cross-Encoder Reranker"]
        MEM["memory_add / memory_update\nmemory_search (filtered)"]
        KB["knowledgebase_upload_file\nmemory_promote"]
        TR["conversation_create\nconversation_add_message"]
        ART["artifact_put / artifact_get\nSHA-256 Runbooks"]
        MET["datapack_metrics"]
    end

    T -->|"1. Search KB + Memory"| CS
    T -->|"2. Log triage trace"| TR
    D -->|"3. Filter service memories,\nsupersede stale workarounds,\nsave verified fix"| MEM
    D -->|"4. Log diagnostic trace"| TR
    R -->|"5. Store Markdown runbook"| ART
    R -->|"6. Promote verified fix to KB"| KB
    R -->|"7. Log runbook trace"| TR
    A -->|"Inspect full provenance"| TR
    A -->|"Read efficiency & relevance"| MET
```

### How the three agents coordinate

1. `triage-agent` classifies severity (`SEV-1` to `SEV-3`) from incident metrics, queries Meko with `context_search`, skips any memory marked `[SUPERSEDED]`, and checks whether a verified fix already exists in promoted Knowledge Base chunks or collective memory. On a verified match, it resolves the incident in 1 turn and cites the exact `memory_id` and runbook `artifact_sha256` hash.
2. `debugger-agent` runs on cold misses in its own Meko conversation. It searches service-scoped memories with Meko metadata filters (`filters: { service }`), correlates log signatures against ops guides indexed in Meko's Knowledge Base, marks any conflicting temporary workaround as `[SUPERSEDED]` via `memory_update`, and stores the verified root cause via `memory_add`.
3. `runbook-agent` generates a structured Markdown runbook linking the triage and debugger conversations, stores it via `artifact_put` (SHA-256 content-addressed), writes a compact recall record with the artifact hash, and calls `memory_promote` so future agents find it through hybrid semantic, keyword, and cross-encoder search.
4. The trace auditor (`src/audit/trace-auditor.ts`) reads conversations, reasoning strings, plans, memories, promoted status, artifacts, and `datapack_metrics` directly from Meko so any reviewer can trace why an agent made a decision in under two minutes.

## Empirical benchmark results

Measured against a live local Meko server (`v1.20261215.0`, `Xenova/all-MiniLM-L6-v2` embeddings + `Xenova/ms-marco-MiniLM-L-6-v2` cross-encoder reranker) using 3 indexed engineering docs (`data/knowledge/*.md`) and 8 production incidents (`data/incidents.json`: 4 cold incidents followed by 4 differently phrased warm variants across separate sessions). Full raw output is saved in [benchmarks/latest-benchmark.json](benchmarks/latest-benchmark.json).

| Incident | Phase | Service | Turns (Stateless -> Meko) | Prompt Tokens (Stateless -> Meko) | Token Savings | Retrieval Latency | Signature Match |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `INC-101` | cold | `checkout-api` | 5 -> 5 | 3,726 -> 727 | 80.5% | 165.28 ms | YES |
| `INC-102` | cold | `auth-edge` | 5 -> 5 | 3,882 -> 648 | 83.3% | 181.61 ms | YES |
| `INC-103` | cold | `catalog-search` | 5 -> 5 | 4,050 -> 664 | 83.6% | 218.82 ms | YES |
| `INC-104` | cold | `payments-worker` | 5 -> 5 | 4,229 -> 738 | 82.5% | 235.21 ms | YES |
| `INC-201` | warm | `checkout-api` | 5 -> 1 | 4,319 -> 355 | 91.8% | 222.73 ms | YES |
| `INC-202` | warm | `auth-edge` | 5 -> 1 | 4,446 -> 343 | 92.3% | 360.41 ms | YES |
| `INC-203` | warm | `catalog-search` | 5 -> 1 | 4,608 -> 276 | 94.0% | 228.63 ms | YES |
| `INC-204` | warm | `payments-worker` | 5 -> 1 | 4,766 -> 348 | 92.7% | 200.50 ms | YES |

Measured totals from that run:

- Warm variant recall accuracy: 100% (4 of 4 differently phrased repeat incidents matched the exact root-cause signature and promoted runbook).
- Warm agent turn reduction: 80.0% (5 turns down to 1 turn per repeat incident).
- Prompt token savings: 92.7% on warm incidents (18,139 down to 1,322 tokens) and 88.0% overall across all 8 incidents (34,026 down to 4,099 tokens).
- Meko server `datapack_metrics`: 12 searches, 145,000 tokens saved (82% context efficiency), 81% retrieval relevance.
- Retrieval latency: p50 218.82 ms, p95 360.41 ms on local Meko.

## Configuration and optional BYOK LLMs

IncidentMesh defaults to a deterministic local reasoning engine (`LLM_PROVIDER=deterministic`) so anyone can run tests, benchmarks, and the dashboard with zero paid API keys.

To run against Meko Cloud instead of a local Meko server, set `MEKO_MCP_URL` and `MEKO_TOKEN`:

```sh
export MEKO_MCP_URL="https://mcp.mekodata.ai/mcp"
export MEKO_TOKEN="<your-meko-api-key>"
export INCIDENTMESH_DATAPACK="incidentmesh-prod"
```

To pair Meko with an external LLM provider, set `LLM_PROVIDER`:

```sh
# OpenAI or any OpenAI-compatible endpoint (including Ollama)
export LLM_PROVIDER=openai
export OPENAI_API_KEY="<key>"
export OPENAI_MODEL="gpt-4o-mini"

# Anthropic
export LLM_PROVIDER=anthropic
export ANTHROPIC_API_KEY="<key>"
export ANTHROPIC_MODEL="claude-3-5-haiku-latest"
```

## Using IncidentMesh as an MCP server

IncidentMesh also exposes a stdio MCP server (`pnpm mcp-server`) with three tools for Claude Code, Cursor, or Codex:

- `triage_incident`: runs multi-agent triage against the shared Meko datapack.
- `audit_decision_trace`: pulls cross-agent reasoning, plans, cited memories, and runbook artifacts from Meko.
- `get_memory_metrics`: reads live `datapack_metrics` from Meko.

## Project structure

- `src/meko/client.ts`: zero-dependency Streamable HTTP MCP client for Meko local and Cloud.
- `src/agents/`: `triage-agent.ts`, `debugger-agent.ts`, `runbook-agent.ts`, and `orchestrator.ts`.
- `src/audit/trace-auditor.ts`: live Meko decision trace reconstructor.
- `src/benchmark/runner.ts`: stateless vs. Meko shared-memory benchmark harness.
- `src/mcp/server.ts`: stdio MCP server for external coding agents.
- `src/ui/`: local Trace Inspector HTTP server and frontend (`http://127.0.0.1:4173`).
- `data/`: engineering knowledge docs (`data/knowledge/`) and 8-incident evaluation set (`data/incidents.json`).
- `tests/`: live Meko integration, cross-process persistence, conflict resolution, and benchmark tests.

## License

MIT. See [LICENSE](LICENSE).
