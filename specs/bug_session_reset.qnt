// Negative Control 4: live profile reload drops and resets the tied `session-store`.
// Must FAIL `SessionContinuityInv` in both Quint simulation and exhaustive TLC.

module bug_session_reset {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"
  import harness_core.* from "./harness"

  action buggyReloadReset(nextReadOnly: bool): bool = {
    val nextGen = st.activeWorldGen + 1
    all {
      st.activeWorldGen < 3,
      nextReadOnly != st.activeReadOnly,
      // BUG: resets sessionStoreGen and clears log!
      st' = {
        ...st,
        activeWorldGen: nextGen,
        activeReadOnly: nextReadOnly,
        sessionStoreGen: nextGen,
        log: [],
      },
      turnReadOnly' = turnReadOnly,
      attemptsInTurn' = attemptsInTurn,
      compactions' = compactions,
      lastLogLen' = st.log.length(),
    }
  }

  action step = any {
    startTurn,
    finishTurnWithReply,
    nondet nextRo = Set(true, false).oneOf()
    buggyReloadReset(nextRo),
  }
}
