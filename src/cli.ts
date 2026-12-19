import { recordWorkaroundMemory } from "./agents/debugger-agent.js";
import { loadSampleIncidents, resolveIncident, seedKnowledgeBase } from "./agents/orchestrator.js";
import { auditIncidentFromMeko } from "./audit/trace-auditor.js";
import { runBenchmark } from "./benchmark/runner.js";
import { loadConfig } from "./config.js";
import { MekoMcpClient } from "./meko/client.js";
import { startDashboardServer } from "./ui/server.js";

function printHeader(title: string): void {
  console.log(`\n=== ${title} ===`);
}

async function cmdDemo(): Promise<void> {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const dp = await meko.getOrCreateDatapack(config.datapackName);
  const incidents = loadSampleIncidents();

  printHeader(`IncidentMesh Live Demo (Meko Datapack: ${config.datapackName})`);
  const seeded = await seedKnowledgeBase(meko, dp.datapack_id);
  console.log("Seeded Knowledge Base:", seeded.map((s) => `${s.file} (${s.status})`).join(", "));

  // Demonstrate conflict resolution: record a temporary workaround on checkout-api first
  const workaround = await recordWorkaroundMemory(meko, dp.datapack_id, {
    incidentId: "INC-099",
    service: "checkout-api",
    signature: "pgbouncer_pool_exhaustion_ddl_lock",
    workaround: "Restart checkout-api pods every 15 minutes during migrations (temporary mitigation)",
    sessionTag: "demo-prior-workaround",
  });
  console.log(`Recorded temporary workaround memory: ${workaround.memoryId} (INC-099)`);

  // Cold Session 1: INC-101 supersedes workaround, saves verified fix, stores SHA-256 runbook, promotes to KB
  const inc101 = incidents.find((i) => i.id === "INC-101")!;
  const coldRes = await resolveIncident(meko, config, dp.datapack_id, inc101, {
    sessionTag: "demo-session-1-cold",
  });
  console.log(
    `[COLD] ${coldRes.incidentId} (${coldRes.severity}) -> ${coldRes.mode} | turns=${coldRes.agentTurns} | tokens=${coldRes.totalPromptTokens} | superseded=${coldRes.debugger?.supersededMemoryId ?? "none"} | artifact=${coldRes.citedArtifactHash?.slice(0, 12)}`,
  );

  // Warm Session 2: INC-201 arrives with different phrasing and recalls the promoted fix in 1 turn
  const inc201 = incidents.find((i) => i.id === "INC-201")!;
  const warmRes = await resolveIncident(meko, config, dp.datapack_id, inc201, {
    sessionTag: "demo-session-2-warm",
  });
  console.log(
    `[WARM] ${warmRes.incidentId} (${warmRes.severity}) -> ${warmRes.mode} | turns=${warmRes.agentTurns} | tokens=${warmRes.totalPromptTokens} | recall=${warmRes.retrievalLatencyMs}ms | cited_memory=${warmRes.citedMemoryId} | matched=${warmRes.matchedExpectedSignature}`,
  );

  const metrics = await meko.getDatapackMetrics(dp.datapack_id);
  console.log(
    `Meko Datapack Metrics: searches=${metrics.searches}, sent=${metrics.context_efficiency.tokens_sent} tok, saved=${metrics.context_efficiency.tokens_saved} tok (${metrics.context_efficiency.saved_pct ?? 0}% saved), relevance=${metrics.context_relevance.relevant_pct ?? 0}%`,
  );
}

async function cmdBenchmark(): Promise<void> {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const summary = await runBenchmark(meko, config, {
    datapackName: config.datapackName,
    cleanup: false,
    writeReport: true,
  });

  printHeader("IncidentMesh Empirical Benchmark (Stateless vs. Meko Shared Memory)");
  console.table(
    summary.rows.map((r) => ({
      Incident: r.incidentId,
      Phase: r.phase,
      Service: r.service,
      "Turns (Base->Meko)": `${r.statelessTurns}->${r.mekoTurns}`,
      "Prompt Tokens": `${r.statelessPromptTokens}->${r.mekoPromptTokens}`,
      "Saved %": `${r.tokenReductionPct}%`,
      "Recall ms": r.retrievalLatencyMs,
      Match: r.matchedExpectedSignature ? "YES" : "NO",
    })),
  );
  console.log(
    `Summary: Warm Recall Accuracy=${summary.warmRecallAccuracyPct}% | Overall Token Savings=${summary.overallTokenSavingsPct}% | Warm Token Savings=${summary.warmTokenSavingsPct}% | Warm Turn Reduction=${summary.warmTurnReductionPct}% | Retrieval p50=${summary.retrievalLatencyP50Ms}ms p95=${summary.retrievalLatencyP95Ms}ms`,
  );
  console.log(
    `Meko Server Metrics: searches=${summary.mekoServerMetrics.searches}, saved=${summary.mekoServerMetrics.tokensSaved} tok (${summary.mekoServerMetrics.savedPct ?? 0}%), relevance=${summary.mekoServerMetrics.relevantPct ?? 0}%`,
  );
}

async function cmdAudit(incidentId?: string): Promise<void> {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const dp = await meko.getOrCreateDatapack(config.datapackName);
  const record = await auditIncidentFromMeko(meko, dp.datapack_id, config.datapackName, incidentId);

  printHeader(`Decision Trace Audit (${record.datapackName} :: ${record.incidentId})`);
  for (const conv of record.conversations) {
    console.log(`\n[${conv.agentId}] ${conv.title} (conv=${conv.conversationId})`);
    for (const msg of conv.messages) {
      console.log(`  Reasoning: ${msg.reasoning}`);
      console.log(`  Plan:      ${msg.plan.join(" -> ")}`);
      console.log(`  Output:    ${msg.output}`);
    }
  }
  console.log(`\nMemories (${record.memories.length}):`);
  for (const mem of record.memories) {
    console.log(`  - [${mem.promoted ? "PROMOTED_KB" : "MEMORY"}] ${mem.id} (${mem.agentId}): ${mem.text}`);
  }
  console.log(`\nArtifacts (${record.artifacts.length}):`);
  for (const art of record.artifacts) {
    console.log(`  - ${art.filename} (sha256=${art.contentHash})`);
  }
}

async function cmdRunSingle(incidentId: string, datapackName?: string): Promise<void> {
  const config = loadConfig(datapackName ? { datapackName } : {});
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const dp = await meko.getOrCreateDatapack(config.datapackName);
  const incident = loadSampleIncidents().find((i) => i.id === incidentId);
  if (!incident) {
    throw new Error(`Unknown incident id: ${incidentId}`);
  }
  const result = await resolveIncident(meko, config, dp.datapack_id, incident, {
    sessionTag: `isolated-process-${process.pid}`,
  });
  console.log(JSON.stringify(result));
}

async function main(): Promise<void> {
  const [command, arg1, arg2] = process.argv.slice(2);
  switch (command) {
    case "demo":
      await cmdDemo();
      break;
    case "benchmark":
      await cmdBenchmark();
      break;
    case "audit":
      await cmdAudit(arg1);
      break;
    case "dashboard":
      await startDashboardServer(Number(arg1 ?? process.env.PORT ?? 4173));
      break;
    case "run-single":
      if (!arg1) throw new Error("Usage: run-single <INCIDENT_ID> [DATAPACK_NAME]");
      await cmdRunSingle(arg1, arg2);
      break;
    default:
      console.log("Usage: tsx src/cli.ts <demo|benchmark|audit [INC-ID]|dashboard [PORT]|run-single INC-ID [DP]>");
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
