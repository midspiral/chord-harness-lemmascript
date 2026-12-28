import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runLiveHarnessDemo } from "../examples/live-harness-demo.ts";
import {
  admitPromptPackerSpace,
  ChordHarness,
  GREEDY_INSERTION_PACKER,
  PRIORITY_BUDGET_PACKER,
  promptSectionsSpace,
  type HarnessProfile,
  type PromptSectionSpec,
} from "../src/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEMMASCRIPT_ROOT = process.env.LEMMASCRIPT_ROOT ?? resolve(REPO_ROOT, "../LemmaScript");
const LSC_PATH = process.env.LEMMASCRIPT_LSC ?? resolve(LEMMASCRIPT_ROOT, "tools/dist/lsc.js");

test("Proof-Carrying Prompt Packer via chord-lemmascript/witness: rejects insertion-order greedy, verifies & runs priority-budget packer live", async () => {
  // 1. Negative candidate: greedy insertion-order packing MUST be rejected by Dafny!
  const neg = await admitPromptPackerSpace(GREEDY_INSERTION_PACKER, "harness:bad-packer", { lscPath: LSC_PATH });
  assert.equal(neg.ok, false);
  assert.equal(neg.result.stage, "dafny_verify", `Unexpected stage/reason: ${neg.result.stage} ${neg.result.reason}`);

  // 2. Positive candidate: priority-sorted budget packer MUST verify via LemmaScript + Dafny!
  const pos = await admitPromptPackerSpace(PRIORITY_BUDGET_PACKER, "harness:verified-prompt-budget", { lscPath: LSC_PATH });
  assert.equal(pos.ok, true, `PRIORITY_BUDGET_PACKER should verify: ${pos.result.reason}`);
  if (!pos.ok) return;

  // 3. Execute the EXACT verified TypeScript `observe` function inside live ChordHarness under
  //    overflowing token budget (`budget = 50`) in BOTH section orders `[A, B, C]` and `[C, B, A]`!
  const dir = mkdtempSync(join(tmpdir(), "chord-harness-witness-"));
  const secHigh: PromptSectionSpec = {
    id: "sec-high",
    sectionId: 10,
    priority: 100,
    title: "High Priority",
    content: "Must always fit.",
    tokens: 30,
  };
  const secMed: PromptSectionSpec = {
    id: "sec-med",
    sectionId: 20,
    priority: 50,
    title: "Medium Priority",
    content: "Too large once High is packed (30 + 25 > 50).",
    tokens: 25,
  };
  const secSmall: PromptSectionSpec = {
    id: "sec-small",
    sectionId: 30,
    priority: 10,
    title: "Small Tail",
    content: "Fits in remaining 20 tokens!",
    tokens: 20,
  };

  try {
    const runOrder = async (sections: readonly PromptSectionSpec[]) => {
      const h = new ChordHarness({ verifiedPromptSpace: pos.space });
      const p: HarnessProfile = {
        sessionId: "w",
        workspaceRoot: dir,
        model: "m",
        readOnly: true,
        promptTokenBudget: 50,
        promptSections: sections,
      };
      assert.equal((await h.boot(p)).ok, true);
      const prompt = h.assembleSystemPrompt(h.snapshot());
      const view = h.snapshot().space(pos.space);
      const slots = {
        high: view.observe(10),
        med: view.observe(20),
        small: view.observe(30),
      };
      await h.dispose();
      return { prompt, slots };
    };

    const fwd = await runOrder([secHigh, secMed, secSmall]);
    const rev = await runOrder([secSmall, secMed, secHigh]);

    // High (slot 0, 30 tok) + Small (slot 1, 20 tok) fit within budget 50; Medium (25 tok) dropped (-1)!
    assert.deepEqual(fwd.slots, { high: 0, med: -1, small: 1 });
    assert.deepEqual(rev.slots, fwd.slots);
    assert.equal(rev.prompt, fwd.prompt);
    assert.match(fwd.prompt, /## High Priority/);
    assert.match(fwd.prompt, /## Small Tail/);
    assert.doesNotMatch(fwd.prompt, /## Medium Priority/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("End-to-end live harness demo (`examples/live-harness-demo.ts`) succeeds", async () => {
  const out = await runLiveHarnessDemo();
  assert.equal(out.sessionAcquireCount, 1);
  assert.equal(out.turn1PinnedGen, 1);
  assert.equal(out.turn1Attempts, 1);
  assert.equal(out.turn1Redacted, true);
  assert.equal(out.turn1WriteAllowed, true);
  assert.equal(out.turn2PinnedGen, 2);
  assert.equal(out.turn2WriteAllowed, false);
  assert.equal(out.unsafeReloadBlocked, true);
  assert.equal(out.subagentWriteBlocked, true);
  assert.equal(out.derivedHasNoAttempts, true);
});

test("A shared sectionId cannot turn one verified slot into two rendered sections", async () => {
  const admitted = await admitPromptPackerSpace(PRIORITY_BUDGET_PACKER, "test:ids", { lscPath: LSC_PATH });
  assert.ok(admitted.ok, admitted.result.reason);
  const dir = mkdtempSync(join(tmpdir(), "chord-harness-ids-"));
  const h = new ChordHarness({ verifiedPromptSpace: admitted.space });
  try {
    const sections = ["A", "B"].map((id, i) => ({
      id,
      sectionId: 1,
      title: id,
      content: id,
      tokens: 40,
      priority: 2 - i,
    }));
    const boot = await h.boot({
      workspaceRoot: dir,
      sessionId: "s",
      model: "m",
      readOnly: true,
      promptTokenBudget: 50,
      promptSections: sections,
    });
    if (!boot.ok) {
      assert.match(boot.reason ?? "", /duplicate|sectionId|unique/i);
      return;
    }
    const prompt = h.assembleSystemPrompt(h.snapshot());
    assert.match(prompt, /## A\n/);
    assert.doesNotMatch(prompt, /## B\n/);
  } finally {
    await h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Dynamically acquired prompt sections cannot claim a different section's slot", async () => {
  const admitted = await admitPromptPackerSpace(PRIORITY_BUDGET_PACKER, "test:dynamic", { lscPath: LSC_PATH });
  assert.ok(admitted.ok, admitted.result.reason);
  const dir = mkdtempSync(join(tmpdir(), "chord-dynamic-"));
  const large = { sectionId: 1, title: "Large", content: "over budget", tokens: 100, budget: 10 };
  const h = new ChordHarness({
    verifiedPromptSpace: admitted.space,
    extraModules: () => [{
      id: "addon",
      acquire: () => ({
        contributions: [promptSectionsSpace, admitted.space].map(space => ({ space, priority: 0, payload: large })),
      }),
    }],
  });
  try {
    assert.ok((await h.boot({
      workspaceRoot: dir, sessionId: "s", model: "m", readOnly: true, promptTokenBudget: 10,
      promptSections: [{ id: "main", priority: 2, sectionId: 1, title: "Small", content: "fits", tokens: 10 }],
    })).ok);
    assert.throws(() => h.assembleSystemPrompt(h.snapshot()), /Duplicate prompt sectionId/);
  } finally {
    await h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
