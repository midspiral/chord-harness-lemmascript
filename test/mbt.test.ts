/**
 * Live Model-Based Testing (`runQuintMBT`) for `chord-harness-lemmascript`
 *
 * Replays 60 adversarial Quint traces of `specs/harness.qnt` directly against a real
 * async `ChordHarness` running on `chord-lemmascript` (installed from GitHub) with:
 *   - real temp workspace directory & real `read_file` / `write_file` disk operations,
 *   - real `chord.run()` turn pinning across concurrent `reloadProfile(..., { waitForDrain: false })`,
 *   - real tied `SessionStore` log & `deriveMessages()` projection,
 *   - real model retry attempts & compaction barriers.
 *
 * Zero driver shadow state: every projected field is read directly from `harness.snapshot()`,
 * `harness.inspectTurnState()`, `sessionStore.events()`, and `sessionStore.deriveMessages()`.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defineModule } from "chord-lemmascript";

import {
  areToolCallsPaired,
  ChordHarness,
  type HarnessProfile,
  type HarnessServices,
  type LlmAdapterService,
  type LlmResponse,
  type SessionEvent,
  type TurnExecutionResult,
} from "../src/index.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");
const LQ_ROOT = process.env.LEMMASCRIPT_QUINT_ROOT ?? resolve(REPO_ROOT, "../lemmascript-quint");

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(v: T): void;
  reject(err: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ProjectedState {
  activeWorldGen: number;
  activeReadOnly: boolean;
  sessionStoreGen: number;
  turnPhase: string;
  pinnedTurnGen: number;
  pinnedReadOnly: boolean;
  turnCount: number;
  stepsInTurn: number;
  log: SessionEvent[];
  derivedKinds: string[];
  attemptCount: number;
}

function sliceCompactionKinds(events: Array<{ kind: string }>): string[] {
  let lastComp = -1;
  for (let i = 0; i < events.length; i++) {
    if (events[i]!.kind === "compaction") lastComp = i;
  }
  const tail = lastComp < 0 ? events : events.slice(lastComp);
  return tail
    .map((e) => e.kind)
    .filter((k) => k === "user" || k === "assistant" || k === "tool_call" || k === "tool_result" || k === "compaction");
}

function extractSpecState(s: Record<string, unknown>): ProjectedState {
  const st = s.st as {
    activeWorldGen: number;
    activeReadOnly: boolean;
    sessionStoreGen: number;
    turnPhase: string;
    pinnedTurnGen: number;
    pinnedReadOnly: boolean;
    turnCount: number;
    stepsInTurn: number;
    log: SessionEvent[];
  };
  return {
    activeWorldGen: Number(st.activeWorldGen),
    activeReadOnly: Boolean(st.activeReadOnly),
    sessionStoreGen: Number(st.sessionStoreGen),
    turnPhase: String(st.turnPhase),
    pinnedTurnGen: Number(st.pinnedTurnGen),
    pinnedReadOnly: Boolean(st.pinnedReadOnly),
    turnCount: Number(st.turnCount),
    stepsInTurn: Number(st.stepsInTurn),
    log: st.log,
    derivedKinds: sliceCompactionKinds(st.log),
    attemptCount: st.log.filter((e) => e.kind === "assistant_attempt").length,
  };
}

test("Live Quint MBT: 60 adversarial traces of specs/harness.qnt against real async ChordHarness", async () => {
  const { runQuintMBT } = await import(resolve(LQ_ROOT, "dist/connect.js"));

  let totalTurns = 0;
  let totalReloads = 0;
  let totalAttempts = 0;
  let totalToolSteps = 0;
  let totalCompactions = 0;

  const cleanups: Array<() => Promise<void>> = [];

  const report = await runQuintMBT({
    spec: resolve(REPO_ROOT, "specs/harness.qnt"),
    main: "harness",
    nTraces: 60,
    maxSteps: 25,
    seed: "0x7a12e55",
    decode: { bigint: "number", sets: "array", maps: "entries" },
    extractSpecState,
    createDriver: () => {
      const workDir = mkdtempSync(join(tmpdir(), "chord-harness-mbt-"));
      writeFileSync(join(workDir, "hello.txt"), "hello world", "utf8");

      let modelGate: Deferred<LlmResponse> | null = null;
      let modelWaiting: Deferred<void> | null = null;
      let pendingTurn: Promise<TurnExecutionResult> | null = null;
      let pendingReloadDrain: Promise<void> = Promise.resolve();
      let booted = false;

      const makeProfile = (readOnly: boolean, rev: number): HarnessProfile => ({
        sessionId: "mbt-session",
        workspaceRoot: workDir,
        model: `mbt-model-r${rev}`,
        readOnly,
        maxSteps: 2,
        maxRetries: 4,
        enableWriteTools: true,
        enableRedactor: true,
        includeSubagentRealm: false,
      });

      let profileRev = 1;
      let currentReadOnly = false;

      const harness = new ChordHarness({
        llmModuleFactory: (profile) =>
          defineModule<HarnessServices, readonly [], { model: string }>({
            id: "llm",
            version: profile.model,
            provides: ["llm"],
            config: { model: profile.model },
            acquire(ctx, _deps, cfg) {
              const adapter: LlmAdapterService = {
                model: cfg.model,
                acquiredGen: ctx.generation,
                async complete() {
                  const gate = deferred<LlmResponse>();
                  modelGate = gate;
                  if (modelWaiting) {
                    const w = modelWaiting;
                    modelWaiting = null;
                    w.resolve();
                  }
                  return gate.promise;
                },
              };
              return { services: { llm: adapter } };
            },
          }),
      });

      const ensureBooted = async () => {
        if (!booted) {
          const res = await harness.boot(makeProfile(false, profileRev));
          assert.equal(res.ok, true, res.reason);
          booted = true;
        }
      };

      cleanups.push(async () => {
        try {
          if (modelGate) {
            modelGate.resolve({ content: "cleanup", toolCalls: [] });
            modelGate = null;
          }
          if (pendingTurn) {
            await pendingTurn.catch(() => undefined);
            pendingTurn = null;
          }
          await pendingReloadDrain.catch(() => undefined);
          if (booted) {
            await harness.dispose();
          }
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });

      return {
        async reset() {
          await ensureBooted();
        },

        async step(actionName: string, picks: Record<string, unknown>) {
          await ensureBooted();

          switch (actionName) {
            case "init":
              return;

            case "startTurn": {
              totalTurns++;
              const wait = deferred<void>();
              modelWaiting = wait;
              pendingTurn = harness.runTurn("prompt");
              await wait.promise;
              return;
            }

            case "recordModelAttempt": {
              totalAttempts++;
              assert.ok(modelGate, "Expected active model gate for recordModelAttempt");
              const g = modelGate;
              modelGate = null;
              const wait = deferred<void>();
              modelWaiting = wait;
              g.reject(new Error("err"));
              await wait.promise;
              return;
            }

            case "stepModelWithTool": {
              totalToolSteps++;
              const access = String(picks.access);
              const confined = Boolean(picks.confined);
              const toolName = access === "write" ? "write_file" : "read_file";
              const path = confined
                ? access === "write"
                  ? `out-${totalToolSteps}.txt`
                  : "hello.txt"
                : "../escape.txt";

              assert.ok(modelGate, "Expected active model gate for stepModelWithTool");
              const g = modelGate;
              modelGate = null;

              const stBefore = harness.inspectTurnState();
              const willClose = stBefore.stepsInTurn + 1 >= stBefore.maxSteps;
              const wait = willClose ? null : deferred<void>();
              if (wait) {
                modelWaiting = wait;
              }

              g.resolve({
                content: "call_tool",
                toolCalls: [
                  {
                    id: `tc_${stBefore.turnCount}_${stBefore.stepsInTurn}`,
                    name: toolName,
                    args: access === "write" ? { path, content: "mbt" } : { path },
                  },
                ],
              });

              if (willClose) {
                assert.ok(pendingTurn, "Expected pendingTurn when closing on maxSteps");
                await pendingTurn;
                pendingTurn = null;
                await pendingReloadDrain;
              } else {
                await wait!.promise;
              }
              // Cross-check real filesystem effects with a fresh write target per step
              const result = harness
                .snapshot()
                .service("sessionStore")
                .events()
                .findLast((e) => e.kind === "tool_result");
              assert.ok(result);
              const denied = result.content.startsWith("DENIED");
              if (access === "write" && confined) {
                const file = join(workDir, path);
                assert.equal(existsSync(file), !denied);
                if (!denied) assert.equal(readFileSync(file, "utf8"), "mbt");
              } else if (access === "read" && !denied) {
                assert.equal(result.content, "hello world");
              }
              return;
            }

            case "finishTurnWithReply": {
              assert.ok(modelGate, "Expected active model gate for finishTurnWithReply");
              const g = modelGate;
              modelGate = null;
              g.resolve({ content: "done", toolCalls: [] });
              assert.ok(pendingTurn, "Expected pendingTurn for finishTurnWithReply");
              await pendingTurn;
              pendingTurn = null;
              await pendingReloadDrain;
              return;
            }

            case "compactLog": {
              totalCompactions++;
              harness.compact("summary");
              return;
            }

            case "applyProfileReload": {
              totalReloads++;
              const nextRo = Boolean(picks.nextRo);
              currentReadOnly = nextRo;
              profileRev++;
              const res = await harness.reloadProfile(makeProfile(currentReadOnly, profileRev), {
                waitForDrain: false,
              });
              assert.equal(res.ok, true, res.reason);
              pendingReloadDrain = res.drained;
              return;
            }

            default:
              throw new Error(`Unhandled Quint action: ${actionName}`);
          }
        },

        async getState(): Promise<ProjectedState> {
          await ensureBooted();
          const st = harness.inspectTurnState();
          const world = harness.snapshot();
          const store = world.service("sessionStore");
          const realEvents = store.events();
          const realDerived = store.deriveMessages();

          assert.deepEqual(realEvents, st.log, "SessionStore and kernel event logs disagree");
          assert.equal(store.acquiredGen, st.sessionStoreGen, "SessionStore handle generation drifted");
          assert.equal(areToolCallsPaired([...realDerived]), true, "Derived messages violated tool-call pairing");

          return {
            activeWorldGen: world.generation,
            activeReadOnly: st.activeReadOnly,
            sessionStoreGen: store.acquiredGen,
            turnPhase: st.turnPhase,
            pinnedTurnGen: st.pinnedTurnGen,
            pinnedReadOnly: st.pinnedReadOnly,
            turnCount: st.turnCount,
            stepsInTurn: st.stepsInTurn,
            // Compare full SessionEvent records (abstracting only tool args & results to Quint vocabulary).
            log: realEvents.map((e) => {
              if (e.kind === "tool_call") {
                const path = JSON.parse(e.content).path;
                return { ...e, content: path === "../escape.txt" ? "escaped" : "confined" };
              }
              if (e.kind === "tool_result") {
                return { ...e, content: e.content.startsWith("DENIED") ? "denied" : "executed" };
              }
              return e;
            }),
            derivedKinds: realDerived.map((m) => m.kind),
            attemptCount: store.attemptCount(),
          };
        },
      };
    },
  });

  for (const cleanup of cleanups) {
    await cleanup();
  }

  assert.equal(report.tracesReplayed, 60);
  assert.ok(report.totalSteps >= 500, `Expected >=500 steps, got ${report.totalSteps}`);
  assert.ok(totalTurns >= 20, `Expected >=20 turns, got ${totalTurns}`);
  assert.ok(totalReloads >= 15, `Expected >=15 live reloads, got ${totalReloads}`);
  assert.ok(totalAttempts >= 10, `Expected >=10 failed model attempts, got ${totalAttempts}`);
  assert.ok(totalToolSteps >= 20, `Expected >=20 tool steps, got ${totalToolSteps}`);
  assert.ok(totalCompactions >= 5, `Expected >=5 compactions, got ${totalCompactions}`);

  console.log(
    `  ✓ Live MBT passed: ${report.tracesReplayed} traces, ${report.totalSteps} steps, ${totalTurns} turns, ${totalReloads} live reloads, ${totalAttempts} retry attempts, ${totalToolSteps} guarded tool steps, ${totalCompactions} compactions`,
  );
});
