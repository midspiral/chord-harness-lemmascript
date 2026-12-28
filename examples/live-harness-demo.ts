/**
 * Live Plugin Agent Harness Demo (`chord-harness-lemmascript`)
 *
 * Runs completely offline (zero API keys required) on top of `chord-lemmascript` installed
 * directly from GitHub (`github:midspiral/chord-lemmascript`).
 *
 * Demonstrates:
 *   1. Booting a declarative profile (`session-store`, `workspace-fs`, `llm`, tools, guardrails, hooks, isolated read-only subagent).
 *   2. Multi-step tool turn with a simulated transient model failure (durably logged as `assistant_attempt`, never leaked into `deriveMessages()`), plus secret redaction via `toolHooksSpace`.
 *   3. Live profile reload toggling `readOnly: true` & swapping model adapter while keeping `session-store` TIED (0 reconnects).
 *   4. Pre-acquire admission gate rejecting an unsafe reload that drops `guard:workspace-confinement`.
 *   5. Isolated read-only subagent realm (`scope({ isolate: ["workspaceFs"], realm: "subagent:ro" })`).
 *   6. Compaction barrier & clean reverse-topological `dispose()`.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
                content: "Reading notes.txt",
                toolCalls: [{ id: "tc1", name: "read_file", args: { path: "notes.txt" } }],
              },
              { kind: "response", content: "Read notes.txt safely (secret redacted)." },
            ]
          : [
              {
                kind: "response",
                content: "Attempting write in read-only mode",
                toolCalls: [{ id: "tc2", name: "write_file", args: { path: "notes.txt", content: "overwrite" } }],
              },
              { kind: "response", content: "Write was blocked by read-only guardrail." },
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

    // 1. Multi-step turn with transient failure retry + secret redaction
    const turn1 = await harness.runTurn("Summarize notes.txt");
    const turn1Redacted =
      turn1.toolCallsExecuted[0]!.output.includes("[REDACTED]") &&
      !turn1.toolCallsExecuted[0]!.output.includes("SECRET_demo_98765");

    // 2. Live profile reload: switch to readOnly=true + deepseek-v2; session-store stays TIED!
    const reloadRes = await harness.reloadProfile({
      ...profileV1,
      model: "deepseek-v2",
      readOnly: true,
    });
    if (!reloadRes.ok) throw new Error(`Reload failed: ${reloadRes.reason}`);

    // 3. Turn 2 on Gen 2 (readOnly=true): write_file is denied monotonically!
    const turn2 = await harness.runTurn("Update notes.txt");
    const turn2WriteAllowed = turn2.toolCallsExecuted[0]!.allowed;

    // 4. Admission gate rejects dropping mandatory confinement guard BEFORE acquire
    const unsafeMods = harness
      .buildProfileModules(profileV1)
      .filter((m) => m.id !== "guard:workspace-confinement");
    const blockedRes = await harness.reloadProfile(profileV1, { rawModulesOverride: unsafeMods });
    const unsafeReloadBlocked = !blockedRes.ok && blockedRes.stage === "gate";

    // 5. Isolated read-only subagent realm cannot write
    let subagentWriteBlocked = false;
    try {
      harness.subagentFs().writeFile("sub.txt", "nope");
    } catch {
      subagentWriteBlocked = true;
    }

    // 6. Session log check + compaction
    const store = harness.snapshot().service("sessionStore");
    const derivedHasNoAttempts = !store.deriveMessages().some((m) => m.kind === "assistant_attempt");
    harness.compact("Demo session compacted.");

    return {
      sessionAcquireCount,
      reloadRetained: reloadRes.retained,
      reloadAcquired: reloadRes.acquired,
      turn1Attempts: turn1.attempts,
      turn1Redacted,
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
      console.log("Live reload retained          :", out.reloadRetained);
      console.log("Live reload acquired          :", out.reloadAcquired);
      console.log("Turn 1 retry attempts logged  :", out.turn1Attempts);
      console.log("Turn 1 secret redacted        :", out.turn1Redacted);
      console.log("Turn 2 read-only write output :", out.turn2ToolOutput);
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
