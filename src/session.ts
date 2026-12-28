/**
 * Tied Append-Only Session Store Module (`chord-harness-lemmascript`)
 *
 * Stateful Chord resource that stays **tied** across live tool, prompt, guardrail, and
 * model reloads. Supports both fast in-memory operation (default) and optional durable
 * JSONL file backing (`filePath?: string`).
 *
 * Every log mutation and model-history projection executes through the Dafny-verified
 * functions in `src/harness_kernel.ts` (`appendSessionEvent`, `deriveMessages`, `countAttempts`).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { defineModule, type ModuleDef } from "chord-lemmascript";

import {
  appendSessionEvent,
  areToolCallsPaired,
  countAttempts,
  deriveMessages,
  type ModelMessage,
  type SessionEvent,
  type SessionEventKind,
} from "./harness_kernel.ts";

export interface SessionStoreConfig {
  readonly sessionId: string;
  readonly filePath?: string;
}

export interface SessionStoreService {
  readonly sessionId: string;
  readonly filePath?: string;
  readonly acquiredGen: number;
  readonly closed: boolean;
  events(): readonly SessionEvent[];
  maxTurnId(): number;
  deriveMessages(): readonly ModelMessage[];
  attemptCount(): number;
  append(
    kind: SessionEventKind,
    turnId: number,
    worldGen: number,
    role: string,
    content: string,
    toolName?: string,
    toolCallId?: string,
  ): SessionEvent;
}

export interface SessionLifecycleObserver {
  onAcquire?(gen: number, sessionId: string): void;
  onRelease?(gen: number, sessionId: string): void;
}

const VALID_EVENT_KINDS: ReadonlySet<string> = new Set<SessionEventKind>([
  "turn_start",
  "user",
  "assistant",
  "assistant_attempt",
  "tool_call",
  "tool_result",
  "compaction",
  "turn_end",
]);

function parseJsonlEvents(filePath: string, raw: string): SessionEvent[] {
  const text = raw.trim();
  if (text === "") return [];
  const lines = text.split("\n");
  const events: SessionEvent[] = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = JSON.parse(lines[i]!) as Partial<SessionEvent>;
    if (parsed.seq !== i) {
      throw new Error(`Corrupt JSONL session log at ${filePath}:${i + 1} (expected seq ${i}, got ${parsed.seq})`);
    }
    if (typeof parsed.kind !== "string" || !VALID_EVENT_KINDS.has(parsed.kind)) {
      throw new Error(`Corrupt JSONL session log at ${filePath}:${i + 1} (invalid kind ${JSON.stringify(parsed.kind)})`);
    }
    events.push({
      seq: parsed.seq,
      kind: parsed.kind as SessionEventKind,
      turnId: parsed.turnId ?? 0,
      worldGen: parsed.worldGen ?? 0,
      role: parsed.role ?? "",
      content: parsed.content ?? "",
      toolName: parsed.toolName ?? "",
      toolCallId: typeof parsed.toolCallId === "string" ? parsed.toolCallId : "",
    });
    // Upgrade pre-ID pairs in memory using the serializer's stable fallback.
    const prev = events[i - 1];
    const ev = events[i]!;
    if (
      prev?.kind === "tool_call" && ev.kind === "tool_result" &&
      prev.toolCallId === "" && ev.toolCallId === "" &&
      prev.toolName === ev.toolName && prev.turnId === ev.turnId
    ) {
      prev.toolCallId = ev.toolCallId = `legacy_call_${prev.seq}`;
    }
  }
  // The pairing preservation theorem assumes a paired initial history.
  if (!areToolCallsPaired(deriveMessages(events))) {
    throw new Error(`Unpaired tool call or result in JSONL session log at ${filePath}`);
  }
  return events;
}

export function createSessionStoreModule<Services extends { sessionStore: SessionStoreService }>(
  config: SessionStoreConfig,
  observer?: SessionLifecycleObserver,
  version = "1",
): ModuleDef<Services, readonly [], SessionStoreConfig> {
  return defineModule<Services, readonly [], SessionStoreConfig>({
    id: "session-store",
    version,
    provides: ["sessionStore"],
    config,
    acquire(ctx, _deps, cfg) {
      const raw = cfg.filePath && existsSync(cfg.filePath) ? readFileSync(cfg.filePath, "utf8") : "";
      let log: SessionEvent[] = cfg.filePath ? parseJsonlEvents(cfg.filePath, raw) : [];
      let separator = log.length > 0 && !raw.endsWith("\n") ? "\n" : "";
      if (cfg.filePath) {
        mkdirSync(dirname(cfg.filePath), { recursive: true });
      }
      let isClosed = false;
      observer?.onAcquire?.(ctx.generation, cfg.sessionId);

      const service: SessionStoreService = {
        sessionId: cfg.sessionId,
        filePath: cfg.filePath,
        acquiredGen: ctx.generation,
        get closed() {
          return isClosed;
        },
        events() {
          return log;
        },
        maxTurnId() {
          let max = 0;
          for (const ev of log) {
            if (ev.turnId > max) max = ev.turnId;
          }
          return max;
        },
        deriveMessages() {
          return deriveMessages(log);
        },
        attemptCount() {
          return countAttempts(log);
        },
        append(kind, turnId, worldGen, role, content, toolName = "", toolCallId = "") {
          if (isClosed) {
            throw new Error(`SessionStore "${cfg.sessionId}" (gen ${ctx.generation}) is closed`);
          }
          const next = appendSessionEvent(log, kind, turnId, worldGen, role, content, toolName, toolCallId);
          const ev = next[next.length - 1]!;
          if (cfg.filePath) {
            appendFileSync(cfg.filePath, `${separator}${JSON.stringify(ev)}\n`, "utf8");
            separator = "";
          }
          log = next;
          return ev;
        },
      };

      return {
        services: { sessionStore: service } as Partial<Services>,
        release() {
          isClosed = true;
          observer?.onRelease?.(ctx.generation, cfg.sessionId);
        },
      };
    },
  });
}
