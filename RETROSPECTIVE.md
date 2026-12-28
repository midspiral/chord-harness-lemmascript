# Retrospective: Building a Verified Agent Harness on Chord

[`DESIGN.md`](DESIGN.md) stated two goals for `chord-harness-lemmascript`: test [`chord-lemmascript`](https://github.com/midspiral/chord-lemmascript) as a real external dependency, and explore compositional formal verification on top of a verified live-composition layer.

This note summarizes what we learned from building v0 and v0.2 — including real tool-calling sessions against OpenAI. (General library-consumer patterns and gotchas for *any* app built on Chord are documented in [`chord-lemmascript/TUTORIAL.md` §7](https://github.com/midspiral/chord-lemmascript/blob/main/TUTORIAL.md#7-practical-patterns--gotchas-when-building-on-chord).)

---

## 1. How `chord-lemmascript` Held Up

Once `chord-lemmascript` gained `dist/` packaging (`e7c00ff`) so Node 24 and `tsc` could consume it from `node_modules`, we built the entire agent harness — tools, guardrails, hooks, JSONL sessions, HTTP tool calling, and the interactive CLI — without modifying a single line of Chord's runtime or proofs:

- **Tied stateful resources vs. history-independent spaces fit an agent harness naturally.** `session-store` and `workspace-fs` stayed tied (`acquiredGen=1`) across live `/ro`, `/model`, `/deny`, `/allow`, and mid-turn reloads, while `DispatchSpace` (`tools`), monotonic deny-overrides `GuardSpace` (`tool-guards`), and `PipelineSpace` (`tool-hooks`, `prompt-sections`) gave zero `[A, B] -> [B, A]` override/rollback drift.
- **RCU pinning (`chord.run`) + `waitForDrain: false` + `dispose()` draining** handled multi-step tool turns, mid-turn profile reloads, slow releases, and clean shutdown out of the box.
- **Pre-acquire `gate` and `scope()`** enforced mandatory confinement guards, blocked unintended/mid-turn session resets, and isolated `"subagent:ro"` with folded `sandbox: { readOnly: true }` policy fingerprints.
- **`chord-lemmascript/witness` (`admitVerifiedSpace`)** proved genuinely useful on a real domain problem: Dafny rejected an insertion-order greedy prompt packer (`GREEDY_INSERTION_PACKER`) and admitted a permutation-invariant priority/budget packer (`PRIORITY_BUDGET_PACKER`) executed live in `ChordHarness`.

The concrete consumer boundaries we hit along the way (shadowing World state, `dispose()` advancing to an empty generation, dynamically acquired contributions vs. pre-acquire `gate`, shared JSONL files during in-flight replacement, single-overlap RCU drain, and `{ lscPath }` from `node_modules`) are folded directly into [`chord-lemmascript/TUTORIAL.md` §7](https://github.com/midspiral/chord-lemmascript/blob/main/TUTORIAL.md#7-practical-patterns--gotchas-when-building-on-chord) so other Chord users find them upfront.

---

## 2. Compositional Verification Lessons

1. **Compositional verification keeps domain proofs small and fast.**
   Because Chord already proved module wiring, maximal tied-note retention, contribution folds, and RCU cutover, `chord-harness-lemmascript` did not re-prove any of it. The harness proofs stayed focused purely on agent-harness invariants: 52 Dafny VCs (`0 assumes`, `0 axioms`), 6 contract-linked Quint invariants checked exhaustively over 207,489 distinct TLC states in 4 seconds, 5/5 negative controls caught in both simulation and TLC, and 660 live MBT steps.
2. **Execute verified transition outputs directly — never discard them.**
   An intermediate refactor called `stepRecordModelSuccess(...)` and then manually re-called `store.append(...)`, silently weakening proof-to-runtime correspondence. Persisting events directly from each verified transition's return value (`appendStepEvents(store, step*(...))`) restored direct execution while keeping `SessionStore` as the single authoritative log.
3. **Weak MBT projections hide broken implementations.**
   Comparing only event *kinds* in live MBT let a mutant that unconditionally denied every tool call pass all 660 steps. Strengthening [`test/mbt.test.ts`](test/mbt.test.ts) to compare full `SessionEvent` records (exact `toolCallId`, abstracted call/result outcomes, `areToolCallsPaired`, and real filesystem effects on disk) caught that mutant on trace 1, step 2.
4. **Inductive preservation theorems need boot-time base-case checks.**
   `Theorem 9` proves every kernel transition preserves `areToolCallsPaired(deriveMessages(log))` — *assuming* the initial log is paired. Because `tool_call` and `tool_result` are separate JSONL writes, a crash mid-pair can leave an unpaired log on disk. Validating `areToolCallsPaired` on JSONL load (while upgrading complete legacy pre-ID logs in memory and rejecting incomplete logs without touching the file) enforced the theorem's precondition at the persistence boundary.

---

## 3. Real-LLM Integration Lessons

Running against real provider endpoints exposed assumptions that scripted and mock tests missed:

- **Thinking/reasoning modes conflict with portable Chat Completions tool replay.**
  - Current DeepSeek models enable thinking mode by default and reject tool round trips unless `reasoning_content` is replayed (or `thinking: { type: "disabled" }` is sent).
  - OpenAI's `gpt-6-luna` returned HTTP 400 on Chat Completions function tools until `reasoning_effort: "none"` was sent.
  - Keeping the durable session log portable across live `/model` switches meant disabling provider-specific opaque reasoning state on the wire (`thinking: { type: "disabled" }` on `api.deepseek.com`, optional `reasoningEffort` / `--reasoning-effort` on OpenAI) rather than coupling the verified session kernel to one vendor's reasoning format.
- **Unvalidated tool arguments and filesystem edge cases bite immediately.**
  - Non-string `path` arguments (e.g. `["README.txt"]`) were silently coerced by `String(...)` into valid filenames until rejected explicitly before authorization.
  - Malformed tool-argument JSON and runtime `tool.execute` errors (e.g. `ENOENT`) must become paired, redacted `tool_result` entries rather than crashing the turn mid-batch.
  - `grep_files` initially checked `realpathSync` only on its starting directory, missing external or broken symlinks inside subdirectories.
  - Keeping the JSONL session file outside `--workspace` prevents `grep_files` from searching the conversation transcript itself.
- **Piped/queued CLI input races `readline.question`.**
  Subscribing `rl[Symbol.asyncIterator]()` before `boot()` preserved queued lines arriving during an async turn instead of dropping them.

---

## 4. What Next

Chord held up cleanly as a verified composition substrate, and the harness now runs end-to-end against live models. The next useful feedback will come from real interactive usage before deciding whether to add full subagent turn dispatch, streaming/cancellation, or a minor ergonomic release of `chord-lemmascript`.
