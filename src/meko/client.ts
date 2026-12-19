import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface MekoCallTelemetry {
  tool: string;
  agentId?: string;
  latencyMs: number;
  ok: boolean;
  error?: string;
  timestamp: string;
}

export interface MekoDatapack {
  datapack_id: string;
  datapack_name?: string;
  name?: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
}

export interface MekoDatapackMetrics {
  datapack_id: string;
  datapack_name: string;
  used_default: boolean;
  days: number;
  searches: number;
  context_size: {
    tokens: number;
    knowledge: { count: number; tokens: number };
    memories: { count: number; tokens: number };
    conversations: { count: number; tokens: number };
  };
  context_efficiency: {
    tokens_sent: number;
    tokens_saved: number;
    saved_pct: number | null;
  };
  context_relevance: {
    relevant_pct: number | null;
    high: number;
    mid: number;
    low: number;
  };
}

export interface MekoMemoryItem {
  id: string;
  memory?: string;
  data?: string;
  score?: number;
  raw_similarity_score?: number;
  agent_id?: string;
  conversation_id?: string;
  run_id?: string;
  created_at?: string;
  updated_at?: string;
  metadata?: Record<string, unknown>;
}

export interface MekoKbHit {
  id: string;
  chunk_text: string;
  document_id?: string;
  metadata_filters?: Record<string, unknown>;
  distance?: number;
  match_type?: string;
  rerank_score?: number;
  rank?: number;
}

export interface MekoConversationHit {
  conversation_id?: string;
  message_id?: string;
  input?: string;
  output?: string;
  reasoning?: string;
  score?: number;
  distance?: number;
}

export interface MekoContextSearchResult {
  results: {
    knowledge_base: MekoKbHit[] | null;
    memory: MekoMemoryItem[] | null;
    conversation: {
      hits: MekoConversationHit[];
      thread: unknown[];
    } | null;
  };
  token_savings?: {
    total_tokens?: number;
    tokens_saved?: number;
    knowledge_base?: { tokens_sent: number; tokens_saved: number };
    memory?: { tokens_sent: number; tokens_saved: number };
    conversation?: { tokens_sent: number; tokens_saved: number };
  };
}

export interface MekoConversation {
  id: string;
  agent_id: string;
  title: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  message_count?: number;
  messages?: Array<{
    id?: string;
    message_id?: string;
    input?: string;
    output?: string;
    reasoning?: string;
    plan?: string[] | string;
    metadata?: Record<string, unknown>;
    created_at?: string;
  }>;
}

export interface MekoArtifact {
  artifact_id: string;
  content_hash: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  stored_in?: string;
  created_at: string;
  content_base64?: string;
}

export class MekoError extends Error {
  readonly code: string;
  readonly tool: string;

  constructor(tool: string, code: string, detail: string) {
    super(`Meko MCP tool ${tool} failed (${code}): ${detail}`);
    this.name = "MekoError";
    this.tool = tool;
    this.code = code;
  }
}

export function newConversationId(): string {
  return crypto.randomBytes(16).toString("hex");
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: { result?: string };
    isError?: boolean;
    tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  };
  error?: { code: number; message: string; data?: unknown };
}

export class MekoMcpClient {
  private readonly mcpUrl: string;
  private readonly token: string;
  private nextId = 1;
  private readonly adminConversationId = newConversationId();
  readonly telemetry: MekoCallTelemetry[] = [];

  constructor(mcpUrl: string, token: string) {
    this.mcpUrl = mcpUrl;
    this.token = token;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
    const res = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Meko MCP HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      const sseText = await res.text();
      const dataLines = sseText
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean);
      const last = dataLines.at(-1);
      if (!last) {
        throw new Error("Meko MCP returned an empty SSE stream");
      }
      return JSON.parse(last) as JsonRpcResponse;
    }

    return (await res.json()) as JsonRpcResponse;
  }

  async listTools(): Promise<Array<{ name: string; description?: string }>> {
    const response = await this.rpc("tools/list", {});
    if (response.error) {
      throw new Error(`Meko tools/list error (${response.error.code}): ${response.error.message}`);
    }
    return response.result?.tools ?? [];
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
    const start = performance.now();
    const agentId = typeof args.agent_id === "string" ? args.agent_id : undefined;

    try {
      const response = await this.rpc("tools/call", { name, arguments: args });
      const latencyMs = Number((performance.now() - start).toFixed(2));

      if (response.error) {
        this.telemetry.push({
          tool: name,
          agentId,
          latencyMs,
          ok: false,
          error: response.error.message,
          timestamp: new Date().toISOString(),
        });
        throw new MekoError(name, String(response.error.code), response.error.message);
      }

      const rawText = response.result?.content?.[0]?.text ?? response.result?.structuredContent?.result ?? "";
      let parsed: unknown = rawText;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = rawText;
        }
      }

      if (response.result?.isError) {
        const msg = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
        this.telemetry.push({
          tool: name,
          agentId,
          latencyMs,
          ok: false,
          error: msg,
          timestamp: new Date().toISOString(),
        });
        throw new MekoError(name, "MCP_IS_ERROR", msg);
      }

      if (parsed && typeof parsed === "object" && "error" in parsed) {
        const errObj = parsed as { error: unknown; detail?: unknown; message?: unknown };
        const code =
          typeof errObj.error === "string"
            ? errObj.error
            : typeof errObj.error === "object" && errObj.error && "code" in errObj.error
              ? String((errObj.error as { code: unknown }).code)
              : "MEKO_TOOL_ERROR";
        const detail =
          typeof errObj.detail === "string"
            ? errObj.detail
            : typeof errObj.message === "string"
              ? errObj.message
              : JSON.stringify(errObj.error);
        this.telemetry.push({
          tool: name,
          agentId,
          latencyMs,
          ok: false,
          error: `${code}: ${detail}`,
          timestamp: new Date().toISOString(),
        });
        throw new MekoError(name, code, detail);
      }

      this.telemetry.push({
        tool: name,
        agentId,
        latencyMs,
        ok: true,
        timestamp: new Date().toISOString(),
      });

      return parsed as T;
    } catch (err) {
      if (!(err instanceof MekoError)) {
        const latencyMs = Number((performance.now() - start).toFixed(2));
        this.telemetry.push({
          tool: name,
          agentId,
          latencyMs,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          timestamp: new Date().toISOString(),
        });
      }
      throw err;
    }
  }

  async listDatapacks(query?: string): Promise<MekoDatapack[]> {
    return this.callTool<MekoDatapack[]>("datapack_list", {
      conversation_id: this.adminConversationId,
      ...(query ? { query } : {}),
    });
  }

  async createDatapack(name: string): Promise<MekoDatapack> {
    return this.callTool<MekoDatapack>("datapack_create", {
      name,
      conversation_id: this.adminConversationId,
    });
  }

  async getOrCreateDatapack(name: string): Promise<MekoDatapack> {
    const existing = await this.listDatapacks(name);
    const exact = existing.find((dp) => (dp.datapack_name ?? dp.name) === name);
    if (exact) {
      return exact;
    }
    return this.createDatapack(name);
  }

  async deleteDatapack(datapackId: string): Promise<{ message: string }> {
    return this.callTool<{ message: string }>("datapack_delete", {
      datapack_id: datapackId,
      conversation_id: this.adminConversationId,
    });
  }

  async describeDatapack(datapackId: string): Promise<Record<string, unknown>> {
    return this.callTool<Record<string, unknown>>("datapack_describe", {
      datapack_id: datapackId,
      conversation_id: this.adminConversationId,
    });
  }

  async getDatapackMetrics(datapackId: string, days = 90): Promise<MekoDatapackMetrics> {
    return this.callTool<MekoDatapackMetrics>("datapack_metrics", {
      datapack_id: datapackId,
      days,
      conversation_id: this.adminConversationId,
    });
  }

  async uploadKnowledgeFile(
    datapackId: string,
    filePath: string,
    agentId = "knowledge-seeder",
    waitForIndex = true,
  ): Promise<{ key?: string; document_id?: string; status?: string; already_uploaded?: boolean }> {
    const absPath = path.resolve(filePath);
    const bytes = fs.readFileSync(absPath);
    const contentHash = crypto.createHash("sha256").update(bytes).digest("hex");
    const filename = path.basename(absPath);
    const headBase64 = bytes.subarray(0, 3072).toString("base64");
    const convId = this.adminConversationId;

    // Try local single-call upload first; fall back to Cloud-compatible presigned upload flow.
    let documentKey: string | undefined;
    try {
      const localRes = await this.callTool<{
        key?: string;
        document_key?: string;
        document_id?: string;
        status?: string;
        already_uploaded?: boolean;
      }>("knowledgebase_upload_file", {
        datapack_id: datapackId,
        path: absPath,
        agent_id: agentId,
        conversation_id: convId,
      });
      documentKey = localRes.key ?? localRes.document_key;
      if (!waitForIndex || !documentKey || localRes.status === "indexed" || localRes.status === "completed") {
        return localRes;
      }
    } catch {
      const presigned = await this.callTool<{
        url: string;
        fields?: Record<string, string>;
        key: string;
        already_uploaded?: boolean;
      }>("knowledgebase_upload_document", {
        datapack_id: datapackId,
        filename,
        size: bytes.length,
        content_hash: contentHash,
        content_head_base64: headBase64,
        agent_id: agentId,
        conversation_id: convId,
      });
      documentKey = presigned.key;
      if (!presigned.already_uploaded && presigned.url) {
        const form = new FormData();
        for (const [k, v] of Object.entries(presigned.fields ?? {})) {
          form.append(k, v);
        }
        form.append("file", new Blob([bytes], { type: "text/markdown" }), filename);
        const uploadRes = await fetch(presigned.url, { method: "POST", body: form });
        if (!uploadRes.ok) {
          throw new Error(`Knowledge upload POST failed (${uploadRes.status}): ${await uploadRes.text()}`);
        }
      }
    }

    if (waitForIndex && documentKey) {
      for (let attempt = 0; attempt < 40; attempt++) {
        const st = await this.callTool<{
          state?: string;
          status?: string;
          document_status?: string;
          document?: { status?: string; chunks_processed?: number };
          document_id?: string;
          error?: string;
        }>("knowledgebase_document_status", {
          datapack_id: datapackId,
          document_key: documentKey,
          agent_id: agentId,
          conversation_id: convId,
        });
        const normalized = (st.state ?? st.document_status ?? st.document?.status ?? st.status ?? "").toLowerCase();
        if (
          normalized === "indexed" ||
          normalized === "completed" ||
          normalized === "ready" ||
          normalized === "available"
        ) {
          return { key: documentKey, document_id: st.document_id, status: normalized };
        }
        if (normalized === "failed" || normalized === "error") {
          throw new Error(`Knowledge indexing failed for ${filename}: ${st.error ?? JSON.stringify(st)}`);
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    return { key: documentKey, status: "uploaded" };
  }

  async createConversation(params: {
    datapackId: string;
    agentId: string;
    title: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }): Promise<MekoConversation> {
    return this.callTool<MekoConversation>("conversation_create", {
      datapack_id: params.datapackId,
      agent_id: params.agentId,
      title: params.title,
      ...(params.sessionId ? { session_id: params.sessionId } : {}),
      ...(params.metadata ? { metadata: params.metadata } : {}),
    });
  }

  async addConversationMessage(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    input: string;
    output: string;
    reasoning: string;
    plan: string[];
    metadata?: Record<string, unknown>;
  }): Promise<{ status: string; message_id: string; conversation_id: string }> {
    return this.callTool("conversation_add_message", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      input: params.input,
      output: params.output,
      reasoning: params.reasoning,
      plan: params.plan,
      ...(params.metadata ? { metadata: params.metadata } : {}),
    });
  }

  async listConversations(datapackId: string, limit = 50): Promise<MekoConversation[]> {
    const res = await this.callTool<{ conversations?: MekoConversation[] }>("conversation_list", {
      datapack_id: datapackId,
      limit,
      conversation_id: this.adminConversationId,
    });
    return res.conversations ?? [];
  }

  async getConversation(datapackId: string, conversationId: string, agentId: string): Promise<MekoConversation> {
    return this.callTool<MekoConversation>("conversation_get", {
      datapack_id: datapackId,
      conversation_id: conversationId,
      agent_id: agentId,
      include_messages: true,
    });
  }

  async addMemory(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    text: string;
    metadata?: Record<string, unknown>;
  }): Promise<Array<{ id: string; memory: string; event: string }>> {
    const res = await this.callTool<{ results: Array<{ id: string; memory: string; event: string }> }>(
      "memory_add",
      {
        datapack_id: params.datapackId,
        conversation_id: params.conversationId,
        agent_id: params.agentId,
        text: params.text,
        ...(params.metadata ? { metadata: params.metadata } : {}),
      },
    );
    return res.results ?? [];
  }

  async updateMemory(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    memoryId: string;
    text: string;
  }): Promise<{ message: string }> {
    return this.callTool("memory_update", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      memory_id: params.memoryId,
      text: params.text,
    });
  }

  async promoteMemories(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    memoryIds: string[];
  }): Promise<{ inserted_ids: string[]; updated_ids: string[]; not_found_ids: string[] }> {
    return this.callTool("memory_promote", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      memory_ids: params.memoryIds,
    });
  }

  async searchMemories(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    query: string;
    limit?: number;
    filters?: Record<string, unknown>;
  }): Promise<MekoMemoryItem[]> {
    const res = await this.callTool<{ results?: MekoMemoryItem[] }>("memory_search", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      query: params.query,
      limit: params.limit ?? 8,
      ...(params.filters ? { filters: params.filters } : {}),
    });
    return res.results ?? [];
  }

  async getAllMemories(
    datapackId: string,
    promoted = false,
  ): Promise<{ memories: MekoMemoryItem[]; promotedMemories: Array<Record<string, unknown>>; total: number }> {
    const res = await this.callTool<{
      memories?: MekoMemoryItem[];
      promoted_memories?: Array<Record<string, unknown>>;
      total?: number;
    }>("memory_get_all", {
      datapack_id: datapackId,
      conversation_id: this.adminConversationId,
      ...(promoted ? { promoted: true } : {}),
    });
    return {
      memories: res.memories ?? [],
      promotedMemories: res.promoted_memories ?? [],
      total: res.total ?? 0,
    };
  }

  async contextSearch(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    query: string;
    limit?: number;
    forceSource?: "auto" | "memory" | "knowledge_base" | "conversation";
    filters?: Record<string, unknown>;
  }): Promise<MekoContextSearchResult> {
    return this.callTool<MekoContextSearchResult>("context_search", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      query: params.query,
      limit: params.limit ?? 6,
      ...(params.forceSource ? { force_source: params.forceSource } : {}),
      ...(params.filters ? { filters: params.filters } : {}),
    });
  }

  async putArtifact(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    filename: string;
    contentType: string;
    content: string;
  }): Promise<MekoArtifact> {
    return this.callTool<MekoArtifact>("artifact_put", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      filename: params.filename,
      content_type: params.contentType,
      content_base64: Buffer.from(params.content, "utf8").toString("base64"),
    });
  }

  async getArtifact(params: {
    datapackId: string;
    conversationId: string;
    agentId: string;
    contentHash: string;
  }): Promise<{ artifact: MekoArtifact; text: string }> {
    const artifact = await this.callTool<MekoArtifact>("artifact_get", {
      datapack_id: params.datapackId,
      conversation_id: params.conversationId,
      agent_id: params.agentId,
      content_hash: params.contentHash,
    });
    const text = artifact.content_base64 ? Buffer.from(artifact.content_base64, "base64").toString("utf8") : "";
    return { artifact, text };
  }
}
