#!/usr/bin/env node
/**
 * Minimal Interactive CLI for `chord-harness-lemmascript`
 *
 * Connects `ChordHarness` to an OpenAI/DeepSeek-compatible Chat Completions endpoint
 * (or `--mock` offline mode) over a real workspace directory with optional durable JSONL
 * session persistence and live Chord profile reload slash commands:
 *   /ro on|off        - toggle read-only guardrail live (session-store stays tied)
 *   /model <name>     - swap LLM model live (session-store stays tied)
 *   /deny <tool>      - add a tool to the monotonic denylist live
 *   /allow <tool>     - remove a tool from the denylist live
 *   /compact <text>   - append a verified compaction barrier
 *   /history          - inspect model-visible derived messages
 *   /status           - inspect active World generation, tools, guards & session state
 *   /help             - show commands
 *   /quit | /exit     - dispose cleanly and exit
 */

import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { defineModule, type ModuleDef } from "chord-lemmascript";

import {
  ChordHarness,
  createOpenAICompatibleLlmModule,
  toolsSpace,
  type HarnessProfile,
  type HarnessServices,
  type LlmRequest,
  type LlmResponse,
} from "./index.ts";

export interface CliOptions {
  readonly workspaceRoot: string;
  readonly sessionId: string;
  readonly sessionFilePath?: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly reasoningEffort?: string;
  readonly readOnly: boolean;
  readonly maxSteps: number;
  readonly maxRetries: number;
  readonly mock: boolean;
  readonly help: boolean;
}

export interface CliCommandResult {
  readonly output: string;
  readonly exit?: boolean;
}

export const CLI_HELP_TEXT = [
  "Usage: npm run cli -- [options]",
  "",
  "Options:",
  "  --workspace <dir>     Workspace root directory (default: cwd)",
  "  --session <file>      JSONL session log file for durable resume across restarts",
  "  --session-id <id>     Logical session identifier (default: cli-session)",
  "  --model <name>        Model name (default: $CHORD_MODEL or deepseek-flash)",
  "  --base-url <url>      OpenAI-compatible base URL (default: $CHORD_BASE_URL or https://api.deepseek.com)",
  "  --api-key-env <ENV>   Env var holding API key (default: DEEPSEEK_API_KEY)",
  "  --reasoning-effort <v> Optional reasoning_effort for Chat Completions (e.g. none)",
  "  --read-only           Start in read-only mode (default)",
  "  --rw, --writable      Start with write_file enabled",
  "  --max-steps <n>       Max LLM/tool steps per turn (default: 8)",
  "  --mock                Run offline with a deterministic local tool-calling mock model",
  "  --help, -h            Show this help",
  "",
  "Interactive slash commands (all reloads keep session-store & workspace-fs tied):",
  "  /ro on|off            Toggle read-only guardrail live",
  "  /model <name>         Swap LLM model live",
  "  /deny <tool>          Add tool to monotonic denylist live",
  "  /allow <tool>         Remove tool from denylist live",
  "  /compact <summary>    Append verified compaction barrier",
  "  /history              Show derived model-visible messages",
  "  /status               Show active World gen, policy, tools & session counts",
  "  /help                 Show slash commands",
  "  /quit | /exit         Dispose harness cleanly and exit",
].join("\n");

export function parseCliArgs(argv: readonly string[], cwd = process.cwd(), env = process.env): CliOptions {
  let workspaceRoot = cwd;
  let sessionId = "cli-session";
  let sessionFilePath: string | undefined;
  let model = env.CHORD_MODEL ?? "deepseek-flash";
  let baseUrl = env.CHORD_BASE_URL ?? "https://api.deepseek.com";
  let apiKeyEnv = "DEEPSEEK_API_KEY";
  let reasoningEffort: string | undefined = env.CHORD_REASONING_EFFORT;
  let explicitReasoningEffort = false;
  let readOnly = true;
  let maxSteps = 8;
  const maxRetries = 2;
  let mock = false;
  let help = false;

  const takeValue = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--help":
      case "-h":
        help = true;
        break;
      case "--workspace":
        workspaceRoot = resolve(cwd, takeValue(i++, arg));
        break;
      case "--session":
        sessionFilePath = resolve(cwd, takeValue(i++, arg));
        break;
      case "--session-id":
        sessionId = takeValue(i++, arg);
        break;
      case "--model":
        model = takeValue(i++, arg);
        break;
      case "--base-url":
        baseUrl = takeValue(i++, arg);
        break;
      case "--api-key-env":
        apiKeyEnv = takeValue(i++, arg);
        break;
      case "--reasoning-effort":
        reasoningEffort = takeValue(i++, arg);
        explicitReasoningEffort = true;
        break;
      case "--read-only":
        readOnly = true;
        break;
      case "--rw":
      case "--writable":
        readOnly = false;
        break;
      case "--max-steps": {
        const raw = takeValue(i++, arg);
        const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid --max-steps value: ${raw}`);
        }
        maxSteps = parsed;
        break;
      }
      case "--mock":
        mock = true;
        break;
      default:
        throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!explicitReasoningEffort && reasoningEffort === undefined) {
    try {
      if (new URL(baseUrl).hostname === "api.openai.com" && env.OPENAI_REASONING_EFFORT) {
        reasoningEffort = env.OPENAI_REASONING_EFFORT;
      }
    } catch {
      // Leave invalid URL handling to runtime fetch.
    }
  }

  return {
    workspaceRoot,
    sessionId,
    sessionFilePath,
    model,
    baseUrl,
    apiKeyEnv,
    reasoningEffort,
    readOnly,
    maxSteps,
    maxRetries,
    mock,
    help,
  };
}

function createInteractiveMockModule(
  model: string,
): ModuleDef<HarnessServices, readonly [], { model: string }> {
  let callSeq = 0;
  return defineModule<HarnessServices, readonly [], { model: string }>({
    id: "llm",
    version: model,
    provides: ["llm"],
    config: { model },
    acquire(ctx, _deps, cfg) {
      return {
        services: {
          llm: {
            model: cfg.model,
            acquiredGen: ctx.generation,
            async complete(req: LlmRequest): Promise<LlmResponse> {
              const last = req.messages[req.messages.length - 1];
              if (last?.kind === "tool_result") {
                return {
                  content: `[${cfg.model}@gen${req.worldGen}] Tool ${last.toolName} (#${last.toolCallId}) returned:\n${last.content}`,
                  toolCalls: [],
                };
              }
              const text = last?.content ?? "";
              const writeMatch = text.match(/^write\s+(\S+)\s+([\s\S]+)$/i);
              if (writeMatch) {
                callSeq++;
                return {
                  content: `Attempting write_file on ${writeMatch[1]}`,
                  toolCalls: [
                    {
                      id: `mock_call_${callSeq}`,
                      name: "write_file",
                      args: { path: writeMatch[1]!, content: writeMatch[2]! },
                    },
                  ],
                };
              }
              const readMatch = text.match(/^read\s+(\S+)$/i);
              if (readMatch) {
                callSeq++;
                return {
                  content: `Reading ${readMatch[1]}`,
                  toolCalls: [{ id: `mock_call_${callSeq}`, name: "read_file", args: { path: readMatch[1]! } }],
                };
              }
              if (/\blist\b|\bfiles\b/i.test(text)) {
                callSeq++;
                return {
                  content: "Listing workspace files",
                  toolCalls: [{ id: `mock_call_${callSeq}`, name: "list_dir", args: { path: "." } }],
                };
              }
              return {
                content: `[${cfg.model}@gen${req.worldGen}] Echo: ${text} (try "list", "read <path>", or "write <path> <text>")`,
                toolCalls: [],
              };
            },
          },
        },
      };
    },
  });
}

export interface CliController {
  readonly harness: ChordHarness;
  getProfile(): HarnessProfile;
  boot(): Promise<string>;
  handleLine(rawLine: string): Promise<CliCommandResult>;
  dispose(): Promise<void>;
}

export function createCliController(options: CliOptions): CliController {
  let profile: HarnessProfile = {
    sessionId: options.sessionId,
    sessionFilePath: options.sessionFilePath,
    workspaceRoot: options.workspaceRoot,
    model: options.model,
    readOnly: options.readOnly,
    deniedTools: [],
    maxSteps: options.maxSteps,
    maxRetries: options.maxRetries,
    enableWriteTools: true,
    enableRedactor: true,
    includeSubagentRealm: false,
  };

  const harness = new ChordHarness({
    llmModuleFactory: (p) =>
      options.mock
        ? createInteractiveMockModule(p.model)
        : createOpenAICompatibleLlmModule<HarnessServices>(
            {
              model: p.model,
              baseUrl: options.baseUrl,
              apiKeyEnv: options.apiKeyEnv,
              ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
            },
            p.model,
          ),
  });

  const formatStatus = (): string => {
    const world = harness.snapshot();
    const policy = world.service("turnPolicy");
    const store = world.service("sessionStore");
    const tools = world
      .space(toolsSpace)
      .winners()
      .map((w) => w.key);
    return [
      `worldGen     : ${world.generation}`,
      `model        : ${profile.model}${options.mock ? " (mock)" : ` (${options.baseUrl})`}`,
      `readOnly     : ${policy.readOnly}`,
      `deniedTools  : [${(profile.deniedTools ?? []).join(", ")}]`,
      `tools        : [${tools.join(", ")}]`,
      `sessionStore : id=${store.sessionId} acquiredGen=${store.acquiredGen} events=${store.events().length} derived=${store.deriveMessages().length} attempts=${store.attemptCount()}${store.filePath ? ` file=${store.filePath}` : " (in-memory)"}`,
    ].join("\n");
  };

  const applyReload = async (next: HarnessProfile, label: string): Promise<CliCommandResult> => {
    const res = await harness.reloadProfile(next);
    if (!res.ok) {
      return { output: `Reload rejected (${res.stage}): ${res.reason ?? "unknown"}` };
    }
    profile = next;
    return {
      output: `${label} -> gen=${res.generation} | retained=[${res.retained.join(", ")}] | acquired=[${res.acquired.join(", ")}]`,
    };
  };

  return {
    harness,
    getProfile: () => profile,

    async boot(): Promise<string> {
      const res = await harness.boot(profile);
      if (!res.ok) {
        throw new Error(`Failed to boot harness (${res.stage}): ${res.reason ?? "unknown"}`);
      }
      return [
        `chord-harness-lemmascript CLI (gen=${res.generation}, model=${profile.model}, readOnly=${profile.readOnly}${options.mock ? ", mock" : ""})`,
        `workspace: ${profile.workspaceRoot}`,
        profile.sessionFilePath ? `session  : ${profile.sessionFilePath} (resumed ${harness.snapshot().service("sessionStore").events().length} events)` : "session  : in-memory",
        `Type a prompt or /help for live Chord reload commands.`,
      ].join("\n");
    },

    async handleLine(rawLine: string): Promise<CliCommandResult> {
      const line = rawLine.trim();
      if (line === "") return { output: "" };

      if (line.startsWith("/")) {
        const spaceIdx = line.search(/\s/);
        const cmd = spaceIdx === -1 ? line : line.slice(0, spaceIdx);
        const arg = spaceIdx === -1 ? "" : line.slice(spaceIdx).trim();

        switch (cmd) {
          case "/quit":
          case "/exit":
            return { output: "Disposing harness and exiting.", exit: true };
          case "/help":
            return { output: CLI_HELP_TEXT };
          case "/status":
            return { output: formatStatus() };
          case "/history": {
            const msgs = harness.snapshot().service("sessionStore").deriveMessages();
            if (msgs.length === 0) return { output: "(no derived messages)" };
            return {
              output: msgs
                .map((m) => {
                  const tag = m.toolName
                    ? `${m.kind}:${m.toolName}${m.toolCallId ? `#${m.toolCallId}` : ""}`
                    : m.kind;
                  return `[seq=${m.seq} ${tag}] ${m.content}`;
                })
                .join("\n"),
            };
          }
          case "/ro": {
            const mode = arg.toLowerCase();
            if (mode !== "on" && mode !== "off") return { output: "Usage: /ro on|off" };
            return applyReload({ ...profile, readOnly: mode === "on" }, `readOnly=${mode === "on"}`);
          }
          case "/model": {
            if (arg === "") return { output: "Usage: /model <name>" };
            return applyReload({ ...profile, model: arg }, `model=${arg}`);
          }
          case "/deny": {
            if (arg === "") return { output: "Usage: /deny <tool>" };
            const current = profile.deniedTools ?? [];
            const nextDenied = current.includes(arg) ? [...current] : [...current, arg];
            return applyReload({ ...profile, deniedTools: nextDenied }, `deniedTools=[${nextDenied.join(", ")}]`);
          }
          case "/allow": {
            if (arg === "") return { output: "Usage: /allow <tool>" };
            const nextDenied = (profile.deniedTools ?? []).filter((t) => t !== arg);
            return applyReload({ ...profile, deniedTools: nextDenied }, `deniedTools=[${nextDenied.join(", ")}]`);
          }
          case "/compact": {
            if (arg === "") return { output: "Usage: /compact <summary>" };
            const store = harness.snapshot().service("sessionStore");
            const before = store.deriveMessages().length;
            harness.compact(arg);
            const after = store.deriveMessages().length;
            return { output: `Compacted derived history: ${before} -> ${after} message(s).` };
          }
          default:
            return { output: `Unknown command: ${cmd}. Type /help for available commands.` };
        }
      }

      const turn = await harness.runTurn(line);
      const lines: string[] = [];
      for (const tc of turn.toolCallsExecuted) {
        const status = tc.allowed ? "allowed" : "denied";
        const preview = tc.output.length > 200 ? `${tc.output.slice(0, 200)}...` : tc.output;
        lines.push(`  [tool ${tc.name}#${tc.id} ${status}] ${preview}`);
      }
      lines.push(turn.finalContent);
      lines.push(`(turn=${turn.turnId} gen=${turn.pinnedWorldGen} ro=${turn.pinnedReadOnly} steps=${turn.steps} retries=${turn.attempts})`);
      return { output: lines.join("\n") };
    },

    async dispose(): Promise<void> {
      await harness.dispose();
    },
  };
}

export async function runInteractiveCli(argv: readonly string[]): Promise<void> {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(CLI_HELP_TEXT);
    return;
  }

  const controller = createCliController(opts);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Subscribe before boot so input arriving during a turn stays queued in order.
  const lines = rl[Symbol.asyncIterator]();
  let disposed = false;
  const shutdown = async () => {
    if (disposed) return;
    disposed = true;
    rl.close();
    await controller.dispose();
  };
  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });

  try {
    console.log(await controller.boot());
    while (!disposed) {
      if (process.stdin.isTTY) {
        rl.setPrompt(`\n[gen=${controller.harness.snapshot().generation}${controller.getProfile().readOnly ? " RO" : " RW"}]> `);
        rl.prompt();
      }
      const { done, value: line } = await lines.next();
      if (done) break;
      try {
        const res = await controller.handleLine(line);
        if (res.output) console.log(res.output);
        if (res.exit) break;
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await shutdown();
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runInteractiveCli(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
