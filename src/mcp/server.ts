import readline from "node:readline";
import { loadSampleIncidents, resolveIncident, seedKnowledgeBase } from "../agents/orchestrator.js";
import type { IncidentInput } from "../agents/types.js";
import { auditIncidentFromMeko } from "../audit/trace-auditor.js";
import { loadConfig } from "../config.js";
import { MekoMcpClient } from "../meko/client.js";

const TOOLS = [
  {
    name: "triage_incident",
    description:
      "Run IncidentMesh multi-agent triage (and debugger + runbook agents on cold misses) backed by YugabyteDB Meko shared memory.",
    inputSchema: {
      type: "object",
      required: ["id", "service", "title", "summary", "logs"],
      properties: {
        id: { type: "string", description: "Incident identifier, e.g. INC-301" },
        service: { type: "string", description: "Affected service name, e.g. checkout-api" },
        title: { type: "string" },
        summary: { type: "string" },
        logs: { type: "array", items: { type: "string" } },
        errorRatePct: { type: "number" },
        p99LatencyMs: { type: "number" },
        affectedTenants: { type: "number" },
      },
    },
  },
  {
    name: "audit_decision_trace",
    description:
      "Retrieve the full cross-agent decision trace, cited memories, and SHA-256 runbook artifacts from Meko for any incident.",
    inputSchema: {
      type: "object",
      properties: {
        incident_id: { type: "string", description: "Incident ID to audit, or omit for all incidents" },
      },
    },
  },
  {
    name: "get_memory_metrics",
    description: "Fetch live Meko datapack context size, token efficiency, and retrieval relevance metrics.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

async function handleRequest(msg: { id?: number | string; method: string; params?: Record<string, unknown> }) {
  if (msg.method === "initialize") {
    return {
      protocolVersion: "2025-03-26",
      serverInfo: { name: "incidentmesh-meko", version: "1.0.0" },
      capabilities: { tools: {} },
    };
  }

  if (msg.method === "tools/list") {
    return { tools: TOOLS };
  }

  if (msg.method === "tools/call") {
    const name = String(msg.params?.name ?? "");
    const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
    const config = loadConfig();
    const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
    const dp = await meko.getOrCreateDatapack(config.datapackName);

    if (name === "triage_incident") {
      await seedKnowledgeBase(meko, dp.datapack_id);
      const incident: IncidentInput = {
        id: String(args.id ?? `INC-${Date.now()}`),
        phase: "warm",
        service: String(args.service ?? "checkout-api"),
        title: String(args.title ?? "Service degradation"),
        summary: String(args.summary ?? ""),
        logs: Array.isArray(args.logs) ? args.logs.map(String) : [],
        metrics: {
          errorRatePct: Number(args.errorRatePct ?? 5),
          p99LatencyMs: Number(args.p99LatencyMs ?? 1500),
          affectedTenants: Number(args.affectedTenants ?? 100),
        },
        expectedSignature: "",
      };
      const result = await resolveIncident(meko, config, dp.datapack_id, incident, {
        sessionTag: "mcp-tool-call",
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    if (name === "audit_decision_trace") {
      const incidentId = typeof args.incident_id === "string" ? args.incident_id : undefined;
      const trace = await auditIncidentFromMeko(meko, dp.datapack_id, config.datapackName, incidentId);
      return { content: [{ type: "text", text: JSON.stringify(trace, null, 2) }] };
    }

    if (name === "get_memory_metrics") {
      const metrics = await meko.getDatapackMetrics(dp.datapack_id);
      return { content: [{ type: "text", text: JSON.stringify(metrics, null, 2) }] };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  if (msg.method === "ping") {
    return {};
  }

  return null;
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: { id?: number | string; method: string; params?: Record<string, unknown> };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (parsed.id === undefined) return;

  try {
    const result = await handleRequest(parsed);
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: result ?? {} })}\n`);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: parsed.id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      })}\n`,
    );
  }
});

// Keep loadSampleIncidents referenced so tree-shaking or lint never flags unused helpers if extended
void loadSampleIncidents;
