import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type LlmProvider = "deterministic" | "openai" | "anthropic";

export interface AppConfig {
  mekoMcpUrl: string;
  mekoToken: string;
  mekoWebUrl: string;
  mekoHome?: string;
  datapackName: string;
  llmProvider: LlmProvider;
  openaiApiKey?: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicApiKey?: string;
  anthropicModel: string;
}

interface MekoTokenJson {
  mcp_url?: string;
  web_url?: string;
  token?: string;
  running?: boolean;
}

function detectMekoHome(): string | undefined {
  if (process.env.MEKO_HOME) {
    return process.env.MEKO_HOME;
  }
  const externalHome = "/Volumes/Data/tools/meko-home";
  if (fs.existsSync(path.join(externalHome, "meko.db"))) {
    return externalHome;
  }
  return undefined;
}

function readLocalMekoConnection(mekoHome?: string): MekoTokenJson | null {
  try {
    const env = { ...process.env };
    if (mekoHome) {
      env.MEKO_HOME = mekoHome;
    }
    const raw = execFileSync("meko", ["token", "--json"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
    return JSON.parse(raw) as MekoTokenJson;
  } catch {
    return null;
  }
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const mekoHome = overrides.mekoHome ?? detectMekoHome();
  const envUrl = overrides.mekoMcpUrl ?? process.env.MEKO_MCP_URL;
  const envToken = overrides.mekoToken ?? process.env.MEKO_TOKEN ?? process.env.MEKO_API_KEY;

  let localInfo: MekoTokenJson | null = null;
  if (!envUrl || !envToken) {
    localInfo = readLocalMekoConnection(mekoHome);
  }

  const mekoMcpUrl = envUrl ?? localInfo?.mcp_url ?? "http://127.0.0.1:7777/mcp";
  const mekoToken = envToken ?? localInfo?.token ?? "";
  const mekoWebUrl = overrides.mekoWebUrl ?? process.env.MEKO_WEB_URL ?? localInfo?.web_url ?? "http://127.0.0.1:7777";

  if (!mekoToken) {
    throw new Error(
      "No Meko token found. Start local Meko (`meko start`) or set MEKO_MCP_URL and MEKO_TOKEN (for Meko Cloud).",
    );
  }

  const rawProvider = (overrides.llmProvider ?? process.env.LLM_PROVIDER ?? "deterministic").toLowerCase();
  const llmProvider: LlmProvider =
    rawProvider === "openai" || rawProvider === "anthropic" ? rawProvider : "deterministic";

  return {
    mekoMcpUrl,
    mekoToken,
    mekoWebUrl,
    mekoHome,
    datapackName: overrides.datapackName ?? process.env.INCIDENTMESH_DATAPACK ?? "incidentmesh-prod",
    llmProvider,
    openaiApiKey: overrides.openaiApiKey ?? process.env.OPENAI_API_KEY,
    openaiBaseUrl: overrides.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    openaiModel: overrides.openaiModel ?? process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    anthropicApiKey: overrides.anthropicApiKey ?? process.env.ANTHROPIC_API_KEY,
    anthropicModel: overrides.anthropicModel ?? process.env.ANTHROPIC_MODEL ?? "claude-3-5-haiku-latest",
  };
}
