import assert from "node:assert/strict";
import { test } from "node:test";
import { activityText } from "../dist/shared/activity.js";
import { createRunService } from "../dist/service/runs.js";
import { providers } from "../dist/providers/index.js";
import { streamHeadlessCli, streamProvider, toolEvent } from "../dist/providers/stream.js";
import { streamClaude } from "../dist/providers/claude.js";

const rpcFixture = String.raw`
  const lines = require("node:readline").createInterface({ input: process.stdin });
  let codex = false;
  const write = (value) => console.log(JSON.stringify(value));
  lines.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) return;
    const reply = (result = {}) => write({ id, result });
    const notify = (method, params) => write({ method, params });
    if (method === "initialize") {
      codex = Boolean(params.clientInfo);
      reply();
    } else if (method === "thread/start") {
      reply({ thread: { id: "t1" } });
    } else if (method === "session/new") {
      reply({ sessionId: "s1" });
    } else if (method === "session/set_mode" || method === "session/set_config_option") {
      reply();
    } else if (method === "session/prompt" || method === "turn/start") {
      if (codex) {
        reply();
        notify("item/started", { item: { type: "commandExecution", command: "npm test" } });
        notify("item/completed", { item: { type: "commandExecution", status: "failed", command: "npm test" } });
        notify("item/started", { item: { type: "fileChange" } });
        notify("item/completed", { item: { type: "fileChange", status: "completed" } });
        notify("turn/completed", { turn: { status: "completed" } });
      } else {
        const update = (update) => notify("session/update", { sessionId: "s1", update });
        update({ sessionUpdate: "tool_call", toolCallId: "a", title: "glob", rawInput: { pattern: "src/*" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed" });
        update({ sessionUpdate: "tool_call", toolCallId: "b", title: "bash", rawInput: { command: "rm -rf" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
        reply({ stopReason: "end_turn" });
      }
    }
  });
`;

test("Codex tool events carry structured state, tool name and detail", async () => {
  const events = [];
  await streamProvider("codex", {
    file: process.execPath, args: ["-e", rpcFixture, "--"], cwd: process.cwd(), env: process.env, timeoutMs: 5000,
  }, "Prompt", undefined, undefined, (event) => events.push(event));
  const tools = events.filter((event) => event.type === "tool_call" || event.type === "tool_result");
  const started = tools.find((event) => event.type === "tool_call" && event.tool === "Codex command");
  const failed = tools.find((event) => event.type === "tool_result" && event.tool === "Codex command");
  assert.equal(started?.state, "started");
  assert.equal(started?.detail, "npm test");
  assert.equal(started?.text, "Codex command started.\nnpm test");
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.detail, "npm test");
  assert.equal(failed?.text, "Codex command failed.");
  const completed = tools.find((event) => event.type === "tool_result" && event.tool === "Codex file change");
  assert.equal(completed?.state, "completed");
});

test("OpenCode tool events carry structured state, tool name and target detail", async () => {
  const events = [];
  await streamProvider("opencode", {
    file: process.execPath, args: ["-e", rpcFixture, "--"], cwd: process.cwd(), env: process.env, timeoutMs: 5000,
  }, "Prompt", "provider/model", "2.4.1", (event) => events.push(event));
  const tools = events.filter((event) => event.type === "tool_call" || event.type === "tool_result");
  const failed = tools.find((event) => event.type === "tool_result" && event.tool === "OpenCode bash");
  const completed = tools.find((event) => event.type === "tool_result" && event.tool === "OpenCode glob");
  const started = tools.find((event) => event.type === "tool_call" && event.tool === "OpenCode bash");
  assert.equal(started?.state, "started");
  assert.equal(started?.detail, "rm -rf");
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.detail, "rm -rf");
  assert.equal(failed?.text, "OpenCode bash failed.");
  assert.equal(completed?.state, "completed");
  assert.equal(completed?.detail, "src/*");
});

test("Claude tool events carry state, tool name and file detail and report failed tools", async () => {
  const cwd = process.cwd();
  const script = String.raw`
    const write = (value) => console.log(JSON.stringify(value));
    write({ type: "assistant", message: { id: "m1", model: "claude", content: [
      { type: "tool_use", id: "r1", name: "Read", input: { file_path: "src/a.ts" } },
    ] } });
    write({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "r1", is_error: true, content: "denied" },
    ] } });
    write({ type: "assistant", message: { id: "m2", model: "claude", content: [{ type: "text", text: "Done." }] } });
    write({ type: "result", subtype: "success", is_error: false, usage: {} });
  `;
  const events = [];
  await streamClaude(
    { file: process.execPath, args: ["-e", script, "--"], cwd, env: process.env, timeoutMs: 20_000 },
    "Read it", {}, (event) => events.push(event),
  );
  const call = events.find((event) => event.type === "tool_call");
  const result = events.find((event) => event.type === "tool_result");
  assert.deepEqual(
    { tool: call?.tool, state: call?.state, detail: call?.detail, text: call?.text },
    { tool: "Claude Code Read", state: "started", detail: "src/a.ts", text: "Claude Code Read\nsrc/a.ts" },
  );
  assert.deepEqual(
    { tool: result?.tool, state: result?.state, detail: result?.detail, text: result?.text },
    { tool: "Claude Code Read", state: "failed", detail: "src/a.ts", text: "Claude Code Read failed." },
  );
});

test("Antigravity reports tool start, completion and failure from tool_info", () => {
  const provider = providers.get("antigravity");
  const step = (step) => provider.decode({ event: "step_update", step_update: step })?.event;
  const active = step({ step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { command: "npm test" } });
  assert.deepEqual({ type: active.type, tool: active.tool, state: active.state, detail: active.detail },
    { type: "tool_call", tool: "run_command", state: "started", detail: "npm test" });
  const done = step({ step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { command: "npm test", exit_code: 0 } });
  assert.equal(done.state, "completed");
  assert.equal(done.text, "run_command finished.");
  const errorText = step({ step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { command: "npm test", error: "Command failed" } });
  assert.equal(errorText.state, "failed");
  assert.equal(errorText.text, "run_command failed.");
  assert.equal(errorText.detail, "Command failed");
  const exit = step({ step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { exit_code: 2 } });
  assert.equal(exit.state, "failed");
  assert.match(exit.detail, /code 2/);
  const status = step({ step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { status: "FAILED" } });
  assert.equal(status.state, "failed");
  const flag = step({ step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { is_error: true } });
  assert.equal(flag.state, "failed");
});

test("Antigravity streams structured tool activity and a final reply end to end", async () => {
  const provider = providers.get("antigravity");
  const events = [];
  const script = String.raw`
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    assert.ok(payload.message.content.includes("Check it"));
    const write = (step_update) => console.log(JSON.stringify({ event: "step_update", step_update }));
    write({ step_type: "tool", state: "ACTIVE", tool_name: "run_command", tool_info: { command: "npm test" } });
    write({ step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { command: "npm test", exit_code: 0 } });
    write({ step_type: "tool", state: "DONE", tool_name: "run_command", tool_info: { command: "npm run lint", error: "Lint failed" } });
    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "All set." } }));
  `;
  await streamHeadlessCli(provider, {
    file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 10_000,
  }, "Check it", undefined, "review", (event) => events.push(event));
  const tools = events.filter((event) => event.type === "tool_call" || event.type === "tool_result");
  assert.equal(tools.length, 3);
  assert.deepEqual(
    tools.map(({ type, state, detail }) => ({ type, state, detail })),
    [
      { type: "tool_call", state: "started", detail: "npm test" },
      { type: "tool_result", state: "completed", detail: "npm test" },
      { type: "tool_result", state: "failed", detail: "Lint failed" },
    ],
  );
  assert.equal(events.at(-1).type, "message");
  assert.equal(events.at(-1).text, "All set.");
});

test("provider output is sanitized and bounded before it reaches a run", async () => {
  const service = createRunService(() => {}, undefined, undefined, (id) => id === "chat:test" ? {
    id: "chat:test",
    name: "Test chat connection",
    async stream(run, messages, signal, receive) {
      receive({
        type: "tool_call", text: "Tool \u001b[31mcall\u001b[0m\u0007", tool: "Test\u001b[0mTool",
        state: "started", detail: "x".repeat(600),
      });
      receive({ type: "tool_result", text: "Tool result", tool: "TestTool", state: "failed", detail: "boom\u001b[0m" });
    },
  } : undefined);
  const id = service.start(undefined, { providerId: "chat:test", mode: "chat", prompt: "Run a tool" });
  const run = await service.waitForRun(id);
  const tools = run.events.filter((event) => event.type === "tool_call" || event.type === "tool_result");
  assert.equal(tools.length, 2);
  assert.equal(tools[0].text, "Tool call");
  assert.equal(tools[0].tool, "TestTool");
  assert.equal(tools[0].state, "started");
  assert.equal(tools[0].detail.length, 500 + "\n… [truncated]".length);
  assert.ok(tools[0].detail.endsWith("… [truncated]"));
  assert.deepEqual(
    { text: tools[1].text, state: tools[1].state, detail: tools[1].detail, tool: tools[1].tool },
    { text: "Tool result", state: "failed", detail: "boom", tool: "TestTool" },
  );
});

test("tool events reject unknown states and activity text strips escape sequences", () => {
  assert.deepEqual(toolEvent("tool_call", "Work", { tool: "Read", state: "bogus", detail: "" }),
    { type: "tool_call", text: "Work", tool: "Read" });
  assert.deepEqual(toolEvent("tool_result", "Done", { tool: "Read", state: "completed", detail: "a.ts" }),
    { type: "tool_result", text: "Done", tool: "Read", state: "completed", detail: "a.ts" });
  assert.equal(activityText("\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007 \u001b[2Ktext"), "link text");
  assert.equal(activityText("a\u0007b\u0000c"), "abc");
  assert.equal(activityText("abcdef", 3), "abc\n… [truncated]");
  assert.equal(activityText(undefined), "");
});
