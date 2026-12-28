/**
 * Swappable LLM Adapter Seam (`chord-harness-lemmascript`)
 *
 * Ships with:
 *   1. `ScriptedLlmAdapter`: deterministic offline adapter for demos, unit tests, and live MBT.
 *   2. `createOpenAICompatibleLlmModule`: optional zero-dependency HTTP adapter using Node's
 *      built-in `fetch` for DeepSeek / OpenAI-compatible Chat Completions endpoints.
 */

import { defineModule, type ModuleDef } from "chord-lemmascript";

import type { ModelMessage } from "./harness_kernel.ts";
import type { ToolCallRequest } from "./tools.ts";

export interface LlmToolSchema {
  readonly name: string;
  readonly description: string;
  readonly access: "read" | "write";
}

export interface LlmRequest {
  readonly model: string;
  readonly worldGen: number;
  readonly systemPrompt: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly LlmToolSchema[];
}

export interface LlmResponse {
  readonly content: string;
  readonly toolCalls: readonly ToolCallRequest[];
}

export interface LlmAdapterService {
  readonly model: string;
  readonly acquiredGen: number;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export type ScriptedStep =
  | { readonly kind: "response"; readonly content: string; readonly toolCalls?: readonly ToolCallRequest[] }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "fn"; readonly run: (req: LlmRequest) => LlmResponse | Promise<LlmResponse> };

export function createScriptedLlmModule<Services extends { llm: LlmAdapterService }>(
  model: string,
  script: readonly ScriptedStep[],
  recordedRequests?: LlmRequest[],
  version = "1",
): ModuleDef<Services, readonly [], { model: string }> {
  let cursor = 0;
  return defineModule<Services, readonly [], { model: string }>({
    id: "llm",
    version,
    provides: ["llm"],
    config: { model },
    acquire(ctx, _deps, cfg) {
      const adapter: LlmAdapterService = {
        model: cfg.model,
        acquiredGen: ctx.generation,
        async complete(req) {
          recordedRequests?.push(req);
          const step = script[cursor++];
          if (!step) {
            return { content: `[${cfg.model}@gen${ctx.generation}] done`, toolCalls: [] };
          }
          if (step.kind === "error") {
            throw new Error(step.message);
          }
          if (step.kind === "fn") {
            return await step.run(req);
          }
          return { content: step.content, toolCalls: step.toolCalls ?? [] };
        },
      };
      return { services: { llm: adapter } as Partial<Services> };
    },
  });
}

export interface HttpLlmConfig {
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
}

/**
 * Optional zero-dependency OpenAI/DeepSeek-compatible HTTP adapter.
 * Reads the API key from `process.env[config.apiKeyEnv]` at request time (never stored in `config`).
 */
export function createOpenAICompatibleLlmModule<Services extends { llm: LlmAdapterService }>(
  config: HttpLlmConfig,
  version = "1",
): ModuleDef<Services, readonly [], HttpLlmConfig> {
  return defineModule<Services, readonly [], HttpLlmConfig>({
    id: "llm",
    version,
    provides: ["llm"],
    config,
    acquire(ctx, _deps, cfg) {
      const adapter: LlmAdapterService = {
        model: cfg.model,
        acquiredGen: ctx.generation,
        async complete(req) {
          const apiKey = process.env[cfg.apiKeyEnv];
          if (!apiKey) {
            throw new Error(`Missing API key environment variable: ${cfg.apiKeyEnv}`);
          }
          const messages = [
            { role: "system", content: req.systemPrompt },
            ...req.messages.map((m) => ({
              role: m.role === "tool" ? "user" : m.role,
              content: m.toolName ? `[tool:${m.toolName}] ${m.content}` : m.content,
            })),
          ];
          const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ model: cfg.model, messages }),
          });
          if (!res.ok) {
            throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
          }
          const body = (await res.json()) as {
            choices?: Array<{ message?: { content?: string | null } }>;
          };
          return {
            content: body.choices?.[0]?.message?.content ?? "",
            toolCalls: [],
          };
        },
      };
      return { services: { llm: adapter } as Partial<Services> };
    },
  });
}
