import assert from "node:assert/strict";
import { test } from "node:test";
import { composerConnectors, configuredConnectors } from "../dist/shared/connectors.js";
import { providers } from "../dist/providers/index.js";
import { streamHeadlessCli } from "../dist/providers/stream.js";
import { supportsWorktreeEditing } from "../dist/shared/editing.js";

test("the connector sidebar only includes connected and configured connectors", () => {
  const connectors = [
    { id: "codex", name: "Codex", status: "detected" },
    { id: "opencode", name: "OpenCode", status: "missing" },
    { id: "claude", name: "Claude Code", status: "checking" },
    { id: "chat:local", name: "Local", status: "detected", chatOnly: true },
    { id: "windows-copilot", name: "Microsoft Copilot for Windows", status: "missing", chatOnly: true },
    { id: "copilot-web", name: "Copilot Web", status: "detected", chatOnly: true },
  ];

  assert.deepEqual(configuredConnectors(connectors).map((connector) => connector.id), [
    "codex", "chat:local", "copilot-web",
  ]);
});

test("the Chats connector dropdown only includes connected connectors for the current mode", () => {
  const connectors = [
    { id: "codex", name: "Codex", status: "detected" },
    { id: "opencode", name: "OpenCode", status: "missing" },
    { id: "claude", name: "Claude Code", status: "checking" },
    { id: "chat:local", name: "Local", status: "detected", chatOnly: true },
    { id: "windows-copilot", name: "Microsoft Copilot for Windows", status: "missing", chatOnly: true },
    { id: "copilot-web", name: "Copilot Web", status: "detected", chatOnly: true },
  ];

  assert.deepEqual(composerConnectors(connectors, { mode: "code", smart: false }).map(({ id }) => id), ["codex"]);
  assert.deepEqual(composerConnectors(connectors, { mode: "code", smart: true }).map(({ id }) => id), ["codex"]);
  assert.deepEqual(composerConnectors(connectors, { mode: "chat", smart: false }).map(({ id }) => id), [
    "codex", "chat:local", "copilot-web",
  ]);
  assert.deepEqual(composerConnectors(connectors, { mode: "chat", smart: true }).map(({ id }) => id), ["codex"]);
});

test("Antigravity passes prompts through JSON stdin and reports its result and usage", async () => {
  const provider = providers.get("antigravity");
  const events = [];
  const script = `
    const assert = require("node:assert/strict");
    const args = process.argv.slice(1);
    assert.ok(args.includes("--sandbox") && args.includes("plan"));
    const { message } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    assert.ok(message.content.endsWith("A multiline\\nprompt"));
    console.log(JSON.stringify({ event: "result", result: {
      status: "SUCCESS", response: "Antigravity reply", usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 4 },
    } }));
  `;
  await streamHeadlessCli(provider, {
    file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000,
  }, "A multiline\nprompt", undefined, "review", (event) => events.push(event));
  assert.deepEqual(events, [
    { type: "usage", inputTokens: 10, outputTokens: 2, cachedTokens: 4 },
    { type: "message", id: "antigravity", text: "Antigravity reply" },
  ]);
});

test("Antigravity streams answer fragments and uses the final response as authoritative", async () => {
  const provider = providers.get("antigravity");
  const events = [];
  const script = `
    process.stdin.resume();
    process.stdin.on("end", () => {
      for (const text_delta of ["Hello", " ", "world\\n"]) {
        console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta } }));
      }
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Hello world\\n" } }));
    });
  `;
  await streamHeadlessCli(provider, { file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000 },
    "Hello", undefined, "chat", (event) => events.push(event));
  assert.deepEqual(events.filter((event) => event.type === "delta").map((event) => event.text), ["Hello", " ", "world\n"]);
  assert.equal(events.at(-1).text, "Hello world\n");
});

test("Antigravity keeps a partial response visible and fails if the final response is empty", async () => {
  const provider = providers.get("antigravity");
  const events = [];
  const script = `
    process.stdin.resume();
    process.stdin.on("end", () => {
      console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Checking..." } }));
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));
    });
  `;
  await assert.rejects(streamHeadlessCli(provider, { file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000 },
    "Hello", undefined, "review", (event) => events.push(event)), /no final reply.*may be incomplete/);
  assert.equal(events[0].text, "Checking...");
  assert.equal(events.some((event) => event.type === "message"), false);
});

test("GitHub Copilot sends a review prompt over stdin with read tools and reports authentication failures", async () => {
  const provider = providers.get("github-copilot");
  const events = [];
  const transport = (script) => ({ file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000 });
  await streamHeadlessCli(provider, transport(`
    const assert = require("node:assert/strict");
    assert.ok(process.argv.includes("--available-tools=view,grep,glob"));
    assert.ok(process.argv.includes("--deny-tool=shell,write,url"));
    assert.ok(require("node:fs").readFileSync(0, "utf8").endsWith("Review this project"));
    process.stdout.write("Copilot reply");
  `), "Review this project", undefined, "review", (event) => events.push(event));
  assert.deepEqual(events, [{ type: "message", id: "github-copilot", text: "Copilot reply" }]);
  await assert.rejects(streamHeadlessCli(provider, transport(`
    console.error("No authentication information found");
    process.exitCode = 1;
  `), "Hello", undefined, "chat", () => assert.fail("No reply is expected")), /Run copilot login/);
});


test("GitHub Copilot edits in a worktree with write and shell tools", async () => {
  const provider = providers.get("github-copilot");
  const events = [];
  await streamHeadlessCli(provider, {
    file: process.execPath,
    args: ["-e", `
      const assert = require("node:assert/strict");
      assert.ok(process.argv.includes("--allow-tool=read,write,shell"));
      assert.ok(process.argv.includes("--deny-tool=url,memory"));
      assert.ok(!process.argv.includes("--deny-tool=shell,write,url"));
      assert.ok(!process.argv.some((arg) => arg.startsWith("--available-tools")));
      const input = require("node:fs").readFileSync(0, "utf8");
      assert.ok(input.startsWith("You are editing inside a dedicated Git worktree"));
      assert.ok(input.endsWith("Fix the typo"));
      process.stdout.write("Edited src/app.ts");
    `, "--"],
    env: process.env, timeoutMs: 5000,
  }, "Fix the typo", undefined, "edit", (event) => events.push(event));
  assert.deepEqual(events, [{ type: "message", id: "github-copilot", text: "Edited src/app.ts" }]);
});


test("GitHub Copilot detects versions with sentence-ending punctuation", () => {
  const provider = providers.get("github-copilot");
  assert.equal(provider.parseVersion("GitHub Copilot CLI 1.0.119.\nRun 'copilot update' to check for updates."), "1.0.119");
  assert.equal(provider.parseVersion("GitHub Copilot CLI 1.0.119\n"), "1.0.119");
  assert.equal(provider.parseVersion("v1.0.119"), "1.0.119");
  assert.equal(provider.parseVersion("1.0.119-preview.1"), "1.0.119-preview.1");
  assert.equal(provider.parseVersion("GitHub Copilot CLI is not installed"), undefined);
  assert.equal(provider.parseVersion("1.0.119.4"), undefined);
});

test("Freecode recognizes its release but refuses unsupported automated runs", async () => {
  const provider = providers.get("freecode");
  assert.equal(provider.parseVersion("freecode 0.1.0-rc.1944\n"), "0.1.0-rc.1944");
  assert.equal(provider.parseVersion("not installed"), undefined);
  assert.match(provider.versionIssue("0.1.0-rc.1944"), /interactive terminals only/);
  assert.equal(supportsWorktreeEditing("freecode"), false);
  for (const mode of ["chat", "review", "edit"]) {
    assert.throws(() => provider.command("Hello", undefined, undefined, mode), /interactive terminals only/);
  }
  await assert.rejects(streamHeadlessCli(provider, {
    file: "must-not-be-launched", args: [], env: {}, timeoutMs: 1000,
  }, "Hello", undefined, "chat", () => assert.fail("No reply expected")), /interactive terminals only/);
});
