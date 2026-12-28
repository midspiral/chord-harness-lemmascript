/**
 * `ChordHarness` — Declarative, Verified Plugin Agent Harness built on `chord-lemmascript`
 *
 * Single source of truth architecture:
 *   - Active World configuration (`turnPolicy`: `readOnly`, `maxSteps`, `maxRetries`, plus
 *     `llm`, `workspaceFs`, `sessionStore`, tools, guards, hooks, prompt sections) lives
 *     exclusively inside Chord's immutable `World<HarnessServices>` snapshots — never duplicated
 *     in mutable shadow fields on `ChordHarness`.
 *   - `SessionStore` is the single authoritative append-only event log; `inspectTurnState()`
 *     projects the kernel `HarnessTurnState` directly from `chord.snapshot()`, `sessionStore`,
 *     and the active pinned turn (if any).
 *   - Pre-acquire admission gates protect mandatory `guard:workspace-confinement` & `turn-policy`,
 *     unique prompt `sectionId`s, tied `session-store` continuity, and block replacing
 *     `session-store` while a turn is actively pinned.
 */

import {
  Chord,
  defineModule,
  scope,
  type AnyModuleDef,
  type CommitResult,
  type ContributionSpace,
  type ModuleDef,
  type World,
} from "chord-lemmascript";
import type { VerifiedSpaceView } from "chord-lemmascript/witness";

import {
  canCompactLog,
  canExecuteToolStep,
  canFinishTurn,
  canRecordModelAttempt,
  canRecordModelSuccess,
  canStartTurn,
  initialHarnessTurnState,
  stepCompactLog,
  stepFinishTurn,
  stepRecordModelAttempt,
  stepRecordModelSuccess,
  stepRecordToolOutcome,
  stepStartTurn,
  type HarnessTurnState,
} from "./harness_kernel.ts";
import { createScriptedLlmModule, type LlmAdapterService, type LlmRequest, type ScriptedStep } from "./llm.ts";
import {
  packPromptSectionsDeterministic,
  type PromptSectionContribution,
} from "./prompt_packer.ts";
import {
  createSessionStoreModule,
  type SessionLifecycleObserver,
  type SessionStoreService,
} from "./session.ts";
import {
  checkWorkspacePathLexical,
  createAuthGuardModule,
  createReadToolsModule,
  createRedactorHookModule,
  createWorkspaceFsModule,
  createWriteToolsModule,
  promptSectionsSpace,
  toolGuardsSpace,
  toolHooksSpace,
  toolsSpace,
  type WorkspaceFsService,
} from "./tools.ts";

export interface TurnPolicyService {
  readonly readOnly: boolean;
  readonly maxSteps: number;
  readonly maxRetries: number;
}

export interface HarnessServices {
  sessionStore: SessionStoreService;
  workspaceFs: WorkspaceFsService;
  llm: LlmAdapterService;
  turnPolicy: TurnPolicyService;
}

export interface PromptSectionSpec {
  readonly id: string;
  readonly sectionId: number;
  readonly priority: number;
  readonly title: string;
  readonly content: string;
  readonly tokens: number;
}

export interface HarnessProfile {
  readonly sessionId: string;
  readonly sessionFilePath?: string;
  readonly workspaceRoot: string;
  readonly model: string;
  readonly readOnly: boolean;
  readonly deniedTools?: readonly string[];
  readonly maxSteps?: number;
  readonly maxRetries?: number;
  readonly promptTokenBudget?: number;
  readonly enableWriteTools?: boolean;
  readonly enableRedactor?: boolean;
  readonly promptSections?: readonly PromptSectionSpec[];
  readonly includeSubagentRealm?: boolean;
}

export interface HarnessOptions {
  readonly llmModuleFactory?: (profile: HarnessProfile) => AnyModuleDef<HarnessServices>;
  readonly extraModules?: (profile: HarnessProfile) => readonly AnyModuleDef<HarnessServices>[];
  readonly verifiedPromptSpace?: ContributionSpace<PromptSectionContribution, VerifiedSpaceView>;
  readonly sessionObserver?: SessionLifecycleObserver;
  readonly defaultScript?: readonly ScriptedStep[];
  readonly recordedRequests?: LlmRequest[];
}

export interface ReloadOptions {
  readonly waitForDrain?: boolean;
  readonly allowSessionReset?: boolean;
  /** Override raw modules (primarily for testing admission-gate rejection of unsafe profiles). */
  readonly rawModulesOverride?: readonly AnyModuleDef<HarnessServices>[];
}

export interface TurnExecutionResult {
  readonly turnId: number;
  readonly pinnedWorldGen: number;
  readonly pinnedReadOnly: boolean;
  readonly systemPrompt: string;
  readonly finalContent: string;
  readonly steps: number;
  readonly attempts: number;
  readonly toolCallsExecuted: readonly {
    readonly id: string;
    readonly name: string;
    readonly allowed: boolean;
    readonly output: string;
  }[];
}

export interface TurnHooks {
  readonly afterPin?: (world: World<HarnessServices>) => void | Promise<void>;
  readonly beforeTool?: (toolName: string) => void | Promise<void>;
}

interface ActiveTurnPin {
  readonly turnId: number;
  readonly world: World<HarnessServices>;
  stepsInTurn: number;
}

const DEFAULT_PROMPT_SECTIONS: readonly PromptSectionSpec[] = [
  {
    id: "prompt:base",
    sectionId: 1,
    priority: 100,
    title: "Base Instructions",
    content: "You are a concise coding assistant operating inside a confined workspace.",
    tokens: 20,
  },
  {
    id: "prompt:safety",
    sectionId: 2,
    priority: 90,
    title: "Safety Policy",
    content: "Respect read-only mode and never attempt to read or write outside the workspace root.",
    tokens: 20,
  },
];

export function createTurnPolicyModule(
  config: TurnPolicyService,
  version = "1",
): ModuleDef<HarnessServices, readonly [], TurnPolicyService> {
  return defineModule<HarnessServices, readonly [], TurnPolicyService>({
    id: "turn-policy",
    version,
    provides: ["turnPolicy"],
    config,
    acquire(_ctx, _deps, cfg) {
      return { services: { turnPolicy: cfg } };
    },
  });
}

function findDuplicatePromptSectionId(
  modules: readonly AnyModuleDef<HarnessServices>[],
  verifiedPromptSpaceId?: string,
): number | null {
  const seenPerSpace = new Map<string, Set<number>>();
  for (const mod of modules) {
    if (!mod.contributions) continue;
    for (const c of mod.contributions) {
      const spaceId = typeof c.space === "string" ? c.space : c.space.id;
      if (spaceId !== promptSectionsSpace.id && spaceId !== verifiedPromptSpaceId) continue;
      const payload = c.payload as Partial<PromptSectionContribution> | undefined;
      if (typeof payload?.sectionId !== "number") continue;
      let seen = seenPerSpace.get(spaceId);
      if (!seen) {
        seen = new Set<number>();
        seenPerSpace.set(spaceId, seen);
      }
      if (seen.has(payload.sectionId)) return payload.sectionId;
      seen.add(payload.sectionId);
    }
  }
  return null;
}

// Persist the events selected by each pure step without retaining a second log.
function appendStepEvents(store: SessionStoreService, next: HarnessTurnState): void {
  for (let i = store.events().length; i < next.log.length; i++) {
    const e = next.log[i]!;
    store.append(e.kind, e.turnId, e.worldGen, e.role, e.content, e.toolName, e.toolCallId);
  }
}

export class ChordHarness {
  private readonly chord = new Chord<HarnessServices>();
  private readonly options: HarnessOptions;
  private activeTurn: ActiveTurnPin | null = null;
  private resettingWorld?: World<HarnessServices>;

  constructor(options: HarnessOptions = {}) {
    this.options = options;
  }

  private isBooted(): boolean {
    // Chord disposes by publishing an empty World with a new generation.
    return this.chord.snapshot().getService("turnPolicy") !== undefined;
  }

  private checkSessionWrite(world: World<HarnessServices>): void {
    if (world === this.resettingWorld) throw new Error("Session reset in progress");
  }

  /** Build the declarative module list for a `HarnessProfile`. */
  buildProfileModules(profile: HarnessProfile): readonly AnyModuleDef<HarnessServices>[] {
    const budget = profile.promptTokenBudget ?? 200;
    const sections = profile.promptSections ?? DEFAULT_PROMPT_SECTIONS;

    const llmMod = this.options.llmModuleFactory
      ? this.options.llmModuleFactory(profile)
      : createScriptedLlmModule<HarnessServices>(
          profile.model,
          this.options.defaultScript ?? [],
          this.options.recordedRequests,
          profile.model,
        );

    const modules: AnyModuleDef<HarnessServices>[] = [
      createSessionStoreModule<HarnessServices>(
        {
          sessionId: profile.sessionId,
          ...(profile.sessionFilePath !== undefined ? { filePath: profile.sessionFilePath } : {}),
        },
        this.options.sessionObserver,
      ),
      createWorkspaceFsModule<HarnessServices>({ rootDir: profile.workspaceRoot }),
      createTurnPolicyModule({
        readOnly: profile.readOnly,
        maxSteps: profile.maxSteps ?? 8,
        maxRetries: profile.maxRetries ?? 2,
      }),
      llmMod,
      createReadToolsModule<HarnessServices>(10),
      createAuthGuardModule<HarnessServices>({
        readOnly: profile.readOnly,
        deniedTools: profile.deniedTools ?? [],
      }),
    ];

    if (profile.enableWriteTools !== false) {
      modules.push(createWriteToolsModule<HarnessServices>(10));
    }
    if (profile.enableRedactor !== false) {
      modules.push(createRedactorHookModule<HarnessServices>("SECRET_", 10));
    }

    for (const sec of sections) {
      const payload: PromptSectionContribution = {
        sectionId: sec.sectionId,
        title: sec.title,
        content: sec.content,
        tokens: sec.tokens,
        budget,
      };
      const contribs: { space: string | ContributionSpace<any, any>; priority: number; payload: PromptSectionContribution }[] = [
        { space: promptSectionsSpace, priority: sec.priority, payload },
      ];
      if (this.options.verifiedPromptSpace) {
        contribs.push({ space: this.options.verifiedPromptSpace, priority: sec.priority, payload });
      }
      modules.push(
        defineModule<
          HarnessServices,
          readonly [],
          { sectionId: number; priority: number; title: string; content: string; tokens: number; budget: number }
        >({
          id: sec.id,
          version: "1",
          // Include `priority` in canonical `config` so priority-only updates trigger rebuild
          // and agree identically with fresh installation.
          config: {
            sectionId: sec.sectionId,
            priority: sec.priority,
            title: sec.title,
            content: sec.content,
            tokens: sec.tokens,
            budget,
          },
          contributions: contribs,
        }),
      );
    }

    if (profile.includeSubagentRealm !== false) {
      const subagentMods = scope(
        {
          isolate: ["workspaceFs"],
          realm: "subagent:ro",
          intercept: { sandbox: { readOnly: true, maxBytes: 65_536 } },
        },
        [createWorkspaceFsModule<HarnessServices>({ rootDir: profile.workspaceRoot }, "subagent-fs")],
      );
      modules.push(...subagentMods);
    }

    if (this.options.extraModules) {
      modules.push(...this.options.extraModules(profile));
    }

    return modules;
  }

  private validateCandidateWorld(
    modules: readonly AnyModuleDef<HarnessServices>[],
    moduleIds: readonly string[],
    toRelease: readonly string[],
    allowSessionReset: boolean,
  ): { ok: boolean; reason?: string } {
    if (!moduleIds.includes("guard:workspace-confinement")) {
      return { ok: false, reason: "Admission gate blocked removal of mandatory guard:workspace-confinement" };
    }
    if (!moduleIds.includes("turn-policy")) {
      return { ok: false, reason: "Admission gate blocked removal of mandatory turn-policy service" };
    }
    const dupSectionId = findDuplicatePromptSectionId(modules, this.options.verifiedPromptSpace?.id);
    if (dupSectionId !== null) {
      return { ok: false, reason: `Duplicate prompt sectionId ${dupSectionId}; sectionId values must be unique` };
    }
    if (toRelease.includes("session-store")) {
      if (!allowSessionReset) {
        return {
          ok: false,
          reason: "Admission gate blocked restart of live tied session-store (set allowSessionReset: true to override)",
        };
      }
      if (this.activeTurn !== null) {
        return {
          ok: false,
          reason: "Admission gate blocked replacing session-store while a turn is pinned",
        };
      }
    }
    return { ok: true };
  }

  /** Boot the harness with an initial declarative profile. */
  async boot(profile: HarnessProfile): Promise<CommitResult> {
    if (this.isBooted()) {
      throw new Error("ChordHarness is already booted; use reloadProfile() for live updates");
    }
    const mods = this.buildProfileModules(profile);
    return this.chord.commit(mods, {
      gate: ({ plan, diff, modules }) =>
        this.validateCandidateWorld(
          modules,
          plan.modules.map((m) => m.id),
          diff.toRelease,
          false,
        ),
    });
  }

  /**
   * Atomically reconcile the harness to `nextProfile`.
   * Must be awaited OUTSIDE any pinned `runTurn()` callback (respecting Chord's RCU constraint).
   *
   * Enforces pre-acquire admission policies:
   *   - Blocks any profile that drops `guard:workspace-confinement` or `turn-policy`.
   *   - Blocks duplicate prompt `sectionId`s.
   *   - Blocks unintentional restarts of the tied `session-store` unless `allowSessionReset: true`,
   *     and blocks replacing `session-store` while a turn is actively pinned.
   *   - During replacement, runTurn and compact reject writes to the retiring World.
   *     After cutover, callers may start a turn on the new World without waiting for drain.
   */
  async reloadProfile(nextProfile: HarnessProfile, options: ReloadOptions = {}): Promise<CommitResult> {
    if (!this.isBooted()) {
      return this.boot(nextProfile);
    }
    const mods = options.rawModulesOverride ?? this.buildProfileModules(nextProfile);
    let retiring: World<HarnessServices> | undefined;
    try {
      return await this.chord.commit(mods, {
        waitForDrain: options.waitForDrain ?? true,
        gate: ({ plan, diff, modules }) => {
          const verdict = this.validateCandidateWorld(
            modules,
            plan.modules.map((m) => m.id),
            diff.toRelease,
            options.allowSessionReset === true,
          );
          // No new writes to the old log once the replacement can start reading it.
          // Normal profile reloads and turns on the new World remain concurrent.
          if (verdict.ok && diff.toRelease.includes("session-store")) {
            retiring = this.chord.snapshot();
            this.resettingWorld = retiring;
          }
          return verdict;
        },
      });
    } finally {
      if (retiring && this.resettingWorld === retiring) this.resettingWorld = undefined;
    }
  }

  /** Assemble the deterministic, budget-bounded system prompt for a pinned `World`. */
  assembleSystemPrompt(world: World<HarnessServices>): string {
    const rawItems = world.space(promptSectionsSpace);
    let ordered: PromptSectionContribution[];

    if (this.options.verifiedPromptSpace) {
      // Acquired contributions are absent from the pre-acquire gate. Use the
      // same effective entries for packing and rendering, with unique IDs.
      const ids = new Set<number>();
      for (const { payload } of rawItems) {
        if (ids.has(payload.sectionId)) throw new Error(`Duplicate prompt sectionId ${payload.sectionId}`);
        ids.add(payload.sectionId);
      }
      const view = this.options.verifiedPromptSpace.fold(rawItems);
      const slotted: Array<{ slot: number; section: PromptSectionContribution }> = [];
      const claimedSlots = new Set<number>();
      for (const item of rawItems) {
        const slot = view.observe(item.payload.sectionId);
        if (slot >= 0 && !claimedSlots.has(slot)) {
          claimedSlots.add(slot);
          slotted.push({ slot, section: item.payload });
        }
      }
      slotted.sort((a, b) => a.slot - b.slot);
      ordered = slotted.map((s) => s.section);
    } else {
      ordered = [...packPromptSectionsDeterministic(rawItems)];
    }

    const toolSchemas = world
      .space(toolsSpace)
      .winners()
      .map((w) => `- ${w.payload.name} (${w.payload.access}): ${w.payload.description}`);

    const lines = ordered.map((s) => `## ${s.title}\n${s.content}`);
    if (toolSchemas.length > 0) {
      lines.push(`## Active Tools\n${toolSchemas.join("\n")}`);
    }
    return lines.join("\n\n");
  }

  /**
   * Project the authoritative kernel `HarnessTurnState` directly from Chord's live `World`,
   * the authoritative `SessionStore`, and the single in-flight turn pin (zero duplicated state).
   */
  private projectKernelState(): HarnessTurnState {
    const current = this.chord.snapshot();
    const pin = this.activeTurn;
    const world = pin?.world ?? current;
    const policy = world.getService("turnPolicy");
    if (!policy) return initialHarnessTurnState(0, false, 8);

    const store = world.service("sessionStore");
    return {
      activeWorldGen: current.generation,
      activeReadOnly: current.getService("turnPolicy")?.readOnly ?? false,
      sessionStoreGen: store.acquiredGen,
      turnPhase: pin ? "running" : "idle",
      pinnedTurnGen: pin?.world.generation ?? 0,
      pinnedReadOnly: pin ? policy.readOnly : false,
      turnCount: pin?.turnId ?? store.maxTurnId(),
      stepsInTurn: pin?.stepsInTurn ?? 0,
      maxSteps: policy.maxSteps,
      log: [...store.events()],
    };
  }

  /**
   * Execute one multi-step agent turn pinned on the current `World` via `chord.run()`.
   * Model, tools, guards, `readOnly`, `maxSteps`, `maxRetries`, and prompt assembly are all
   * captured atomically from the pinned `World` — unaffected by concurrent live reloads.
   */
  async runTurn(userPrompt: string, hooks?: TurnHooks): Promise<TurnExecutionResult> {
    if (!this.isBooted()) {
      throw new Error("ChordHarness must be booted before runTurn()");
    }

    return this.chord.run(async (world) => {
      this.checkSessionWrite(world);
      const st0 = this.projectKernelState();
      if (!canStartTurn(st0)) {
        throw new Error("Harness invariant violation: canStartTurn failed (another turn is running)");
      }

      const pinnedGen = world.generation;
      const pinnedPolicy = world.service("turnPolicy");
      const store = world.service("sessionStore");
      const llm = world.service("llm");
      const toolsView = world.space(toolsSpace);
      const guardsView = world.space(toolGuardsSpace);
      const hooksView = world.space(toolHooksSpace);

      const stStart = stepStartTurn(st0, userPrompt);
      const turnId = stStart.turnCount;

      appendStepEvents(store, stStart);
      this.activeTurn = { turnId, world, stepsInTurn: stStart.stepsInTurn };

      let systemPrompt = "";
      let finalContent = "";
      let attemptsInTurn = 0;
      const toolCallsExecuted: Array<{ id: string; name: string; allowed: boolean; output: string }> = [];

      try {
        systemPrompt = this.assembleSystemPrompt(world);
        const toolSchemas = toolsView.winners().map((w) => ({
          name: w.payload.name,
          description: w.payload.description,
          access: w.payload.access,
          parameters: w.payload.parameters,
        }));

        if (hooks?.afterPin) {
          await hooks.afterPin(world);
        }

        while (canRecordModelSuccess(this.projectKernelState())) {
          let response: Awaited<ReturnType<LlmAdapterService["complete"]>> | null = null;
          let lastError: unknown = null;

          for (let attempt = 0; attempt <= pinnedPolicy.maxRetries; attempt++) {
            try {
              response = await llm.complete({
                model: llm.model,
                worldGen: pinnedGen,
                systemPrompt,
                messages: store.deriveMessages(),
                tools: toolSchemas,
              });
              break;
            } catch (err) {
              lastError = err;
              attemptsInTurn++;
              const msg = err instanceof Error ? err.message : String(err);
              const cur = this.projectKernelState();
              if (!canRecordModelAttempt(cur)) {
                throw new Error("Harness invariant violation: canRecordModelAttempt failed");
              }
              appendStepEvents(store, stepRecordModelAttempt(cur, msg));
            }
          }

          if (!response) {
            throw lastError instanceof Error ? lastError : new Error(String(lastError));
          }

          const success = stepRecordModelSuccess(this.projectKernelState(), response.content);
          this.activeTurn.stepsInTurn = success.stepsInTurn;
          appendStepEvents(store, success);
          finalContent = response.content;

          if (response.toolCalls.length === 0) {
            break;
          }

          const batchCallIds = new Set<string>();
          const stepNum = this.activeTurn.stepsInTurn;
          for (let callIdx = 0; callIdx < response.toolCalls.length; callIdx++) {
            const call = response.toolCalls[callIdx]!;
            const rawId = typeof call.id === "string" ? call.id.trim() : "";
            let toolCallId = rawId !== "" ? rawId : `tc_${turnId}_${stepNum}_${callIdx}`;
            let dedupSuffix = 1;
            while (batchCallIds.has(toolCallId)) {
              toolCallId = `${rawId !== "" ? rawId : `tc_${turnId}_${stepNum}`}_${callIdx}_${dedupSuffix++}`;
            }
            batchCallIds.add(toolCallId);

            const normalizedCall = { ...call, id: toolCallId };

            if (hooks?.beforeTool) {
              await hooks.beforeTool(normalizedCall.name);
            }
            const winner = toolsView.resolve(normalizedCall.name);
            const path = normalizedCall.args.path;
            let output: string;
            let allowed = false;

            if (normalizedCall.parseError) {
              output = `DENIED (invalid_arguments: ${normalizedCall.parseError})`;
            } else if (!winner) {
              output = `DENIED: unknown tool "${normalizedCall.name}"`;
            } else if (winner.payload.hasPathArg && path !== undefined && typeof path !== "string") {
              output = "DENIED (invalid_arguments: path must be a string)";
            } else {
              const tool = winner.payload;
              const pathArg =
                tool.hasPathArg && typeof path === "string"
                  ? path
                  : tool.hasPathArg && tool.allowRootPath
                    ? "."
                    : undefined;
              const guardVerdict = await guardsView.evaluate({ call: normalizedCall, tool, pathArg });
              const pathConfined = tool.hasPathArg
                ? checkWorkspacePathLexical(pathArg ?? "", tool.allowRootPath === true).ok
                : true;

              if (
                !guardVerdict.allow ||
                !canExecuteToolStep(this.projectKernelState(), tool.access, pathConfined, !guardVerdict.allow)
              ) {
                output = `DENIED (${guardVerdict.reason ?? "policy"} by ${guardVerdict.deniedBy ?? "kernel"})`;
              } else {
                allowed = true;
                try {
                  let rawOut = await tool.execute(normalizedCall.args);
                  for (const h of hooksView) {
                    if (h.payload.afterExecute) {
                      rawOut = h.payload.afterExecute(normalizedCall, rawOut);
                    }
                  }
                  output = rawOut;
                } catch (err) {
                  let rawErr = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
                  for (const h of hooksView) {
                    if (h.payload.afterExecute) {
                      rawErr = h.payload.afterExecute(normalizedCall, rawErr);
                    }
                  }
                  output = rawErr;
                }
              }
            }

            const argsSummary = call.parseError
              ? JSON.stringify({ _raw: call.rawArguments ?? "", _parseError: call.parseError })
              : JSON.stringify(call.args);
            appendStepEvents(
              store,
              stepRecordToolOutcome(this.projectKernelState(), toolCallId, call.name, argsSummary, output),
            );
            toolCallsExecuted.push({ id: toolCallId, name: call.name, allowed, output });
          }
        }
      } finally {
        if (this.activeTurn !== null) {
          const cur = this.projectKernelState();
          if (!canFinishTurn(cur)) {
            throw new Error("Harness invariant violation: canFinishTurn failed");
          }
          this.activeTurn = null;
          appendStepEvents(store, stepFinishTurn(cur));
        }
      }

      const steps = store.events().filter((e) => e.turnId === turnId && e.kind === "assistant").length;
      return {
        turnId,
        pinnedWorldGen: pinnedGen,
        pinnedReadOnly: pinnedPolicy.readOnly,
        systemPrompt,
        finalContent,
        steps,
        attempts: attemptsInTurn,
        toolCallsExecuted,
      };
    });
  }

  /** Append a durable compaction barrier resetting model-visible history cleanly. */
  compact(summary: string): void {
    if (!this.isBooted()) throw new Error("ChordHarness is not booted");
    const world = this.chord.snapshot();
    this.checkSessionWrite(world);
    const store = world.service("sessionStore");
    const cur = this.projectKernelState();
    if (!canCompactLog(cur)) {
      throw new Error("Cannot compact session while a turn is running");
    }
    appendStepEvents(store, stepCompactLog(cur, summary));
  }

  snapshot(): World<HarnessServices> {
    return this.chord.snapshot();
  }

  inspectTurnState(): Readonly<HarnessTurnState> {
    const state = this.projectKernelState();
    return { ...state, log: state.log.map(event => ({ ...event })) };
  }

  /** Access the isolated read-only subagent filesystem realm (`scope({ realm: "subagent:ro" })`). */
  subagentFs(): WorkspaceFsService {
    return this.chord.snapshot().service("workspaceFs", "subagent:ro");
  }

  async dispose(): Promise<CommitResult> {
    // runTurn owns the pin until it records turn_end and exits chord.run().
    return this.chord.dispose();
  }
}
