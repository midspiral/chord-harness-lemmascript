# `chord-harness-lemmascript` — Verified Plugin Agent Harness on Chord

[![Verify](https://github.com/midspiral/chord-harness-lemmascript/actions/workflows/verify.yml/badge.svg)](https://github.com/midspiral/chord-harness-lemmascript/actions/workflows/verify.yml)

A small, verified, **everything-is-a-plugin** AI agent harness inspired by [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness), built directly on [`chord-lemmascript`](https://github.com/midspiral/chord-lemmascript) (`github:midspiral/chord-lemmascript`) and verified with [LemmaScript](https://github.com/midspiral/LemmaScript), Dafny, Quint/TLC, and 100% runtime-observed live model-based testing.

[Design](DESIGN.md) · [What Is Proved?](VERIFICATION.md)

---

## Why This Repo Exists

[`chord-lemmascript`](https://github.com/midspiral/chord-lemmascript) provides a verified live-composition control plane (atomic RCU World generations, maximal tied-note resource retention, and permutation-invariant Contribution Spaces).

`chord-harness-lemmascript` consumes `chord-lemmascript` as a real external library from GitHub and proves **agent-harness domain invariants compositionally on top of it**:

1. **Tied append-only Session Log (`session-store`):** Survives live model, tool, prompt, and guardrail reloads with zero session loss (in-memory by default, with optional durable JSONL file backing).
2. **History-independent Tools, Guardrails, Hooks & Prompt Assembly:**
   - Tools (`DispatchSpace`), monotonic deny-overrides guardrails (`GuardSpace`), secret-redaction hooks (`PipelineSpace`), and a **proof-carrying budget-bounded prompt-section packer** verified live through `chord-lemmascript/witness` (`HostObligation_SwapInvariant`).
3. **Atomic Turn Pinning (`chord.run`) & Live Profile Reload (`reloadProfile`):**
   - Each multi-step turn (including retries and tool calls) runs on one pinned immutable `World` snapshot while live profile reloads cut over atomically for the next turn — guarded by a pre-acquire admission gate blocking unsafe reloads.
4. **Isolated Read-Only Subagent Filesystem Realm (`scope`):**
   - Subagents compose via `scope({ isolate: ["workspaceFs"], realm: "subagent:ro", intercept: { sandbox: { readOnly: true } } })` without forking filesystem providers (providing an isolated read-only filesystem service; full subagent tool/turn dispatch is left out of v0).

---

## What Is Proved?

- **Dafny (46 VCs, 0 errors, 0 assumes, 0 axioms)** verifies [`src/harness_kernel.ts`](src/harness_kernel.ts) → [`proofs/src/harness_kernel.dfy`](proofs/src/harness_kernel.dfy) (enforced additions-only via `lsc gen-check`) plus [`proofs/harness_laws.dfy`](proofs/harness_laws.dfy):
  - **Attempt isolation (`Theorem_DeriveMessages_NoAttemptLeak`):** Failed/retried `assistant_attempt` events stay durably logged for audit but never enter `deriveMessages(log)`.
  - **Compaction barrier soundness (`Theorem_DeriveMessages_CompactionBarrier`):** A `"compaction"` event cleanly resets model-visible history to `[compactionSummary] + subsequentVisibleEvents`.
  - **Append-only prefix preservation (`Theorem_AppendEvent_PrefixPreserved`):** Appending events strictly preserves all prior indices and sequential `seq` numbering.
  - **Lexical workspace path confinement (`Theorem_PathConfinement_NoEscape`):** `isPathConfined` guarantees non-negative depth at *every* prefix (blocking even temporary `../workspace/file` escapes), zero empty/`"."`/`".."` segments after normalization, and rejection of absolute paths, drive prefixes, and NUL bytes.
  - **Monotonic tool authorization (`Theorem_AuthorizeToolCall_MonotonicSafety`):** `readOnly` unconditionally blocks `"write"` tools, unconfined paths are blocked, `deniedTools` are blocked, and tightening policy never turns a denied call into an allowed call.
  - **Pinned-turn & live-reload transitions (`Theorems 6–8`):** Live reloads preserve `pinnedTurnGen`, `pinnedReadOnly`, `sessionStoreGen`, and `log`; failed model attempts never alter `deriveMessages`; tool steps enforce pinned `readOnly` and path confinement.
- **Proof-Carrying Custom Space (`chord-lemmascript/witness`):**
  - `GREEDY_INSERTION_PACKER` (packs in raw load order) is **rejected by Dafny** (`HostObligation_SwapInvariant` fails on budget overflow).
  - `PRIORITY_BUDGET_PACKER` (computes permutation-invariant `minBudget`, sorts by `(priority DESC, tieRank ASC)`, proves `sumTokens <= budget`, and returns each section's verified 0-based slot index) is **verified by LemmaScript + Dafny** and executed live inside `ChordHarness`.
- **Quint & Exhaustive TLC (`specs/harness.qnt`):**
  - Checks **5 global safety invariants** (`TurnSnapshotConsistencyInv`, `SessionContinuityInv`, `NoUnauthorizedMutationInv`, `NoAttemptLeakInv`, `SingleOpenTurnInv`) over **207,489 distinct states** (`257,103` generated, depth `12`, 0 errors in 4s), plus **4/4 negative controls caught** in both simulation and TLC (`bug_attempt_leak`, `bug_unauthorized_write`, `bug_turn_gen_drift`, `bug_session_reset`).
- **Live Model-Based Testing (`test/mbt.test.ts`):**
  - Replays **60 adversarial Quint traces (660 steps)** — exercising 120 turns, 120 live profile reloads (including mid-turn reloads while `chord.run()` stays pinned), 88 retry attempts, 140 guarded tool steps on real files, and 60 compactions — comparing **full `SessionEvent` records** (including `seq`, `kind`, `turnId`, `worldGen`, tool outcomes, and real disk write/read effects) with **0 mismatches** and zero driver shadow state.

See [VERIFICATION.md](VERIFICATION.md) for the complete theorem matrix and Trusted Computing Base (TCB).

---

## Quick Start

Requires **Node.js 24+** (no API keys required; offline scripted LLM adapter runs out of the box):

```sh
git clone https://github.com/midspiral/chord-harness-lemmascript
cd chord-harness-lemmascript
npm install
npm run example:demo
npm run test
```

For formal verification (`verify:dafny`, `verify:quint`, `verify:tlc`, `test:mbt`, `test:witness`), also clone and build sibling checkouts of [`midspiral/LemmaScript`](https://github.com/midspiral/LemmaScript) and [`midspiral/lemmascript-quint`](https://github.com/midspiral/lemmascript-quint) alongside Dafny 4.11+, Quint 0.32+, and Java 21 (for TLC).

---

## Usage Example

```ts
import { ChordHarness, createScriptedLlmModule, type HarnessProfile, type HarnessServices } from "./src/index.ts";

const harness = new ChordHarness({
  llmModuleFactory: (profile) =>
    createScriptedLlmModule<HarnessServices>(
      profile.model,
      [
        {
          kind: "response",
          content: "Inspecting workspace",
          toolCalls: [{ id: "tc1", name: "list_dir", args: { path: "." } }],
        },
        { kind: "response", content: "Done." },
      ],
      undefined,
      profile.model,
    ),
});

const profile: HarnessProfile = {
  sessionId: "main-session",
  workspaceRoot: process.cwd(),
  model: "deepseek-v1",
  readOnly: false,
  includeSubagentRealm: true,
};

await harness.boot(profile);
const turn1 = await harness.runTurn("List files in the workspace");

// Live reload: toggle read-only and swap model while keeping `session-store` tied (0 reconnects!)
const reload = await harness.reloadProfile({ ...profile, model: "deepseek-v2", readOnly: true });
reload.retained; // includes "session-store" and "workspace-fs"

await harness.dispose();
```

For real API calls, swap `llmModuleFactory` to `(profile) => createOpenAICompatibleLlmModule({ model: profile.model, baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" })`. *(Note: the built-in HTTP adapter currently performs text-only completions and does not yet wire tool-call schemas/responses over HTTP.)*

---

## Layout

```
src/harness_kernel.ts              Dafny-verified pure domain kernel (session log, path confinement, auth, turn/reload SM)
src/harness_kernel.contracts.qnt   Auto-generated Quint contracts (`lemmascript-quint check src/harness_kernel.ts`)
src/prompt_packer.ts               Proof-carrying budget-bounded prompt packer candidates (`chord-lemmascript/witness`)
src/session.ts                     Tied `session-store` module (in-memory + optional JSONL persistence)
src/tools.ts                       Workspace FS (lexical proof + `realpathSync` symlink check), tools, guards & hooks
src/llm.ts                         Swappable LLM seam (`ScriptedLlmAdapter` + optional OpenAI/DeepSeek `fetch` adapter)
src/harness.ts                     `ChordHarness` profile builder, admission gate, `scope()` subagent realm & `runTurn()`
proofs/src/harness_kernel.dfy(.gen) LemmaScript-generated Dafny verified via `lsc gen-check` (0 assumes, 0 axioms)
proofs/harness_laws.dfy            Unbounded Dafny proofs of Theorems 1–8 (46 total VCs, 0 errors)
specs/harness.qnt                  Contract-linked multi-turn + live-reload + retry + compaction spec (5 invariants)
specs/bug_*.qnt                    4 targeted negative controls (caught in both Quint sim & exhaustive TLC)
test/harness.test.ts               17 core runtime, JSONL, gate, pinned-turn, slow-release, priority-reload & subagent tests
test/mbt.test.ts                   Live `runQuintMBT` (60 traces, 660 steps, full event + disk observation, 0 mismatches)
test/witness.test.ts               Real LemmaScript + Dafny prompt packer witness, duplicate sectionId & demo tests
examples/live-harness-demo.ts      Standalone zero-API-key demo (including mid-turn live profile reload)
```

---

## Commands

```sh
npm run typecheck       # Strict TypeScript check against installed chord-lemmascript
npm run test            # Core harness runtime, JSONL, gate, pinned-turn & regression tests (17 tests)
npm run example:demo    # Run offline live plugin agent harness demo
npm run verify:dafny    # lsc gen-check + axiom-free check + Dafny (46 VCs, 0 errors)
npm run verify:quint    # Emit/typecheck contracts + 500-trace Quint sim + 4 negative controls
npm run verify:tlc      # Exhaustive TLC (207,489 distinct states) + 4 TLC negative controls
npm run test:mbt        # Live Quint MBT (60 traces, 660 steps against real ChordHarness)
npm run test:witness    # Real LemmaScript + Dafny prompt packer witness & demo tests (4 tests)
npm run verify          # Run typecheck, Dafny, Quint, core tests, live MBT & witness tests
npm run verify:all      # Everything including exhaustive TLC
```
