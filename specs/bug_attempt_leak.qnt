// Negative Control 1: `derivedKinds` mistakenly treats `assistant_attempt` as model-visible.
// Must FAIL `LeakyNoAttemptLeakInv` in both Quint simulation and exhaustive TLC.

module bug_attempt_leak {
  import harness_kernel_contracts.* from "../src/harness_kernel.contracts"
  import harness_core.* from "./harness"

  pure def leakyDerivedKinds(events: List[SessionEvent]): List[SessionEventKind] =
    sliceFromCompaction(events).foldl([], (acc, ev) =>
      if (isVisibleKind(ev.kind) or ev.kind == "assistant_attempt") acc.append(ev.kind) else acc
    )

  val LeakyNoAttemptLeakInv =
    leakyDerivedKinds(st.log).indices().forall(i =>
      leakyDerivedKinds(st.log)[i] != "assistant_attempt"
    )

  action step = any {
    startTurn,
    recordModelAttempt,
    finishTurnWithReply,
  }
}
