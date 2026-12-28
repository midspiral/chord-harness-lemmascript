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
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export const DEFAULT_TOOL_PARAMETERS: Readonly<Record<string, unknown>> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

export interface OpenAIToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface OpenAIChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_calls?: readonly OpenAIToolCall[];
  readonly tool_call_id?: string;
}

export interface OpenAIToolDefinition {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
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
  readonly reasoningEffort?: string;
  readonly timeoutMs?: number;
}

/**
 * Convert derived kernel `ModelMessage[]` into OpenAI/DeepSeek Chat Completions
 * `messages[]`, preserving paired `assistant.tool_calls` and `role: "tool"`
 * (`tool_call_id`) transcripts across multi-tool turns, retries, compactions, and
 * JSONL session restarts.
 */
export function serializeOpenAIMessages(
  systemPrompt: string,
  messages: readonly ModelMessage[],
): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = [];
  if (systemPrompt !== "") {
    out.push({ role: "system", content: systemPrompt });
  }

  let i = 0;
  while (i < messages.length) {
    const m = messages[i]!;
    if (m.kind === "compaction") {
      const summaryBlock = `[Conversation summary]\n${m.content}`;
      if (out.length === 1 && out[0]!.role === "system") {
        out[0] = { role: "system", content: `${out[0]!.content}\n\n${summaryBlock}` };
      } else {
        out.push({ role: "system", content: summaryBlock });
      }
      i++;
      continue;
    }
    if (m.kind === "user") {
      out.push({ role: "user", content: m.content });
      i++;
      continue;
    }
    if (m.kind === "assistant") {
      const toolCalls: OpenAIToolCall[] = [];
      const toolResults: OpenAIChatMessage[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j]!.kind === "tool_call") {
        const callMsg = messages[j]!;
        const callId = callMsg.toolCallId !== "" ? callMsg.toolCallId : `legacy_call_${callMsg.seq}`;
        toolCalls.push({
          id: callId,
          type: "function",
          function: {
            name: callMsg.toolName,
            arguments: callMsg.content !== "" ? callMsg.content : "{}",
          },
        });
        if (j + 1 < messages.length && messages[j + 1]!.kind === "tool_result") {
          const resMsg = messages[j + 1]!;
          const resCallId = resMsg.toolCallId !== "" ? resMsg.toolCallId : callId;
          toolResults.push({
            role: "tool",
            tool_call_id: resCallId,
            content: resMsg.content,
          });
          j += 2;
        } else {
          j += 1;
        }
      }
      if (toolCalls.length > 0) {
        out.push({
          role: "assistant",
          content: m.content === "" ? null : m.content,
          tool_calls: toolCalls,
        });
        for (const tr of toolResults) {
          out.push(tr);
        }
        i = j;
      } else {
        out.push({ role: "assistant", content: m.content });
        i++;
      }
      continue;
    }
    if (m.kind === "tool_call") {
      const toolCalls: OpenAIToolCall[] = [];
      const toolResults: OpenAIChatMessage[] = [];
      let j = i;
      while (j < messages.length && messages[j]!.kind === "tool_call") {
        const callMsg = messages[j]!;
        const callId = callMsg.toolCallId !== "" ? callMsg.toolCallId : `legacy_call_${callMsg.seq}`;
        toolCalls.push({
          id: callId,
          type: "function",
          function: {
            name: callMsg.toolName,
            arguments: callMsg.content !== "" ? callMsg.content : "{}",
          },
        });
        if (j + 1 < messages.length && messages[j + 1]!.kind === "tool_result") {
          const resMsg = messages[j + 1]!;
          const resCallId = resMsg.toolCallId !== "" ? resMsg.toolCallId : callId;
          toolResults.push({
            role: "tool",
            tool_call_id: resCallId,
            content: resMsg.content,
          });
          j += 2;
        } else {
          j += 1;
        }
      }
      out.push({ role: "assistant", content: null, tool_calls: toolCalls });
      for (const tr of toolResults) {
        out.push(tr);
      }
      i = j;
      continue;
    }
    if (m.kind === "tool_result") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId !== "" ? m.toolCallId : `legacy_call_${m.seq}`,
        content: m.content,
      });
      i++;
      continue;
    }
    i++;
  }

  return out;
}

/**
 * Parse OpenAI/DeepSeek `choices[0].message.tool_calls` safely.
 * Malformed or non-object JSON arguments are surfaced via `parseError` instead of crashing
 * the turn so the harness can record a paired error result and let the model recover.
 */
export function parseOpenAIToolCalls(rawCalls: unknown): ToolCallRequest[] {
  if (!Array.isArray(rawCalls)) return [];
  const parsed: ToolCallRequest[] = [];
  for (const item of rawCalls) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const name = typeof rec.function?.name === "string" ? rec.function.name.trim() : "";
    if (name === "") continue;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const rawArgs =
      typeof rec.function?.arguments === "string"
        ? rec.function.arguments
        : rec.function?.arguments === undefined || rec.function?.arguments === null
          ? "{}"
          : JSON.stringify(rec.function.arguments);
    const trimmedArgs = rawArgs.trim() === "" ? "{}" : rawArgs;
    try {
      const obj = JSON.parse(trimmedArgs);
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
        parsed.push({
          id,
          name,
          args: {},
          rawArguments: rawArgs,
          parseError: "Tool arguments must be a JSON object",
        });
      } else {
        parsed.push({
          id,
          name,
          args: obj as Record<string, unknown>,
          rawArguments: trimmedArgs,
        });
      }
    } catch (err) {
      parsed.push({
        id,
        name,
        args: {},
        rawArguments: rawArgs,
        parseError: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return parsed;
}

/**
 * Zero-dependency OpenAI/DeepSeek-compatible HTTP Chat Completions adapter with full
 * function-tool calling support (`tools`, `tool_calls`, and `role: "tool"` replay).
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
          const headers: Record<string, string> = {
            "content-type": "application/json",
          };
          if (cfg.apiKeyEnv !== "") {
            const apiKey = process.env[cfg.apiKeyEnv];
            if (!apiKey) {
              throw new Error(`Missing API key environment variable: ${cfg.apiKeyEnv}`);
            }
            headers.authorization = `Bearer ${apiKey}`;
          }
          const messages = serializeOpenAIMessages(req.systemPrompt, req.messages);
          const tools: OpenAIToolDefinition[] = req.tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters ?? DEFAULT_TOOL_PARAMETERS,
            },
          }));
          const payload: Record<string, unknown> = {
            model: cfg.model,
            messages,
          };
          // DeepSeek thinking mode requires replaying reasoning_content with tools.
          // Keep the durable transcript portable across model switches.
          if (new URL(cfg.baseUrl).hostname === "api.deepseek.com") {
            payload.thinking = { type: "disabled" };
          }
          if (typeof cfg.reasoningEffort === "string" && cfg.reasoningEffort !== "") {
            payload.reasoning_effort = cfg.reasoningEffort;
          }
          if (tools.length > 0) {
            payload.tools = tools;
            payload.tool_choice = "auto";
          }
          const res = await fetch(`${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: typeof cfg.timeoutMs === "number" ? AbortSignal.timeout(cfg.timeoutMs) : undefined,
          });
          if (!res.ok) {
            throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
          }
          const body = (await res.json()) as {
            choices?: Array<{
              message?: {
                content?: string | null;
                tool_calls?: unknown;
              };
            }>;
          };
          const msg = body.choices?.[0]?.message;
          if (!msg) {
            throw new Error("LLM HTTP response missing choices[0].message");
          }
          return {
            content: typeof msg.content === "string" ? msg.content : "",
            toolCalls: parseOpenAIToolCalls(msg.tool_calls),
          };
        },
      };
      return { services: { llm: adapter } as Partial<Services> };
    },
  });
}
