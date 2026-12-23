import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  claude, claudeArgs, claudeModelCatalog, isMissingClaudeSession, parseClaudeAuthStatus, parseClaudeModel, parseClaudeSessionId, streamClaude,
} from "../dist/providers/claude.js";
import { parseEffort } from "../dist/providers/stream.js";

const valueOf = (args, flag) => args[args.indexOf(flag) + 1];
const listAfter = (args, flag) => {
  const start = args.indexOf(flag) + 1;
  const end = args.findIndex((arg, index) => index >= start && arg.startsWith("--"));
  return args.slice(start, end === -1 ? undefined : end);
};

test("Code runs are headless, read-only and ignore project settings, MCP servers and slash commands", () => {
  const args = claudeArgs({});
  assert.deepEqual(args.slice(0, 5), ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"]);
  assert.equal(valueOf(args, "--setting-sources"), "user");
  for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"]) assert.ok(args.includes(flag), flag);
  assert.equal(valueOf(args, "--permission-mode"), "default");
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.equal(valueOf(args, "--tools"), "Read,Grep,Glob");
  assert.deepEqual(listAfter(args, "--allowedTools"), ["Read", "Grep", "Glob"]);
  const denied = listAfter(args, "--disallowedTools");
  for (const tool of ["Bash", "Edit", "Write", "WebFetch", "Task", "Read(**/.env)"]) assert.ok(denied.includes(tool), tool);
  assert.ok(!args.includes("--model") && !args.includes("--effort"));
  assert.ok(claude.requiredHelpFlags.includes("--setting-sources"));
  assert.ok(claude.requiredHelpFlags.includes("--tools"));
});

test("worktree edits allow file changes and commands while keeping the other tools off", () => {
  const args = claudeArgs({ edit: true });
  assert.equal(valueOf(args, "--permission-mode"), "acceptEdits");
  const tools = valueOf(args, "--tools").split(",");
  for (const tool of ["Read", "Grep", "Glob", "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash"]) {
    assert.ok(tools.includes(tool), tool);
  }
  assert.deepEqual(listAfter(args, "--allowedTools"), tools);
  const denied = listAfter(args, "--disallowedTools");
  for (const tool of ["WebFetch", "WebSearch", "Task", "Skill", "Read(**/.env)"]) assert.ok(denied.includes(tool), tool);
  assert.ok(!denied.includes("Edit") && !denied.includes("Bash"));
});

test("Chat runs turn every tool off and pass the model and thinking level", () => {
  const args = claudeArgs({ chat: true, model: parseClaudeModel(" opus "), effort: parseEffort("xhigh", "claude") });
  assert.equal(valueOf(args, "--tools"), "");
  assert.ok(!args.includes("--allowedTools"));
  assert.equal(valueOf(args, "--model"), "opus");
  assert.equal(valueOf(args, "--effort"), "xhigh");
  assert.throws(() => parseEffort("ultra", "claude"), /thinking level/);
});

test("models, versions and model IDs are recognized", () => {
  const catalog = claudeModelCatalog("opus");
  assert.deepEqual(catalog.models.map(({ id }) => id), ["sonnet", "opus", "haiku", "fable"]);
  assert.deepEqual(catalog.models.filter((model) => model.manualOnly).map(({ id }) => id), ["fable"]);
  assert.equal(catalog.selected, "opus");
  assert.deepEqual(catalog.defaultEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(parseClaudeModel("claude-sonnet-4-5[1m]"), "claude-sonnet-4-5[1m]");
  assert.throws(() => parseClaudeModel("--model"), /valid Claude model/);
  assert.throws(() => parseClaudeModel("opus; rm"), /valid Claude model/);
  assert.equal(claude.parseVersion("1.0.108 (Claude Code)\n"), "1.0.108");
  assert.equal(claude.parseVersion("2.1.332 (Claude Code)"), "2.1.332");
  assert.equal(claude.parseVersion("v22.19.0"), undefined);
});

test("result lines report usage, and error results fail with actionable messages", () => {
  const done = claude.decode({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0123,
    usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 40 } });
  assert.equal(done.completed, true);
  assert.deepEqual(done.event, { type: "usage", inputTokens: 115, outputTokens: 40, cachedTokens: 100, costUsd: 0.0123 });

  // Captured from Claude Code 1.0.108 and 2.1.332 with a revoked sign-in.
  for (const result of [
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}} · Please run /login',
    "Failed to authenticate: OAuth token revoked. Please log in again or contact your administrator.",
  ]) {
    const update = claude.decode({ type: "result", subtype: "success", is_error: true, result });
    assert.match(update.failed, /isn't signed in.*\/login/);
    assert.notEqual(update.completed, true);
  }
  assert.match(claude.decode({ type: "result", subtype: "error_max_turns", is_error: true }).failed, /turn limit/);
  assert.match(claude.decode({ type: "result", subtype: "success", is_error: true, result: "API Error: 529 overloaded_error" }).failed, /rate limited or overloaded/);
  assert.match(claude.diagnoseStderr("Invalid API key · Please run /login"), /signed in/);
});

const SESSION = "3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

test("only kept chats save a session, and only a valid session ID can be resumed", () => {
  const kept = claudeArgs({ chat: true, keepSession: true });
  assert.ok(!kept.includes("--no-session-persistence") && !kept.includes("--resume"));
  const resumed = claudeArgs({ keepSession: true, resume: SESSION });
  assert.equal(valueOf(resumed, "--resume"), SESSION);
  assert.ok(!resumed.includes("--no-session-persistence"));
  // Resuming never widens what a review may do.
  assert.equal(valueOf(resumed, "--tools"), "Read,Grep,Glob");
  assert.equal(parseClaudeSessionId(SESSION), SESSION);
  for (const value of ["--model", "../../etc", "", undefined, SESSION + " --model"]) assert.equal(parseClaudeSessionId(value), undefined);
});

test("a missing session is recognized from the CLI's error list", () => {
  // Captured from Claude Code 2.1.332.
  const update = claude.decode({ type: "result", subtype: "error_during_execution", is_error: true,
    errors: ["No conversation found with session ID: " + SESSION] });
  assert.ok(isMissingClaudeSession(new Error(update.failed)));
  assert.ok(!isMissingClaudeSession(new Error("Claude Code reported a failed run.")));
});

test("sign-in status is read from claude auth status and stays unknown when unreadable", () => {
  assert.equal(parseClaudeAuthStatus('{ "loggedIn": false, "authMethod": "none" }'), false);
  assert.equal(parseClaudeAuthStatus('{"loggedIn": true, "authMethod": "claude.ai"}'), true);
  assert.equal(parseClaudeAuthStatus("not json"), undefined);
  assert.equal(parseClaudeAuthStatus("{}"), undefined);
});

// A stand-in for the CLI: it checks its flags and prompt, then replays a stream-json transcript.
const fixture = String.raw`
  const args = process.argv.slice(1);
  const flag = (name) => args[args.indexOf(name) + 1];
  if (flag("--setting-sources") !== "user" || !args.includes("--include-partial-messages")) process.exit(3);
  let prompt = "";
  process.stdin.on("data", (chunk) => { prompt += chunk; });
  process.stdin.on("end", () => {
    if (prompt !== "Map the repo") process.exit(4);
    const write = (value) => console.log(JSON.stringify(value));
    const stream = (event) => write({ type: "stream_event", event });
    if (flag("--model") === "broken") {
      write({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 401" }] } });
      write({ type: "result", subtype: "success", is_error: true, result: "Failed to authenticate: OAuth token revoked. Please log in again." });
      return;
    }
    write({ type: "system", subtype: "init", tools: ["Read", "Grep", "Glob"] });
    stream({ type: "message_start", message: { id: "msg1" } });
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking " } });
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "around." } });
    write({ type: "assistant", message: { id: "msg1", model: "claude", content: [{ type: "text", text: "Looking around." }] } });
    write({ type: "assistant", message: { id: "msg1", model: "claude", content: [
      { type: "tool_use", id: "t1", name: "Glob", input: { pattern: "**/*.ts" } },
    ] } });
    write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.ts" }] } });
    write({ type: "assistant", message: { id: "msg2", model: "claude", content: [{ type: "text", text: "The entry point is a.ts." }] } });
    write({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01,
      usage: { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 7, output_tokens: 20 } });
  });
`;

async function runFixture(t, options) {
  const cwd = await mkdtemp(join(tmpdir(), "honeycomb-claude-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const events = [];
  const run = streamClaude(
    { file: process.execPath, args: ["-e", fixture, "--"], cwd, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 20_000 },
    "Map the repo", options, (event) => events.push(event),
  );
  return { run, events };
}

test("a streamed run yields live text, tool activity and the final usage", async (t) => {
  const { run, events } = await runFixture(t, { model: "sonnet" });
  await run;
  assert.deepEqual(events.map((event) => event.type), ["delta", "delta", "tool_call", "tool_result", "message", "usage"]);
  assert.deepEqual(events.slice(0, 2).map(({ id, text }) => [id, text]), [["msg1:0", "Looking "], ["msg1:0", "around."]]);
  assert.equal(events[2].text, "Claude Code Glob\n**/*.ts");
  assert.equal(events[3].text, "Claude Code Glob finished.");
  assert.equal(events[4].text, "The entry point is a.ts.");
  assert.deepEqual(events[5], { type: "usage", inputTokens: 10, outputTokens: 20, cachedTokens: 7, costUsd: 0.01 });
});

test("a streamed sign-in failure rejects with sign-in guidance and shows no error text as a reply", async (t) => {
  const { run, events } = await runFixture(t, { model: "broken" });
  await assert.rejects(run, /isn't signed in/);
  assert.equal(events.some((event) => event.type === "message" || event.type === "delta"), false);
});

// An edit-mode stand-in: it verifies the worktree flags, then reports a test command and its result.
const editFixture = String.raw`
  const args = process.argv.slice(1);
  const flag = (name) => args[args.indexOf(name) + 1];
  if (flag("--permission-mode") !== "acceptEdits" || !flag("--tools").includes("Bash")) process.exit(3);
  let prompt = "";
  process.stdin.on("data", (chunk) => { prompt += chunk; });
  process.stdin.on("end", () => {
    if (prompt !== "Fix it") process.exit(4);
    const write = (value) => console.log(JSON.stringify(value));
    write({ type: "assistant", message: { id: "m1", model: "claude", content: [
      { type: "tool_use", id: "b1", name: "Bash", input: { command: "npm test" } },
    ] } });
    write({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "b1", is_error: false, content: "all tests passed" },
    ] } });
    write({ type: "assistant", message: { id: "m2", model: "claude", content: [{ type: "text", text: "Fixed and verified." }] } });
    write({ type: "result", subtype: "success", is_error: false, usage: {} });
  });
`;

test("edit runs report test commands as test results", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "honeycomb-claude-edit-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const events = [];
  await streamClaude(
    { file: process.execPath, args: ["-e", editFixture, "--"], cwd, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 20_000 },
    "Fix it", { edit: true }, (event) => events.push(event),
  );
  assert.equal(events[0].text, "Claude Code Bash");
  const result = events.find((event) => event.type === "test_result");
  assert.deepEqual(result, { type: "test_result", text: "npm test passed.", passed: true });
});
