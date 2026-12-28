import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defineModule } from "chord-lemmascript";

import {
  authorizeToolCall,
  checkWorkspacePathLexical,
  ChordHarness,
  createScriptedLlmModule,
  deriveMessages,
  type HarnessProfile,
  type HarnessServices,
  type LlmRequest,
} from "../src/index.ts";

function makeTempWorkspace(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "chord-harness-test-"));
  writeFileSync(join(dir, "README.txt"), "Hello workspace!\nToken: SECRET_abc123\n", "utf8");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("1. Verified lexical path confinement & monotonic authorization kernel", () => {
  assert.equal(checkWorkspacePathLexical("README.txt").ok, true);
  assert.equal(checkWorkspacePathLexical("a/b/../c.txt").normalized, "a/c.txt");
  assert.equal(checkWorkspacePathLexical(".", true).ok, true);
  assert.equal(checkWorkspacePathLexical(".", false).ok, false);

  // Escapes, absolute paths, drive prefixes, NUL bytes, temporary parent escapes
  for (const bad of ["", "/", "/etc/passwd", "../secret", "a/../../secret", "../workspace/file", "a//b", "a\0b", "C:\\win"]) {
    assert.equal(checkWorkspacePathLexical(bad, true).ok, false, `Expected unconfined: ${JSON.stringify(bad)}`);
  }

  // Monotonic read-only authorization
  const ro = { readOnly: true, deniedTools: ["exec"], requireConfinedPath: true };
  assert.equal(authorizeToolCall("read_file", "read", true, true, ro).allowed, true);
  assert.equal(authorizeToolCall("write_file", "write", true, true, ro).allowed, false);
  assert.equal(authorizeToolCall("write_file", "write", true, true, ro).reason, "read_only_mode");
  assert.equal(authorizeToolCall("read_file", "read", true, false, ro).allowed, false);
  assert.equal(authorizeToolCall("exec", "read", false, true, ro).allowed, false);
});

test("2. Multi-step tool turn, secret redaction hook, retry attempt isolation & compaction barrier", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const requests: LlmRequest[] = [];
  const harness = new ChordHarness({
    recordedRequests: requests,
    defaultScript: [
      { kind: "error", message: "transient 503" },
      {
        kind: "response",
        content: "Let me read README.txt",
        toolCalls: [{ id: "c1", name: "read_file", args: { path: "README.txt" } }],
      },
      { kind: "response", content: "File read cleanly." },
      { kind: "response", content: "After compaction reply." },
    ],
  });

  try {
    const profile: HarnessProfile = {
      sessionId: "s1",
      workspaceRoot: dir,
      model: "mock-v1",
      readOnly: false,
      maxSteps: 4,
      maxRetries: 2,
    };
    assert.equal((await harness.boot(profile)).ok, true);

    const turn1 = await harness.runTurn("Inspect README.txt");
    assert.equal(turn1.attempts, 1);
    assert.equal(turn1.steps, 2);
    assert.equal(turn1.finalContent, "File read cleanly.");
    assert.equal(turn1.toolCallsExecuted.length, 1);
    assert.equal(turn1.toolCallsExecuted[0]!.allowed, true);
    // Secret redactor hook scrubbed SECRET_abc123!
    assert.match(turn1.toolCallsExecuted[0]!.output, /\[REDACTED\]/);
    assert.doesNotMatch(turn1.toolCallsExecuted[0]!.output, /SECRET_abc123/);

    // Failed attempt is durably logged in SessionStore, NEVER leaked into deriveMessages()
    const store = harness.snapshot().service("sessionStore");
    assert.equal(store.attemptCount(), 1);
    const derived = store.deriveMessages();
    assert.equal(derived.some((m) => m.kind === "assistant_attempt"), false);
    assert.equal(deriveMessages([...store.events()]).length, derived.length);

    // Compaction barrier resets model-visible history cleanly
    harness.compact("Summary: README inspected.");
    const turn2 = await harness.runTurn("Continue");
    assert.equal(turn2.finalContent, "After compaction reply.");
    const lastReq = requests[requests.length - 1]!;
    assert.equal(lastReq.messages[0]!.kind, "compaction");
    assert.equal(lastReq.messages[0]!.content, "Summary: README inspected.");
    assert.equal(lastReq.messages[1]!.kind, "user");
    assert.equal(lastReq.messages.length, 2);
  } finally {
    await harness.dispose();
    cleanup();
  }
});

test("3. Tied session-store continuity + JSONL persistence across live profile reloads", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const sessionFile = join(dir, ".sessions", "s1.jsonl");
  const lifecycle: string[] = [];

  const harness = new ChordHarness({
    sessionObserver: {
      onAcquire: (gen) => lifecycle.push(`acquire@${gen}`),
      onRelease: (gen) => lifecycle.push(`release@${gen}`),
    },
    llmModuleFactory: (profile) =>
      createScriptedLlmModule<HarnessServices>(
        profile.model,
        [{ kind: "response", content: `reply-from-${profile.model}` }],
        undefined,
        profile.model,
      ),
  });

  try {
    const base: HarnessProfile = {
      sessionId: "s1",
      sessionFilePath: sessionFile,
      workspaceRoot: dir,
      model: "model-v1",
      readOnly: false,
    };
    assert.equal((await harness.boot(base)).ok, true);
    const t1 = await harness.runTurn("Turn 1");
    assert.equal(t1.finalContent, "reply-from-model-v1");

    // Live reload: swap model AND toggle readOnly — session-store MUST stay tied!
    const up = await harness.reloadProfile({ ...base, model: "model-v2", readOnly: true });
    assert.equal(up.ok, true);
    assert.ok(up.retained.includes("session-store"), `Expected session-store tied, got ${JSON.stringify(up)}`);
    assert.ok(up.acquired.includes("llm"));
    assert.ok(up.acquired.includes("guard:workspace-confinement"));

    const t2 = await harness.runTurn("Turn 2");
    assert.equal(t2.finalContent, "reply-from-model-v2");
    assert.deepEqual(lifecycle, ["acquire@1"]); // Zero session-store reconnects!

    // JSONL file persisted every event durably
    assert.equal(existsSync(sessionFile), true);
    const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
    assert.equal(lines.length, harness.snapshot().service("sessionStore").events().length);

    await harness.dispose();
    assert.deepEqual(lifecycle, ["acquire@1", "release@1"]);

    // Rebooting a fresh harness against the same JSONL file restores full history cleanly
    const restored = new ChordHarness();
    assert.equal((await restored.boot(base)).ok, true);
    assert.equal(restored.snapshot().service("sessionStore").events().length, lines.length);
    await restored.dispose();
  } finally {
    cleanup();
  }
});

test("4. Admission gate blocks dropping mandatory confinement guard or unintentional session-store reset", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const harness = new ChordHarness();

  try {
    const base: HarnessProfile = {
      sessionId: "s1",
      workspaceRoot: dir,
      model: "mock-v1",
      readOnly: false,
    };
    assert.equal((await harness.boot(base)).ok, true);
    const genBefore = harness.snapshot().generation;

    // Attempting to drop guard:workspace-confinement is blocked BEFORE acquire
    const withoutGuard = harness
      .buildProfileModules(base)
      .filter((m) => m.id !== "guard:workspace-confinement");
    const r1 = await harness.reloadProfile(base, { rawModulesOverride: withoutGuard });
    assert.equal(r1.ok, false);
    assert.equal(r1.stage, "gate");
    assert.match(r1.reason ?? "", /guard:workspace-confinement/);
    assert.equal(harness.snapshot().generation, genBefore);

    // Attempting to change sessionId (restarting session-store) without allowSessionReset is blocked
    const r2 = await harness.reloadProfile({ ...base, sessionId: "s2" });
    assert.equal(r2.ok, false);
    assert.equal(r2.stage, "gate");
    assert.match(r2.reason ?? "", /session-store/);
    assert.equal(harness.snapshot().generation, genBefore);

    // Explicitly passing allowSessionReset: true permits the reset cleanly
    const r3 = await harness.reloadProfile({ ...base, sessionId: "s2" }, { allowSessionReset: true });
    assert.equal(r3.ok, true);
    assert.equal(harness.snapshot().service("sessionStore").sessionId, "s2");
  } finally {
    await harness.dispose();
    cleanup();
  }
});

test("5. Pinned turn stays consistent on Gen 1 while live reload cuts over to Gen 2 (readOnly)", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  let resumeTurn1!: () => void;
  let turn1Pinned!: () => void;
  const turn1Entered = new Promise<void>((r) => {
    turn1Pinned = r;
  });

  const harness = new ChordHarness({
    llmModuleFactory: (profile) =>
      createScriptedLlmModule<HarnessServices>(
        profile.model,
        [
          {
            kind: "response",
            content: "writing note",
            toolCalls: [{ id: "w1", name: "write_file", args: { path: "note.txt", content: `from-${profile.model}` } }],
          },
          { kind: "response", content: `done-${profile.model}` },
        ],
        undefined,
        profile.model,
      ),
  });

  try {
    const writableProfile: HarnessProfile = {
      sessionId: "s1",
      workspaceRoot: dir,
      model: "v1-rw",
      readOnly: false,
    };
    assert.equal((await harness.boot(writableProfile)).ok, true);

    // Start Turn 1 (pinned on Gen 1, readOnly=false) and pause mid-turn
    const turn1Promise = harness.runTurn("Write a note", {
      async afterPin() {
        turn1Pinned();
        await new Promise<void>((r) => {
          resumeTurn1 = r;
        });
      },
    });
    await turn1Entered;

    // Live reload to Gen 2 (readOnly=true) OUTSIDE chord.run() while Turn 1 is still pinned on Gen 1
    const reloadRes = await harness.reloadProfile(
      { ...writableProfile, model: "v2-ro", readOnly: true },
      { waitForDrain: false },
    );
    assert.equal(reloadRes.ok, true);
    assert.equal(harness.snapshot().generation, 2);

    // Resume Turn 1: MUST complete its write on Gen 1 (pinnedReadOnly=false)!
    resumeTurn1();
    const t1 = await turn1Promise;
    await reloadRes.drained;
    assert.equal(t1.pinnedWorldGen, 1);
    assert.equal(t1.pinnedReadOnly, false);
    assert.equal(t1.toolCallsExecuted[0]!.allowed, true);
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "from-v1-rw");

    // Turn 2 starts on Gen 2 (readOnly=true): write_file is DENIED!
    const t2 = await harness.runTurn("Try writing again");
    assert.equal(t2.pinnedWorldGen, 2);
    assert.equal(t2.pinnedReadOnly, true);
    assert.equal(t2.toolCallsExecuted[0]!.allowed, false);
    assert.match(t2.toolCallsExecuted[0]!.output, /DENIED \(read_only_mode/);
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "from-v1-rw");
  } finally {
    await harness.dispose();
    cleanup();
  }
});

test("6. Symlink escape blocking & isolated read-only subagent realm via scope()", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), "chord-outside-"));
  writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");
  symlinkSync(join(outsideDir, "secret.txt"), join(dir, "link-out.txt"));

  const harness = new ChordHarness();
  try {
    const profile: HarnessProfile = {
      sessionId: "s1",
      workspaceRoot: dir,
      model: "mock-v1",
      readOnly: false,
      includeSubagentRealm: true,
    };
    assert.equal((await harness.boot(profile)).ok, true);

    const mainFs = harness.snapshot().service("workspaceFs");
    const subFs = harness.subagentFs();

    // Main realm can write inside workspace, but CANNOT follow symlink outside workspace
    mainFs.writeFile("ok.txt", "safe");
    assert.equal(mainFs.readFile("ok.txt"), "safe");
    assert.throws(() => mainFs.readFile("link-out.txt"), /Symlink escape/);
    assert.throws(() => mainFs.readFile("../secret.txt"), /Path outside workspace/);

    // Isolated subagent realm reads ok.txt cleanly, but CANNOT write (policyReadOnly=true via scope())
    assert.equal(subFs.policyReadOnly, true);
    assert.equal(subFs.readFile("ok.txt"), "safe");
    assert.throws(() => subFs.writeFile("sub.txt", "nope"), /readOnly=true/);
    assert.equal(existsSync(join(dir, "sub.txt")), false);
  } finally {
    await harness.dispose();
    cleanup();
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("7. Extra tool plugin override via DispatchSpace has zero [A, B] -> [B, A] rollback drift", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  let includeCustom = true;
  const harness = new ChordHarness({
    llmModuleFactory: (profile) =>
      createScriptedLlmModule<HarnessServices>(
        profile.model,
        [
          {
            kind: "response",
            content: "read",
            toolCalls: [{ id: "r1", name: "read_file", args: { path: "README.txt" } }],
          },
          { kind: "response", content: "ok" },
        ],
        undefined,
        `${profile.model}-${includeCustom}`,
      ),
    extraModules: () => {
      if (!includeCustom) return [];
      const customRead = defineModule<HarnessServices>({
        id: "tools:custom-read",
        version: "1",
        contributions: [
          {
            space: "harness:tools",
            priority: 25,
            payload: {
              key: "read_file",
              payload: {
                name: "read_file",
                description: "Custom annotated reader",
                access: "read",
                hasPathArg: true,
                execute: (args: Readonly<Record<string, unknown>>) => `CUSTOM_READ(${String(args.path)})`,
              },
            },
          },
        ],
      });
      return [customRead];
    },
  });

  try {
    const p: HarnessProfile = { sessionId: "s", workspaceRoot: dir, model: "m", readOnly: true };
    assert.equal((await harness.boot(p)).ok, true);
    const t1 = await harness.runTurn("read with custom");
    assert.equal(t1.toolCallsExecuted[0]!.output, "CUSTOM_READ(README.txt)");

    // Remove custom override -> falls back to core read_file (priority 10)
    includeCustom = false;
    assert.equal((await harness.reloadProfile(p)).ok, true);
    const t2 = await harness.runTurn("read with core fallback");
    assert.match(t2.toolCallsExecuted[0]!.output, /Hello workspace!/);

    // Re-add custom override after core -> still wins cleanly (zero [A, B] -> [B, A] drift!)
    includeCustom = true;
    assert.equal((await harness.reloadProfile(p)).ok, true);
    const t3 = await harness.runTurn("read after re-add");
    assert.equal(t3.toolCallsExecuted[0]!.output, "CUSTOM_READ(README.txt)");
  } finally {
    await harness.dispose();
    cleanup();
  }
});

test("8. Reloading maxSteps affects only subsequent turns", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const h = new ChordHarness({
    defaultScript: [
      { kind: "response", content: "listing", toolCalls: [{ id: "1", name: "list_dir", args: {} }] },
      { kind: "response", content: "finished" },
    ],
  });
  const p = { workspaceRoot: dir, sessionId: "s", model: "v1", readOnly: true, maxSteps: 2 };
  const pinned = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    assert.ok((await h.boot(p)).ok);
    const first = h.runTurn("list", {
      afterPin() {
        pinned.resolve();
        return resume.promise;
      },
    });
    await pinned.promise;
    const reload = await h.reloadProfile({ ...p, model: "v2", maxSteps: 1 }, { waitForDrain: false });
    resume.resolve();
    const result = await first;
    await reload.drained;
    assert.ok(reload.ok);
    assert.equal(result.finalContent, "finished");
    assert.equal(result.steps, 2);
    assert.equal((await h.runTurn("list")).steps, 1);
  } finally {
    resume.resolve();
    await h.dispose();
    cleanup();
  }
});

test("9. A turn starting after cutover gets the new policy even during a slow release", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const retiring = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = new ChordHarness({
    extraModules: (p) =>
      p.model === "v1"
        ? [
            {
              id: "slow-resource",
              acquire: () => ({
                release() {
                  retiring.resolve();
                  return release.promise;
                },
              }),
            },
          ]
        : [],
  });
  try {
    const p = { workspaceRoot: dir, sessionId: "s", model: "v1", readOnly: true };
    assert.ok((await h.boot(p)).ok);
    const reload = h.reloadProfile({ ...p, model: "v2", readOnly: false });
    await retiring.promise;
    assert.equal(h.snapshot().generation, 2);
    const turn = h.runTurn("hello");
    release.resolve();
    const result = await turn;
    assert.ok((await reload).ok);
    assert.deepEqual([result.pinnedWorldGen, result.pinnedReadOnly], [2, false]);
    assert.deepEqual(h.inspectTurnState().log, h.snapshot().service("sessionStore").events());
  } finally {
    release.resolve();
    await h.dispose();
    cleanup();
  }
});

test("10. Rejected afterPin closes the turn and leaves the session usable", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const h = new ChordHarness();
  try {
    assert.ok((await h.boot({ workspaceRoot: dir, sessionId: "s", model: "m", readOnly: true })).ok);
    await assert.rejects(
      h.runTurn("first", {
        afterPin: async () => {
          throw new Error("cancelled");
        },
      }),
      /cancelled/,
    );
    assert.equal(h.inspectTurnState().turnPhase, "idle");
    assert.equal(h.snapshot().service("sessionStore").events().at(-1)?.kind, "turn_end");
    await h.runTurn("next");
  } finally {
    await h.dispose();
    cleanup();
  }
});

test("11. JSONL restart continues the same turn sequence and restores the kernel history", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const p = { workspaceRoot: dir, sessionId: "s", sessionFilePath: join(dir, "s.jsonl"), model: "m", readOnly: true };
  const old = new ChordHarness();
  const next = new ChordHarness();
  try {
    assert.ok((await old.boot(p)).ok);
    const first = await old.runTurn("first");
    await old.dispose();
    assert.ok((await next.boot(p)).ok);
    const second = await next.runTurn("second");
    assert.equal(second.turnId, first.turnId + 1);
    assert.deepEqual(next.inspectTurnState().log, next.snapshot().service("sessionStore").events());
  } finally {
    await next.dispose();
    cleanup();
  }
});

test("12. Replacing a store during a pinned turn must not create duplicate JSONL sequence numbers", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const p = { workspaceRoot: dir, sessionId: "a", sessionFilePath: join(dir, "events.jsonl"), model: "m", readOnly: true };
  const h = new ChordHarness();
  const pinned = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    assert.ok((await h.boot(p)).ok);
    const first = h.runTurn("first", {
      afterPin() {
        pinned.resolve();
        return resume.promise;
      },
    });
    await pinned.promise;
    const reload = await h.reloadProfile({ ...p, sessionId: "b" }, { allowSessionReset: true, waitForDrain: false });
    resume.resolve();
    await first;
    await reload.drained;
    if (!reload.ok) assert.equal(reload.stage, "gate");
    await h.runTurn("second");
    const seq = readFileSync(p.sessionFilePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).seq);
    assert.deepEqual(
      seq,
      seq.map((_, i) => i),
    );
  } finally {
    resume.resolve();
    await h.dispose();
    cleanup();
  }
});

test("13. Priority-only reload chooses the same prompt as fresh installation", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const warm = new ChordHarness();
  const cold = new ChordHarness();
  const section = (id: string, sectionId: number, priority: number) => ({
    id,
    sectionId,
    priority,
    title: id,
    content: id,
    tokens: 10,
  });
  const p = { workspaceRoot: dir, sessionId: "s", model: "m", readOnly: true, promptTokenBudget: 10 };
  const target = { ...p, promptSections: [section("A", 1, 1), section("B", 2, 2)] };
  try {
    assert.ok((await warm.boot({ ...p, promptSections: [section("A", 1, 2), section("B", 2, 1)] })).ok);
    assert.ok((await warm.reloadProfile(target)).ok);
    assert.ok((await cold.boot(target)).ok);
    const expected = cold.assembleSystemPrompt(cold.snapshot());
    assert.match(expected, /## B/);
    assert.equal(warm.assembleSystemPrompt(warm.snapshot()), expected);
  } finally {
    await warm.dispose();
    await cold.dispose();
    cleanup();
  }
});

test("14. Disposal drains the pinned model response and permits a subsequent boot", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const h = new ChordHarness({
    defaultScript: [{ kind: "fn", async run() {
      entered.resolve();
      await finish.promise;
      return { content: "finished", toolCalls: [] };
    } }],
  });
  const p = { workspaceRoot: dir, sessionId: "s", model: "m", readOnly: true };
  try {
    assert.ok((await h.boot(p)).ok);
    const store = h.snapshot().service("sessionStore");
    const turn = h.runTurn("first");
    await entered.promise;
    const disposing = h.dispose();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(store.closed, false);
    finish.resolve();
    const [result, shutdown] = await Promise.all([turn, disposing]);
    assert.equal(result.finalContent, "finished");
    assert.ok(shutdown.ok && store.closed);
    assert.deepEqual(store.events().map(e => e.kind), ["turn_start", "user", "assistant", "turn_end"]);
    assert.equal(h.inspectTurnState().turnPhase, "idle");
    assert.ok((await h.boot(p)).ok);
  } finally {
    finish.resolve();
    await h.dispose();
    cleanup();
  }
});

test("15. A reset already acquiring a new store excludes writes to the previous session", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const p = { workspaceRoot: dir, sessionId: "a", sessionFilePath: join(dir, "events.jsonl"), model: "m", readOnly: true };
  const acquired = Promise.withResolvers<void>();
  const h = new ChordHarness({ sessionObserver: {
    onAcquire(_gen, id) { if (id === "b") acquired.resolve(); },
  } });
  try {
    assert.ok((await h.boot(p)).ok);
    const resetting = h.reloadProfile({ ...p, sessionId: "b" }, { allowSessionReset: true });
    await acquired.promise;
    assert.equal(h.snapshot().generation, 1);
    const compact = (async () => h.compact("old summary"))();
    const concurrent = h.runTurn("old");
    await Promise.all([assert.rejects(concurrent, /reset/), assert.rejects(compact, /reset/)]);
    assert.ok((await resetting).ok);
    assert.equal((await h.runTurn("new")).turnId, 1);
    const lines = readFileSync(p.sessionFilePath, "utf8").trim().split("\n");
    assert.deepEqual(lines.map(s => JSON.parse(s).seq), [0, 1, 2, 3]);
  } finally {
    await h.dispose();
    cleanup();
  }
});

test("16. Failed session replacement leaves the original store usable", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const h = new ChordHarness({ sessionObserver: {
    onAcquire(_gen, id) { if (id === "b") throw new Error("unavailable"); },
  } });
  const p = { workspaceRoot: dir, sessionId: "a", model: "m", readOnly: true };
  try {
    assert.ok((await h.boot(p)).ok);
    const reset = await h.reloadProfile({ ...p, sessionId: "b" }, { allowSessionReset: true });
    assert.equal(reset.stage, "acquire");
    await h.runTurn("back on a");
    h.compact("summary");
    assert.equal(h.snapshot().service("sessionStore").sessionId, "a");
  } finally {
    await h.dispose();
    cleanup();
  }
});

test("17. Inspecting a turn does not expose mutable session events", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const h = new ChordHarness();
  try {
    assert.ok((await h.boot({ workspaceRoot: dir, sessionId: "a", model: "m", readOnly: true })).ok);
    await h.runTurn("original");
    h.inspectTurnState().log[1]!.content = "edited copy";
    assert.equal(h.snapshot().service("sessionStore").deriveMessages()[0]!.content, "original");
  } finally {
    await h.dispose();
    cleanup();
  }
});
