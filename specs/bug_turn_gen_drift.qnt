// Negative Control 3: mid-turn step stamps `st.activeWorldGen` instead of `st.pinnedTurnGen`.
// When a live profile reload happens mid-turn, this must FAIL `TurnSnapshotConsistencyInv`.

module bug_turn_gen_drift {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"
  import harness_core.* from "./harness"

  action buggyStepWithTool: bool = {
    // BUG: uses `st.activeWorldGen` instead of `st.pinnedTurnGen`!
    val callId = deterministicCallId(st.turnCount, st.stepsInTurn)
    val eAssist = { seq: st.log.length(), kind: "assistant", turnId: st.turnCount, worldGen: st.activeWorldGen, role: "assistant", content: "call_tool", toolName: "", toolCallId: "" }
    val eCall = { seq: st.log.length() + 1, kind: "tool_call", turnId: st.turnCount, worldGen: st.activeWorldGen, role: "assistant", content: "confined", toolName: "read_file", toolCallId: callId }
    val eRes = { seq: st.log.length() + 2, kind: "tool_result", turnId: st.turnCount, worldGen: st.activeWorldGen, role: "tool", content: "executed", toolName: "read_file", toolCallId: callId }
    all {
      st.stepsInTurn == 0,
      canRecordModelSuccess(st),
      st' = {
        ...st,
        stepsInTurn: 1,
        log: st.log.append(eAssist).append(eCall).append(eRes),
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = attemptsInTurn,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  action step = any {
    startTurn,
    buggyStepWithTool,
    finishTurnWithReply,
    nondet nextRo = Set(true, false).oneOf()
    applyProfileReload(nextRo),
  }
}
