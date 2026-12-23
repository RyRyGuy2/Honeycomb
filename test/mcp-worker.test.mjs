import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runMcpWorker, validateWorkerServer } from "../dist/providers/mcp-worker.js";

const here = dirname(fileURLToPath(import.meta.url));
// A plain fixture outside test/, so the test runner never starts this server by itself.
const fixture = join(here, "..", "fixtures", "fake-mcp-server.mjs");
// The allow-list accepts the running Node program by its absolute path.
const server = { command: process.execPath, args: [fixture] };

test("one tool call returns its text, its usage and a completed status", async () => {
  const result = await runMcpWorker({ server, tool: "echo", arguments: { text: "hello" }, timeoutMs: 30_000 });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.tools.sort(), ["crash", "echo", "slow"]);
  assert.equal(result.usage.inputTokens, 12);
  assert.equal(result.usage.outputTokens, 7);
  const types = result.events.map((event) => event.type);
  assert.ok(types.includes("started"));
  assert.ok(types.includes("tool_call"));
  assert.ok(types.includes("tool_result"));
  assert.ok(types.includes("message"));
  assert.deepEqual(result.events.at(-1), { type: "finished", status: "completed", text: "The MCP worker completed." });
  assert.match(result.events.find((event) => event.type === "message").text, /echo:hello/);
});

test("a tool the server does not list fails with the available tool names", async () => {
  const result = await runMcpWorker({ server, tool: "missing", timeoutMs: 30_000 });
  assert.equal(result.status, "failed");
  assert.match(result.detail, /does not list the tool missing/);
  assert.match(result.detail, /echo/);
  assert.equal(result.events.at(-1).status, "failed");
});

test("a server that exits during a call is reported as failed, not completed", async () => {
  const result = await runMcpWorker({ server, tool: "crash", timeoutMs: 20_000 });
  assert.equal(result.status, "failed");
  assert.ok(result.detail && result.detail.length > 0);
  assert.equal(result.events.at(-1).status, "failed");
});

test("a cancelled run stops the server and never reports completed", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const timer = setTimeout(() => controller.abort(), 400);
  const result = await runMcpWorker({ server, tool: "slow", arguments: { seconds: 20 }, timeoutMs: 30_000 },
    { signal: controller.signal });
  clearTimeout(timer);
  assert.equal(result.status, "cancelled");
  assert.equal(result.events.at(-1).status, "cancelled");
  assert.ok(Date.now() - started < 8_000, "the run stopped long before the tool could answer");
  assert.equal(result.events.some((event) => event.type === "finished" && event.status === "completed"), false);
});

test("the launch command must be on the allow-list and free of shell characters", () => {
  assert.throws(() => validateWorkerServer({ command: "powershell" }), /must be one of node, bun, uvx/);
  assert.throws(() => validateWorkerServer({ command: "node", args: ["a;rm -rf"] }), /shell characters/);
  assert.throws(() => validateWorkerServer({ command: "node", cwd: "relative/folder" }), /must be absolute/);
  assert.throws(() => validateWorkerServer({ command: "node", env: { "bad key": "x" } }), /valid name/);
  assert.deepEqual(validateWorkerServer({ command: "node", args: [fixture] }), { command: "node", args: [fixture] });
});
