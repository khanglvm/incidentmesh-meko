# ContextCon: Remember Everything Submission Pack

## Official competition links

- HackerEarth Landing Page: https://www.hackerearth.com/lp/challenges/contextcon
- HackerEarth Registration & Submission Portal: https://www.hackerearth.com/community/challenges/hackathon/contextcon-remember-everything
- Luma Event Page (RSVP only; registration must be completed on HackerEarth): https://luma.com/zsgdp62g
- Meko Open-Source Repository: https://github.com/yugabyte/meko
- Meko Cloud Signup (optional for local runs, available for hosted datapacks): https://cloud.mekodata.ai/signup
- ContextCon Discord: https://mekodata.ai/discord/

## Verified event details

- Host: YugabyteDB on HackerEarth
- Format: 100% online, global, free entry ($0), 18+, solo or teams of 1 to 4 (Vietnam UTC+7 eligible)
- Submission deadline: January 17, 2027, 11:59 PM PT (January 18, 2027, 14:59 UTC+7)
- Judging window: January 18 to January 24, 2027; online finalist Demo Day; winners announced February 2027
- Cash prize pool ($10,000 USD total, 5 winners):
  - Grand Prize: $4,000
  - Runner-up: $2,500
  - Second Runner-up: $1,500
  - Best Use of Shared Memory: $1,000
  - People's Choice: $1,000

## HackerEarth submission form fields

### Project title

IncidentMesh: Multi-Agent Incident Triage, Conflict-Aware Shared Memory, and 2-Minute Decision Trace Auditing on Meko

### Primary and supporting themes

- Primary theme: **Never Solve It Twice** ("If one agent fixed it yesterday, every agent knows it today")
- Secondary open themes covered: **Show Your Work** (explain any multi-agent decision from its Meko trace in under 2 minutes) and **Do More with Fewer Tokens** (reproducible before-and-after token and turn benchmark)

### Public GitHub repository

https://github.com/khanglvm/incidentmesh-meko

### Short summary

IncidentMesh coordinates three independent engineering agents (`triage-agent`, `debugger-agent`, and `runbook-agent`) over a single Meko datapack via Streamable HTTP MCP. When an incident is resolved once, IncidentMesh supersedes conflicting temporary workarounds, saves a SHA-256 runbook artifact, and promotes the verified fix into Meko's shared Knowledge Base so future sessions in separate processes resolve differently phrased repeat incidents in 1 turn with 92.7% fewer prompt tokens and a complete decision trace.

### Problem statement

On-call engineering teams and automated triage agents solve the same production failures repeatedly across sessions and services. A root cause isolated during one incident stays buried in that session's chat history, stale workarounds linger after permanent fixes land, and incident reviewers struggle to reconstruct why an automated agent recommended a given remediation. Passing full operations manuals and prior incident transcripts to every agent on every turn inflates token costs and latency.

### Solution and Meko architecture

IncidentMesh uses Meko as its universal context layer over `/mcp`:

1. Knowledge Base (`knowledgebase_upload_file`): service topology, SLO policies, and YugabyteDB/infrastructure ops guides are indexed once in the datapack.
2. Unified hybrid search (`context_search`): `triage-agent` queries Knowledge Base chunks, collective memories, and prior conversations in one MCP call, using Meko's local embeddings and cross-encoder reranker.
3. Metadata-filtered conflict resolution (`memory_search`, `memory_update`, `memory_add`): before saving a permanent fix, `debugger-agent` filters memories by `{ service }` and marks superseded temporary workarounds (`[SUPERSEDED]`) so future agents skip stale mitigations.
4. Collective promotion and immutable artifacts (`memory_promote`, `artifact_put`, `artifact_get`): `runbook-agent` stores Markdown runbooks content-addressed by SHA-256 and promotes verified fixes into the shared Knowledge Base.
5. Cross-agent decision traces (`conversation_create`, `conversation_add_message`, `datapack_metrics`): every agent turn records `input`, `output`, `reasoning`, `plan`, and provenance metadata in Meko. Both the CLI (`pnpm audit INC-201`) and the local Trace Inspector dashboard (`http://127.0.0.1:4173`) pull this trail directly from Meko.

### Measured results (empirical evidence)

Measured on live Meko `1.20261215.0` across 8 production incidents (4 cold incidents + 4 differently phrased warm variants across `checkout-api`, `auth-edge`, `catalog-search`, and `payments-worker`):

- 100% warm recall accuracy: 4 of 4 variant incidents matched the exact root-cause signature and promoted runbook across separate sessions and OS processes.
- 80.0% warm turn reduction: 5 turns down to 1 turn per repeat incident.
- 92.7% prompt token savings on warm incidents (18,139 down to 1,322 tokens) and 88.0% overall (34,026 down to 4,099 tokens).
- 82% Meko server context efficiency (`datapack_metrics`: 145,000 tokens saved across 12 searches, 81% retrieval relevance).
- 218.82 ms p50 and 360.41 ms p95 hybrid + reranked retrieval latency on local Meko.

### Tech stack

TypeScript, Node.js 24, YugabyteDB Meko Context Engine (Streamable HTTP MCP `/mcp`), Vitest, Oxlint, optional BYOK OpenAI/Anthropic adapter, stdio MCP server for Claude Code / Cursor / Codex.

## 2-minute demo video script

Record your terminal + browser at 1080p (under 2 minutes total):

1. **0:00 to 0:20 (Problem + Meko status)**
   - Run `meko status` to show the live Meko MCP server (`http://127.0.0.1:7777/mcp`) with local embeddings and reranker ready.
   - Explain: "Three independent incident agents share one Meko datapack with zero shared in-process state."
2. **0:20 to 0:55 (Cold resolution, workaround superseding, and warm recall)**
   - Run `pnpm demo`.
   - Point out the three lines printed:
     - Temporary workaround `INC-099` ("restart pods every 15 minutes") stored in Meko memory.
     - Cold `INC-101` runs all 3 agents (5 turns), supersedes `INC-099`, stores SHA-256 runbook artifact, and calls `memory_promote`.
     - Warm `INC-201` (different phrasing: "DDL deploy v44") resolves in 1 turn, skips the superseded workaround, and cites the promoted fix (`rerank_score=0.9767`) and SHA-256 artifact.
3. **0:55 to 1:25 (Explain any decision in under 2 minutes)**
   - Run `pnpm audit INC-201` in terminal, then switch to `http://127.0.0.1:4173` (`pnpm dashboard`).
   - Show the Cross-Agent Decision Traces card: exact `conversation_id`, `reasoning`, `plan`, promoted memory ID, and runbook artifact preview pulled live from Meko.
4. **1:25 to 1:55 (Empirical benchmark + passing E2E tests)**
   - Run `pnpm benchmark` (or show the benchmark table in the dashboard): 100% warm recall, 80% turn reduction, 92.7% warm token savings, 82% Meko context efficiency, 218.8 ms p50 retrieval.
   - Run `pnpm test` showing all 5 live Meko integration and cross-process tests passing in ~4 seconds.

## Minimal checklist for Khang to submit

1. Register on HackerEarth (required; Luma RSVP does not register you): https://www.hackerearth.com/community/challenges/hackathon/contextcon-remember-everything (form asks for Name, Email, Company, LinkedIn, GitHub).
2. Record the 90-to-120-second demo video following the script above and upload as an unlisted YouTube or Loom link.
3. Paste the submission fields from this file, the repo link (`https://github.com/khanglvm/incidentmesh-meko`), and the demo video URL into the HackerEarth submission form before **Jan 17, 2027, 11:59 PM PT** (Jan 18, 2027, 14:59 UTC+7).
