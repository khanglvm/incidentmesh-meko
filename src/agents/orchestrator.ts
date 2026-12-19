import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../config.js";
import { ReasoningEngine } from "../llm/adapter.js";
import { MekoMcpClient } from "../meko/client.js";
import { runDebuggerAgent } from "./debugger-agent.js";
import { runRunbookAgent } from "./runbook-agent.js";
import { runTriageAgent } from "./triage-agent.js";
import type { IncidentInput, IncidentResolution } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../..");

export function loadSampleIncidents(): IncidentInput[] {
  const raw = fs.readFileSync(path.join(REPO_ROOT, "data/incidents.json"), "utf8");
  return JSON.parse(raw) as IncidentInput[];
}

export function getKnowledgeFiles(): string[] {
  const dir = path.join(REPO_ROOT, "data/knowledge");
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => path.join(dir, f));
}

export async function seedKnowledgeBase(
  meko: MekoMcpClient,
  datapackId: string,
): Promise<Array<{ file: string; status: string }>> {
  const files = getKnowledgeFiles();
  const results: Array<{ file: string; status: string }> = [];
  for (const file of files) {
    const res = await meko.uploadKnowledgeFile(datapackId, file, "knowledge-seeder", true);
    results.push({
      file: path.basename(file),
      status: res.status ?? (res.already_uploaded ? "already_uploaded" : "indexed"),
    });
  }
  return results;
}

export async function resolveIncident(
  meko: MekoMcpClient,
  config: AppConfig,
  datapackId: string,
  incident: IncidentInput,
  options: { sessionTag?: string; forceCold?: boolean } = {},
): Promise<IncidentResolution> {
  const llm = new ReasoningEngine(config);
  const sessionTag = options.sessionTag ?? `session-${Date.now()}`;
  const start = performance.now();

  const triage = await runTriageAgent(meko, llm, datapackId, incident, sessionTag);

  if (triage.recalledFix && !options.forceCold) {
    const totalLatencyMs = Number((performance.now() - start).toFixed(2));
    return {
      incidentId: incident.id,
      service: incident.service,
      phase: incident.phase,
      mode: "warm_memory_recall",
      severity: triage.severity,
      resolvedSignature: triage.recalledFix.signature,
      matchedExpectedSignature: triage.recalledFix.signature === incident.expectedSignature,
      remediation: triage.recalledFix.remediation,
      agentTurns: 1,
      totalPromptTokens: triage.promptTokens,
      totalCompletionTokens: triage.completionTokens,
      totalLatencyMs,
      retrievalLatencyMs: triage.searchLatencyMs,
      triage,
      citedMemoryId: triage.recalledFix.memoryId,
      citedArtifactHash: triage.recalledFix.artifactHash,
    };
  }

  const debugResult = await runDebuggerAgent(meko, llm, datapackId, incident, triage, sessionTag);
  const runbookResult = await runRunbookAgent(meko, llm, datapackId, incident, triage, debugResult, sessionTag);
  const totalLatencyMs = Number((performance.now() - start).toFixed(2));

  return {
    incidentId: incident.id,
    service: incident.service,
    phase: incident.phase,
    mode: "cold_full_pipeline",
    severity: triage.severity,
    resolvedSignature: debugResult.signature,
    matchedExpectedSignature: debugResult.signature === incident.expectedSignature,
    remediation: debugResult.remediation,
    agentTurns: 1 + debugResult.diagnosticSteps + 1,
    totalPromptTokens: triage.promptTokens + debugResult.promptTokens + runbookResult.promptTokens,
    totalCompletionTokens: triage.completionTokens + debugResult.completionTokens + runbookResult.completionTokens,
    totalLatencyMs,
    retrievalLatencyMs: triage.searchLatencyMs,
    triage,
    debugger: debugResult,
    runbook: runbookResult,
    citedMemoryId: debugResult.memoryId,
    citedArtifactHash: runbookResult.artifactHash,
  };
}
