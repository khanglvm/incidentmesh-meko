import { describe, expect, it } from "vitest";
import { runBenchmark } from "../src/benchmark/runner.js";
import { loadConfig } from "../src/config.js";
import { MekoMcpClient } from "../src/meko/client.js";

describe("IncidentMesh empirical benchmark (stateless vs. Meko shared memory)", () => {
  it("achieves 100% warm variant recall, 80% warm turn reduction, and >65% prompt token savings", async () => {
    const config = loadConfig();
    const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);

    const summary = await runBenchmark(meko, config, {
      datapackName: `incidentmesh-bench-test-${Date.now()}`,
      cleanup: true,
      writeReport: false,
    });

    expect(summary.totalIncidents).toBe(8);
    expect(summary.coldIncidents).toBe(4);
    expect(summary.warmIncidents).toBe(4);
    expect(summary.warmRecallAccuracyPct).toBe(100);
    expect(summary.warmTurnReductionPct).toBe(80);
    expect(summary.overallTokenSavingsPct).toBeGreaterThanOrEqual(65);
    expect(summary.warmTokenSavingsPct).toBeGreaterThanOrEqual(85);
    expect(summary.retrievalLatencyP50Ms).toBeGreaterThan(0);
    expect(summary.mekoServerMetrics.searches).toBeGreaterThanOrEqual(8);
    expect(summary.mekoServerMetrics.tokensSaved).toBeGreaterThan(0);

    for (const row of summary.rows) {
      expect(row.matchedExpectedSignature).toBe(true);
      if (row.phase === "warm") {
        expect(row.recalledFromMemory).toBe(true);
        expect(row.mekoTurns).toBe(1);
      }
    }
  });
});
