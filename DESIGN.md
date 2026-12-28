# Design: `chord-harness-lemmascript`

A small, verified, everything-is-a-plugin AI agent harness built directly on [`chord-lemmascript`](https://github.com/midspiral/chord-lemmascript) (`github:midspiral/chord-lemmascript`), inspired by [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness).

---

## 1. Purpose

`chord-harness-lemmascript` has two goals:

1. **Test `chord-lemmascript` as a real external dependency.**
   Rather than copying or extending Chord's runtime, this repo installs `"chord-lemmascript": "github:midspiral/chord-lemmascript"` and uses its public API (`Chord`, `defineModule`, `scope`, built-in Contribution Spaces, and `chord-lemmascript/witness`) to build a working, live-reconfigurable agent harness.
2. **Explore compositional verification on top of a verified composition layer.**
   Chord already proves *how modules wire, reconcile, fold, pin readers, and release*. This project does not re-prove Chord; instead, it proves **agent-harness domain invariants** — session-log settlement, workspace path confinement, monotonic tool authorization, budget-bounded prompt assembly, and turn-snapshot consistency across live profile reloads — directly on top of Chord.

---

## 2. Separation of Concerns: Chord vs. Harness

| Layer | Owned by `chord-lemmascript` | Owned by `chord-harness-lemmascript` |
|---|---|---|
| **Module graph & wiring** | Unique IDs, realm-disjoint provisions, cycle rejection, topological boot/teardown (`planWorld`) | Concrete plugin modules (`session-store`, `workspace-fs`, `llm`, `tools`, `guardrails`, `prompt-sections`, `agent-loop`) |
| **Live upgrades & continuity** | Sound & maximal tied-note retention (`diffWorlds`), atomic RCU cutover, reverse-order release | Pre-acquire admission gate enforcing harness policies (e.g., never drop mandatory confinement guards or restart the live session store unintentionally) |
| **Declarative registries** | History-independent dispatch, guard, and pipeline folds + witness admission gate | Tool dispatch (`tools`), monotonic safety/approval guards (`tool-guards`), ordered prompt sections & tool hooks (`prompt-sections`, `tool-hooks`), and a proof-carrying custom space |
| **Domain semantics & proofs** | Control-plane theorems (Theorems 1–12 in Chord) | Session-log projection laws, lexical path confinement, read-only authorization monotonicity, and temporal turn/reload safety |

---

## 3. Everything-Is-a-Plugin Architecture

Every harness capability is a Chord module, partitioned cleanly into **stateful tied resources**, **history-independent declarative spaces**, and **scoped isolation realms**:

```mermaid
flowchart LR
  subgraph Tied["Stateful Tied Resources (preserve live history)"]
    SS["session-store\n(append-only event log)"]
    FS["workspace-fs\n(confined root handle)"]
    LLM["llm\n(swappable model adapter)"]
  end

  subgraph Spaces["Declarative Contribution Spaces (history-independent)"]
    PS["prompt-sections\n(PipelineSpace / witness space)"]
    TD["tools\n(DispatchSpace)"]
    TG["tool-guards\n(GuardSpace: deny-overrides)"]
    TH["tool-hooks\n(PipelineSpace: pre/post)"]
  end

  subgraph Loop["Execution (RCU-pinned per turn)"]
    AL["agent-loop\nchord.run(world => runTurn)"]
  end

  SS --> AL
  FS --> TD
  LLM --> AL
  PS --> AL
  TD --> AL
  TG --> AL
  TH --> AL
```

### 3.1 Core Service Seams
- **`turn-policy` (World-pinned service):** Pure Chord service holding `{ readOnly, maxSteps, maxRetries }` directly on each immutable `World` snapshot so active turns and post-cutover turns read policy atomically from `world.service("turnPolicy")` without duplicated shadow state.
- **`session-store` (tied resource):** Owns the single authoritative durable append-only event log (`turn/start`, `user/message`, `assistant/attempt`, `assistant/message`, `tool/call`, `tool/result`, `compaction`, `turn/end`). Stays **tied** across tool, prompt, guardrail, and model reloads so live conversations never lose state or close mid-session.
- **`workspace-fs` (tied resource):** Owns workspace root identity and safe file operations (`read`, `list`, `write`, `grep`). Enforces lexical path confinement via the verified kernel plus runtime `realpath` symlink checks.
- **`llm` (swappable provider):** Minimal request/response adapter interface. Ships with:
  - a deterministic scripted/mock adapter (for offline demos, tests, and live MBT with zero API keys), and
  - an optional zero-dependency OpenAI/DeepSeek-compatible HTTP Chat Completions adapter (`DEEPSEEK_API_KEY` / `OPENAI_API_KEY`, built-in `fetch`) with full function `tools` schemas, `tool_calls`, and `role: "tool"` (`tool_call_id`) replay.
- **`agent-loop`:** Runs multi-step turns (`model call -> guarded tool calls -> repeat until done or step cap`) inside `chord.run(world => ...)`.

### 3.2 Declarative Contribution Spaces
- **`prompt-sections` (`PipelineSpace`, plus optional witness-verified budgeted variant):** Plugins contribute prioritized system-prompt sections (`base-instructions`, `workspace-facts`, `tool-schemas`, domain skills). Toggling plugins never scrambles section order.
- **`tools` (`DispatchSpace`):** Plugins contribute named tool handlers with priority. A specialized tool cleanly overrides a generic fallback without `[A, B] -> [B, A]` rollback drift.
- **`tool-guards` (`GuardSpace` — monotonic deny-overrides):** Every active guardrail evaluates every tool call before execution (`workspace-confinement`, `read-only-mode`, `denylist`, interactive approval). Any `{ allow: false }` blocks execution regardless of plugin order.
- **`tool-hooks` (`PipelineSpace`):** Deterministic pre/post tool instrumentation (argument logging, secret redaction on tool outputs).

### 3.3 Isolated Subagent Realms (`scope`)
Just as `deepseek-harness` isolates subagent capabilities via scoped service rows, subagents compose with Chord's `scope()` combinator:

```ts
scope(
  {
    isolate: ["workspace-fs"],
    realm: "subagent:ro",
    intercept: { sandbox: { readOnly: true, maxBytes: 65_536 } },
  },
  [SubagentFs, SubagentTools],
)
```

Because Chord folds merged `intercept` policies into canonical module fingerprints and enforces realm-exact wiring, a read-only subagent cannot accidentally inherit the parent's write-capable filesystem service or stale policy. *(In v0, `"subagent:ro"` exposes the isolated read-only filesystem service; full subagent tool/turn dispatch is deferred.)*

---

## 4. Turn Flow & Live Profile Reconciliation

### 4.1 Turn Execution (Atomic World Pinning)
Each turn executes inside `chord.run(async (world) => ...)`:

```text
turn/start (pinned to World_k)
  append user/message -> session-store
  assemble system prompt from world.space(promptSections) + active tool schemas
  loop (up to maxSteps):
    deriveMessages(sessionLog)   // excludes failed/cancelled assistant/attempts; honors latest compaction
    call world.service("llm")
      on failure / cancellation:
        append assistant/attempt (durable audit, NOT model-visible history)
        retry within the SAME pinned World_k (or close turn on unrecoverable failure)
      on success:
        append assistant/message (settled, model-visible)
    if no tool calls: break
    for each tool call:
      append tool/call
      check world.space(toolGuards).evaluate(call) + verified authorizeToolCall(...)
      if denied: append denied tool/result (tool handler NEVER executes)
      if allowed: execute world.space(tools).resolve(call.name) + toolHooks -> append tool/result
turn/end (unpins World_k; retired handles may now drain)
```

Because `chord.run(...)` pins `World_k` for the entire turn:
- Multi-step tool loops and retries always see one consistent combination of model, prompt sections, tool schemas, and guardrails.
- A live profile reload can cut over atomically to `World_{k+1}` while an active turn finishes cleanly on `World_k`; the next turn automatically starts on `World_{k+1}`.

### 4.2 Live Profile Reload & Admission Gate
A **profile** is a plain declarative `PlainValue` object (JSON-loadable) describing active plugins, model config, guardrail modes (`readOnly`, `deniedTools`, `maxSteps`), and prompt sections. Reconciling a new profile is a single `chord.commit(buildProfileModules(profile), { gate })`:

- **Pre-acquire admission gate:** Rejects candidate profiles *before* acquiring resources if they violate host invariants — for example, attempting to remove the mandatory `workspace-confinement` guard or unexpectedly replacing the tied `session-store` handle without an explicit reset flag.
- **RCU re-entrancy discipline:** Respecting Chord's RCU rule, profile reloads are always scheduled and awaited **outside** `chord.run(...)` (never awaited inside a pinned turn).

---

## 5. Formal Verification Plan

### 5.1 Pure Harness Kernel (`src/harness_kernel.ts` → LemmaScript + Dafny)
All pure domain rules live in one structurally recursive LemmaScript kernel (`0 assume`, `0 axiom`, additions-only `lsc gen-check`):

1. **Session Log & History Projection Laws (`appendEvent`, `deriveMessages`):**
   - **Attempt isolation:** `assistant/attempt` events (failed, retried, or cancelled calls) never appear in `deriveMessages(log)`.
   - **Compaction barrier soundness:** Adding a `compaction` event cleanly truncates pre-compaction messages so `deriveMessages` reflects only the compaction summary plus subsequent settled messages.
   - **Append-only prefix stability:** Appending an event never mutates or reorders earlier log indices, and settled messages after the latest compaction remain preserved across subsequent non-compaction appends.
   - **Turn well-formedness:** Guarded transitions (`canStartTurn`, `canLogStep`, `canEndTurn`) enforce strict single-open-turn discipline (no nested or dangling turns).

2. **Lexical Path Confinement (`isPathConfined`):**
   - Pure segment-level check over workspace-relative paths: rejects empty paths, leading `/` or Windows drive prefixes, NUL bytes, and any path whose normalized depth ever drops below `0` (`..` traversal escape).
   - **Theorem:** Any accepted path resolves strictly inside the workspace root with zero `..` segments and non-negative prefix depth at every step.

3. **Tool Authorization & Monotonic Read-Only Policy (`authorizeToolCall`):**
   - Combines tool mutability class (`"read"` vs. `"write"`), `readOnly` policy flag, `deniedTools` set, and `isPathConfined` (for path-bearing tools).
   - **Theorem (Monotonic Safety):** Whenever `readOnly == true`, *no* `"write"`-class tool call is ever authorized; whenever a path argument fails `isPathConfined`, *no* filesystem tool call is ever authorized — regardless of tool priority or registration order.

### 5.2 Proof-Carrying Custom Space (`chord-lemmascript/witness`)
Admit one harness-owned custom space through `chord-lemmascript/witness` (`admitVerifiedSpace` against Chord's `HostObligation_SwapInvariant`):
- Candidate: **Budget-bounded prompt-section packer** — sorts active prompt sections deterministically by `(priority DESC, tieRank ASC)` and packs sections greedily while staying within a token budget. Because naive greedy packing in insertion order depends heavily on plugin load order once the budget fills up, proving `HostObligation_SwapInvariant` gives a genuinely nontrivial formal-methods payoff inside the harness!

### 5.3 Contract-Linked Quint + Exhaustive TLC (`specs/harness.qnt`) + Live MBT
Extract contracts from `src/harness_kernel.ts` via `lemmascript-quint check` and model bounded multi-turn execution interleaved with live profile reloads (toggling `readOnly`, swapping tools/models, injecting failed attempts and compactions):

- **Invariants checked exhaustively in TLC:**
  1. `TurnSnapshotConsistencyInv`: Every step, tool call, and retry inside an open turn observes the exact generation captured at `turn/start`.
  2. `SessionContinuityInv`: `session-store` handle generation stays constant across live tool/guard/model reloads (zero event loss).
  3. `NoUnauthorizedMutationInv`: No `"write"` tool ever executes while the turn's pinned World has `readOnly == true` or an unconfined path.
  4. `NoAttemptLeakInv`: `deriveMessages` never includes failed/cancelled `assistant/attempt` records.
  5. `SingleOpenTurnInv`: Turn start/end pairing is strictly balanced; cancellation cleanly closes the turn without leaking uncommitted state.
- **Negative controls (`specs/bug_*.qnt`):** Targeted mutant specs violating each invariant, confirmed caught in both Quint simulation and TLC.
- **Live MBT (`test/mbt.test.ts`):** Replays adversarial Quint traces directly against the real async `ChordHarness` running on top of `chord-lemmascript` installed from GitHub, observing state directly from the live `Chord` snapshot and real `SessionStore` log.

---

## 6. Explicit Non-Goals & Trust Boundaries (TCB)

To keep the repository small, legible, and honest:

- **Non-goals:** No Web/Desktop UI, no multi-package pnpm workspace, no built-in npm plugin installer, no re-verification of Chord internals, and no OS container/VM virtualization.
- **Explicit TCB:**
  1. **OS filesystem symlinks:** Dafny proves *lexical* path confinement (`isPathConfined`); preventing symlink escapes on a real OS filesystem relies on runtime `fs.realpath` checks in `workspace-fs` (tested empirically, not modeled in Dafny).
  2. **External LLM APIs & real tool side effects:** The optional HTTP model adapter and real `fs` calls sit outside the formal model.
  3. **LemmaScript / Dafny / Quint / TLC toolchain** and the upstream `chord-lemmascript` package.

---

## 7. Settled Design Decisions (v0)

1. **Proof-carrying custom space:** Built as a **budget-bounded prompt-section packer** (`PRIORITY_BUDGET_PACKER`, sorting by `(priority DESC, tieRank ASC)` and packing up to `minBudget`, verified via `chord-lemmascript/witness` against `HostObligation_SwapInvariant`), contrasted against a negative control (`GREEDY_INSERTION_PACKER`) that fails Dafny verification.
2. **Persistence mode for `session-store`:** Defaults to in-memory with optional JSONL file backing (`filePath?: string` in module `config`), keeping offline tests instant while supporting durable logs.
3. **Profile reload trigger:** Kept strictly **host-driven** in v0 (`harness.reloadProfile(nextProfile)` awaited outside `chord.run()`). Agent-proposed profile changes remain explicitly out of scope (TBD) for v0.
