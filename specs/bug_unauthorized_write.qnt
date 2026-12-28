// Negative Control 2: `stepModelWithTool` executes `write_file` ignoring `st.pinnedReadOnly`.
// Must FAIL `NoUnauthorizedMutationInv` in both Quint simulation and exhaustive TLC.

module bug_unauthorized_write {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"
  import harness_core.* from "./harness"

  action buggyExecuteWrite: bool = {
    val callId = deterministicCallId(st.turnCount, st.stepsInTurn)
    val eAssist = { seq: st.log.length(), kind: "assistant", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "call_tool", toolName: "", toolCallId: "" }
    val eCall = { seq: st.log.length() + 1, kind: "tool_call", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "confined", toolName: "write_file", toolCallId: callId }
    // BUG: executes write_file ignoring `st.pinnedReadOnly`!
    val eRes = { seq: st.log.length() + 2, kind: "tool_result", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "tool", content: "executed", toolName: "write_file", toolCallId: callId }
    val nextSteps = st.stepsInTurn + 1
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

  action step = any {
    startTurn,
    buggyExecuteWrite,
    finishTurnWithReply,
    nondet nextRo = Set(true, false).oneOf()
    applyProfileReload(nextRo),
  }
}
