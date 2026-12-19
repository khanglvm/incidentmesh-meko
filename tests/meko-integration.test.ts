import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src/agents/orchestrator.js";
import { loadConfig } from "../src/config.js";
import { MekoError, MekoMcpClient, newConversationId } from "../src/meko/client.js";

describe("Meko live MCP integration", () => {
  const config = loadConfig();
  const meko = new MekoMcpClient(config.mekoMcpUrl, config.mekoToken);
  const dpName = `incidentmesh-int-${Date.now()}`;
  let datapackId = "";

  beforeAll(async () => {
    const dp = await meko.createDatapack(dpName);
    datapackId = dp.datapack_id;
  });

  afterAll(async () => {
    if (datapackId) {
      await meko.deleteDatapack(datapackId).catch(() => {});
    }
  });

  it("discovers required Meko MCP tools on the live server", async () => {
    const tools = await meko.listTools();
    const names = new Set(tools.map((t) => t.name));
    expect(names.has("context_search")).toBe(true);
    expect(names.has("memory_add")).toBe(true);
    expect(names.has("memory_promote")).toBe(true);
    expect(names.has("memory_update")).toBe(true);
    expect(names.has("conversation_create")).toBe(true);
    expect(names.has("conversation_add_message")).toBe(true);
    expect(names.has("artifact_put")).toBe(true);
    expect(names.has("artifact_get")).toBe(true);
    expect(names.has("datapack_metrics")).toBe(true);
  });

  it("indexes knowledge docs, promotes verified memory, round-trips SHA-256 artifacts, and reports metrics", async () => {
    const kbPath = path.join(REPO_ROOT, "data/knowledge/yugabytedb-ops-guide.md");
    const uploaded = await meko.uploadKnowledgeFile(datapackId, kbPath, "test-seeder", true);
    expect(uploaded.status).toBeTruthy();

    const conv = await meko.createConversation({
      datapackId,
      agentId: "debugger-agent",
      title: "Integration probe",
      metadata: { service: "checkout-api" },
    });
    expect(conv.id).toHaveLength(32);

    const added = await meko.addMemory({
      datapackId,
      conversationId: conv.id,
      agentId: "debugger-agent",
      text: "[VERIFIED_FIX] incident=INC-TEST | service=checkout-api | signature=pgbouncer_pool_exhaustion_ddl_lock | fix=Raise default_pool_size to 60",
      metadata: { service: "checkout-api", status: "verified" },
    });
    const memId = added[0]?.id;
    expect(memId).toBeTruthy();

    // Metadata-filtered memory search narrows to service=checkout-api
    const filtered = await meko.searchMemories({
      datapackId,
      conversationId: conv.id,
      agentId: "triage-agent",
      query: "PgBouncer pool exhaustion checkout",
      filters: { service: "checkout-api" },
    });
    expect(filtered.some((m) => m.id === memId)).toBe(true);

    // Promote verified memory into shared KB
    const promoted = await meko.promoteMemories({
      datapackId,
      conversationId: conv.id,
      agentId: "runbook-agent",
      memoryIds: [memId!],
    });
    expect(promoted.inserted_ids).toContain(memId);

    // Hybrid search across KB + promoted memory
    const search = await meko.contextSearch({
      datapackId,
      conversationId: conv.id,
      agentId: "triage-agent",
      query: "checkout 503 after DDL migration pool timeout",
      limit: 5,
    });
    expect((search.results.knowledge_base ?? []).length).toBeGreaterThan(0);

    // Content-addressed artifact round-trip
    const runbookBody = "# Test Runbook\nRaise PgBouncer pool size to 60.\n";
    const put = await meko.putArtifact({
      datapackId,
      conversationId: conv.id,
      agentId: "runbook-agent",
      filename: "test-runbook.md",
      contentType: "text/markdown",
      content: runbookBody,
    });
    expect(put.content_hash).toMatch(/^[a-f0-9]{64}$/);

    const fetched = await meko.getArtifact({
      datapackId,
      conversationId: conv.id,
      agentId: "trace-auditor",
      contentHash: put.content_hash,
    });
    expect(fetched.text).toBe(runbookBody);

    const metrics = await meko.getDatapackMetrics(datapackId);
    expect(metrics.searches).toBeGreaterThanOrEqual(1);
    expect(metrics.context_size.knowledge.count).toBeGreaterThan(0);
    expect(metrics.context_size.tokens).toBeGreaterThan(0);
  });

  it("surfaces explicit MekoError on invalid datapack access", async () => {
    await expect(
      meko.contextSearch({
        datapackId: "00000000-0000-0000-0000-000000000000",
        conversationId: newConversationId(),
        agentId: "triage-agent",
        query: "should fail cleanly",
      }),
    ).rejects.toBeInstanceOf(MekoError);
  });
});
