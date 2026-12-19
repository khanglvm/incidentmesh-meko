import { ReasoningEngine } from "../llm/adapter.js";
import { MekoMcpClient } from "../meko/client.js";
import type { IncidentInput, RecalledFix, Severity, TriageResult } from "./types.js";

export const TRIAGE_AGENT_ID = "triage-agent";

function classifySeverity(incident: IncidentInput): Severity {
  if (incident.metrics.errorRatePct >= 5 || incident.metrics.affectedTenants >= 500) {
    return "SEV-1";
  }
  if (incident.metrics.errorRatePct >= 1 || incident.metrics.p99LatencyMs >= 1200) {
    return "SEV-2";
  }
  return "SEV-3";
}

function parseStructuredMemory(text: string): {
  status: "verified" | "workaround" | "superseded" | "unknown";
  signature?: string;
  service?: string;
  sourceIncidentId?: string;
  remediation?: string;
  artifactHash?: string;
} {
  const status = text.includes("[SUPERSEDED")
    ? "superseded"
    : text.includes("[VERIFIED_FIX]")
      ? "verified"
      : text.includes("[WORKAROUND]")
        ? "workaround"
        : "unknown";

  const sigMatch = text.match(/signature=([a-z0-9_]+)/i);
  const svcMatch = text.match(/service=([a-z0-9_-]+)/i);
  const incMatch = text.match(/incident=([A-Z0-9_-]+)/);
  const artMatch = text.match(/artifact_sha256=([a-f0-9]{16,64})/i);
  const fixMatch = text.match(/fix=([^|]+)/i);

  return {
    status,
    signature: sigMatch?.[1],
    service: svcMatch?.[1],
    sourceIncidentId: incMatch?.[1],
    remediation: fixMatch?.[1]?.trim(),
    artifactHash: artMatch?.[1],
  };
}

export async function runTriageAgent(
  meko: MekoMcpClient,
  llm: ReasoningEngine,
  datapackId: string,
  incident: IncidentInput,
  sessionTag: string,
): Promise<TriageResult> {
  const severity = classifySeverity(incident);
  const conv = await meko.createConversation({
    datapackId,
    agentId: TRIAGE_AGENT_ID,
    title: `[${incident.id}] Triage: ${incident.service} (${severity})`,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      stage: "triage",
      session_tag: sessionTag,
    },
  });

  const searchQuery = `${incident.service} ${incident.title} ${incident.summary} ${incident.logs.join(" ")}`;
  const searchStart = performance.now();
  const searchRes = await meko.contextSearch({
    datapackId,
    conversationId: conv.id,
    agentId: TRIAGE_AGENT_ID,
    query: searchQuery,
    limit: 6,
  });
  const searchLatencyMs = Number((performance.now() - searchStart).toFixed(2));

  const kbHits = searchRes.results.knowledge_base ?? [];
  const memHits = searchRes.results.memory ?? [];

  let supersededMatchesSkipped = 0;
  const candidates: RecalledFix[] = [];

  for (const hit of kbHits) {
    const parsed = parseStructuredMemory(hit.chunk_text);
    if (parsed.status === "superseded") {
      supersededMatchesSkipped++;
      continue;
    }
    const isPromotedMemory = hit.metadata_filters?.source === "memory";
    if (!isPromotedMemory || parsed.status !== "verified" || !parsed.signature || !parsed.remediation) {
      continue;
    }
    const score = hit.rerank_score ?? (hit.distance !== undefined ? Math.max(0, 1 - hit.distance) : 0.5);
    const serviceMatches = !parsed.service || parsed.service === incident.service;
    if (serviceMatches && score >= 0.4) {
      candidates.push({
        memoryId: String(hit.metadata_filters?.memory_id ?? hit.id),
        source: "promoted_kb",
        score: Number(score.toFixed(4)),
        signature: parsed.signature,
        sourceIncidentId: parsed.sourceIncidentId ?? "prior-incident",
        remediation: parsed.remediation,
        artifactHash: parsed.artifactHash,
        rawText: hit.chunk_text,
      });
    }
  }

  for (const mem of memHits) {
    const text = mem.memory ?? mem.data ?? "";
    const parsed = parseStructuredMemory(text);
    if (parsed.status === "superseded") {
      supersededMatchesSkipped++;
      continue;
    }
    if (parsed.status !== "verified" || !parsed.signature || !parsed.remediation) {
      continue;
    }
    const score = mem.score ?? mem.raw_similarity_score ?? 0;
    const serviceMatches = !parsed.service || parsed.service === incident.service;
    if (serviceMatches && score >= 0.55) {
      candidates.push({
        memoryId: mem.id,
        source: "collective_memory",
        score: Number(score.toFixed(4)),
        signature: parsed.signature,
        sourceIncidentId: parsed.sourceIncidentId ?? "prior-incident",
        remediation: parsed.remediation,
        artifactHash: parsed.artifactHash,
        rawText: text,
      });
    }
  }

  // Prefer promoted KB verified fixes with highest score
  candidates.sort((a, b) => {
    const sourceWeightA = a.source === "promoted_kb" ? 0.15 : 0;
    const sourceWeightB = b.source === "promoted_kb" ? 0.15 : 0;
    return b.score + sourceWeightB - (a.score + sourceWeightA);
  });

  const recalledFix = candidates[0] ?? null;

  const retrievedSnippets = [
    ...kbHits.slice(0, 3).map((h) => `[KB score=${(h.rerank_score ?? 0).toFixed(2)}] ${h.chunk_text.slice(0, 260)}`),
    ...memHits.slice(0, 3).map((m) => `[MEM score=${(m.score ?? 0).toFixed(2)}] ${(m.memory ?? "").slice(0, 260)}`),
  ].join("\n");

  const fallbackOutput = recalledFix
    ? `WARM RECALL (${severity}): Matched verified fix from ${recalledFix.sourceIncidentId} (signature=${recalledFix.signature}, memory_id=${recalledFix.memoryId}, score=${recalledFix.score}). Immediate remediation: ${recalledFix.remediation}${recalledFix.artifactHash ? ` (runbook artifact sha256=${recalledFix.artifactHash})` : ""}. Skipped cold debugging loop.`
    : `COLD TRIAGE (${severity}): No verified fix recalled for ${incident.service} (${kbHits.length} KB chunks, ${memHits.length} memory hits). Escalating to debugger-agent for root-cause isolation.`;

  const reasoningResp = await llm.complete({
    role: "triage",
    system:
      "You are the Triage Agent in IncidentMesh. Classify severity, inspect retrieved Meko context, and decide whether a verified fix can be applied immediately or if root-cause debugging is required.",
    user: `Incident ${incident.id} (${incident.service}, ${severity}): ${incident.summary}\nLogs:\n${incident.logs.join("\n")}\nRetrieved Meko Context:\n${retrievedSnippets || "(none)"}`,
    fallbackOutput,
  });

  const reasoning = recalledFix
    ? `Queried Meko context_search (${searchLatencyMs}ms); retrieved ${kbHits.length} KB chunks and ${memHits.length} memories (skipped ${supersededMatchesSkipped} superseded entries). Top verified fix ${recalledFix.memoryId} from ${recalledFix.sourceIncidentId} scored ${recalledFix.score} via ${recalledFix.source}.`
    : `Queried Meko context_search (${searchLatencyMs}ms); found ${kbHits.length} KB docs and ${memHits.length} memories but zero verified prior fixes matching ${incident.service} (skipped ${supersededMatchesSkipped} superseded entries). Handing off to debugger-agent.`;

  const plan = recalledFix
    ? [
        `Search Meko datapack for ${incident.service} failure signatures`,
        `Verify recalled fix ${recalledFix.memoryId} is active (not superseded)`,
        `Apply verified remediation directly and record decision trace`,
      ]
    : [
        `Search Meko datapack for ${incident.service} failure signatures`,
        `Classify incident as ${severity} per SLO policy`,
        `Hand off log evidence and topology context to debugger-agent`,
      ];

  await meko.addConversationMessage({
    datapackId,
    conversationId: conv.id,
    agentId: TRIAGE_AGENT_ID,
    input: `${incident.title}\n${incident.summary}\nLogs: ${incident.logs.join(" | ")}`,
    output: reasoningResp.text,
    reasoning,
    plan,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      severity,
      recalled_from_memory: Boolean(recalledFix),
      recalled_memory_id: recalledFix?.memoryId ?? null,
      recalled_source_incident: recalledFix?.sourceIncidentId ?? null,
      recalled_artifact_hash: recalledFix?.artifactHash ?? null,
      superseded_skipped: supersededMatchesSkipped,
      search_latency_ms: searchLatencyMs,
    },
  });

  return {
    incidentId: incident.id,
    severity,
    conversationId: conv.id,
    searchLatencyMs,
    promptTokens: reasoningResp.estimatedPromptTokens,
    completionTokens: reasoningResp.estimatedCompletionTokens,
    mekoTokensSent: searchRes.token_savings?.total_tokens ?? 0,
    mekoTokensSaved: searchRes.token_savings?.tokens_saved ?? 0,
    kbHits: kbHits.length,
    memoryHits: memHits.length,
    recalledFix,
    supersededMatchesSkipped,
    reasoning,
    plan,
    output: reasoningResp.text,
  };
}
