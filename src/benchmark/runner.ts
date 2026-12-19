import fs from "node:fs";
import path from "node:path";
import {
  REPO_ROOT,
  getKnowledgeFiles,
  loadSampleIncidents,
  resolveIncident,
  seedKnowledgeBase,
} from "../agents/orchestrator.js";
import type { IncidentInput, IncidentResolution } from "../agents/types.js";
import type { AppConfig } from "../config.js";
import { estimateTokens } from "../llm/adapter.js";
import { MekoMcpClient } from "../meko/client.js";

export interface IncidentBenchmarkRow {
  incidentId: string;
  service: string;
  phase: "cold" | "warm";
  statelessTurns: number;
  mekoTurns: number;
  statelessPromptTokens: number;
  mekoPromptTokens: number;
  tokenReductionPct: number;
  retrievalLatencyMs: number;
  totalLatencyMs: number;
  recalledFromMemory: boolean;
  matchedExpectedSignature: boolean;
  citedMemoryId?: string;
}

export interface BenchmarkSummary {
  runAt: string;
  datapackId: string;
  datapackName: string;
  totalIncidents: number;
  coldIncidents: number;
  warmIncidents: number;
  warmRecallAccuracyPct: number;
  statelessTotalTurns: number;
  mekoTotalTurns: number;
  warmTurnReductionPct: number;
  statelessTotalPromptTokens: number;
  mekoTotalPromptTokens: number;
  overallTokenSavingsPct: number;
  warmTokenSavingsPct: number;
  retrievalLatencyP50Ms: number;
  retrievalLatencyP95Ms: number;
  mekoServerMetrics: {
    searches: number;
    tokensSent: number;
    tokensSaved: number;
    savedPct: number | null;
    relevantPct: number | null;
  };
  rows: IncidentBenchmarkRow[];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function computeStatelessPromptTokens(
  incident: IncidentInput,
  fullKnowledgeCorpus: string,
  priorIncidentTranscript: string,
): { turns: number; promptTokens: number } {
  // Without Meko selective retrieval or shared memory, each of the 3 agents (triage, debugger, runbook)
  // must receive the full ops/topology docs + rolling prior incident history on every incident.
  const incidentPayload = `${incident.title}\n${incident.summary}\n${incident.logs.join("\n")}`;
  const triagePrompt = `${fullKnowledgeCorpus}\n${priorIncidentTranscript}\n${incidentPayload}`;
  const debugPrompt = `${fullKnowledgeCorpus}\n${priorIncidentTranscript}\n${incidentPayload}\nTriage output`;
  const runbookPrompt = `${fullKnowledgeCorpus}\n${incidentPayload}\nDebugger root cause output`;
  const promptTokens =
    estimateTokens(triagePrompt) + estimateTokens(debugPrompt) + estimateTokens(runbookPrompt);
  // Triage (1) + 3 diagnostic probes + Runbook (1) = 5 turns every incident
  return { turns: 5, promptTokens };
}

export async function runBenchmark(
  meko: MekoMcpClient,
  config: AppConfig,
  options: { datapackName?: string; cleanup?: boolean; writeReport?: boolean } = {},
): Promise<BenchmarkSummary> {
  const datapackName = options.datapackName ?? `incidentmesh-bench-${Date.now()}`;
  const dp = await meko.createDatapack(datapackName);
  const datapackId = dp.datapack_id;

  try {
    await seedKnowledgeBase(meko, datapackId);

    const knowledgeCorpus = getKnowledgeFiles()
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n\n");

    const incidents = loadSampleIncidents();
    const rows: IncidentBenchmarkRow[] = [];
    const resolutions: IncidentResolution[] = [];
    let rollingStatelessHistory = "";

    for (const incident of incidents) {
      const stateless = computeStatelessPromptTokens(incident, knowledgeCorpus, rollingStatelessHistory);
      const resolution = await resolveIncident(meko, config, datapackId, incident, {
        sessionTag: `bench-${incident.phase}-${incident.id}`,
      });
      resolutions.push(resolution);

      const tokenReductionPct = Number(
        (((stateless.promptTokens - resolution.totalPromptTokens) / stateless.promptTokens) * 100).toFixed(1),
      );

      rows.push({
        incidentId: incident.id,
        service: incident.service,
        phase: incident.phase,
        statelessTurns: stateless.turns,
        mekoTurns: resolution.agentTurns,
        statelessPromptTokens: stateless.promptTokens,
        mekoPromptTokens: resolution.totalPromptTokens,
        tokenReductionPct,
        retrievalLatencyMs: resolution.retrievalLatencyMs,
        totalLatencyMs: resolution.totalLatencyMs,
        recalledFromMemory: resolution.mode === "warm_memory_recall",
        matchedExpectedSignature: resolution.matchedExpectedSignature,
        citedMemoryId: resolution.citedMemoryId,
      });

      // Stateless history accumulates previous incident summaries + resolutions
      rollingStatelessHistory += `\n[${incident.id}] ${incident.service}: ${incident.summary} -> ${resolution.remediation}`;
    }

    const metrics = await meko.getDatapackMetrics(datapackId);
    const coldRows = rows.filter((r) => r.phase === "cold");
    const warmRows = rows.filter((r) => r.phase === "warm");

    const statelessTotalTurns = rows.reduce((s, r) => s + r.statelessTurns, 0);
    const mekoTotalTurns = rows.reduce((s, r) => s + r.mekoTurns, 0);
    const statelessWarmTurns = warmRows.reduce((s, r) => s + r.statelessTurns, 0);
    const mekoWarmTurns = warmRows.reduce((s, r) => s + r.mekoTurns, 0);

    const statelessTotalPromptTokens = rows.reduce((s, r) => s + r.statelessPromptTokens, 0);
    const mekoTotalPromptTokens = rows.reduce((s, r) => s + r.mekoPromptTokens, 0);
    const statelessWarmTokens = warmRows.reduce((s, r) => s + r.statelessPromptTokens, 0);
    const mekoWarmTokens = warmRows.reduce((s, r) => s + r.mekoPromptTokens, 0);

    const warmAccurateCount = warmRows.filter((r) => r.recalledFromMemory && r.matchedExpectedSignature).length;
    const retrievalLatencies = rows.map((r) => r.retrievalLatencyMs);

    const summary: BenchmarkSummary = {
      runAt: new Date().toISOString(),
      datapackId,
      datapackName,
      totalIncidents: rows.length,
      coldIncidents: coldRows.length,
      warmIncidents: warmRows.length,
      warmRecallAccuracyPct: warmRows.length
        ? Number(((warmAccurateCount / warmRows.length) * 100).toFixed(1))
        : 0,
      statelessTotalTurns,
      mekoTotalTurns,
      warmTurnReductionPct: statelessWarmTurns
        ? Number((((statelessWarmTurns - mekoWarmTurns) / statelessWarmTurns) * 100).toFixed(1))
        : 0,
      statelessTotalPromptTokens,
      mekoTotalPromptTokens,
      overallTokenSavingsPct: Number(
        (((statelessTotalPromptTokens - mekoTotalPromptTokens) / statelessTotalPromptTokens) * 100).toFixed(1),
      ),
      warmTokenSavingsPct: statelessWarmTokens
        ? Number((((statelessWarmTokens - mekoWarmTokens) / statelessWarmTokens) * 100).toFixed(1))
        : 0,
      retrievalLatencyP50Ms: percentile(retrievalLatencies, 50),
      retrievalLatencyP95Ms: percentile(retrievalLatencies, 95),
      mekoServerMetrics: {
        searches: metrics.searches,
        tokensSent: metrics.context_efficiency.tokens_sent,
        tokensSaved: metrics.context_efficiency.tokens_saved,
        savedPct: metrics.context_efficiency.saved_pct,
        relevantPct: metrics.context_relevance.relevant_pct,
      },
      rows,
    };

    if (options.writeReport) {
      const outDir = path.join(REPO_ROOT, "benchmarks");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "latest-benchmark.json"), JSON.stringify(summary, null, 2));
    }

    return summary;
  } finally {
    if (options.cleanup) {
      await meko.deleteDatapack(datapackId).catch(() => {});
    }
  }
}
