/**
 * HTTP Tool-Calling, Tool-Call ID Persistence/Replay & Interactive CLI Tests
 * (`chord-harness-lemmascript`)
 *
 * Exercises `createOpenAICompatibleLlmModule` against a genuine local `node:http`
 * OpenAI/DeepSeek Chat Completions mock server (sending JSON Schema `tools`, parsing
 * `tool_calls`, replaying paired `assistant.tool_calls` + `role: "tool"` `tool_call_id`s
 * across multi-tool turns, retries, compactions, and JSONL restarts), plus `src/cli.ts`.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  areToolCallsPaired,
  ChordHarness,
  createOpenAICompatibleLlmModule,
  parseOpenAIToolCalls,
  serializeOpenAIMessages,
  type HarnessProfile,
  type HarnessServices,
  type OpenAIChatMessage,
  type OpenAIToolDefinition,
} from "../src/index.ts";
import { createCliController, parseCliArgs } from "../src/cli.ts";

interface CapturedHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: {
    readonly model: string;
    readonly messages: readonly OpenAIChatMessage[];
    readonly tools?: readonly OpenAIToolDefinition[];
    readonly tool_choice?: string;
  };
}

interface MockHttpReply {
  readonly status?: number;
  readonly body: unknown;
}

async function withMockOpenAIServer(
  replies: MockHttpReply[],
  fn: (ctx: { baseUrl: string; requests: CapturedHttpRequest[] }) => Promise<void>,
): Promise<void> {
  const requests: CapturedHttpRequest[] = [];
  let cursor = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : {},
      });
      const reply = replies[cursor++] ?? {
        status: 200,
        body: { choices: [{ message: { role: "assistant", content: "default-ok" } }] },
      };
      res.statusCode = reply.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  try {
    await fn({ baseUrl, requests });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeTempWorkspace(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "chord-http-cli-"));
  writeFileSync(join(dir, "README.txt"), "Hello HTTP!\nAPI: SECRET_xyz999\n", "utf8");
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("18. HTTP adapter sends tool schemas, executes multi-tool calls, replays exact tool_call_ids & survives JSONL restart", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const sessionFile = join(dir, "session.jsonl");
  const envKey = "CHORD_TEST_HTTP_KEY_18";
  process.env[envKey] = "sk-test-18";

  const replies: MockHttpReply[] = [
    // Step 1 (Turn 1): transient HTTP 503 -> retried cleanly without leaking assistant_attempt
    { status: 503, body: { error: "overloaded" } },
    // Step 1 retry: assistant invokes TWO tools in one response (one allowed read, one denied write under readOnly=true)
    {
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "Inspecting workspace and trying write",
              tool_calls: [
                {
                  id: "call_read_1",
                  type: "function",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "README.txt" }) },
                },
                {
                  id: "call_write_2",
                  type: "function",
                  function: { name: "write_file", arguments: JSON.stringify({ path: "out.txt", content: "blocked" }) },
                },
              ],
            },
          },
        ],
      },
    },
    // Step 2 (Turn 1): assistant receives both paired tool results and replies
    {
      body: {
        choices: [{ message: { role: "assistant", content: "Read README.txt; write was blocked by readOnly." } }],
      },
    },
    // Step 1 (Turn 2 after JSONL restart): verifies persisted tool_call_ids replay cleanly!
    {
      body: {
        choices: [{ message: { role: "assistant", content: "Resumed session with full tool-call history." } }],
      },
    },
  ];

  try {
    await withMockOpenAIServer(replies, async ({ baseUrl, requests }) => {
      const makeHarness = () =>
        new ChordHarness({
          llmModuleFactory: (p) =>
            createOpenAICompatibleLlmModule<HarnessServices>(
              { model: p.model, baseUrl, apiKeyEnv: envKey },
              p.model,
            ),
        });

      const profile: HarnessProfile = {
        sessionId: "http-s1",
        sessionFilePath: sessionFile,
        workspaceRoot: dir,
        model: "deepseek-chat",
        readOnly: true,
        maxSteps: 4,
        maxRetries: 2,
      };

      const h1 = makeHarness();
      assert.equal((await h1.boot(profile)).ok, true);
      const t1 = await h1.runTurn("Inspect README.txt and try writing out.txt");
      assert.equal(t1.attempts, 1);
      assert.equal(t1.steps, 2);
      assert.equal(t1.finalContent, "Read README.txt; write was blocked by readOnly.");
      assert.equal(t1.toolCallsExecuted.length, 2);
      assert.equal(t1.toolCallsExecuted[0]!.id, "call_read_1");
      assert.equal(t1.toolCallsExecuted[0]!.allowed, true);
      assert.match(t1.toolCallsExecuted[0]!.output, /\[REDACTED\]/);
      assert.equal(t1.toolCallsExecuted[1]!.id, "call_write_2");
      assert.equal(t1.toolCallsExecuted[1]!.allowed, false);
      assert.match(t1.toolCallsExecuted[1]!.output, /DENIED \(read_only_mode/);

      // Check Request 1: sent Authorization header + JSON Schema tool definitions
      assert.equal(requests.length, 3); // 1 failed 503 + 2 successful steps
      assert.equal(requests[0]!.url, "/v1/chat/completions");
      assert.ok(!("thinking" in requests[0]!.body));
      assert.ok(!("reasoning_effort" in requests[0]!.body));
      assert.equal(requests[0]!.authorization, "Bearer sk-test-18");
      const toolNames = (requests[0]!.body.tools ?? []).map((t) => t.function.name).sort();
      assert.deepEqual(toolNames, ["grep_files", "list_dir", "read_file", "write_file"]);
      const readSchema = requests[0]!.body.tools!.find((t) => t.function.name === "read_file")!;
      assert.deepEqual(readSchema.function.parameters.required, ["path"]);

      // Check Request 3 (step 2 after multi-tool execution): exact OpenAI tool_calls + role:"tool" pairing!
      const step2Msgs = requests[2]!.body.messages;
      assert.equal(step2Msgs.length, 5); // system, user, assistant(2 tool_calls), tool(1), tool(2)
      assert.equal(step2Msgs[0]!.role, "system");
      assert.equal(step2Msgs[1]!.role, "user");
      assert.equal(step2Msgs[2]!.role, "assistant");
      assert.equal(step2Msgs[2]!.tool_calls?.length, 2);
      assert.equal(step2Msgs[2]!.tool_calls![0]!.id, "call_read_1");
      assert.equal(step2Msgs[2]!.tool_calls![1]!.id, "call_write_2");
      assert.equal(step2Msgs[3]!.role, "tool");
      assert.equal(step2Msgs[3]!.tool_call_id, "call_read_1");
      assert.match(step2Msgs[3]!.content ?? "", /Hello HTTP!/);
      assert.equal(step2Msgs[4]!.role, "tool");
      assert.equal(step2Msgs[4]!.tool_call_id, "call_write_2");
      assert.match(step2Msgs[4]!.content ?? "", /DENIED/);

      // Verify JSONL persisted toolCallId and kernel pairing holds
      const store1 = h1.snapshot().service("sessionStore");
      assert.equal(areToolCallsPaired([...store1.deriveMessages()]), true);
      await h1.dispose();

      // Reopen JSONL in a brand-new harness instance and run Turn 2
      const h2 = makeHarness();
      assert.equal((await h2.boot(profile)).ok, true);
      const t2 = await h2.runTurn("Continue after restart");
      assert.equal(t2.turnId, 2);
      assert.equal(t2.finalContent, "Resumed session with full tool-call history.");
      assert.equal(requests.length, 4);

      const resumedMsgs = requests[3]!.body.messages;
      // system, user(1), assistant(tool_calls), tool(1), tool(2), assistant(final1), user(2)
      assert.equal(resumedMsgs.length, 7);
      assert.equal(resumedMsgs[2]!.tool_calls![0]!.id, "call_read_1");
      assert.equal(resumedMsgs[2]!.tool_calls![1]!.id, "call_write_2");
      assert.equal(resumedMsgs[3]!.tool_call_id, "call_read_1");
      assert.equal(resumedMsgs[4]!.tool_call_id, "call_write_2");
      assert.equal(resumedMsgs[5]!.role, "assistant");
      assert.equal(resumedMsgs[6]!.role, "user");
      await h2.dispose();
    });
  } finally {
    delete process.env[envKey];
    cleanup();
  }
});

test("19. HTTP adapter handles malformed tool JSON, tool execution errors, duplicate/empty IDs, and compaction cleanly", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const envKey = "CHORD_TEST_HTTP_KEY_19";
  process.env[envKey] = "sk-test-19";

  // Unit check parseOpenAIToolCalls on malformed JSON & non-object JSON
  const parsed = parseOpenAIToolCalls([
    { id: "bad_1", type: "function", function: { name: "read_file", arguments: "{broken json" } },
    { id: "bad_2", type: "function", function: { name: "read_file", arguments: '["not-an-object"]' } },
    { id: "", type: "function", function: { name: "list_dir", arguments: "" } },
  ]);
  assert.equal(parsed.length, 3);
  assert.ok(parsed[0]!.parseError);
  assert.ok(parsed[1]!.parseError);
  assert.equal(parsed[2]!.parseError, undefined);
  assert.deepEqual(parsed[2]!.args, {});

  const replies: MockHttpReply[] = [
    // Step 1: Malformed JSON, missing file, duplicate ID and non-string path in one batch.
    {
      body: {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "dup", type: "function", function: { name: "read_file", arguments: "{not-json" } },
                { id: "dup", type: "function", function: { name: "read_file", arguments: '{"path":"missing.txt"}' } },
                { id: "", type: "function", function: { name: "list_dir", arguments: "{}" } },
                { id: "bad_path", type: "function", function: { name: "read_file", arguments: '{"path":["README.txt"]}' } },
              ],
            },
          },
        ],
      },
    },
    // Step 2: model recovers cleanly from all paired tool results
    {
      body: {
        choices: [{ message: { role: "assistant", content: "Recovered from errors." } }],
      },
    },
    // Turn 2 after compaction: single merged system message + new user message (no orphaned tool_result!)
    {
      body: {
        choices: [{ message: { role: "assistant", content: "Post-compaction OK." } }],
      },
    },
  ];

  try {
    await withMockOpenAIServer(replies, async ({ baseUrl, requests }) => {
      const h = new ChordHarness({
        llmModuleFactory: (p) =>
          createOpenAICompatibleLlmModule<HarnessServices>(
            { model: p.model, baseUrl, apiKeyEnv: envKey },
            p.model,
          ),
      });
      const profile: HarnessProfile = {
        sessionId: "http-s2",
        workspaceRoot: dir,
        model: "deepseek-chat",
        readOnly: true,
        maxSteps: 4,
      };
      assert.equal((await h.boot(profile)).ok, true);

      const t1 = await h.runTurn("Trigger edge cases");
      assert.equal(t1.finalContent, "Recovered from errors.");
      assert.equal(t1.toolCallsExecuted.length, 4);
      // Distinct non-empty IDs synthesized/deduplicated across the batch
      const ids = new Set(t1.toolCallsExecuted.map((c) => c.id));
      assert.equal(ids.size, 4);
      assert.equal(t1.toolCallsExecuted[0]!.allowed, false);
      assert.match(t1.toolCallsExecuted[0]!.output, /invalid_arguments/);
      assert.equal(t1.toolCallsExecuted[1]!.allowed, true);
      assert.match(t1.toolCallsExecuted[1]!.output, /^ERROR:/);
      assert.equal(t1.toolCallsExecuted[2]!.allowed, true);
      assert.match(t1.toolCallsExecuted[2]!.output, /README\.txt/);
      assert.equal(t1.toolCallsExecuted[3]!.allowed, false);
      assert.match(t1.toolCallsExecuted[3]!.output, /invalid_arguments/);

      // Check step 2 HTTP messages: valid JSON arguments even for the malformed call, all IDs paired
      const step2Msgs = requests[1]!.body.messages;
      const assistCall = step2Msgs[2]!;
      assert.equal(assistCall.content, null);
      assert.equal(assistCall.tool_calls?.length, 4);
      for (let i = 0; i < t1.toolCallsExecuted.length; i++) {
        assert.doesNotThrow(() => JSON.parse(assistCall.tool_calls![i]!.function.arguments));
        assert.equal(step2Msgs[3 + i]!.tool_call_id, assistCall.tool_calls![i]!.id);
      }

      // Compaction must reject while a turn is running (verified canCompactLog guard)
      const store = h.snapshot().service("sessionStore");
      assert.equal(areToolCallsPaired([...store.deriveMessages()]), true);

      // Idle compaction folds cleanly into a single system message on the wire
      h.compact("Recovered from bad args and missing file.");
      assert.equal(areToolCallsPaired([...store.deriveMessages()]), true);
      const t2 = await h.runTurn("Next turn");
      assert.equal(t2.finalContent, "Post-compaction OK.");

      const postCompMsgs = requests[2]!.body.messages;
      assert.equal(postCompMsgs.length, 2); // single merged system message + user message
      assert.equal(postCompMsgs[0]!.role, "system");
      assert.match(postCompMsgs[0]!.content ?? "", /\[Conversation summary\]/);
      assert.match(postCompMsgs[0]!.content ?? "", /Recovered from bad args/);
      assert.equal(postCompMsgs[1]!.role, "user");

      // Legacy v0 messages (toolCallId === "") serialize cleanly with deterministic fallback IDs
      const legacyWire = serializeOpenAIMessages("sys", [
        { seq: 1, kind: "user", role: "user", content: "hi", toolName: "", toolCallId: "" },
        { seq: 2, kind: "assistant", role: "assistant", content: "", toolName: "", toolCallId: "" },
        { seq: 3, kind: "tool_call", role: "assistant", content: '{"path":"a"}', toolName: "read_file", toolCallId: "" },
        { seq: 4, kind: "tool_result", role: "tool", content: "ok", toolName: "read_file", toolCallId: "" },
      ]);
      assert.equal(legacyWire[2]!.tool_calls![0]!.id, "legacy_call_3");
      assert.equal(legacyWire[3]!.tool_call_id, "legacy_call_3");

      await h.dispose();
    });
  } finally {
    delete process.env[envKey];
    cleanup();
  }
});

test("20. grep_files skips external symlinks and compact() rejects mid-turn", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const outsideDir = mkdtempSync(join(tmpdir(), "chord-outside-grep-"));
  writeFileSync(join(outsideDir, "secret.txt"), "LEAK_OUTSIDE_TOKEN\n", "utf8");
  symlinkSync(join(outsideDir, "secret.txt"), join(dir, "ext-link.txt"));
  symlinkSync(join(dir, "does-not-exist.txt"), join(dir, "broken-link.txt"));

  const pinned = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const h = new ChordHarness();
  try {
    assert.ok((await h.boot({ workspaceRoot: dir, sessionId: "s", model: "m", readOnly: true })).ok);
    const fs = h.snapshot().service("workspaceFs");
    assert.deepEqual(fs.grepFiles("LEAK_OUTSIDE_TOKEN"), []);
    assert.equal(fs.grepFiles("Hello HTTP!").length, 1);
    assert.equal(fs.grepFiles("Hello HTTP!", "README.txt").length, 1);

    const inFlight = h.runTurn("mid-turn", {
      afterPin() {
        pinned.resolve();
        return resume.promise;
      },
    });
    await pinned.promise;
    assert.throws(() => h.compact("too early"), /while a turn is running/);
    resume.resolve();
    await inFlight;
  } finally {
    resume.resolve();
    await h.dispose();
    cleanup();
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("21. Interactive CLI controller supports mock turns, live /ro /model /deny /allow /compact reloads & JSONL resume", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const sessionFile = join(dir, "cli-session.jsonl");
  const opts = parseCliArgs([
    "--workspace",
    dir,
    "--session",
    sessionFile,
    "--model",
    "mock-v1",
    "--read-only",
    "--mock",
  ]);
  assert.equal(opts.readOnly, true);
  assert.equal(opts.mock, true);
  assert.equal(opts.model, "mock-v1");
  assert.throws(() => parseCliArgs(["--max-steps", "8abc"]), /Invalid --max-steps/);

  const cli1 = createCliController(opts);
  try {
    const banner = await cli1.boot();
    assert.match(banner, /gen=1/);
    assert.match((await cli1.handleLine("/ro")).output, /Usage: \/ro on\|off/);
    assert.match((await cli1.handleLine("/compaction nope")).output, /Unknown command: \/compaction/);

    // Under readOnly=true, write is denied
    const r1 = await cli1.handleLine("write note.txt hello-chord");
    assert.match(r1.output, /denied.*read_only_mode/);

    // Live reload /ro off -> session-store stays tied (acquiredGen remains 1)!
    const roOff = await cli1.handleLine("/ro off");
    assert.match(roOff.output, /gen=2/);
    assert.match(roOff.output, /retained=\[.*session-store/);

    // Now write succeeds on Gen 2!
    const r2 = await cli1.handleLine("write note.txt hello-chord");
    assert.match(r2.output, /allowed/);
    assert.equal(readFileSync(join(dir, "note.txt"), "utf8"), "hello-chord");

    // Live reload /model mock-v2 and /deny read_file -> session-store STILL tied!
    const m2 = await cli1.handleLine("/model mock-v2");
    assert.match(m2.output, /gen=3/);
    assert.match(m2.output, /session-store/);

    const deny = await cli1.handleLine("/deny read_file");
    assert.match(deny.output, /gen=4/);
    const r3 = await cli1.handleLine("read note.txt");
    assert.match(r3.output, /denied.*tool_denied/);

    const allow = await cli1.handleLine("/allow read_file");
    assert.match(allow.output, /gen=5/);
    const r4 = await cli1.handleLine("read note.txt");
    assert.match(r4.output, /hello-chord/);

    const status = await cli1.handleLine("/status");
    assert.match(status.output, /acquiredGen=1/); // zero session-store reconnects across 5 generations!

    const comp = await cli1.handleLine("/compact CLI session summary");
    assert.match(comp.output, /-> 1 message/);

    const hist = await cli1.handleLine("/history");
    assert.match(hist.output, /compaction/);

    const quit = await cli1.handleLine("/quit");
    assert.equal(quit.exit, true);
  } finally {
    await cli1.dispose();
  }

  // Reopen same JSONL session file in a second CLI instance
  const cli2 = createCliController(opts);
  try {
    const banner2 = await cli2.boot();
    assert.match(banner2, /resumed \d+ events/);
    const hist2 = await cli2.handleLine("/history");
    assert.match(hist2.output, /CLI session summary/);
  } finally {
    await cli2.dispose();
    cleanup();
  }
});

test("22. DeepSeek CLI uses a non-thinking tool round trip without provider-specific replay state", async (t) => {
  const { dir, cleanup } = makeTempWorkspace();
  const cli = createCliController({ ...parseCliArgs([], dir, {}), apiKeyEnv: "" });
  const bodies: Array<{ model: string; thinking?: unknown; messages: OpenAIChatMessage[] }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    bodies.push(JSON.parse(String(init.body)));
    const message = bodies.length === 1
      ? { content: null, tool_calls: [{ id: "ls", type: "function", function: { name: "list_dir", arguments: "{}" } }] }
      : { content: "Done" };
    return Response.json({ choices: [{ message }] });
  });
  try {
    await cli.boot();
    await cli.handleLine("List files");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]!.messages.at(-1)?.tool_call_id, "ls");
    for (const body of bodies) {
      assert.equal(body.model, "deepseek-flash");
      assert.deepEqual(body.thinking, { type: "disabled" });
    }
    await cli.dispose();

    // OpenAI base URL picks up OPENAI_REASONING_EFFORT (or --reasoning-effort) and sends reasoning_effort.
    const openaiOpts = parseCliArgs(
      ["--base-url", "https://api.openai.com/v1", "--model", "gpt-6-luna", "--api-key-env", ""],
      dir,
      { OPENAI_REASONING_EFFORT: "none" },
    );
    assert.equal(openaiOpts.reasoningEffort, "none");
    const openaiCli = createCliController(openaiOpts);
    const openaiBodies: Array<{ model: string; thinking?: unknown; reasoning_effort?: unknown }> = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      assert.equal(url, "https://api.openai.com/v1/chat/completions");
      openaiBodies.push(JSON.parse(String(init.body)));
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    });
    try {
      await openaiCli.boot();
      await openaiCli.handleLine("hello");
      assert.equal(openaiBodies.length, 1);
      assert.equal(openaiBodies[0]!.reasoning_effort, "none");
      assert.ok(!("thinking" in openaiBodies[0]!));
    } finally {
      await openaiCli.dispose();
    }
  } finally {
    await cli.dispose();
    cleanup();
  }
});

test("23. Resume restores legacy IDs and refuses incomplete or mismatched pairs before replay", async () => {
  const { dir, cleanup } = makeTempWorkspace();
  const sessionFilePath = join(dir, "events.jsonl");
  const profile = { sessionId: "replay", sessionFilePath, workspaceRoot: dir, model: "m", readOnly: true };
  const h = new ChordHarness({ defaultScript: [
    { kind: "response", content: "", toolCalls: [{ id: "ls", name: "list_dir", args: {} }] },
    { kind: "response", content: "Done" },
  ] });
  try {
    assert.ok((await h.boot(profile)).ok);
    await h.runTurn("List files");
    const log = h.inspectTurnState().log;
    await h.dispose();
    const call = log.findIndex(e => e.kind === "tool_call");
    assert.ok(call > 0);
    for (const invalid of [
      log.slice(0, call + 1),
      log.map(e => e.kind === "tool_result" ? { ...e, toolCallId: "wrong" } : e),
    ]) {
      const raw = invalid.map(e => JSON.stringify(e)).join("\n") + "\n";
      writeFileSync(sessionFilePath, raw);
      const attempt = new ChordHarness();
      try {
        const res = await attempt.boot(profile);
        assert.equal(res.ok, false);
        assert.match(res.reason ?? "", /unpaired/i);
        assert.equal(readFileSync(sessionFilePath, "utf8"), raw);
      } finally {
        await attempt.dispose();
      }
    }

    // Pre-ID logs can also end with a complete JSON value without a trailing newline.
    const legacy = log.map(({ toolCallId, ...event }) => JSON.stringify(event)).join("\n");
    writeFileSync(sessionFilePath, legacy);
    const resumed = new ChordHarness();
    try {
      assert.ok((await resumed.boot(profile)).ok);
      const messages = [...resumed.snapshot().service("sessionStore").deriveMessages()];
      assert.ok(areToolCallsPaired(messages));
      assert.equal(messages.find(e => e.kind === "tool_call")?.toolCallId, `legacy_call_${call}`);
      await resumed.runTurn("Next");
      const raw = readFileSync(sessionFilePath, "utf8");
      assert.ok(raw.startsWith(legacy + "\n"));
      raw.trimEnd().split("\n").forEach((line, i) => assert.equal(JSON.parse(line).seq, i));
    } finally {
      await resumed.dispose();
    }
  } finally {
    cleanup();
  }
});

test("24. CLI processes queued input in order through /quit", () => {
  const output = execFileSync(process.execPath, ["src/cli.ts", "--mock"], {
    input: "hello\n/status\n/history\n/quit\nafter quit\n", encoding: "utf8", timeout: 10_000,
  });
  assert.match(output, /Echo: hello[\s\S]*acquiredGen=1[\s\S]*user\] hello[\s\S]*Disposing harness/);
  assert.doesNotMatch(output, /after quit/);
});
