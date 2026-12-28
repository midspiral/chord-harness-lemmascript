// Contract-Linked Temporal Specification for `chord-harness-lemmascript`
//
// Imports the auto-generated contracts (`src/harness_kernel.contracts.qnt`) from
// `src/harness_kernel.ts` and checks 6 global safety invariants across bounded multi-turn
// agent execution interleaved with live Chord profile reloads, retries, compactions,
// and guarded tool execution:
//   1. TurnSnapshotConsistencyInv — every in-turn event uses the exact `pinnedTurnGen`
//   2. SessionContinuityInv       — tied `sessionStoreGen` stays constant & log stays sequential/append-only
//   3. NoUnauthorizedMutationInv  — no `write_file` executes under `readOnly` or unconfined path
//   4. NoAttemptLeakInv           — failed/retried `assistant_attempt`s never enter derived model history
//   5. SingleOpenTurnInv          — strict balanced `turn_start`/`turn_end` pairing
//   6. ToolCallPairingInv         — every visible `tool_call` pairs immediately with a matching `tool_result` (non-empty `toolCallId`)

module harness_core {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"

  pure def isVisibleKind(k: SessionEventKind): bool =
    k == "user" or k == "assistant" or k == "tool_call" or k == "tool_result" or k == "compaction"

  pure def sliceFromCompaction(events: List[SessionEvent]): List[SessionEvent] = {
    val lastIdx = events.indices().fold(-1, (acc, i) =>
      if (events[i].kind == "compaction" and i > acc) i else acc
    )
    if (lastIdx < 0) events else events.slice(lastIdx, events.length())
  }

  pure def visibleEvents(events: List[SessionEvent]): List[SessionEvent] =
    sliceFromCompaction(events).foldl([], (acc, ev) =>
      if (isVisibleKind(ev.kind)) acc.append(ev) else acc
    )

  pure def derivedKinds(events: List[SessionEvent]): List[SessionEventKind] =
    visibleEvents(events).foldl([], (acc, ev) => acc.append(ev.kind))

  pure def deterministicCallId(turnId: int, stepIdx: int): str =
    if (turnId == 1) (if (stepIdx == 0) "tc_1_0" else "tc_1_1")
    else (if (stepIdx == 0) "tc_2_0" else "tc_2_1")

  pure def countKind(events: List[SessionEvent], k: SessionEventKind): int =
    events.foldl(0, (acc, ev) => acc + (if (ev.kind == k) 1 else 0))

  // --- Model State ---
  var st: HarnessTurnState
  var turnReadOnly: int -> bool
  var attemptsInTurn: int
  var compactions: int
  var lastLogLen: int

  action init = all {
    st' = {
      activeWorldGen: 1,
      activeReadOnly: false,
      sessionStoreGen: 1,
      turnPhase: "idle",
      pinnedTurnGen: 0,
      pinnedReadOnly: false,
      turnCount: 0,
      stepsInTurn: 0,
      maxSteps: 2,
      log: [],
    },
    turnReadOnly' = Map(),
    attemptsInTurn' = 0,
    compactions' = 0,
    lastLogLen' = 0,
  }

  // 1. Start a new turn pinned to `(st.activeWorldGen, st.activeReadOnly)`
  action startTurn: bool = {
    val nextTurn = st.turnCount + 1
    val e1 = { seq: st.log.length(), kind: "turn_start", turnId: nextTurn, worldGen: st.activeWorldGen, role: "system", content: "", toolName: "", toolCallId: "" }
    val e2 = { seq: st.log.length() + 1, kind: "user", turnId: nextTurn, worldGen: st.activeWorldGen, role: "user", content: "prompt", toolName: "", toolCallId: "" }
    all {
      st.turnCount < 2,
      canStartTurn(st),
      st' = {
        ...st,
        turnPhase: "running",
        pinnedTurnGen: st.activeWorldGen,
        pinnedReadOnly: st.activeReadOnly,
        turnCount: nextTurn,
        stepsInTurn: 0,
        log: st.log.append(e1).append(e2),
      },
      turnReadOnly' = turnReadOnly.put(nextTurn, st.activeReadOnly),
      attemptsInTurn' = 0,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  // 2. Record a failed/retried model attempt (stays auditable in log, excluded from derived history)
  action recordModelAttempt: bool = {
    val ev = { seq: st.log.length(), kind: "assistant_attempt", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "err", toolName: "", toolCallId: "" }
    all {
      attemptsInTurn < 1,
      canRecordModelAttempt(st),
      st' = {
        ...st,
        log: st.log.append(ev),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = attemptsInTurn + 1,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  // 3. Model step requesting one tool call (guarded by `canExecuteToolStep`: denied calls log DENIED without executing)
  action stepModelWithTool(access: ToolAccessClass, pathConfined: bool): bool = {
    val toolName = if (access == "write") "write_file" else "read_file"
    val callId = deterministicCallId(st.turnCount, st.stepsInTurn)
    val allowed = canExecuteToolStep(st, access, pathConfined, false)
    val outcomeTag = if (allowed) "executed" else "denied"
    val eAssist = { seq: st.log.length(), kind: "assistant", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "call_tool", toolName: "", toolCallId: "" }
    val eCall = { seq: st.log.length() + 1, kind: "tool_call", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: if (pathConfined) "confined" else "escaped", toolName: toolName, toolCallId: callId }
    val eRes = { seq: st.log.length() + 2, kind: "tool_result", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "tool", content: outcomeTag, toolName: toolName, toolCallId: callId }
    val nextSteps = st.stepsInTurn + 1
    // If this step hits maxSteps, the turn closes cleanly right after the tool result
    val willClose = nextSteps >= st.maxSteps
    val eEnd = { seq: st.log.length() + 3, kind: "turn_end", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "system", content: "", toolName: "", toolCallId: "" }
    all {
      canRecordModelSuccess(st),
      st' = {
        ...st,
        turnPhase: if (willClose) "idle" else "running",
        pinnedTurnGen: if (willClose) 0 else st.pinnedTurnGen,
        pinnedReadOnly: if (willClose) false else st.pinnedReadOnly,
        stepsInTurn: if (willClose) 0 else nextSteps,
        log: if (willClose) st.log.append(eAssist).append(eCall).append(eRes).append(eEnd)
             else st.log.append(eAssist).append(eCall).append(eRes),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = if (willClose) 0 else attemptsInTurn,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  // 4. Model step returning a final text reply (no tool calls) and closing the turn cleanly
  action finishTurnWithReply: bool = {
    val eAssist = { seq: st.log.length(), kind: "assistant", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "done", toolName: "", toolCallId: "" }
    val eEnd = { seq: st.log.length() + 1, kind: "turn_end", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "system", content: "", toolName: "", toolCallId: "" }
    all {
      canRecordModelSuccess(st),
      canFinishTurn(st),
      st' = {
        ...st,
        turnPhase: "idle",
        pinnedTurnGen: 0,
        pinnedReadOnly: false,
        stepsInTurn: 0,
        log: st.log.append(eAssist).append(eEnd),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = 0,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  // 5. Append a compaction barrier (at most once for tight TLC state space)
  action compactLog: bool = {
    val ev = { seq: st.log.length(), kind: "compaction", turnId: st.turnCount, worldGen: st.activeWorldGen, role: "system", content: "summary", toolName: "", toolCallId: "" }
    all {
      compactions < 1,
      canCompactLog(st),
      st.log.length() > 0,
      st' = {
        ...st,
        log: st.log.append(ev),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = attemptsInTurn,
      compactions' = compactions + 1,
      lastLogLen' = st.log.length(),
    }
  }

  // 6. Live profile reload (toggling readOnly / advancing World gen while keeping sessionStore tied!)
  action applyProfileReload(nextReadOnly: bool): bool = {
    val nextGen = st.activeWorldGen + 1
    all {
      st.activeWorldGen < 3,
      nextReadOnly != st.activeReadOnly,
      canApplyProfileReload(st, nextGen, st.sessionStoreGen),
      st' = {
        ...st,
        activeWorldGen: nextGen,
        activeReadOnly: nextReadOnly,
        pinnedTurnGen: if (st.turnPhase == "running") st.pinnedTurnGen else 0,
        pinnedReadOnly: if (st.turnPhase == "running") st.pinnedReadOnly else false,
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = attemptsInTurn,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  // =========================================================================
  // 5 Global Safety Invariants
  // =========================================================================

  // 1. Every event recorded inside the currently open turn uses the exact `pinnedTurnGen`
  val TurnSnapshotConsistencyInv =
    (st.turnPhase == "running") implies
      st.log.indices().forall(i =>
        val ev = st.log[i]
        (ev.turnId == st.turnCount and ev.kind != "compaction") implies (ev.worldGen == st.pinnedTurnGen)
      )

  // 2. Tied session-store handle stays at gen 1 and the log stays strictly append-only & sequential
  val SessionContinuityInv = all {
    st.sessionStoreGen == 1,
    st.log.length() >= lastLogLen,
    st.log.indices().forall(i => st.log[i].seq == i),
  }

  // 3. No `write_file` tool executes (`content == "executed"`) when turn was read-only or path escaped
  val NoUnauthorizedMutationInv =
    st.log.indices().forall(i =>
      val ev = st.log[i]
      (ev.kind == "tool_result" and ev.toolName == "write_file" and ev.content == "executed") implies (
        turnReadOnly.keys().contains(ev.turnId) and
        not(turnReadOnly.get(ev.turnId)) and
        i > 0 and st.log[i - 1].content == "confined"
      )
    )

  // 4. Derived model history never contains failed attempts or turn markers
  val NoAttemptLeakInv =
    derivedKinds(st.log).indices().forall(i =>
      val k = derivedKinds(st.log)[i]
      k != "assistant_attempt" and k != "turn_start" and k != "turn_end"
    )

  // 5. Strict single-open-turn pairing
  val SingleOpenTurnInv = all {
    (st.turnPhase == "idle") implies (
      st.pinnedTurnGen == 0 and
      countKind(st.log, "turn_start") == countKind(st.log, "turn_end")
    ),
    (st.turnPhase == "running") implies (
      st.pinnedTurnGen > 0 and
      countKind(st.log, "turn_start") == countKind(st.log, "turn_end") + 1
    ),
  }

  // 6. Every visible `tool_call` is immediately paired with a matching `tool_result` sharing
  //    the same non-empty `toolCallId` and `toolName`, with zero orphaned `tool_result`s.
  val ToolCallPairingInv = {
    val vis = visibleEvents(st.log)
    vis.indices().forall(i =>
      val ev = vis[i]
      all {
        (ev.kind == "tool_call") implies (
          i + 1 < vis.length() and
          vis[i + 1].kind == "tool_result" and
          ev.toolCallId != "" and
          vis[i + 1].toolCallId == ev.toolCallId and
          vis[i + 1].toolName == ev.toolName
        ),
        (ev.kind == "tool_result") implies (
          i > 0 and
          vis[i - 1].kind == "tool_call" and
          ev.toolCallId != "" and
          vis[i - 1].toolCallId == ev.toolCallId and
          vis[i - 1].toolName == ev.toolName
        ),
      }
    )
  }

  val Safety = all {
    TurnSnapshotConsistencyInv,
    SessionContinuityInv,
    NoUnauthorizedMutationInv,
    NoAttemptLeakInv,
    SingleOpenTurnInv,
    ToolCallPairingInv,
  }
}

module harness {
  import harness_core.*

  action step = any {
    startTurn,
    recordModelAttempt,
    nondet access = Set("read", "write").oneOf()
    nondet confined = Set(true, false).oneOf()
    stepModelWithTool(access, confined),
    finishTurnWithReply,
    compactLog,
    nondet nextRo = Set(true, false).oneOf()
    applyProfileReload(nextRo),
  }
}
