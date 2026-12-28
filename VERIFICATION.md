# What Is Proved About `chord-harness-lemmascript`?

`chord-harness-lemmascript` verifies **agent-harness domain invariants compositionally on top of** [`chord-lemmascript`](https://github.com/midspiral/chord-lemmascript) (which separately verifies module planning, maximal tied-note retention, contribution folds, reconciliation equivalence, and RCU cutover).

---

## 1. Unbounded Dafny Proofs (`proofs/src/harness_kernel.dfy` & `proofs/harness_laws.dfy`)

Verified by `npm run verify:dafny` and `./check-extra.sh` (**52 verified, 0 errors, 0 `assume`, 0 axioms**; `lsc gen-check` enforces additions-only correspondence with [`src/harness_kernel.ts`](src/harness_kernel.ts), and [`proofs/src/harness_kernel.dfy.gen`](proofs/src/harness_kernel.dfy.gen) is checked in and drift-checked in CI):

| Property | Dafny Theorem (`proofs/harness_laws.dfy`) | What It Guarantees (Unbounded) |
|---|---|---|
| **Attempt Isolation** | `Theorem_DeriveMessages_NoAttemptLeak` | No message in `deriveMessages(log)` ever has kind `assistant_attempt`, `turn_start`, or `turn_end`, and appending any `assistant_attempt` leaves `deriveMessages` bit-for-bit identical. |
| **Compaction Barrier** | `Theorem_DeriveMessages_CompactionBarrier` | Appending a `compaction` event `c` resets `deriveMessages` to `[msg(c)]`, and for any non-compaction suffix `tail`, `deriveMessages(prefix + [c] + tail) == [msg(c)] + projectVisibleMessages(tail)`. |
| **Append-Only Prefix Integrity** | `Theorem_AppendEvent_PrefixPreserved` | `appendSessionEvent` strictly preserves every prior event (`log'[..|log|] == log`) with sequential `seq == |log|`, and appending any non-compaction model-visible event extends `deriveMessages` by exactly `[msg]`. |
| **Lexical Path Confinement** | `Theorem_PathConfinement_NoEscape` | Whenever `isPathConfined` returns `true`: the path is non-empty, relative, NUL-free, and drive-free; **every prefix** has non-negative depth (no temporary `../workspace/file` escape); and `normalizePathSegments` contains zero `""`, `"."`, or `".."` entries with exact length `walkPathDepth(segments, 0)`. |
| **Monotonic Tool Authorization** | `Theorem_AuthorizeToolCall_MonotonicSafety` | `readOnly` unconditionally blocks `"write"` tools, `requireConfinedPath` blocks unconfined paths, `deniedTools` blocks listed tools, and tightening a policy can never turn a denied call into an allowed call. |
| **Reload Continuity & Pin Isolation** | `Theorem_Reload_PreservesPinnedTurnAndSession` | The reference transition `stepApplyProfileReload` preserves the running turn’s pin and the tied store’s generation and history. The runtime uses Chord cutover. Live MBT compares the observed transition to Quint with a fixed step limit. |
| **Attempt Step History Preservation** | `Theorem_AttemptStep_NeverChangesDerivedHistory` | `stepRecordModelAttempt` increments `countAttempts` by 1 while leaving `deriveMessages`, `pinnedTurnGen`, `pinnedReadOnly`, `stepsInTurn`, and `sessionStoreGen` unchanged. |
| **Pinned Tool Step Safety** | `Theorem_ToolStep_RespectsPinnedPolicy` | `canExecuteToolStep` enforces an active running turn, non-denied verdict, confined path, and zero `"write"` execution under `pinnedReadOnly`. |
| **Tool-Call Pairing Integrity** | `Theorem_DeriveMessages_ToolCallPairingPreserved` | Every kernel transition (`stepStartTurn`, `stepRecordModelAttempt`, `stepRecordModelSuccess`, `stepRecordToolOutcome` with non-empty `toolCallId`, `stepCompactLog`, `stepFinishTurn`, `stepApplyProfileReload`) preserves `areToolCallsPaired(deriveMessages(log))` — guaranteeing adjacent `(tool_call, tool_result)` pairs with the same non-empty `toolCallId` and matching `toolName` and zero orphaned `tool_result`s across retries and compactions. |

---

## 2. Proof-Carrying Prompt Packer (`src/prompt_packer.ts` via `chord-lemmascript/witness`)

Admitted at runtime through Chord's unmodified `DEFAULT_SPACE_OBLIGATION_DFY` (`HostObligation_SwapInvariant`, generating $S_n$ permutation invariance) via `lsc gen-check` + `dafny verify --verify-included-files`:

| Candidate | Gate Verdict | Reason |
|---|---|---|
| `GREEDY_INSERTION_PACKER` | **Rejected (`dafny_verify`)** | Raw insertion-order greedy packing depends on plugin order once token budget overflows (`[A, B]` packs `A`, `[B, A]` packs `B`). |
| `PRIORITY_BUDGET_PACKER` | **Verified & Executed Live** | Computes permutation-invariant `minBudget`, sorts by `(priority DESC, tieRank ASC)`, proves `sumTokens(packWithinBudget(xs, B)) <= B`, and returns each section's exact 0-based packed slot (`-1` if dropped). Executed live in `ChordHarness.assembleSystemPrompt()` under reversed section orders. |

---

## 3. Exhaustive TLC Model Checking & Negative Controls (`specs/harness.qnt`)

`specs/harness.qnt` imports [`src/harness_kernel.contracts.qnt`](src/harness_kernel.contracts.qnt) and explores up to 2 turns (`maxSteps = 2`), up to 1 retry attempt per turn, guarded read/write + confined/escaped tool calls, compaction, and live profile reloads toggling `readOnly` up to generation 3 (including mid-turn reloads while a turn is pinned):

| Check | Result |
|---|---|
| `specs/harness.qnt` (`Safety` = 6 invariants) | **257,103 states generated / 207,489 distinct states**, depth 12, **0 errors** (4s) |
| `specs/bug_attempt_leak.qnt` (treats `assistant_attempt` as visible) | **Caught** (`LeakyNoAttemptLeakInv` violated in both Quint sim & TLC) |
| `specs/bug_unauthorized_write.qnt` (ignores `pinnedReadOnly` on write) | **Caught** (`NoUnauthorizedMutationInv` violated in both Quint sim & TLC) |
| `specs/bug_turn_gen_drift.qnt` (stamps `activeWorldGen` mid-turn) | **Caught** (`TurnSnapshotConsistencyInv` violated in both Quint sim & TLC) |
| `specs/bug_session_reset.qnt` (live reload resets tied `session-store`) | **Caught** (`SessionContinuityInv` violated in both Quint sim & TLC) |
| `specs/bug_orphan_tool_result.qnt` (logs `tool_result` without paired `tool_call`) | **Caught** (`ToolCallPairingInv` violated in both Quint sim & TLC) |

---

## 4. Live Model-Based Testing & Runtime Suites

- **Live MBT ([`test/mbt.test.ts`](test/mbt.test.ts)):** `runQuintMBT` replays **60 adversarial traces (660 steps)** directly against a real async `ChordHarness` running on top of `chord-lemmascript` installed from GitHub — exercising 120 turns, 120 live profile reloads, 88 model retry attempts, 140 guarded tool steps on fresh per-step temp files (`out-<step>.txt`), and 60 compactions. Every step compares the **full `SessionEvent` record log** (`seq`, `kind`, `turnId`, `worldGen`, `role`, `toolName`, exact `toolCallId`, and abstracted `content` `"confined"`/`"escaped"` & `"executed"`/`"denied"`) against `specs/harness.qnt`, asserts `areToolCallsPaired`, and cross-checks real filesystem writes/reads on disk — **0 mismatches** and zero driver shadow state.
- **Core, HTTP & CLI Runtime Suites ([`test/harness.test.ts`](test/harness.test.ts), [`test/http_cli.test.ts`](test/http_cli.test.ts)):** 24 tests covering verified lexical path confinement & authorization, multi-step tool turns + secret redaction + retry isolation + compaction, tied `session-store` + durable JSONL persistence & reload, pre-acquire admission gate blocking unsafe reloads, mid-turn live reload preserving pinned Gen 1 writability while Gen 2 enforces read-only, real OS symlink escape blocking (including `grep_files`) + isolated `"subagent:ro"` `scope()` realm, zero `[A, B] -> [B, A]` tool override drift, concurrency/disposal/reset/snapshot regressions, local `node:http` OpenAI/DeepSeek function tool-calling (schemas, multi-tool `tool_call_id` replay across JSONL restarts, malformed tool JSON, tool execution error capture, compaction folding), and interactive CLI live reloads (`/ro`, `/model`, `/deny`, `/allow`, `/compact`, JSONL resume).
- **Witness & Demo Suite ([`test/witness.test.ts`](test/witness.test.ts)):** 4 tests verifying LemmaScript + Dafny rejection of `GREEDY_INSERTION_PACKER`, live admission/execution of `PRIORITY_BUDGET_PACKER`, duplicate `sectionId` rejection for static contributions at admission and for acquired contributions during verified prompt assembly, and [`examples/live-harness-demo.ts`](examples/live-harness-demo.ts) end-to-end (including mid-turn live reload).

---

## 5. Trusted Computing Base (TCB) & Scope Limitations

1. **OS filesystem symlinks & race conditions (TOCTOU):** Dafny proves *lexical* path confinement (`isPathConfined`). Preventing symlink escapes on a real filesystem relies on runtime `fs.realpathSync` checks in [`src/tools.ts`](src/tools.ts) (tested empirically in Tests 6 and 20, not modeled in Dafny), and OS-level concurrent filesystem races outside the harness process are out of scope.
2. **Upstream composition runtime (`chord-lemmascript`):** Control-plane guarantees (wiring, tied-note retention, folds, RCU cutover) are proved in [`midspiral/chord-lemmascript`](https://github.com/midspiral/chord-lemmascript).
3. **Async orchestration, HTTP wire serialization & subagent scope:** The pairing theorem assumes a paired initial history. On JSONL resume, the loader assigns deterministic IDs to legacy pairs in memory and checks the visible history with `areToolCallsPaired`. The two records are separate writes. If an interruption leaves an unmatched call, boot rejects the log and leaves the file untouched. Live MBT exercises the async loop with a scripted model. Runtime tests cover JSONL persistence, reset, local mock HTTP OpenAI/DeepSeek function tool calling (`serializeOpenAIMessages` / `parseOpenAIToolCalls`), and the interactive CLI. Live third-party API calls sit outside automated CI. The `"subagent:ro"` realm currently exposes an isolated read-only filesystem service rather than full subagent tool/turn dispatch.
4. **LemmaScript translation assumptions:** See [LemmaScript `MODEL.md`](https://github.com/midspiral/LemmaScript/blob/main/MODEL.md) for value-model boundaries (unbounded `int` vs. IEEE-754 `number`, immutable sequences).
5. **Verification tooling:** Dafny, Z3, Quint, Apalache, TLC, and `chord-lemmascript/witness` static audits.
