/**
 * Live Plugin Agent Harness Demo (`chord-harness-lemmascript`)
 *
 * Runs completely offline (zero API keys required) on top of `chord-lemmascript` installed
 * directly from GitHub (`github:midspiral/chord-lemmascript`).
 *
 * Demonstrates:
 *   1. Booting a declarative profile (`session-store`, `workspace-fs`, `turn-policy`, `llm`,
 *      tools, guardrails, hooks, isolated read-only subagent realm).
 *   2. Mid-turn live profile reload: while Turn 1 is actively pinned on Gen 1 (`readOnly: false`),
 *      the host cuts over to Gen 2 (`deepseek-v2`, `readOnly: true`, `waitForDrain: false`),
 *      keeping `session-store` & `workspace-fs` TIED (0 reconnects).
 *   3. Turn 1 finishes on its pinned Gen 1 snapshot: retries a transient 503 (`assistant_attempt`
 *      durably logged, never leaked into `deriveMessages()`), reads `notes.txt` with secret
 *      redaction, and writes `summary.txt`.
 *   4. Turn 2 runs on Gen 2 (`readOnly: true`): `write_file` is monotonically denied.
 *   5. Pre-acquire admission gate rejects an unsafe reload that drops `guard:workspace-confinement`.
 *   6. Isolated read-only subagent realm (`scope({ isolate: ["workspaceFs"], realm: "subagent:ro" })`),
 *      compaction barrier, and clean reverse-topological `dispose()`.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ChordHarness,
  createScriptedLlmModule,
  type HarnessProfile,
  type HarnessServices,
} from "../src/index.ts";

export async function runLiveHarnessDemo() {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "chord-harness-demo-"));
  writeFileSync(
    join(workspaceRoot, "notes.txt"),
    "Project status: green\nAPI token: SECRET_demo_98765\n",
    "utf8",
  );

  let sessionAcquireCount = 0;
  const harness = new ChordHarness({
    sessionObserver: {
      onAcquire: () => {
        sessionAcquireCount++;
      },
    },
    llmModuleFactory: (profile) =>
      createScriptedLlmModule<HarnessServices>(
        profile.model,
        profile.model === "deepseek-v1"
          ? [
              { kind: "error", message: "transient upstream 503" },
              {
                kind: "response",
                content: "Reading notes.txt and writing summary.txt",
                toolCalls: [
                  { id: "tc1", name: "read_file", args: { path: "notes.txt" } },
                  { id: "tc2", name: "write_file", args: { path: "summary.txt", content: "status: green" } },
                ],
              },
              { kind: "response", content: "Finished on pinned Gen 1 (secret redacted, summary written)." },
            ]
          : [
              {
                kind: "response",
                content: "Attempting write on Gen 2 (read-only)",
                toolCalls: [{ id: "tc3", name: "write_file", args: { path: "notes.txt", content: "overwrite" } }],
              },
              { kind: "response", content: "Write was blocked by Gen 2 read-only guardrail." },
            ],
        undefined,
        profile.model,
      ),
  });

  try {
    const profileV1: HarnessProfile = {
      sessionId: "demo-session",
      workspaceRoot,
      model: "deepseek-v1",
      readOnly: false,
      maxSteps: 4,
      maxRetries: 2,
      includeSubagentRealm: true,
    };

    const bootRes = await harness.boot(profileV1);
    if (!bootRes.ok) throw new Error(`Boot failed: ${bootRes.reason}`);

    // 1. Start Turn 1 pinned on Gen 1 (readOnly=false) and pause right after pinning
    const turn1Pinned = Promise.withResolvers<void>();
    const resumeTurn1 = Promise.withResolvers<void>();
    const turn1Promise = harness.runTurn("Summarize notes.txt into summary.txt", {
      afterPin() {
        turn1Pinned.resolve();
        return resumeTurn1.promise;
      },
    });
    await turn1Pinned.promise;

    // 2. Mid-turn live profile reload (outside chord.run()): cut over to Gen 2 (readOnly=true)
    //    while Turn 1 is still pinned on Gen 1; session-store and workspace-fs stay TIED!
    const reloadRes = await harness.reloadProfile(
      {
        ...profileV1,
        model: "deepseek-v2",
        readOnly: true,
      },
      { waitForDrain: false },
    );
    if (!reloadRes.ok) throw new Error(`Reload failed: ${reloadRes.reason}`);

    // 3. Resume Turn 1: finishes cleanly on its pinned Gen 1 snapshot (writable!)
    resumeTurn1.resolve();
    const turn1 = await turn1Promise;
    await reloadRes.drained;

    const turn1Redacted =
      turn1.toolCallsExecuted[0]!.output.includes("[REDACTED]") &&
      !turn1.toolCallsExecuted[0]!.output.includes("SECRET_demo_98765");
    const turn1WriteAllowed =
      turn1.toolCallsExecuted[1]!.allowed &&
      readFileSync(join(workspaceRoot, "summary.txt"), "utf8") === "status: green";

    // 4. Turn 2 runs on Gen 2 (readOnly=true): write_file is denied monotonically!
    const turn2 = await harness.runTurn("Update notes.txt");
    const turn2WriteAllowed = turn2.toolCallsExecuted[0]!.allowed;

    // 5. Admission gate rejects dropping mandatory confinement guard BEFORE acquire
    const unsafeMods = harness
      .buildProfileModules(profileV1)
      .filter((m) => m.id !== "guard:workspace-confinement");
    const blockedRes = await harness.reloadProfile(profileV1, { rawModulesOverride: unsafeMods });
    const unsafeReloadBlocked = !blockedRes.ok && blockedRes.stage === "gate";

    // 6. Isolated read-only subagent realm cannot write
    let subagentWriteBlocked = false;
    try {
      harness.subagentFs().writeFile("sub.txt", "nope");
    } catch {
      subagentWriteBlocked = true;
    }

    // 7. Session log check + compaction
    const store = harness.snapshot().service("sessionStore");
    const derivedHasNoAttempts = !store.deriveMessages().some((m) => m.kind === "assistant_attempt");
    harness.compact("Demo session compacted.");

    return {
      sessionAcquireCount,
      reloadRetained: reloadRes.retained,
      reloadAcquired: reloadRes.acquired,
      turn1PinnedGen: turn1.pinnedWorldGen,
      turn1Attempts: turn1.attempts,
      turn1Redacted,
      turn1WriteAllowed,
      turn2PinnedGen: turn2.pinnedWorldGen,
      turn2WriteAllowed,
      turn2ToolOutput: turn2.toolCallsExecuted[0]!.output,
      unsafeReloadBlocked,
      unsafeReloadReason: blockedRes.reason,
      subagentWriteBlocked,
      derivedHasNoAttempts,
      totalEventsLogged: store.events().length,
    };
  } finally {
    await harness.dispose();
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runLiveHarnessDemo()
    .then((out) => {
      console.log("=== chord-harness-lemmascript — Live Plugin Agent Harness Demo ===\n");
      console.log("Session store acquires (tied!):", out.sessionAcquireCount);
      console.log("Mid-turn reload retained      :", out.reloadRetained);
      console.log("Mid-turn reload acquired      :", out.reloadAcquired);
      console.log("Turn 1 pinned gen / write ok  :", `gen=${out.turn1PinnedGen}, writeAllowed=${out.turn1WriteAllowed}, retries=${out.turn1Attempts}, redacted=${out.turn1Redacted}`);
      console.log("Turn 2 pinned gen / read-only :", `gen=${out.turn2PinnedGen}, output=${out.turn2ToolOutput}`);
      console.log("Unsafe reload blocked by gate :", out.unsafeReloadBlocked, `(${out.unsafeReloadReason})`);
      console.log("Subagent realm write blocked  :", out.subagentWriteBlocked);
      console.log("Derived history attempt-free  :", out.derivedHasNoAttempts);
      console.log("Total durable session events  :", out.totalEventsLogged);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
