/**
 * `ChordHarness` — Declarative, Verified Plugin Agent Harness built on `chord-lemmascript`
 *
 * Composes:
 *   - Tied `session-store` & `workspace-fs` handles
 *   - Swappable `llm` model adapter
 *   - Built-in Chord Contribution Spaces (`toolsSpace`, `toolGuardsSpace`, `toolHooksSpace`, `promptSectionsSpace`)
 *   - Optional proof-carrying `PRIORITY_BUDGET_PACKER` space via `chord-lemmascript/witness`
 *   - Isolated read-only subagent realm via `scope({ isolate: ["workspaceFs"], realm: "subagent:ro", ... })`
 *   - Pre-acquire admission gate protecting mandatory confinement guards & tied session continuity
 *   - `chord.run()` RCU turn pinning backed by the Dafny-verified `HarnessTurnState` in `src/harness_kernel.ts`
 */

import {
  Chord,
  defineModule,
  scope,
  type AnyModuleDef,
  type CommitResult,
  type ContributionSpace,
  type World,
} from "chord-lemmascript";
import type { VerifiedSpaceView } from "chord-lemmascript/witness";

import {
  canApplyProfileReload,
  canExecuteToolStep,
  canFinishTurn,
  canRecordModelAttempt,
  canRecordModelSuccess,
  canStartTurn,
  initialHarnessTurnState,
  stepApplyProfileReload,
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

export interface HarnessServices {
  sessionStore: SessionStoreService;
  workspaceFs: WorkspaceFsService;
  llm: LlmAdapterService;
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

export class ChordHarness {
  private readonly chord = new Chord<HarnessServices>();
  private readonly options: HarnessOptions;
  private turnState: HarnessTurnState = initialHarnessTurnState(0, false, 8);
  private currentProfile: HarnessProfile | null = null;
  private booted = false;

  constructor(options: HarnessOptions = {}) {
    this.options = options;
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
        defineModule<HarnessServices, readonly [], { sectionId: number; title: string; content: string; tokens: number; budget: number }>({
          id: sec.id,
          version: "1",
          config: {
            sectionId: sec.sectionId,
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

  /** Boot the harness with an initial declarative profile. */
  async boot(profile: HarnessProfile): Promise<CommitResult> {
    if (this.booted) {
      throw new Error("ChordHarness is already booted; use reloadProfile() for live updates");
    }
    const mods = this.buildProfileModules(profile);
    const res = await this.chord.commit(mods, {
      gate: ({ plan }) => {
        const hasConfinement = plan.modules.some((m) => m.id === "guard:workspace-confinement");
        if (!hasConfinement) {
          return { ok: false, reason: "Mandatory guard:workspace-confinement module missing" };
        }
        return { ok: true };
      },
    });
    if (res.ok) {
      this.booted = true;
      this.currentProfile = profile;
      const store = this.chord.snapshot().service("sessionStore");
      this.turnState = initialHarnessTurnState(
        res.generation,
        profile.readOnly,
        profile.maxSteps ?? 8,
      );
      // Ensure sessionStoreGen matches the real live store handle
      this.turnState = { ...this.turnState, sessionStoreGen: store.acquiredGen };
    }
    return res;
  }

  /**
   * Atomically reconcile the harness to `nextProfile`.
   * Must be awaited OUTSIDE any pinned `runTurn()` callback (respecting Chord's RCU constraint).
   *
   * Enforces pre-acquire admission policies:
   *   - Blocks any profile that drops `guard:workspace-confinement`.
   *   - Blocks unintentional restarts of the tied `session-store` unless `allowSessionReset: true`.
   */
  async reloadProfile(nextProfile: HarnessProfile, options: ReloadOptions = {}): Promise<CommitResult> {
    if (!this.booted) {
      return this.boot(nextProfile);
    }
    const mods = options.rawModulesOverride ?? this.buildProfileModules(nextProfile);
    const res = await this.chord.commit(mods, {
      waitForDrain: options.waitForDrain ?? true,
      gate: ({ plan, diff }) => {
        if (!plan.modules.some((m) => m.id === "guard:workspace-confinement")) {
          return { ok: false, reason: "Admission gate blocked removal of mandatory guard:workspace-confinement" };
        }
        if (!options.allowSessionReset && diff.toRelease.includes("session-store")) {
          return {
            ok: false,
            reason: "Admission gate blocked restart of live tied session-store (set allowSessionReset: true to override)",
          };
        }
        return { ok: true };
      },
    });

    if (res.ok) {
      this.currentProfile = nextProfile;
      const store = this.chord.snapshot().service("sessionStore");
      if (options.allowSessionReset) {
        this.turnState = {
          ...this.turnState,
          activeWorldGen: res.generation,
          activeReadOnly: nextProfile.readOnly,
          sessionStoreGen: store.acquiredGen,
          maxSteps: nextProfile.maxSteps ?? this.turnState.maxSteps,
          log: [...store.events()],
        };
      } else {
        if (!canApplyProfileReload(this.turnState, res.generation, store.acquiredGen)) {
          throw new Error(
            `Harness invariant violation: canApplyProfileReload failed (nextGen=${res.generation}, storeGen=${store.acquiredGen})`,
          );
        }
        this.turnState = stepApplyProfileReload(
          this.turnState,
          res.generation,
          nextProfile.readOnly,
          store.acquiredGen,
        );
        if (nextProfile.maxSteps !== undefined) {
          this.turnState = { ...this.turnState, maxSteps: nextProfile.maxSteps };
        }
      }
    }
    return res;
  }

  /** Assemble the deterministic, budget-bounded system prompt for a pinned `World`. */
  assembleSystemPrompt(world: World<HarnessServices>): string {
    const rawItems = world.space(promptSectionsSpace);
    let ordered: PromptSectionContribution[];

    if (this.options.verifiedPromptSpace) {
      // Execute the Dafny-verified `observe` function live to determine BOTH inclusion AND slot order!
      const view = world.space(this.options.verifiedPromptSpace);
      const slotted: Array<{ slot: number; section: PromptSectionContribution }> = [];
      for (const item of rawItems) {
        const slot = view.observe(item.payload.sectionId);
        if (slot >= 0) {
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
   * Execute one multi-step agent turn pinned on the current `World` via `chord.run()`.
   * Retries, tool calls, and prompt assembly all stay consistent on the pinned snapshot
   * even if `reloadProfile(..., { waitForDrain: false })` commits a newer generation concurrently.
   */
  async runTurn(userPrompt: string, hooks?: TurnHooks): Promise<TurnExecutionResult> {
    if (!this.booted || !this.currentProfile) {
      throw new Error("ChordHarness must be booted before runTurn()");
    }
    const maxRetries = this.currentProfile.maxRetries ?? 2;

    return this.chord.run(async (world) => {
      if (!canStartTurn(this.turnState)) {
        throw new Error("Harness invariant violation: canStartTurn failed (another turn is running)");
      }

      // Pin readOnly from this World's actual confinement guard config (not mutable outer profile)
      const pinnedGen = world.generation;
      const store = world.service("sessionStore");
      const llm = world.service("llm");
      const toolsView = world.space(toolsSpace);
      const guardsView = world.space(toolGuardsSpace);
      const hooksView = world.space(toolHooksSpace);

      this.turnState = stepStartTurn(this.turnState, userPrompt);
      const turnId = this.turnState.turnCount;
      const pinnedReadOnly = this.turnState.pinnedReadOnly;

      store.append("turn_start", turnId, pinnedGen, "system", "");
      store.append("user", turnId, pinnedGen, "user", userPrompt);

      const systemPrompt = this.assembleSystemPrompt(world);
      const toolSchemas = toolsView.winners().map((w) => ({
        name: w.payload.name,
        description: w.payload.description,
        access: w.payload.access,
      }));

      if (hooks?.afterPin) {
        await hooks.afterPin(world);
      }

      let finalContent = "";
      let attemptsInTurn = 0;
      const toolCallsExecuted: Array<{ name: string; allowed: boolean; output: string }> = [];

      try {
        while (canRecordModelSuccess(this.turnState)) {
          let response: Awaited<ReturnType<LlmAdapterService["complete"]>> | null = null;
          let lastError: unknown = null;

          for (let attempt = 0; attempt <= maxRetries; attempt++) {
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
              if (!canRecordModelAttempt(this.turnState)) {
                throw new Error("Harness invariant violation: canRecordModelAttempt failed");
              }
              this.turnState = stepRecordModelAttempt(this.turnState, msg);
              store.append("assistant_attempt", turnId, pinnedGen, "assistant", msg);
            }
          }

          if (!response) {
            throw lastError instanceof Error ? lastError : new Error(String(lastError));
          }

          this.turnState = stepRecordModelSuccess(this.turnState, response.content);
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
                !canExecuteToolStep(this.turnState, tool.access, pathConfined, !guardVerdict.allow)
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
            this.turnState = stepRecordToolOutcome(this.turnState, call.name, argsSummary, output);
            store.append("tool_call", turnId, pinnedGen, "assistant", argsSummary, call.name);
            store.append("tool_result", turnId, pinnedGen, "tool", output, call.name);
            toolCallsExecuted.push({ name: call.name, allowed, output });
          }
        }
      } finally {
        if (canFinishTurn(this.turnState)) {
          const finishedTurnId = this.turnState.turnCount;
          this.turnState = stepFinishTurn(this.turnState);
          store.append("turn_end", finishedTurnId, pinnedGen, "system", "");
        }
      }

      return {
        turnId,
        pinnedWorldGen: pinnedGen,
        pinnedReadOnly,
        systemPrompt,
        finalContent,
        steps: this.turnState.log.filter((e) => e.turnId === turnId && e.kind === "assistant").length,
        attempts: attemptsInTurn,
        toolCallsExecuted,
      };
    });
  }

  /** Append a durable compaction barrier resetting model-visible history cleanly. */
  compact(summary: string): void {
    if (!this.booted) throw new Error("ChordHarness is not booted");
    const world = this.chord.snapshot();
    const store = world.service("sessionStore");
    this.turnState = stepCompactLog(this.turnState, summary);
    store.append("compaction", this.turnState.turnCount, world.generation, "system", summary);
  }

  snapshot(): World<HarnessServices> {
    return this.chord.snapshot();
  }

  inspectTurnState(): Readonly<HarnessTurnState> {
    return {
      ...this.turnState,
      log: [...this.turnState.log],
    };
  }

  /** Access the isolated read-only subagent filesystem realm (`scope({ realm: "subagent:ro" })`). */
  subagentFs(): WorkspaceFsService {
    return this.chord.snapshot().service("workspaceFs", "subagent:ro");
  }

  async dispose(): Promise<CommitResult> {
    const res = await this.chord.dispose();
    this.booted = false;
    this.currentProfile = null;
    return res;
  }
}
