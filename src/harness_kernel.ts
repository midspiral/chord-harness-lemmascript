/**
 * Verified Pure Agent-Harness Kernel (`chord-harness-lemmascript`)
 *
 * Pure TypeScript domain kernel running on top of `chord-lemmascript`:
 *   1. Executed directly at runtime by `SessionStore`, `workspace-fs`, `tool-guards`, and `ChordHarness`.
 *   2. Translated to Dafny via LemmaScript (`proofs/src/harness_kernel.dfy` + `proofs/harness_laws.dfy`)
 *      to prove unbounded domain invariants (0 assumes, 0 axioms).
 *   3. Lowered to Quint contracts (`src/harness_kernel.contracts.qnt`) for exhaustive TLC model checking
 *      and 100% runtime-observed live MBT (`test/mbt.test.ts`).
 *
 * Domain subsystems verified here:
 *   - Append-only Session Log & `deriveMessages` projection (attempt isolation, compaction barrier, prefix stability).
 *   - Lexical Workspace Path Confinement (`walkPathDepth`, `normalizePathSegments`, `isPathConfined`).
 *   - Monotonic Tool Authorization (`authorizeToolCall`: read-only confinement, denylist, path safety).
 *   - Pinned-Turn & Live-Reload State Machine (`HarnessTurnState`: `can*` guards + `step*` transitions).
 */

export type SessionEventKind =
  | "turn_start"
  | "user"
  | "assistant"
  | "assistant_attempt"
  | "tool_call"
  | "tool_result"
  | "compaction"
  | "turn_end";

export interface SessionEvent {
  seq: number;
  kind: SessionEventKind;
  turnId: number;
  worldGen: number;
  role: string;
  content: string;
  toolName: string;
  toolCallId: string;
}

export interface ModelMessage {
  seq: number;
  kind: SessionEventKind;
  role: string;
  content: string;
  toolName: string;
  toolCallId: string;
}

export type ToolAccessClass = "read" | "write";

export interface AuthPolicy {
  readOnly: boolean;
  deniedTools: string[];
  requireConfinedPath: boolean;
}

export interface ToolAuthVerdict {
  allowed: boolean;
  reason: string;
}

export type TurnPhase = "idle" | "running";

export interface HarnessTurnState {
  activeWorldGen: number;
  activeReadOnly: boolean;
  sessionStoreGen: number;
  turnPhase: TurnPhase;
  pinnedTurnGen: number;
  pinnedReadOnly: boolean;
  turnCount: number;
  stepsInTurn: number;
  maxSteps: number;
  log: SessionEvent[];
}

// =========================================================================
// 1. Sequence Helpers
// =========================================================================

export function strInList(xs: string[], target: string): boolean {
  //@ verify
  //@ decreases xs.length
  if (xs.length === 0) return false;
  const h = xs[0];
  if (h === target) return true;
  return strInList(xs.slice(1), target);
}

export function popSegment(xs: string[]): string[] {
  //@ verify
  //@ decreases xs.length
  if (xs.length <= 1) return [];
  return [xs[0], ...popSegment(xs.slice(1))];
}

// =========================================================================
// 2. Append-Only Session Log & Model History Projection (`deriveMessages`)
// =========================================================================

export function isModelVisibleKind(kind: SessionEventKind): boolean {
  //@ verify
  return (
    kind === "user" ||
    kind === "assistant" ||
    kind === "tool_call" ||
    kind === "tool_result" ||
    kind === "compaction"
  );
}

export function appendSessionEvent(
  log: SessionEvent[],
  kind: SessionEventKind,
  turnId: number,
  worldGen: number,
  role: string,
  content: string,
  toolName: string,
  toolCallId: string,
): SessionEvent[] {
  //@ verify
  const ev: SessionEvent = {
    seq: log.length,
    kind,
    turnId,
    worldGen,
    role,
    content,
    toolName,
    toolCallId,
  };
  return [...log, ev];
}

export function hasCompaction(events: SessionEvent[]): boolean {
  //@ verify
  //@ decreases events.length
  if (events.length === 0) return false;
  const h = events[0];
  if (h.kind === "compaction") return true;
  return hasCompaction(events.slice(1));
}

/**
 * Returns the suffix of `events` starting at the latest `"compaction"` event
 * (or the full `events` sequence if no compaction has occurred).
 */
export function sliceFromLatestCompaction(events: SessionEvent[]): SessionEvent[] {
  //@ verify
  //@ decreases events.length
  if (events.length === 0) return [];
  const rest = events.slice(1);
  if (hasCompaction(rest)) {
    return sliceFromLatestCompaction(rest);
  }
  return events;
}

export function projectVisibleMessages(events: SessionEvent[]): ModelMessage[] {
  //@ verify
  //@ decreases events.length
  if (events.length === 0) return [];
  const h = events[0];
  const rest = projectVisibleMessages(events.slice(1));
  if (!isModelVisibleKind(h.kind)) return rest;
  const msg: ModelMessage = {
    seq: h.seq,
    kind: h.kind,
    role: h.role,
    content: h.content,
    toolName: h.toolName,
    toolCallId: h.toolCallId,
  };
  return [msg, ...rest];
}

/**
 * Derive model-visible conversation history from the append-only session log.
 *   - Starts from the latest `"compaction"` barrier (if any).
 *   - Excludes `"assistant_attempt"`, `"turn_start"`, and `"turn_end"` events.
 */
export function deriveMessages(log: SessionEvent[]): ModelMessage[] {
  //@ verify
  return projectVisibleMessages(sliceFromLatestCompaction(log));
}

/**
 * Pure structural predicate ensuring every `tool_call` in derived model history is
 * immediately paired with a matching `tool_result` sharing the same non-empty
 * `toolCallId` and `toolName`, with zero orphaned `tool_result`s or dangling calls.
 */
export function areToolCallsPaired(msgs: ModelMessage[]): boolean {
  //@ verify
  //@ decreases msgs.length
  if (msgs.length === 0) return true;
  const h = msgs[0];
  if (h.kind === "tool_result") return false;
  if (h.kind === "tool_call") {
    if (msgs.length < 2) return false;
    const next = msgs[1];
    if (
      next.kind !== "tool_result" ||
      h.toolCallId === "" ||
      next.toolCallId !== h.toolCallId ||
      next.toolName !== h.toolName
    ) {
      return false;
    }
    return areToolCallsPaired(msgs.slice(2));
  }
  return areToolCallsPaired(msgs.slice(1));
}

export function countAttempts(events: SessionEvent[]): number {
  //@ verify
  //@ decreases events.length
  //@ ensures \result >= 0
  if (events.length === 0) return 0;
  return (events[0].kind === "assistant_attempt" ? 1 : 0) + countAttempts(events.slice(1));
}

// =========================================================================
// 3. Lexical Workspace Path Confinement
// =========================================================================

/**
 * Walks path segments maintaining current directory depth relative to workspace root.
 * Returns `-1` immediately if any segment is empty (`""`, e.g., leading/double slash)
 * or if a `".."` segment would drop depth below `0` (escaping workspace root).
 */
export function walkPathDepth(segments: string[], depth: number): number {
  //@ verify
  //@ requires depth >= 0
  //@ decreases segments.length
  //@ ensures \result >= -1
  if (segments.length === 0) return depth;
  const h = segments[0];
  if (h === "") return -1;
  if (h === ".") return walkPathDepth(segments.slice(1), depth);
  if (h === "..") {
    if (depth === 0) return -1;
    return walkPathDepth(segments.slice(1), depth - 1);
  }
  return walkPathDepth(segments.slice(1), depth + 1);
}

/**
 * Normalizes a valid relative segment sequence into a canonical segment stack
 * containing zero `""`, `"."`, or `".."` entries.
 */
export function normalizePathSegments(segments: string[], stack: string[]): string[] {
  //@ verify
  //@ decreases segments.length
  if (segments.length === 0) return stack;
  const h = segments[0];
  if (h === "" || h === ".") {
    return normalizePathSegments(segments.slice(1), stack);
  }
  if (h === "..") {
    return normalizePathSegments(segments.slice(1), popSegment(stack));
  }
  return normalizePathSegments(segments.slice(1), [...stack, h]);
}

/**
 * Pure lexical workspace-root confinement predicate.
 * Rejects absolute paths, NUL bytes, Windows drive prefixes, empty paths, empty segments,
 * and any path whose prefix depth ever drops below `0`.
 * When `allowRoot === false`, also requires normalized depth `> 0` (i.e. a file/subdir inside root).
 */
export function isPathConfined(
  isAbsolute: boolean,
  hasNul: boolean,
  hasDrive: boolean,
  segments: string[],
  allowRoot: boolean,
): boolean {
  //@ verify
  if (isAbsolute || hasNul || hasDrive || segments.length === 0) return false;
  const depth = walkPathDepth(segments, 0);
  if (depth < 0) return false;
  return allowRoot ? depth >= 0 : depth > 0;
}

// =========================================================================
// 4. Monotonic Tool Authorization
// =========================================================================

export function authorizeToolCall(
  toolName: string,
  access: ToolAccessClass,
  hasPath: boolean,
  pathConfined: boolean,
  policy: AuthPolicy,
): ToolAuthVerdict {
  //@ verify
  if (toolName === "") {
    return { allowed: false, reason: "empty_tool_name" };
  }
  if (strInList(policy.deniedTools, toolName)) {
    return { allowed: false, reason: "tool_denied" };
  }
  if (policy.readOnly && access === "write") {
    return { allowed: false, reason: "read_only_mode" };
  }
  if (policy.requireConfinedPath && hasPath && !pathConfined) {
    return { allowed: false, reason: "path_outside_workspace" };
  }
  return { allowed: true, reason: "ok" };
}

// =========================================================================
// 5. Pinned-Turn & Live-Reload State Machine (Guards + Pure Transitions)
// =========================================================================

export function initialHarnessTurnState(
  initialWorldGen: number,
  initialReadOnly: boolean,
  maxSteps: number,
): HarnessTurnState {
  //@ verify
  return {
    activeWorldGen: initialWorldGen,
    activeReadOnly: initialReadOnly,
    sessionStoreGen: initialWorldGen,
    turnPhase: "idle",
    pinnedTurnGen: 0,
    pinnedReadOnly: false,
    turnCount: 0,
    stepsInTurn: 0,
    maxSteps,
    log: [],
  };
}

// --- Guards (explicit contracts exported to Quint) ---

export function canStartTurn(st: HarnessTurnState): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "idle" && st.activeWorldGen > 0)
  return st.turnPhase === "idle" && st.activeWorldGen > 0;
}

export function canRecordModelAttempt(st: HarnessTurnState): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "running" && st.stepsInTurn < st.maxSteps)
  return st.turnPhase === "running" && st.stepsInTurn < st.maxSteps;
}

export function canRecordModelSuccess(st: HarnessTurnState): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "running" && st.stepsInTurn < st.maxSteps)
  return st.turnPhase === "running" && st.stepsInTurn < st.maxSteps;
}

export function canExecuteToolStep(
  st: HarnessTurnState,
  access: ToolAccessClass,
  pathConfined: boolean,
  denied: boolean,
): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "running" && !denied && !(st.pinnedReadOnly && access === "write") && pathConfined)
  return (
    st.turnPhase === "running" &&
    !denied &&
    !(st.pinnedReadOnly && access === "write") &&
    pathConfined
  );
}

export function canFinishTurn(st: HarnessTurnState): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "running")
  return st.turnPhase === "running";
}

export function canCompactLog(st: HarnessTurnState): boolean {
  //@ verify
  //@ ensures \result === (st.turnPhase === "idle")
  return st.turnPhase === "idle";
}

export function canApplyProfileReload(
  st: HarnessTurnState,
  nextGen: number,
  nextSessionStoreGen: number,
): boolean {
  //@ verify
  //@ ensures \result === (nextGen > st.activeWorldGen && nextSessionStoreGen === st.sessionStoreGen && (st.turnPhase === "idle" || st.pinnedTurnGen === st.activeWorldGen))
  return (
    nextGen > st.activeWorldGen &&
    nextSessionStoreGen === st.sessionStoreGen &&
    (st.turnPhase === "idle" || st.pinnedTurnGen === st.activeWorldGen)
  );
}

// --- Pure Transitions ---

export function stepStartTurn(st: HarnessTurnState, userPrompt: string): HarnessTurnState {
  //@ verify
  //@ requires canStartTurn(st)
  const nextTurnId = st.turnCount + 1;
  const l1 = appendSessionEvent(st.log, "turn_start", nextTurnId, st.activeWorldGen, "system", "", "", "");
  const l2 = appendSessionEvent(l1, "user", nextTurnId, st.activeWorldGen, "user", userPrompt, "", "");
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: "running",
    pinnedTurnGen: st.activeWorldGen,
    pinnedReadOnly: st.activeReadOnly,
    turnCount: nextTurnId,
    stepsInTurn: 0,
    maxSteps: st.maxSteps,
    log: l2,
  };
}

export function stepRecordModelAttempt(st: HarnessTurnState, errorNote: string): HarnessTurnState {
  //@ verify
  //@ requires canRecordModelAttempt(st)
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: st.turnPhase,
    pinnedTurnGen: st.pinnedTurnGen,
    pinnedReadOnly: st.pinnedReadOnly,
    turnCount: st.turnCount,
    stepsInTurn: st.stepsInTurn,
    maxSteps: st.maxSteps,
    log: appendSessionEvent(
      st.log,
      "assistant_attempt",
      st.turnCount,
      st.pinnedTurnGen,
      "assistant",
      errorNote,
      "",
      "",
    ),
  };
}

export function stepRecordModelSuccess(st: HarnessTurnState, content: string): HarnessTurnState {
  //@ verify
  //@ requires canRecordModelSuccess(st)
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: st.turnPhase,
    pinnedTurnGen: st.pinnedTurnGen,
    pinnedReadOnly: st.pinnedReadOnly,
    turnCount: st.turnCount,
    stepsInTurn: st.stepsInTurn + 1,
    maxSteps: st.maxSteps,
    log: appendSessionEvent(
      st.log,
      "assistant",
      st.turnCount,
      st.pinnedTurnGen,
      "assistant",
      content,
      "",
      "",
    ),
  };
}

export function stepRecordToolOutcome(
  st: HarnessTurnState,
  toolCallId: string,
  toolName: string,
  argsSummary: string,
  resultContent: string,
): HarnessTurnState {
  //@ verify
  //@ requires st.turnPhase === "running" && toolCallId !== ""
  const l1 = appendSessionEvent(
    st.log,
    "tool_call",
    st.turnCount,
    st.pinnedTurnGen,
    "assistant",
    argsSummary,
    toolName,
    toolCallId,
  );
  const l2 = appendSessionEvent(
    l1,
    "tool_result",
    st.turnCount,
    st.pinnedTurnGen,
    "tool",
    resultContent,
    toolName,
    toolCallId,
  );
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: st.turnPhase,
    pinnedTurnGen: st.pinnedTurnGen,
    pinnedReadOnly: st.pinnedReadOnly,
    turnCount: st.turnCount,
    stepsInTurn: st.stepsInTurn,
    maxSteps: st.maxSteps,
    log: l2,
  };
}

export function stepCompactLog(st: HarnessTurnState, summary: string): HarnessTurnState {
  //@ verify
  //@ requires canCompactLog(st)
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: st.turnPhase,
    pinnedTurnGen: st.pinnedTurnGen,
    pinnedReadOnly: st.pinnedReadOnly,
    turnCount: st.turnCount,
    stepsInTurn: st.stepsInTurn,
    maxSteps: st.maxSteps,
    log: appendSessionEvent(
      st.log,
      "compaction",
      st.turnCount,
      st.activeWorldGen,
      "system",
      summary,
      "",
      "",
    ),
  };
}

export function stepFinishTurn(st: HarnessTurnState): HarnessTurnState {
  //@ verify
  //@ requires canFinishTurn(st)
  return {
    activeWorldGen: st.activeWorldGen,
    activeReadOnly: st.activeReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: "idle",
    pinnedTurnGen: 0,
    pinnedReadOnly: false,
    turnCount: st.turnCount,
    stepsInTurn: 0,
    maxSteps: st.maxSteps,
    log: appendSessionEvent(st.log, "turn_end", st.turnCount, st.pinnedTurnGen, "system", "", "", ""),
  };
}

/**
 * Apply a live profile reload to the harness state.
 * Updates `activeWorldGen` and `activeReadOnly` for FUTURE turns while preserving
 * any running turn's `pinnedTurnGen`, `pinnedReadOnly`, `sessionStoreGen`, and `log`!
 */
export function stepApplyProfileReload(
  st: HarnessTurnState,
  nextGen: number,
  nextReadOnly: boolean,
  nextSessionStoreGen: number,
): HarnessTurnState {
  //@ verify
  //@ requires canApplyProfileReload(st, nextGen, nextSessionStoreGen)
  return {
    activeWorldGen: nextGen,
    activeReadOnly: nextReadOnly,
    sessionStoreGen: st.sessionStoreGen,
    turnPhase: st.turnPhase,
    pinnedTurnGen: st.turnPhase === "running" ? st.pinnedTurnGen : 0,
    pinnedReadOnly: st.turnPhase === "running" ? st.pinnedReadOnly : false,
    turnCount: st.turnCount,
    stepsInTurn: st.stepsInTurn,
    maxSteps: st.maxSteps,
    log: st.log,
  };
}
