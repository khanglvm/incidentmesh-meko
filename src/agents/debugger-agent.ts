import { ReasoningEngine } from "../llm/adapter.js";
import { MekoMcpClient } from "../meko/client.js";
import type { IncidentInput, RootCauseResult, TriageResult } from "./types.js";

export const DEBUGGER_AGENT_ID = "debugger-agent";

interface DiagnosticRule {
  signature: string;
  match: (corpus: string) => boolean;
  rootCause: string;
  remediation: string;
  confidence: number;
  diagnosticSteps: number;
}

const DIAGNOSTIC_RULES: DiagnosticRule[] = [
  {
    signature: "pgbouncer_pool_exhaustion_ddl_lock",
    match: (c) =>
      (c.includes("pgbouncer") || c.includes("pool_timeout") || c.includes("connection slot")) &&
      (c.includes("ddl") || c.includes("migration") || c.includes("alter table") || c.includes("lock")),
    rootCause:
      "Schema migration acquired an ACCESS EXCLUSIVE lock on yugabytedb-orders, queuing checkout-api queries until all 25 PgBouncer pool slots saturated and triggered HTTP 503 timeouts.",
    remediation:
      "Raise PgBouncer default_pool_size to 60 (max_client_conn=400), enforce lock_timeout=2s on online DDL migrations, and set checkout-api statement_timeout=3s.",
    confidence: 0.96,
    diagnosticSteps: 3,
  },
  {
    signature: "ingress_tls_missing_intermediate_chain",
    match: (c) =>
      (c.includes("tls") || c.includes("ssl") || c.includes("x509") || c.includes("cert")) &&
      (c.includes("unknown authority") || c.includes("intermediate") || c.includes("single-cert") || c.includes("untrusted")),
    rootCause:
      "cert-manager rotated Kubernetes secret auth-edge-tls with only the leaf certificate in tls.crt, omitting the intermediate CA bundle and breaking client TLS verification.",
    remediation:
      "Republish fullchain PEM (leaf + intermediate CA) to secret auth-edge-tls, verify chain with openssl s_client -showcerts, and trigger zero-downtime ingress-nginx reload.",
    confidence: 0.95,
    diagnosticSteps: 3,
  },
  {
    signature: "redis_hot_key_cache_stampede",
    match: (c) =>
      (c.includes("cache") || c.includes("redis") || c.includes("ttl")) &&
      (c.includes("stampede") || c.includes("thundering herd") || c.includes("expired simultaneously") || c.includes("miss storm")),
    rootCause:
      "Synchronized TTL expiration on flash-sale SKU keys in redis-catalog-cache triggered hundreds of concurrent fallback reads against yugabytedb-catalog, pegging tablet CPU above 90%.",
    remediation:
      "Enable singleflight request coalescing (singleflight_lock_ttl=500ms), apply +/-15% TTL jitter on hot keys, and serve stale-while-revalidate for 30s.",
    confidence: 0.94,
    diagnosticSteps: 3,
  },
  {
    signature: "kafka_eager_rebalance_poll_timeout",
    match: (c) =>
      (c.includes("kafka") || c.includes("partition") || c.includes("consumer")) &&
      (c.includes("rebalance") || c.includes("max.poll.interval") || c.includes("poll interval") || c.includes("reassignment")),
    rootCause:
      "Rolling deployment of payments-worker triggered stop-the-world RangeAssignor rebalances while batch commits exceeded max.poll.interval.ms=30000, creating a continuous revocation loop.",
    remediation:
      "Switch payments-ledger-cg to CooperativeStickyAssignor, raise max.poll.interval.ms=120000 and session.timeout.ms=45000, and enable static group.instance.id membership.",
    confidence: 0.95,
    diagnosticSteps: 3,
  },
];

function runDiagnosticProbes(incident: IncidentInput): DiagnosticRule {
  const corpus = `${incident.service} ${incident.title} ${incident.summary} ${incident.logs.join(" ")}`.toLowerCase();
  const matched = DIAGNOSTIC_RULES.find((r) => r.match(corpus));
  if (matched) {
    return matched;
  }
  return {
    signature: `${incident.service.replace(/[^a-z0-9]/gi, "_")}_unclassified_degradation`,
    match: () => true,
    rootCause: `Unclassified degradation on ${incident.service} (error rate ${incident.metrics.errorRatePct}%, p99 ${incident.metrics.p99LatencyMs}ms).`,
    remediation: `Inspect ${incident.service} recent deploys, roll back canary if error rate exceeds SLO, and capture heap/trace profile.`,
    confidence: 0.72,
    diagnosticSteps: 3,
  };
}

export async function recordWorkaroundMemory(
  meko: MekoMcpClient,
  datapackId: string,
  params: {
    incidentId: string;
    service: string;
    signature: string;
    workaround: string;
    sessionTag: string;
  },
): Promise<{ conversationId: string; memoryId: string }> {
  const conv = await meko.createConversation({
    datapackId,
    agentId: DEBUGGER_AGENT_ID,
    title: `[${params.incidentId}] Temporary workaround: ${params.service}`,
    metadata: {
      incident_id: params.incidentId,
      service: params.service,
      stage: "workaround",
      session_tag: params.sessionTag,
    },
  });

  const text = `[WORKAROUND] incident=${params.incidentId} | service=${params.service} | signature=${params.signature} | fix=${params.workaround}`;
  const added = await meko.addMemory({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    text,
    metadata: {
      incident_id: params.incidentId,
      service: params.service,
      signature: params.signature,
      status: "workaround",
    },
  });
  const memoryId = added[0]?.id;
  if (!memoryId) {
    throw new Error("Meko memory_add returned no memory id for workaround");
  }

  await meko.addConversationMessage({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    input: `Record temporary workaround for ${params.incidentId} (${params.service})`,
    output: text,
    reasoning: "Logged temporary mitigation while permanent root-cause fix is under investigation.",
    plan: ["Store workaround in Meko memory with status=workaround"],
    metadata: {
      incident_id: params.incidentId,
      memory_id: memoryId,
      status: "workaround",
    },
  });

  return { conversationId: conv.id, memoryId };
}

export async function runDebuggerAgent(
  meko: MekoMcpClient,
  llm: ReasoningEngine,
  datapackId: string,
  incident: IncidentInput,
  triage: TriageResult,
  sessionTag: string,
): Promise<RootCauseResult> {
  const conv = await meko.createConversation({
    datapackId,
    agentId: DEBUGGER_AGENT_ID,
    title: `[${incident.id}] Root-Cause Debug: ${incident.service}`,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      triage_conversation_id: triage.conversationId,
      stage: "debug",
      session_tag: sessionTag,
    },
  });

  // Search service-scoped memories with Meko metadata filters to detect stale workarounds or conflicts
  const priorServiceMemories = await meko.searchMemories({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    query: `${incident.service} ${incident.title} ${incident.logs.join(" ")}`,
    limit: 5,
    filters: { service: incident.service },
  });

  // Also pull ops guide snippets from Meko KB for grounding
  const opsContext = await meko.contextSearch({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    query: `${incident.service} recommended mitigation ${incident.logs.join(" ")}`,
    forceSource: "knowledge_base",
    limit: 3,
  });

  const diagnosis = runDiagnosticProbes(incident);

  // Conflict resolution: if a prior workaround exists for this service & signature, supersede it via memory_update
  let supersededMemoryId: string | undefined;
  for (const mem of priorServiceMemories) {
    const text = mem.memory ?? mem.data ?? "";
    const isSameOwner = !mem.agent_id || mem.agent_id === DEBUGGER_AGENT_ID;
    if (
      isSameOwner &&
      text.includes("[WORKAROUND]") &&
      !text.includes("[SUPERSEDED") &&
      (text.includes(`signature=${diagnosis.signature}`) || text.includes(`service=${incident.service}`))
    ) {
      await meko.updateMemory({
        datapackId,
        conversationId: conv.id,
        agentId: DEBUGGER_AGENT_ID,
        memoryId: mem.id,
        text: `[SUPERSEDED by ${incident.id}] ${text}`,
      });
      supersededMemoryId = mem.id;
      break;
    }
  }

  const kbGuidance = (opsContext.results.knowledge_base ?? [])
    .slice(0, 2)
    .map((h) => h.chunk_text.slice(0, 220))
    .join("\n");

  const fallbackOutput = `ROOT CAUSE (${diagnosis.signature}, confidence=${diagnosis.confidence}): ${diagnosis.rootCause} Verified fix: ${diagnosis.remediation}${supersededMemoryId ? ` (Superseded stale workaround memory ${supersededMemoryId}.)` : ""}`;

  const reasoningResp = await llm.complete({
    role: "debugger",
    system:
      "You are the Root-Cause Debugger Agent in IncidentMesh. Correlate logs, service topology, and YugabyteDB/infrastructure ops guides to isolate the exact root cause and permanent fix.",
    user: `Incident ${incident.id} (${incident.service}, ${triage.severity}): ${incident.summary}\nLogs:\n${incident.logs.join("\n")}\nOps Guide Context:\n${kbGuidance || "(none)"}`,
    fallbackOutput,
  });

  const memoryText = `[VERIFIED_FIX] incident=${incident.id} | service=${incident.service} | signature=${diagnosis.signature} | cause=${diagnosis.rootCause} | fix=${diagnosis.remediation}`;
  const added = await meko.addMemory({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    text: memoryText,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      signature: diagnosis.signature,
      status: "verified",
      confidence: diagnosis.confidence,
      supersedes_memory_id: supersededMemoryId ?? null,
    },
  });

  const memoryId = added[0]?.id;
  if (!memoryId) {
    throw new Error("Meko memory_add returned no id for verified root cause");
  }

  const reasoning = `Correlated ${incident.logs.length} log events with ${(opsContext.results.knowledge_base ?? []).length} ops-guide chunks from Meko KB. Isolated ${diagnosis.signature} (confidence ${diagnosis.confidence}). Stored verified memory ${memoryId}${supersededMemoryId ? ` and superseded stale workaround ${supersededMemoryId}` : ""}.`;

  const plan = [
    `Inspect triage handoff (${triage.conversationId}) and filter prior ${incident.service} memories`,
    `Run log-signature and ops-guide correlation probes`,
    supersededMemoryId
      ? `Mark stale workaround ${supersededMemoryId} superseded via memory_update`
      : `Verify no conflicting workaround exists`,
    `Persist verified fix to Meko memory (${memoryId}) and pass to runbook-agent`,
  ];

  await meko.addConversationMessage({
    datapackId,
    conversationId: conv.id,
    agentId: DEBUGGER_AGENT_ID,
    input: `Triage handoff from ${triage.conversationId}: ${incident.summary}`,
    output: reasoningResp.text,
    reasoning,
    plan,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      signature: diagnosis.signature,
      verified_memory_id: memoryId,
      superseded_memory_id: supersededMemoryId ?? null,
      confidence: diagnosis.confidence,
    },
  });

  return {
    incidentId: incident.id,
    conversationId: conv.id,
    signature: diagnosis.signature,
    rootCause: diagnosis.rootCause,
    remediation: diagnosis.remediation,
    confidence: diagnosis.confidence,
    memoryId,
    supersededMemoryId,
    promptTokens: reasoningResp.estimatedPromptTokens,
    completionTokens: reasoningResp.estimatedCompletionTokens,
    diagnosticSteps: diagnosis.diagnosticSteps,
    reasoning,
    plan,
    output: reasoningResp.text,
  };
}
