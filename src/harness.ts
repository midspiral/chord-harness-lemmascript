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
  readonly pinnedTurnGen: number;
  readonly pinnedReadOnly: boolean;
  readonly pinnedMaxSteps: number;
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

export class ChordHarness {
  private readonly chord = new Chord<HarnessServices>();
  private readonly options: HarnessOptions;
  private activeTurn: ActiveTurnPin | null = null;

  constructor(options: HarnessOptions = {}) {
    this.options = options;
  }

  private isBooted(): boolean {
    return this.chord.snapshot().generation > 0;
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
   */
  async reloadProfile(nextProfile: HarnessProfile, options: ReloadOptions = {}): Promise<CommitResult> {
    if (!this.isBooted()) {
      return this.boot(nextProfile);
    }
    const mods = options.rawModulesOverride ?? this.buildProfileModules(nextProfile);
    return this.chord.commit(mods, {
      waitForDrain: options.waitForDrain ?? true,
      gate: ({ plan, diff, modules }) =>
        this.validateCandidateWorld(
          modules,
          plan.modules.map((m) => m.id),
          diff.toRelease,
          options.allowSessionReset === true,
        ),
    });
  }

  /** Assemble the deterministic, budget-bounded system prompt for a pinned `World`. */
  assembleSystemPrompt(world: World<HarnessServices>): string {
    const rawItems = world.space(promptSectionsSpace);
    let ordered: PromptSectionContribution[];

    if (this.options.verifiedPromptSpace) {
      // Execute the Dafny-verified `observe` function live to determine BOTH inclusion AND slot order!
      const view = world.space(this.options.verifiedPromptSpace);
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
  private projectKernelState(pinnedWorld?: World<HarnessServices>): HarnessTurnState {
    const activeWorld = this.chord.snapshot();
    const effectiveWorld = pinnedWorld ?? activeWorld;
    if (effectiveWorld.generation === 0) {
      return initialHarnessTurnState(0, false, 8);
    }
    const store = effectiveWorld.service("sessionStore");
    const activePolicy =
      activeWorld.generation > 0
        ? activeWorld.service("turnPolicy")
        : effectiveWorld.service("turnPolicy");
    const log = [...store.events()];
    const active = this.activeTurn;

    if (active) {
      return {
        activeWorldGen: activeWorld.generation,
        activeReadOnly: activePolicy.readOnly,
        sessionStoreGen: store.acquiredGen,
        turnPhase: "running",
        pinnedTurnGen: active.pinnedTurnGen,
        pinnedReadOnly: active.pinnedReadOnly,
        turnCount: active.turnId,
        stepsInTurn: active.stepsInTurn,
        maxSteps: active.pinnedMaxSteps,
        log,
      };
    }

    return {
      activeWorldGen: effectiveWorld.generation,
      activeReadOnly: effectiveWorld.service("turnPolicy").readOnly,
      sessionStoreGen: store.acquiredGen,
      turnPhase: "idle",
      pinnedTurnGen: 0,
      pinnedReadOnly: false,
      turnCount: store.maxTurnId(),
      stepsInTurn: 0,
      maxSteps: effectiveWorld.service("turnPolicy").maxSteps,
      log,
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
      if (world.generation === 0) {
        throw new Error("ChordHarness is not booted");
      }
      const st0 = this.projectKernelState(world);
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

      this.activeTurn = {
        turnId,
        pinnedTurnGen: pinnedGen,
        pinnedReadOnly: pinnedPolicy.readOnly,
        pinnedMaxSteps: pinnedPolicy.maxSteps,
        stepsInTurn: 0,
      };

      store.append("turn_start", turnId, pinnedGen, "system", "");
      store.append("user", turnId, pinnedGen, "user", userPrompt);

      let systemPrompt = "";
      let finalContent = "";
      let attemptsInTurn = 0;
      const toolCallsExecuted: Array<{ name: string; allowed: boolean; output: string }> = [];

      try {
        systemPrompt = this.assembleSystemPrompt(world);
        const toolSchemas = toolsView.winners().map((w) => ({
          name: w.payload.name,
          description: w.payload.description,
          access: w.payload.access,
        }));

        if (hooks?.afterPin) {
          await hooks.afterPin(world);
        }

        while (canRecordModelSuccess(this.projectKernelState(world))) {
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
              const cur = this.projectKernelState(world);
              if (!canRecordModelAttempt(cur)) {
                throw new Error("Harness invariant violation: canRecordModelAttempt failed");
              }
              stepRecordModelAttempt(cur, msg);
              store.append("assistant_attempt", turnId, pinnedGen, "assistant", msg);
            }
          }

          if (!response) {
            throw lastError instanceof Error ? lastError : new Error(String(lastError));
          }

          stepRecordModelSuccess(this.projectKernelState(world), response.content);
          this.activeTurn.stepsInTurn++;
          store.append("assistant", turnId, pinnedGen, "assistant", response.content);
          finalContent = response.content;

          if (response.toolCalls.length === 0) {
            break;
          }

          for (const call of response.toolCalls) {
            if (hooks?.beforeTool) {
              await hooks.beforeTool(call.name);
            }
            const winner = toolsView.resolve(call.name);
            let output: string;
            let allowed = false;

            if (!winner) {
              output = `DENIED: unknown tool "${call.name}"`;
            } else {
              const tool = winner.payload;
              const pathArg =
                tool.hasPathArg && call.args.path !== undefined
                  ? String(call.args.path)
                  : tool.hasPathArg && tool.allowRootPath
                    ? "."
                    : undefined;
              const guardVerdict = await guardsView.evaluate({ call, tool, pathArg });
              const pathConfined = tool.hasPathArg
                ? checkWorkspacePathLexical(pathArg ?? "", tool.allowRootPath === true).ok
                : true;

              if (
                !guardVerdict.allow ||
                !canExecuteToolStep(this.projectKernelState(world), tool.access, pathConfined, !guardVerdict.allow)
              ) {
                output = `DENIED (${guardVerdict.reason ?? "policy"} by ${guardVerdict.deniedBy ?? "kernel"})`;
              } else {
                allowed = true;
                let rawOut = await tool.execute(call.args);
                for (const h of hooksView) {
                  if (h.payload.afterExecute) {
                    rawOut = h.payload.afterExecute(call, rawOut);
                  }
                }
                output = rawOut;
              }
            }

            const argsSummary = JSON.stringify(call.args);
            stepRecordToolOutcome(this.projectKernelState(world), call.name, argsSummary, output);
            store.append("tool_call", turnId, pinnedGen, "assistant", argsSummary, call.name);
            store.append("tool_result", turnId, pinnedGen, "tool", output, call.name);
            toolCallsExecuted.push({ name: call.name, allowed, output });
          }
        }
      } finally {
        if (this.activeTurn !== null) {
          const cur = this.projectKernelState(world);
          if (!canFinishTurn(cur)) {
            throw new Error("Harness invariant violation: canFinishTurn failed");
          }
          stepFinishTurn(cur);
          this.activeTurn = null;
          store.append("turn_end", turnId, pinnedGen, "system", "");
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
    const store = world.service("sessionStore");
    const cur = this.projectKernelState();
    stepCompactLog(cur, summary);
    store.append("compaction", cur.turnCount, world.generation, "system", summary);
  }

  snapshot(): World<HarnessServices> {
    return this.chord.snapshot();
  }

  inspectTurnState(): Readonly<HarnessTurnState> {
    return this.projectKernelState();
  }

  /** Access the isolated read-only subagent filesystem realm (`scope({ realm: "subagent:ro" })`). */
  subagentFs(): WorkspaceFsService {
    return this.chord.snapshot().service("workspaceFs", "subagent:ro");
  }

  async dispose(): Promise<CommitResult> {
    this.activeTurn = null;
    return this.chord.dispose();
  }
}
