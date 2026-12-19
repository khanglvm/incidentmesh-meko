import { ReasoningEngine } from "../llm/adapter.js";
import { MekoMcpClient } from "../meko/client.js";
import type { IncidentInput, RootCauseResult, RunbookResult, TriageResult } from "./types.js";

export const RUNBOOK_AGENT_ID = "runbook-agent";

export async function runRunbookAgent(
  meko: MekoMcpClient,
  llm: ReasoningEngine,
  datapackId: string,
  incident: IncidentInput,
  triage: TriageResult,
  debugResult: RootCauseResult,
  sessionTag: string,
): Promise<RunbookResult> {
  const conv = await meko.createConversation({
    datapackId,
    agentId: RUNBOOK_AGENT_ID,
    title: `[${incident.id}] Postmortem & Runbook: ${incident.service}`,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      triage_conversation_id: triage.conversationId,
      debugger_conversation_id: debugResult.conversationId,
      stage: "runbook",
      session_tag: sessionTag,
    },
  });

  const fallbackMarkdown = [
    `# Runbook: ${incident.service} — ${debugResult.signature}`,
    "",
    `- Source Incident: ${incident.id} (${triage.severity})`,
    `- Service: ${incident.service}`,
    `- Root Cause Memory ID: ${debugResult.memoryId}`,
    debugResult.supersededMemoryId ? `- Superseded Workaround Memory ID: ${debugResult.supersededMemoryId}` : null,
    "",
    "## Symptoms",
    `- ${incident.title}`,
    `- ${incident.summary}`,
    `- Error rate: ${incident.metrics.errorRatePct}% | p99 latency: ${incident.metrics.p99LatencyMs} ms`,
    "",
    "## Root Cause",
    debugResult.rootCause,
    "",
    "## Verified Remediation",
    debugResult.remediation,
    "",
    "## Provenance Trail",
    `- Triage Conversation: ${triage.conversationId}`,
    `- Debugger Conversation: ${debugResult.conversationId}`,
    `- Runbook Conversation: ${conv.id}`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const reasoningResp = await llm.complete({
    role: "runbook",
    system:
      "You are the Postmortem & Runbook Agent in IncidentMesh. Produce a concise, reusable Markdown runbook with exact symptoms, root cause, and remediation steps.",
    user: `Generate runbook for ${incident.id} (${incident.service}):\nRoot cause: ${debugResult.rootCause}\nRemediation: ${debugResult.remediation}`,
    fallbackOutput: fallbackMarkdown,
  });

  const artifactFilename = `${incident.id}-${incident.service}-runbook.md`;
  const artifact = await meko.putArtifact({
    datapackId,
    conversationId: conv.id,
    agentId: RUNBOOK_AGENT_ID,
    filename: artifactFilename,
    contentType: "text/markdown",
    content: reasoningResp.text,
  });

  // Add a compact recall memory that includes the immutable artifact SHA-256 hash, then promote BOTH to KB
  const recallMemoryText = `[VERIFIED_FIX] incident=${incident.id} | service=${incident.service} | signature=${debugResult.signature} | symptoms=${incident.title}; ${incident.summary} | fix=${debugResult.remediation} | artifact_sha256=${artifact.content_hash}`;
  const addedRecall = await meko.addMemory({
    datapackId,
    conversationId: conv.id,
    agentId: RUNBOOK_AGENT_ID,
    text: recallMemoryText,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      signature: debugResult.signature,
      status: "verified",
      artifact_hash: artifact.content_hash,
      source_debugger_memory_id: debugResult.memoryId,
    },
  });

  const recallMemId = addedRecall[0]?.id;
  const idsToPromote = [recallMemId, debugResult.memoryId].filter((id): id is string => Boolean(id));
  const promoted = await meko.promoteMemories({
    datapackId,
    conversationId: conv.id,
    agentId: RUNBOOK_AGENT_ID,
    memoryIds: idsToPromote,
  });

  const promotedMemoryIds = [...promoted.inserted_ids, ...promoted.updated_ids];

  const reasoning = `Stored immutable runbook artifact ${artifactFilename} (sha256=${artifact.content_hash}, ${artifact.size_bytes} bytes) and promoted ${promotedMemoryIds.length} verified memory record(s) to Meko shared Knowledge Base for cross-session hybrid recall.`;

  const plan = [
    `Synthesize verified postmortem runbook from debugger-agent findings (${debugResult.memoryId})`,
    `Store immutable Markdown artifact via Meko artifact_put (${artifact.content_hash})`,
    `Promote verified fix + artifact reference to shared KB via memory_promote`,
  ];

  await meko.addConversationMessage({
    datapackId,
    conversationId: conv.id,
    agentId: RUNBOOK_AGENT_ID,
    input: `Create runbook and promote verified memory ${debugResult.memoryId} for ${incident.id}`,
    output: `Published artifact ${artifactFilename} (sha256=${artifact.content_hash}) and promoted memory IDs: ${promotedMemoryIds.join(", ")}.`,
    reasoning,
    plan,
    metadata: {
      incident_id: incident.id,
      service: incident.service,
      signature: debugResult.signature,
      artifact_id: artifact.artifact_id,
      artifact_hash: artifact.content_hash,
      promoted_memory_ids: promotedMemoryIds,
    },
  });

  return {
    incidentId: incident.id,
    conversationId: conv.id,
    artifactId: artifact.artifact_id,
    artifactHash: artifact.content_hash,
    artifactFilename,
    promotedMemoryIds,
    promptTokens: reasoningResp.estimatedPromptTokens,
    completionTokens: reasoningResp.estimatedCompletionTokens,
    markdown: reasoningResp.text,
  };
}
