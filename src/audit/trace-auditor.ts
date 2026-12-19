import type { AuditRecord } from "../agents/types.js";
import { MekoMcpClient, newConversationId } from "../meko/client.js";

export async function auditIncidentFromMeko(
  meko: MekoMcpClient,
  datapackId: string,
  datapackName: string,
  incidentId?: string,
): Promise<AuditRecord> {
  const allConvs = await meko.listConversations(datapackId, 100);
  const matchingConvs = incidentId
    ? allConvs.filter(
        (c) =>
          c.title.includes(incidentId) ||
          (typeof c.metadata?.incident_id === "string" && c.metadata.incident_id === incidentId),
      )
    : allConvs;

  const conversations: AuditRecord["conversations"] = [];
  const artifactHashes = new Set<string>();

  for (const conv of matchingConvs) {
    const detailed = await meko.getConversation(datapackId, conv.id, conv.agent_id);
    const messages = (detailed.messages ?? []).map((m) => {
      const meta = (m.metadata ?? {}) as Record<string, unknown>;
      for (const hashKey of ["artifact_hash", "recalled_artifact_hash"]) {
        const val = meta[hashKey];
        if (typeof val === "string" && val.length >= 16) {
          artifactHashes.add(val);
        }
      }
      const rawPlan = m.plan;
      const plan = Array.isArray(rawPlan)
        ? rawPlan.map(String)
        : typeof rawPlan === "string" && rawPlan.trim()
          ? [rawPlan]
          : [];
      return {
        messageId: String(m.message_id ?? m.id ?? ""),
        input: m.input ?? "",
        output: m.output ?? "",
        reasoning: m.reasoning ?? "",
        plan,
        metadata: meta,
        createdAt: m.created_at,
      };
    });

    conversations.push({
      conversationId: conv.id,
      agentId: conv.agent_id,
      title: conv.title,
      createdAt: conv.created_at,
      messages,
    });
  }

  conversations.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const [allMems, promotedMems, metrics] = await Promise.all([
    meko.getAllMemories(datapackId, false),
    meko.getAllMemories(datapackId, true),
    meko.getDatapackMetrics(datapackId),
  ]);

  const promotedSet = new Set(promotedMems.promotedMemories.map((p) => String(p.id ?? "")));
  const memories = allMems.memories
    .filter((m) => {
      if (!incidentId) return true;
      const text = m.memory ?? m.data ?? "";
      return text.includes(incidentId);
    })
    .map((m) => ({
      id: m.id,
      agentId: m.agent_id ?? "unknown",
      text: m.memory ?? m.data ?? "",
      promoted: promotedSet.has(m.id),
      createdAt: m.created_at,
    }));

  const artifacts: AuditRecord["artifacts"] = [];
  const auditConvId = newConversationId();
  for (const hash of artifactHashes) {
    try {
      const { artifact, text } = await meko.getArtifact({
        datapackId,
        conversationId: auditConvId,
        agentId: "trace-auditor",
        contentHash: hash,
      });
      artifacts.push({
        contentHash: artifact.content_hash,
        filename: artifact.filename,
        preview: text.slice(0, 600),
      });
    } catch {
      // Artifact may belong to another datapack or be unavailable
    }
  }

  return {
    datapackId,
    datapackName,
    incidentId: incidentId ?? "ALL",
    conversations,
    memories,
    artifacts,
    metrics: {
      searches: metrics.searches,
      tokensSent: metrics.context_efficiency.tokens_sent,
      tokensSaved: metrics.context_efficiency.tokens_saved,
      savedPct: metrics.context_efficiency.saved_pct,
      relevantPct: metrics.context_relevance.relevant_pct,
    },
  };
}
