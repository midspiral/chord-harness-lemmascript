// Unbounded Domain Formal Proofs for `chord-harness-lemmascript`
//
// Proves agent-harness domain guarantees directly over LemmaScript's generated
// `proofs/src/harness_kernel.dfy` (building on top of `chord-lemmascript`'s verified control plane):
//   1. Session Log & Model History Projection: attempt isolation, compaction barriers,
//      and append-only prefix preservation.
//   2. Lexical Workspace Path Confinement: non-negative prefix depth (zero temporary escapes)
//      and canonical normalized segments free of `""`, `"."`, and `".."`.
//   3. Monotonic Tool Authorization: read-only write blocking, path confinement enforcement,
//      denylist blocking, and monotonicity under policy tightening.
//   4. Pinned-Turn & Live-Reload State Machine: live profile reloads preserve the pinned turn
//      and tied session store; failed model attempts never leak into derived history; tool
//      execution respects pinned read-only and path confinement guards.
//
// Axiom-free (zero `assume`, zero `axiom`).

include "src/harness_kernel.dfy"

// =========================================================================
// 0. Sequence & Helper Equivalences
// =========================================================================

lemma Lemma_StrInList_Equiv(xs: seq<string>, target: string)
  ensures strInList(xs, target) <==> target in xs
  decreases |xs|
{
  if |xs| > 0 {
    Lemma_StrInList_Equiv(xs[1..], target);
  }
}

lemma Lemma_PopSegment_Init(xs: seq<string>)
  requires |xs| > 0
  ensures popSegment(xs) == xs[..|xs| - 1]
  decreases |xs|
{
  if |xs| > 1 {
    Lemma_PopSegment_Init(xs[1..]);
    assert xs[..|xs| - 1] == [xs[0]] + xs[1..][..|xs[1..]| - 1];
  }
}

lemma Lemma_HasCompaction_Equiv(events: seq<SessionEvent>)
  ensures hasCompaction(events) <==> (exists i :: 0 <= i < |events| && events[i].kind.compaction?)
  decreases |events|
{
  if |events| > 0 {
    Lemma_HasCompaction_Equiv(events[1..]);
    if hasCompaction(events[1..]) {
      var j :| 0 <= j < |events[1..]| && events[1..][j].kind.compaction?;
      assert events[j + 1].kind.compaction?;
    }
    if exists i :: 0 <= i < |events| && events[i].kind.compaction? {
      var i :| 0 <= i < |events| && events[i].kind.compaction?;
      if i > 0 {
        assert events[1..][i - 1].kind.compaction?;
      }
    }
  }
}

lemma Lemma_HasCompaction_Concat(a: seq<SessionEvent>, b: seq<SessionEvent>)
  ensures hasCompaction(a + b) <==> (hasCompaction(a) || hasCompaction(b))
{
  Lemma_HasCompaction_Equiv(a);
  Lemma_HasCompaction_Equiv(b);
  Lemma_HasCompaction_Equiv(a + b);
  if hasCompaction(a) {
    var i :| 0 <= i < |a| && a[i].kind.compaction?;
    assert (a + b)[i].kind.compaction?;
  }
  if hasCompaction(b) {
    var j :| 0 <= j < |b| && b[j].kind.compaction?;
    assert (a + b)[|a| + j].kind.compaction?;
  }
  if hasCompaction(a + b) {
    var k :| 0 <= k < |a + b| && (a + b)[k].kind.compaction?;
    if k < |a| {
      assert a[k].kind.compaction?;
    } else {
      assert b[k - |a|].kind.compaction?;
    }
  }
}

lemma Lemma_ProjectVisible_OnlyVisible(events: seq<SessionEvent>)
  ensures forall m :: m in projectVisibleMessages(events) ==> isModelVisibleKind(m.kind)
  decreases |events|
{
  if |events| > 0 {
    Lemma_ProjectVisible_OnlyVisible(events[1..]);
  }
}

lemma Lemma_ProjectVisible_Concat(a: seq<SessionEvent>, b: seq<SessionEvent>)
  ensures projectVisibleMessages(a + b) == projectVisibleMessages(a) + projectVisibleMessages(b)
  decreases |a|
{
  if |a| == 0 {
    assert a + b == b;
  } else {
    assert (a + b)[0] == a[0] && (a + b)[1..] == a[1..] + b;
    Lemma_ProjectVisible_Concat(a[1..], b);
  }
}

lemma Lemma_SliceCompaction_AppendNonCompaction(events: seq<SessionEvent>, ev: SessionEvent)
  requires !ev.kind.compaction?
  ensures sliceFromLatestCompaction(events + [ev]) == sliceFromLatestCompaction(events) + [ev]
  decreases |events|
{
  if |events| == 0 {
    assert events + [ev] == [ev];
    assert ([ev])[1..] == [];
  } else {
    assert (events + [ev])[0] == events[0];
    assert (events + [ev])[1..] == events[1..] + [ev];
    Lemma_HasCompaction_Concat(events[1..], [ev]);
    assert !hasCompaction([ev]);
    if hasCompaction(events[1..]) {
      Lemma_SliceCompaction_AppendNonCompaction(events[1..], ev);
    }
  }
}

lemma Lemma_SliceCompaction_AtCompaction(
  prefix: seq<SessionEvent>,
  comp: SessionEvent,
  tail: seq<SessionEvent>
)
  requires comp.kind.compaction?
  requires !hasCompaction(tail)
  ensures sliceFromLatestCompaction(prefix + [comp] + tail) == [comp] + tail
  decreases |prefix|
{
  if |prefix| == 0 {
    assert prefix + [comp] + tail == [comp] + tail;
    assert ([comp] + tail)[0] == comp;
    assert ([comp] + tail)[1..] == tail;
  } else {
    var xs := prefix + [comp] + tail;
    assert xs[0] == prefix[0];
    assert xs[1..] == prefix[1..] + [comp] + tail;
    Lemma_HasCompaction_Concat(prefix[1..], [comp] + tail);
    assert hasCompaction([comp] + tail) by {
      assert ([comp] + tail)[0] == comp;
    }
    Lemma_SliceCompaction_AtCompaction(prefix[1..], comp, tail);
  }
}

// =========================================================================
// 1. Session Log & Model History Projection Theorems (Theorems 1–3)
// =========================================================================

/**
 * Theorem 1 (Attempt Isolation — Zero Failed/Cancelled Attempt Leakage):
 *   (a) Every message returned by `deriveMessages(log)` has a model-visible kind —
 *       never `assistant_attempt`, `turn_start`, or `turn_end`.
 *   (b) Appending an `assistant_attempt` event leaves `deriveMessages` bit-for-bit identical.
 */
lemma Theorem_DeriveMessages_NoAttemptLeak(
  log: seq<SessionEvent>,
  turnId: int,
  worldGen: int,
  role: string,
  content: string,
  toolName: string,
  toolCallId: string
)
  ensures forall m :: m in deriveMessages(log) ==>
    isModelVisibleKind(m.kind) &&
    !m.kind.assistant_attempt? &&
    !m.kind.turn_start? &&
    !m.kind.turn_end?
  ensures deriveMessages(appendSessionEvent(log, assistant_attempt, turnId, worldGen, role, content, toolName, toolCallId)) ==
          deriveMessages(log)
{
  Lemma_ProjectVisible_OnlyVisible(sliceFromLatestCompaction(log));
  var ev := SessionEvent(|log|, assistant_attempt, turnId, worldGen, role, content, toolName, toolCallId);
  Lemma_SliceCompaction_AppendNonCompaction(log, ev);
  Lemma_ProjectVisible_Concat(sliceFromLatestCompaction(log), [ev]);
  assert projectVisibleMessages([ev]) == [];
}

/**
 * Theorem 2 (Compaction Barrier Soundness):
 *   (a) Appending a `compaction` event `c` resets `deriveMessages` to `[msg(c)]`,
 *       cleanly discarding all pre-compaction history from model context.
 *   (b) For any non-compaction suffix `tail`, `deriveMessages(prefix + [c] + tail)`
 *       equals `[msg(c)] + projectVisibleMessages(tail)` — completely independent of `prefix`.
 */
lemma Theorem_DeriveMessages_CompactionBarrier(
  prefix: seq<SessionEvent>,
  comp: SessionEvent,
  tail: seq<SessionEvent>
)
  requires comp.kind.compaction?
  requires !hasCompaction(tail)
  ensures var compMsg := ModelMessage(comp.seq_, comp.kind, comp.role, comp.content, comp.toolName, comp.toolCallId);
          deriveMessages(prefix + [comp]) == [compMsg] &&
          deriveMessages(prefix + [comp] + tail) == [compMsg] + projectVisibleMessages(tail)
{
  Lemma_SliceCompaction_AtCompaction(prefix, comp, []);
  assert prefix + [comp] + [] == prefix + [comp];
  assert [comp] + [] == [comp];
  assert ([comp])[0] == comp && ([comp])[1..] == [];
  assert projectVisibleMessages([]) == [];
  assert projectVisibleMessages([comp]) == [ModelMessage(comp.seq_, comp.kind, comp.role, comp.content, comp.toolName, comp.toolCallId)];
  Lemma_SliceCompaction_AtCompaction(prefix, comp, tail);
  assert ([comp] + tail)[0] == comp && ([comp] + tail)[1..] == tail;
}

/**
 * Theorem 3 (Append-Only Prefix Preservation & Visible Append Exactness):
 *   (a) `appendSessionEvent` strictly preserves every prior event and stamps `seq == |log|`.
 *   (b) Appending any non-compaction model-visible event appends exactly `[msg]` to `deriveMessages(log)`.
 */
lemma Theorem_AppendEvent_PrefixPreserved(
  log: seq<SessionEvent>,
  kind: SessionEventKind,
  turnId: int,
  worldGen: int,
  role: string,
  content: string,
  toolName: string,
  toolCallId: string
)
  ensures var log' := appendSessionEvent(log, kind, turnId, worldGen, role, content, toolName, toolCallId);
          |log'| == |log| + 1 &&
          log'[..|log|] == log &&
          log'[|log|].seq_ == |log| &&
          (isModelVisibleKind(kind) && !kind.compaction? ==>
            deriveMessages(log') == deriveMessages(log) + [ModelMessage(|log|, kind, role, content, toolName, toolCallId)])
{
  var ev := SessionEvent(|log|, kind, turnId, worldGen, role, content, toolName, toolCallId);
  if isModelVisibleKind(kind) && !kind.compaction? {
    Lemma_SliceCompaction_AppendNonCompaction(log, ev);
    Lemma_ProjectVisible_Concat(sliceFromLatestCompaction(log), [ev]);
    assert ([ev])[0] == ev && ([ev])[1..] == [];
    assert projectVisibleMessages([ev]) == [ModelMessage(|log|, kind, role, content, toolName, toolCallId)];
  }
}

// =========================================================================
// 2. Lexical Workspace Path Confinement Theorem (Theorem 4)
// =========================================================================

ghost predicate CleanSegments(xs: seq<string>)
{
  forall i :: 0 <= i < |xs| ==> xs[i] != "" && xs[i] != "." && xs[i] != ".."
}

lemma Lemma_WalkPathDepth_PrefixNonNegative(segments: seq<string>, depth: int, k: int)
  requires depth >= 0
  requires walkPathDepth(segments, depth) >= 0
  requires 0 <= k <= |segments|
  ensures walkPathDepth(segments[..k], depth) >= 0
  decreases k
{
  if k > 0 {
    var h := segments[0];
    assert segments[..k][0] == h;
    assert segments[..k][1..] == segments[1..][..k - 1];
    if h == "." {
      Lemma_WalkPathDepth_PrefixNonNegative(segments[1..], depth, k - 1);
    } else if h == ".." {
      assert depth > 0;
      Lemma_WalkPathDepth_PrefixNonNegative(segments[1..], depth - 1, k - 1);
    } else {
      assert h != "";
      Lemma_WalkPathDepth_PrefixNonNegative(segments[1..], depth + 1, k - 1);
    }
  }
}

lemma Lemma_Normalize_CleanAndExactDepth(segments: seq<string>, stack: seq<string>)
  requires CleanSegments(stack)
  requires walkPathDepth(segments, |stack|) >= 0
  ensures var norm := normalizePathSegments(segments, stack);
          CleanSegments(norm) && |norm| == walkPathDepth(segments, |stack|)
  decreases |segments|
{
  if |segments| > 0 {
    var h := segments[0];
    if h == "." {
      Lemma_Normalize_CleanAndExactDepth(segments[1..], stack);
    } else if h == ".." {
      assert |stack| > 0;
      Lemma_PopSegment_Init(stack);
      var popped := popSegment(stack);
      assert CleanSegments(popped) by {
        forall i | 0 <= i < |popped|
          ensures popped[i] != "" && popped[i] != "." && popped[i] != ".."
        {
          assert popped[i] == stack[i];
        }
      }
      Lemma_Normalize_CleanAndExactDepth(segments[1..], popped);
    } else {
      assert h != "";
      var pushed := stack + [h];
      assert CleanSegments(pushed);
      Lemma_Normalize_CleanAndExactDepth(segments[1..], pushed);
    }
  }
}

/**
 * Theorem 4 (Lexical Workspace Path Confinement — Zero Escapes at Every Prefix):
 * Whenever `isPathConfined(isAbs, hasNul, hasDrive, segments, allowRoot)` returns `true`:
 *   (a) The path is non-empty, relative, NUL-free, and drive-prefix-free.
 *   (b) EVERY prefix `segments[..k]` has non-negative depth — the path never escapes
 *       above the workspace root even temporarily (e.g. `../workspace/file` is impossible).
 *   (c) `normalizePathSegments(segments, [])` contains zero `""`, `"."`, or `".."` segments
 *       and has exact length `walkPathDepth(segments, 0)` (`>= 1` when `!allowRoot`).
 */
lemma Theorem_PathConfinement_NoEscape(
  isAbsolute: bool,
  hasNul: bool,
  hasDrive: bool,
  segments: seq<string>,
  allowRoot: bool
)
  requires isPathConfined(isAbsolute, hasNul, hasDrive, segments, allowRoot)
  ensures !isAbsolute && !hasNul && !hasDrive && |segments| > 0
  ensures forall k :: 0 <= k <= |segments| ==> walkPathDepth(segments[..k], 0) >= 0
  ensures var norm := normalizePathSegments(segments, []);
          CleanSegments(norm) &&
          |norm| == walkPathDepth(segments, 0) &&
          (!allowRoot ==> |norm| >= 1)
{
  forall k | 0 <= k <= |segments|
    ensures walkPathDepth(segments[..k], 0) >= 0
  {
    Lemma_WalkPathDepth_PrefixNonNegative(segments, 0, k);
  }
  Lemma_Normalize_CleanAndExactDepth(segments, []);
}

// =========================================================================
// 3. Monotonic Tool Authorization Theorem (Theorem 5)
// =========================================================================

ghost predicate PolicyAtLeastAsStrict(p1: AuthPolicy, p2: AuthPolicy)
{
  (p1.readOnly ==> p2.readOnly) &&
  (p1.requireConfinedPath ==> p2.requireConfinedPath) &&
  (forall t :: t in p1.deniedTools ==> t in p2.deniedTools)
}

/**
 * Theorem 5 (Monotonic Tool Authorization Safety):
 *   (a) `readOnly == true` blocks every `"write"` tool call unconditionally.
 *   (b) `requireConfinedPath == true` blocks every path-bearing call whose path is unconfined.
 *   (c) Any tool in `deniedTools` is blocked unconditionally.
 *   (d) Tightening a policy (`PolicyAtLeastAsStrict(p1, p2)`) can never turn a denied call
 *       into an allowed call.
 */
lemma Theorem_AuthorizeToolCall_MonotonicSafety(
  toolName: string,
  access: ToolAccessClass,
  hasPath: bool,
  pathConfined: bool,
  p1: AuthPolicy,
  p2: AuthPolicy
)
  ensures (p1.readOnly && access.write?) ==> !authorizeToolCall(toolName, access, hasPath, pathConfined, p1).allowed
  ensures (p1.requireConfinedPath && hasPath && !pathConfined) ==> !authorizeToolCall(toolName, access, hasPath, pathConfined, p1).allowed
  ensures (toolName in p1.deniedTools) ==> !authorizeToolCall(toolName, access, hasPath, pathConfined, p1).allowed
  ensures (PolicyAtLeastAsStrict(p1, p2) && !authorizeToolCall(toolName, access, hasPath, pathConfined, p1).allowed) ==>
          !authorizeToolCall(toolName, access, hasPath, pathConfined, p2).allowed
{
  Lemma_StrInList_Equiv(p1.deniedTools, toolName);
  Lemma_StrInList_Equiv(p2.deniedTools, toolName);
}

// =========================================================================
// 4. Pinned-Turn & Live-Reload State Machine Theorems (Theorems 6–8)
// =========================================================================

/**
 * Theorem 6 (Live Profile Reload Preserves Pinned Turn & Tied Session Store):
 * Applying a live profile reload updates `activeWorldGen` and `activeReadOnly` for future turns
 * while leaving any in-flight turn's `pinnedTurnGen`, `pinnedReadOnly`, the tied `sessionStoreGen`,
 * the append-only `log`, and `deriveMessages(log)` completely untouched.
 */
lemma Theorem_Reload_PreservesPinnedTurnAndSession(
  st: HarnessTurnState,
  nextGen: int,
  nextReadOnly: bool,
  nextSessionStoreGen: int
)
  requires canApplyProfileReload(st, nextGen, nextSessionStoreGen)
  ensures var st' := stepApplyProfileReload(st, nextGen, nextReadOnly, nextSessionStoreGen);
          st'.activeWorldGen == nextGen &&
          st'.activeReadOnly == nextReadOnly &&
          st'.sessionStoreGen == st.sessionStoreGen &&
          st'.turnPhase == st.turnPhase &&
          (st.turnPhase.running? ==> st'.pinnedTurnGen == st.pinnedTurnGen && st'.pinnedReadOnly == st.pinnedReadOnly) &&
          (st.turnPhase.idle? ==> st'.pinnedTurnGen == 0 && !st'.pinnedReadOnly) &&
          st'.log == st.log &&
          deriveMessages(st'.log) == deriveMessages(st.log)
{
}

lemma Lemma_CountAttempts_Append(events: seq<SessionEvent>, ev: SessionEvent)
  ensures countAttempts(events + [ev]) == countAttempts(events) + (if ev.kind.assistant_attempt? then 1 else 0)
  decreases |events|
{
  if |events| == 0 {
    assert events + [ev] == [ev];
    assert ([ev])[0] == ev && ([ev])[1..] == [];
  } else {
    assert (events + [ev])[0] == events[0] && (events + [ev])[1..] == events[1..] + [ev];
    Lemma_CountAttempts_Append(events[1..], ev);
  }
}

/**
 * Theorem 7 (Failed/Retried Model Attempts Never Pollute Model History):
 * `stepRecordModelAttempt` durably logs an `assistant_attempt` (incrementing `countAttempts` by 1)
 * while leaving `deriveMessages`, `pinnedTurnGen`, `pinnedReadOnly`, `stepsInTurn`, and
 * `sessionStoreGen` completely unchanged.
 */
lemma Theorem_AttemptStep_NeverChangesDerivedHistory(st: HarnessTurnState, errorNote: string)
  requires canRecordModelAttempt(st)
  ensures var st' := stepRecordModelAttempt(st, errorNote);
          countAttempts(st'.log) == countAttempts(st.log) + 1 &&
          deriveMessages(st'.log) == deriveMessages(st.log) &&
          st'.pinnedTurnGen == st.pinnedTurnGen &&
          st'.pinnedReadOnly == st.pinnedReadOnly &&
          st'.stepsInTurn == st.stepsInTurn &&
          st'.sessionStoreGen == st.sessionStoreGen
{
  Theorem_DeriveMessages_NoAttemptLeak(st.log, st.turnCount, st.pinnedTurnGen, "assistant", errorNote, "", "");
  var ev := SessionEvent(|st.log|, assistant_attempt, st.turnCount, st.pinnedTurnGen, "assistant", errorNote, "", "");
  Lemma_CountAttempts_Append(st.log, ev);
}

/**
 * Theorem 8 (Pinned Tool Step Authorization):
 * `canExecuteToolStep` guarantees an open running turn, non-denied call, confined path,
 * and zero `"write"` execution whenever the turn's pinned snapshot has `pinnedReadOnly == true`.
 */
lemma Theorem_ToolStep_RespectsPinnedPolicy(
  st: HarnessTurnState,
  access: ToolAccessClass,
  pathConfined: bool,
  denied: bool
)
  requires canExecuteToolStep(st, access, pathConfined, denied)
  ensures st.turnPhase.running?
  ensures !denied
  ensures pathConfined
  ensures !(st.pinnedReadOnly && access.write?)
{
}

// =========================================================================
// 5. Tool-Call / Tool-Result Pairing Integrity Theorem (Theorem 9)
// =========================================================================

lemma Lemma_AreToolCallsPaired_Concat(a: seq<ModelMessage>, b: seq<ModelMessage>)
  requires areToolCallsPaired(a)
  requires areToolCallsPaired(b)
  ensures areToolCallsPaired(a + b)
  decreases |a|
{
  if |a| == 0 {
    assert a + b == b;
  } else {
    var ab := a + b;
    assert ab[0] == a[0];
    if a[0].kind.tool_call? {
      assert |a| >= 2;
      assert ab[1] == a[1];
      assert ab[2..] == a[2..] + b;
      Lemma_AreToolCallsPaired_Concat(a[2..], b);
    } else {
      assert !a[0].kind.tool_result?;
      assert ab[1..] == a[1..] + b;
      Lemma_AreToolCallsPaired_Concat(a[1..], b);
    }
  }
}

lemma Lemma_DeriveMessages_AppendInvisible(
  log: seq<SessionEvent>,
  kind: SessionEventKind,
  turnId: int,
  worldGen: int,
  role: string,
  content: string,
  toolName: string,
  toolCallId: string
)
  requires !isModelVisibleKind(kind)
  ensures deriveMessages(appendSessionEvent(log, kind, turnId, worldGen, role, content, toolName, toolCallId)) ==
          deriveMessages(log)
{
  var ev := SessionEvent(|log|, kind, turnId, worldGen, role, content, toolName, toolCallId);
  Lemma_SliceCompaction_AppendNonCompaction(log, ev);
  Lemma_ProjectVisible_Concat(sliceFromLatestCompaction(log), [ev]);
  assert ([ev])[0] == ev && ([ev])[1..] == [];
  assert projectVisibleMessages([ev]) == [];
}

/**
 * Theorem 9 (Tool-Call / Tool-Result Pairing Preservation Across All Kernel Transitions):
 * `areToolCallsPaired(deriveMessages(st.log))` holds initially and is preserved by EVERY
 * kernel transition:
 *   - `stepStartTurn` (turn_start + user)
 *   - `stepRecordModelAttempt` (assistant_attempt — invisible to model)
 *   - `stepRecordModelSuccess` (assistant)
 *   - `stepRecordToolOutcome` (atomic adjacent tool_call + tool_result with matching non-empty toolCallId & toolName)
 *   - `stepCompactLog` (resets derived history cleanly to `[compaction]`, never leaving an orphaned tool_result)
 *   - `stepFinishTurn` (turn_end — invisible to model)
 *   - `stepApplyProfileReload` (log unchanged)
 */
lemma Theorem_DeriveMessages_ToolCallPairingPreserved(
  st: HarnessTurnState,
  userPrompt: string,
  errorNote: string,
  assistantContent: string,
  toolCallId: string,
  toolName: string,
  argsSummary: string,
  resultContent: string,
  summary: string,
  nextGen: int,
  nextReadOnly: bool,
  nextSessionStoreGen: int
)
  requires areToolCallsPaired(deriveMessages(st.log))
  ensures areToolCallsPaired(deriveMessages(initialHarnessTurnState(1, false, 8).log))
  ensures canStartTurn(st) ==>
    areToolCallsPaired(deriveMessages(stepStartTurn(st, userPrompt).log))
  ensures canRecordModelAttempt(st) ==>
    areToolCallsPaired(deriveMessages(stepRecordModelAttempt(st, errorNote).log))
  ensures canRecordModelSuccess(st) ==>
    areToolCallsPaired(deriveMessages(stepRecordModelSuccess(st, assistantContent).log))
  ensures (st.turnPhase.running? && toolCallId != "") ==>
    areToolCallsPaired(deriveMessages(stepRecordToolOutcome(st, toolCallId, toolName, argsSummary, resultContent).log))
  ensures canCompactLog(st) ==>
    areToolCallsPaired(deriveMessages(stepCompactLog(st, summary).log))
  ensures canFinishTurn(st) ==>
    areToolCallsPaired(deriveMessages(stepFinishTurn(st).log))
  ensures canApplyProfileReload(st, nextGen, nextSessionStoreGen) ==>
    areToolCallsPaired(deriveMessages(stepApplyProfileReload(st, nextGen, nextReadOnly, nextSessionStoreGen).log))
{
  if canStartTurn(st) {
    var nextTurnId := st.turnCount + 1;
    var l1 := appendSessionEvent(st.log, turn_start, nextTurnId, st.activeWorldGen, "system", "", "", "");
    Lemma_DeriveMessages_AppendInvisible(st.log, turn_start, nextTurnId, st.activeWorldGen, "system", "", "", "");
    Theorem_AppendEvent_PrefixPreserved(l1, user, nextTurnId, st.activeWorldGen, "user", userPrompt, "", "");
    var uMsg := ModelMessage(|l1|, user, "user", userPrompt, "", "");
    assert ([uMsg])[0] == uMsg && ([uMsg])[1..] == [];
    assert areToolCallsPaired([uMsg]);
    Lemma_AreToolCallsPaired_Concat(deriveMessages(l1), [uMsg]);
  }
  if canRecordModelAttempt(st) {
    Theorem_AttemptStep_NeverChangesDerivedHistory(st, errorNote);
  }
  if canRecordModelSuccess(st) {
    Theorem_AppendEvent_PrefixPreserved(st.log, assistant, st.turnCount, st.pinnedTurnGen, "assistant", assistantContent, "", "");
    var aMsg := ModelMessage(|st.log|, assistant, "assistant", assistantContent, "", "");
    assert ([aMsg])[0] == aMsg && ([aMsg])[1..] == [];
    assert areToolCallsPaired([aMsg]);
    Lemma_AreToolCallsPaired_Concat(deriveMessages(st.log), [aMsg]);
  }
  if st.turnPhase.running? && toolCallId != "" {
    var l1 := appendSessionEvent(st.log, tool_call, st.turnCount, st.pinnedTurnGen, "assistant", argsSummary, toolName, toolCallId);
    Theorem_AppendEvent_PrefixPreserved(st.log, tool_call, st.turnCount, st.pinnedTurnGen, "assistant", argsSummary, toolName, toolCallId);
    Theorem_AppendEvent_PrefixPreserved(l1, tool_result, st.turnCount, st.pinnedTurnGen, "tool", resultContent, toolName, toolCallId);
    var m1 := ModelMessage(|st.log|, tool_call, "assistant", argsSummary, toolName, toolCallId);
    var m2 := ModelMessage(|l1|, tool_result, "tool", resultContent, toolName, toolCallId);
    assert ([m1, m2])[0] == m1 && ([m1, m2])[1] == m2 && ([m1, m2])[2..] == [];
    assert areToolCallsPaired([m1, m2]);
    assert deriveMessages(st.log) + [m1] + [m2] == deriveMessages(st.log) + [m1, m2];
    Lemma_AreToolCallsPaired_Concat(deriveMessages(st.log), [m1, m2]);
  }
  if canCompactLog(st) {
    var compEv := SessionEvent(|st.log|, compaction, st.turnCount, st.activeWorldGen, "system", summary, "", "");
    Theorem_DeriveMessages_CompactionBarrier(st.log, compEv, []);
    var cMsg := ModelMessage(|st.log|, compaction, "system", summary, "", "");
    assert ([cMsg])[0] == cMsg && ([cMsg])[1..] == [];
    assert areToolCallsPaired([cMsg]);
  }
  if canFinishTurn(st) {
    Lemma_DeriveMessages_AppendInvisible(st.log, turn_end, st.turnCount, st.pinnedTurnGen, "system", "", "", "");
  }
}
