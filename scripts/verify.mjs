#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEMMASCRIPT_ROOT = process.env.LEMMASCRIPT_ROOT ?? resolve(ROOT, "../LemmaScript");
const LEMMASCRIPT_QUINT_ROOT = process.env.LEMMASCRIPT_QUINT_ROOT ?? resolve(ROOT, "../lemmascript-quint");
const LSC = process.env.LEMMASCRIPT_LSC ?? resolve(LEMMASCRIPT_ROOT, "tools/dist/lsc.js");
const TSC = existsSync(resolve(ROOT, "node_modules/typescript/bin/tsc"))
  ? resolve(ROOT, "node_modules/typescript/bin/tsc")
  : resolve(LEMMASCRIPT_ROOT, "node_modules/typescript/bin/tsc");
const LQ = process.env.LEMMASCRIPT_QUINT_CLI ?? resolve(LEMMASCRIPT_QUINT_ROOT, "dist/cli.js");

function resolveDafnyBin() {
  if (process.env.DAFNY_BIN) return process.env.DAFNY_BIN;
  const r = spawnSync("/bin/sh", ["-c", "command -v dafny"], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : "dafny";
}

function run(cmd, args) {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
}

function runExpectViolation(label, cmd, args, { mode = "sim" } = {}) {
  console.log(`\n$ [expect-violation: ${label}] ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8" });
  if (res.error) throw new Error(`Negative control (${label}) failed to spawn: ${res.error.message}`);
  if (res.status === 0) throw new Error(`Negative control unexpectedly passed: ${label}`);
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  const isViolation =
    mode === "tlc"
      ? /Error:\s*Invariant\s+\S+\s+is violated\./.test(out) && /\[violation\]\s+Found an issue/i.test(out)
      : /error:\s*Invariant violated/i.test(out) || /\[violation\]\s+Found an issue/i.test(out);
  if (!isViolation) {
    throw new Error(`Negative control (${label}) failed without invariant violation:\n${out.trim()}`);
  }
  console.log(`  ✓ Negative control caught invariant violation (${label})`);
}

function assertAxiomFree(relPath) {
  const lines = readFileSync(resolve(ROOT, relPath), "utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const code = lines[i].replace(/\/\/.*$/, "");
    if (/\b(assume|axiom)\b/.test(code)) {
      throw new Error(`Forbidden assume/axiom in ${relPath}:${i + 1}: ${lines[i].trim()}`);
    }
  }
  console.log(`  ✓ Axiom-free check passed (${relPath})`);
}

const stages = {
  typecheck() {
    run("node", [TSC, "--noEmit"]);
  },

  dafny() {
    const dafnyBin = resolveDafnyBin();
    run("node", [LSC, "gen-check", "--backend=dafny", "src/harness_kernel.ts"]);
    assertAxiomFree("proofs/src/harness_kernel.dfy");
    assertAxiomFree("proofs/harness_laws.dfy");
    const dafnyArgs = ["verify", "--verify-included-files"];
    if (process.env.DAFNY_SOLVER_PATH) {
      dafnyArgs.push("--solver-path", process.env.DAFNY_SOLVER_PATH);
    }
    dafnyArgs.push("proofs/harness_laws.dfy");
    run(dafnyBin, dafnyArgs);
  },

  quint() {
    run("node", [LQ, "check", "src/harness_kernel.ts", `--lsc=${LSC}`]);
    for (const spec of [
      "specs/harness.qnt",
      "specs/bug_attempt_leak.qnt",
      "specs/bug_unauthorized_write.qnt",
      "specs/bug_turn_gen_drift.qnt",
      "specs/bug_session_reset.qnt",
      "specs/bug_orphan_tool_result.qnt",
    ]) {
      run("quint", ["typecheck", spec]);
    }
    run("quint", [
      "run",
      "specs/harness.qnt",
      "--backend=typescript",
      "--main=harness",
      "--invariant=Safety",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=1",
    ]);
    runExpectViolation("attempt-leak-sim", "quint", [
      "run",
      "specs/bug_attempt_leak.qnt",
      "--backend=typescript",
      "--main=bug_attempt_leak",
      "--invariant=LeakyNoAttemptLeakInv",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=0",
    ]);
    runExpectViolation("unauthorized-write-sim", "quint", [
      "run",
      "specs/bug_unauthorized_write.qnt",
      "--backend=typescript",
      "--main=bug_unauthorized_write",
      "--invariant=NoUnauthorizedMutationInv",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=0",
    ]);
    runExpectViolation("turn-gen-drift-sim", "quint", [
      "run",
      "specs/bug_turn_gen_drift.qnt",
      "--backend=typescript",
      "--main=bug_turn_gen_drift",
      "--invariant=TurnSnapshotConsistencyInv",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=0",
    ]);
    runExpectViolation("session-reset-sim", "quint", [
      "run",
      "specs/bug_session_reset.qnt",
      "--backend=typescript",
      "--main=bug_session_reset",
      "--invariant=SessionContinuityInv",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=0",
    ]);
    runExpectViolation("orphan-tool-result-sim", "quint", [
      "run",
      "specs/bug_orphan_tool_result.qnt",
      "--backend=typescript",
      "--main=bug_orphan_tool_result",
      "--invariant=ToolCallPairingInv",
      "--max-samples=500",
      "--max-steps=30",
      "--verbosity=0",
    ]);
  },

  tlc() {
    run("node", [LQ, "verify", "specs/harness.qnt", "--main=harness", "--invariant=Safety", "--verifier=tlc"]);
    runExpectViolation(
      "attempt-leak-tlc",
      "node",
      [LQ, "verify", "specs/bug_attempt_leak.qnt", "--main=bug_attempt_leak", "--invariant=LeakyNoAttemptLeakInv", "--verifier=tlc"],
      { mode: "tlc" },
    );
    runExpectViolation(
      "unauthorized-write-tlc",
      "node",
      [LQ, "verify", "specs/bug_unauthorized_write.qnt", "--main=bug_unauthorized_write", "--invariant=NoUnauthorizedMutationInv", "--verifier=tlc"],
      { mode: "tlc" },
    );
    runExpectViolation(
      "turn-gen-drift-tlc",
      "node",
      [LQ, "verify", "specs/bug_turn_gen_drift.qnt", "--main=bug_turn_gen_drift", "--invariant=TurnSnapshotConsistencyInv", "--verifier=tlc"],
      { mode: "tlc" },
    );
    runExpectViolation(
      "session-reset-tlc",
      "node",
      [LQ, "verify", "specs/bug_session_reset.qnt", "--main=bug_session_reset", "--invariant=SessionContinuityInv", "--verifier=tlc"],
      { mode: "tlc" },
    );
    runExpectViolation(
      "orphan-tool-result-tlc",
      "node",
      [LQ, "verify", "specs/bug_orphan_tool_result.qnt", "--main=bug_orphan_tool_result", "--invariant=ToolCallPairingInv", "--verifier=tlc"],
      { mode: "tlc" },
    );
  },

  test() {
    run("node", ["--test", "test/harness.test.ts", "test/http_cli.test.ts"]);
  },

  mbt() {
    run("node", ["--test", "test/mbt.test.ts"]);
  },

  witness() {
    run("node", ["--test", "test/witness.test.ts"]);
  },

  all() {
    stages.typecheck();
    stages.dafny();
    stages.quint();
    stages.test();
    stages.mbt();
    stages.witness();
  },

  "all-tlc"() {
    stages.all();
    stages.tlc();
  },
};

const target = process.argv[2] ?? "all";
if (!stages[target]) {
  console.error(`Unknown stage: ${target}. Available: ${Object.keys(stages).join(", ")}`);
  process.exit(1);
}
stages[target]();
