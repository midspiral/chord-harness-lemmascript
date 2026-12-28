// Negative Control 5: denied tool step logs an orphaned `tool_result` without its paired `tool_call`.
// Must FAIL `ToolCallPairingInv` in both Quint simulation and exhaustive TLC.

module bug_orphan_tool_result {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"
  import harness_core.* from "./harness"

  action buggyOrphanDeniedResult: bool = {
    val callId = deterministicCallId(st.turnCount, st.stepsInTurn)
    val eAssist = { seq: st.log.length(), kind: "assistant", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "assistant", content: "call_tool", toolName: "", toolCallId: "" }
    // BUG: omits `tool_call` and appends only an orphaned `tool_result`!
    val eRes = { seq: st.log.length() + 1, kind: "tool_result", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "tool", content: "denied", toolName: "write_file", toolCallId: callId }
    val nextSteps = st.stepsInTurn + 1
    val willClose = nextSteps >= st.maxSteps
    val eEnd = { seq: st.log.length() + 2, kind: "turn_end", turnId: st.turnCount, worldGen: st.pinnedTurnGen, role: "system", content: "", toolName: "", toolCallId: "" }
    all {
      canRecordModelSuccess(st),
      st' = {
        ...st,
        turnPhase: if (willClose) "idle" else "running",
        pinnedTurnGen: if (willClose) 0 else st.pinnedTurnGen,
        pinnedReadOnly: if (willClose) false else st.pinnedReadOnly,
        stepsInTurn: if (willClose) 0 else nextSteps,
        log: if (willClose) st.log.append(eAssist).append(eRes).append(eEnd)
             else st.log.append(eAssist).append(eRes),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = if (willClose) 0 else attemptsInTurn,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  action step = any {
    startTurn,
    buggyOrphanDeniedResult,
    finishTurnWithReply,
  }
}
