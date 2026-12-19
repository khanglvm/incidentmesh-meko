import { execFileSync } from "node:child_process";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordWorkaroundMemory } from "../src/agents/debugger-agent.js";
import { REPO_ROOT, loadSampleIncidents, resolveIncident, seedKnowledgeBase } from "../src/agents/orchestrator.js";
import type { IncidentResolution } from "../src/agents/types.js";
import { auditIncidentFromMeko } from "../src/audit/trace-auditor.js";
import { loadConfig } from "../src/config.js";
import { MekoMcpClient } from "../src/meko/client.js";

describe("IncidentMesh multi-agent shared memory & cross-process persistence", () => {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const dpName = `incidentmesh-mesh-${Date.now()}`;
  const incidents = loadSampleIncidents();
  let datapackId = "";

  beforeAll(async () => {
    const dp = await meko.createDatapack(dpName);
    datapackId = dp.datapack_id;
    await seedKnowledgeBase(meko, datapackId);
  });

  afterAll(async () => {
    if (datapackId) {
      await meko.deleteDatapack(datapackId).catch(() => {});
    }
  });

  it("supersedes stale workaround on cold resolution, recalls verified fix in a brand-new OS process, and audits full decision trace", async () => {
    // 1. Seed a stale temporary workaround owned by debugger-agent
    const workaround = await recordWorkaroundMemory(meko, datapackId, {
      incidentId: "INC-099",
      service: "checkout-api",
      signature: "pgbouncer_pool_exhaustion_ddl_lock",
      workaround: "Restart checkout-api pods every 15 minutes during migrations",
      sessionTag: "test-workaround",
    });

    // 2. Run Cold Session 1 (INC-101) — full 3-agent pipeline (triage -> debugger -> runbook)
    const inc101 = incidents.find((i) => i.id === "INC-101")!;
    const coldRes = await resolveIncident(meko, config, datapackId, inc101, {
      sessionTag: "test-session-1-cold",
    });

    expect(coldRes.mode).toBe("cold_full_pipeline");
    expect(coldRes.matchedExpectedSignature).toBe(true);
    expect(coldRes.agentTurns).toBe(5);
    expect(coldRes.debugger?.supersededMemoryId).toBe(workaround.memoryId);
    expect(coldRes.runbook?.promotedMemoryIds.length).toBeGreaterThanOrEqual(1);
    expect(coldRes.citedArtifactHash).toMatch(/^[a-f0-9]{64}$/);

    // 3. Spawn a COMPLETELY SEPARATE OS process for Warm Session 2 (INC-201) — zero shared in-memory state!
    const tsxBin = path.join(REPO_ROOT, "node_modules/.bin/tsx");
    const stdout = execFileSync(tsxBin, [path.join(REPO_ROOT, "src/cli.ts"), "run-single", "INC-201", dpName], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        MEKO_MCP_URL: config.mekoMcpUrl,
        MEKO_TOKEN: config.mekoToken,
        LLM_PROVIDER: "deterministic",
      },
      encoding: "utf8",
      timeout: 30_000,
    });

    const warmRes = JSON.parse(stdout.trim()) as IncidentResolution;
    expect(warmRes.mode).toBe("warm_memory_recall");
    expect(warmRes.agentTurns).toBe(1);
    expect(warmRes.matchedExpectedSignature).toBe(true);
    expect(warmRes.resolvedSignature).toBe("pgbouncer_pool_exhaustion_ddl_lock");
    expect(warmRes.remediation).toContain("default_pool_size");
    expect(warmRes.remediation).not.toContain("Restart checkout-api pods");
    expect(warmRes.citedMemoryId).toBeTruthy();
    expect(warmRes.citedArtifactHash).toBe(coldRes.citedArtifactHash);
    expect(warmRes.totalPromptTokens).toBeLessThan(coldRes.totalPromptTokens);

    // 4. Verify Decision Trace Auditor reconstructs cross-agent provenance directly from Meko
    const audit101 = await auditIncidentFromMeko(meko, datapackId, dpName, "INC-101");
    const agentIds101 = new Set(audit101.conversations.map((c) => c.agentId));
    expect(agentIds101.has("triage-agent")).toBe(true);
    expect(agentIds101.has("debugger-agent")).toBe(true);
    expect(agentIds101.has("runbook-agent")).toBe(true);
    expect(audit101.artifacts.some((a) => a.contentHash === coldRes.citedArtifactHash)).toBe(true);

    const audit201 = await auditIncidentFromMeko(meko, datapackId, dpName, "INC-201");
    expect(audit201.conversations).toHaveLength(1);
    expect(audit201.conversations[0]?.agentId).toBe("triage-agent");
    expect(audit201.conversations[0]?.messages[0]?.metadata.recalled_from_memory).toBe(true);
    expect(audit201.artifacts.some((a) => a.contentHash === coldRes.citedArtifactHash)).toBe(true);
  });
});
