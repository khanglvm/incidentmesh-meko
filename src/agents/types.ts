export type Severity = "SEV-1" | "SEV-2" | "SEV-3";

export interface IncidentInput {
  id: string;
  phase: "cold" | "warm";
  matchesIncidentId?: string;
  service: string;
  title: string;
  summary: string;
  metrics: {
    errorRatePct: number;
    p99LatencyMs: number;
    affectedTenants: number;
  };
  logs: string[];
  expectedSignature: string;
}

export interface RecalledFix {
  memoryId: string;
  source: "promoted_kb" | "collective_memory";
  score: number;
  signature: string;
  sourceIncidentId: string;
  remediation: string;
  artifactHash?: string;
  rawText: string;
}

export interface TriageResult {
  incidentId: string;
  severity: Severity;
  conversationId: string;
  searchLatencyMs: number;
  promptTokens: number;
  completionTokens: number;
  mekoTokensSent: number;
  mekoTokensSaved: number;
  kbHits: number;
  memoryHits: number;
  recalledFix: RecalledFix | null;
  supersededMatchesSkipped: number;
  reasoning: string;
  plan: string[];
  output: string;
}

export interface RootCauseResult {
  incidentId: string;
  conversationId: string;
  signature: string;
  rootCause: string;
  remediation: string;
  confidence: number;
  memoryId: string;
  supersededMemoryId?: string;
  promptTokens: number;
  completionTokens: number;
  diagnosticSteps: number;
  reasoning: string;
  plan: string[];
  output: string;
}

export interface RunbookResult {
  incidentId: string;
  conversationId: string;
  artifactId: string;
  artifactHash: string;
  artifactFilename: string;
  promotedMemoryIds: string[];
  promptTokens: number;
  completionTokens: number;
  markdown: string;
}

export interface IncidentResolution {
  incidentId: string;
  service: string;
  phase: "cold" | "warm";
  mode: "warm_memory_recall" | "cold_full_pipeline";
  severity: Severity;
  resolvedSignature: string;
  matchedExpectedSignature: boolean;
  remediation: string;
  agentTurns: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalLatencyMs: number;
  retrievalLatencyMs: number;
  triage: TriageResult;
  debugger?: RootCauseResult;
  runbook?: RunbookResult;
  citedMemoryId?: string;
  citedArtifactHash?: string;
}

export interface AuditRecord {
  datapackId: string;
  datapackName: string;
  incidentId: string;
  conversations: Array<{
    conversationId: string;
    agentId: string;
    title: string;
    createdAt: string;
    messages: Array<{
      messageId: string;
      input: string;
      output: string;
      reasoning: string;
      plan: string[];
      metadata: Record<string, unknown>;
      createdAt?: string;
    }>;
  }>;
  memories: Array<{
    id: string;
    agentId: string;
    text: string;
    promoted: boolean;
    createdAt?: string;
  }>;
  artifacts: Array<{
    contentHash: string;
    filename: string;
    preview: string;
  }>;
  metrics: {
    searches: number;
    tokensSent: number;
    tokensSaved: number;
    savedPct: number | null;
    relevantPct: number | null;
  };
}
