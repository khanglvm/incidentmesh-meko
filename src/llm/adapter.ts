import type { AppConfig } from "../config.js";

export interface ReasoningPrompt {
  role: "triage" | "debugger" | "runbook";
  system: string;
  user: string;
  fallbackOutput: string;
}

export interface ReasoningResponse {
  text: string;
  provider: "deterministic" | "openai" | "anthropic";
  estimatedPromptTokens: number;
  estimatedCompletionTokens: number;
}

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export class ReasoningEngine {
  private readonly config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
  }

  async complete(prompt: ReasoningPrompt): Promise<ReasoningResponse> {
    const promptTokens = estimateTokens(`${prompt.system}\n${prompt.user}`);

    if (this.config.llmProvider === "openai" && this.config.openaiApiKey) {
      const res = await fetch(`${this.config.openaiBaseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.openaiApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.config.openaiModel,
          temperature: 0.1,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const text = data.choices?.[0]?.message?.content?.trim() || prompt.fallbackOutput;
        return {
          text,
          provider: "openai",
          estimatedPromptTokens: data.usage?.prompt_tokens ?? promptTokens,
          estimatedCompletionTokens: data.usage?.completion_tokens ?? estimateTokens(text),
        };
      }
    }

    if (this.config.llmProvider === "anthropic" && this.config.anthropicApiKey) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": this.config.anthropicApiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: this.config.anthropicModel,
          max_tokens: 700,
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as {
          content?: Array<{ text?: string }>;
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        const text = data.content?.[0]?.text?.trim() || prompt.fallbackOutput;
        return {
          text,
          provider: "anthropic",
          estimatedPromptTokens: data.usage?.input_tokens ?? promptTokens,
          estimatedCompletionTokens: data.usage?.output_tokens ?? estimateTokens(text),
        };
      }
    }

    return {
      text: prompt.fallbackOutput,
      provider: "deterministic",
      estimatedPromptTokens: promptTokens,
      estimatedCompletionTokens: estimateTokens(prompt.fallbackOutput),
    };
  }
}
