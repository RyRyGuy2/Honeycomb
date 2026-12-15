import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";
import { CHAT_CONNECTION_ROLE, CONNECTOR_ROLES, connectorRoleRow, isManualHandoffConnector } from "../dist/shared/connector-roles.js";
import { composerConnectors } from "../dist/shared/connectors.js";
import { SMART_CONNECTORS } from "../dist/service/smart-routing.js";
import { providers } from "../dist/providers/index.js";
import { streamClaude } from "../dist/providers/claude.js";
import {
  streamCodexChat, streamCodexEdit, streamHeadlessCli, streamOpenCodeChat, streamOpenCodeEdit, streamProvider,
} from "../dist/providers/stream.js";

const PROMPT = "Connector smoke task: check $(literal), `code`, and --flag.";
const REPLY = "Connector smoke reply.";
const q = (value) => JSON.stringify(value);
const PRELUDE = `const fs = require("node:fs"), assert = require("node:assert/strict");`;

// Every connector that the app registers, including manual and chat-only ones.
const EXPECTED_CONNECTOR_IDS = [
  "codex", "opencode", "claude", "antigravity", "github-copilot", "freecode",
  "kilo", "kiro", "codebuddy", "junie", "cline", "darce", "cursor", "devin",
  "vibe", "omi", "alysis", "clixad", "hermes", "nous",
  "freebuff", "windows-copilot", "copilot-web", "chat:*",
];

const transportFor = (workDir, script, args) => ({
  file: process.execPath,
  args: args ?? ["-e", script, "--"],
  cwd: workDir,
  env: { ...process.env },
  timeoutMs: 15_000,
});

async function runHeadless(provider, ctx, publish) {
  return streamHeadlessCli(provider, transportFor(ctx.workDir, ctx.script), PROMPT, undefined, ctx.role, publish);
}

// Plain text stdout after reading the prompt from stdin.
const plainFixture = {
  version: "tool 1.2.3",
  script: () => `${PRELUDE}
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
process.stdout.write(${q(REPLY)});`,
  run: runHeadless,
};

// Kilo uses OpenCode style JSON lines.
const kiloScript = () => `${PRELUDE}
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
console.log(JSON.stringify({ type: "text", part: { text: ${q(REPLY)} } }));
console.log(JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { input: 12, output: 4 }, cost: 0 } }));`;

const codebuddyScript = () => `${PRELUDE}
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
console.log(JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: ${q(REPLY)},
  usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 0 },
}));`;

const clineScript = () => `${PRELUDE}
const promptArg = process.argv.at(-1) || "";
assert.ok(promptArg.includes(${q(PROMPT)}), "prompt must reach argv");
console.log(JSON.stringify({ type: "run_result", success: true, text: ${q(REPLY)} }));`;

const omiScript = () => `${PRELUDE}
const promptArg = process.argv.at(-1) || "";
assert.ok(promptArg.includes(${q(PROMPT)}), "prompt must reach argv");
console.log(JSON.stringify({ ok: true, result: ${q(REPLY)} }));`;

const hermesScript = () => `${PRELUDE}
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "local-1" }));
console.log(JSON.stringify({ type: "result", session_id: "local-1", exit_code: 0, text: ${q(REPLY)}, tokens: { input: 12, output: 4 } }));`;

const antigravityScript = () => `${PRELUDE}
const payload = JSON.parse(fs.readFileSync(0, "utf8"));
assert.ok(payload.message.content.includes(${q(PROMPT)}), "prompt must reach JSON stdin");
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Checking... " } }));
console.log(JSON.stringify({
  event: "result",
  result: { status: "SUCCESS", response: ${q(REPLY)}, usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 1 } },
}));`;

const junieScript = () => `${PRELUDE}
const path = require("node:path");
const args = process.argv.slice(1);
const agentLocation = args[args.indexOf("--agent-location") + 1];
const profile = fs.readFileSync(path.join(agentLocation, "honeycomb-worker.md"), "utf8");
assert.match(profile, /tools: \\[/);
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
process.stdout.write(${q(REPLY)});`;

const devinScript = () => `${PRELUDE}
const args = process.argv.slice(1);
const promptFile = args[args.indexOf("--prompt-file") + 1];
const configFile = args[args.indexOf("--config") + 1];
assert.ok(fs.readFileSync(promptFile, "utf8").includes(${q(PROMPT)}), "prompt must reach the staged prompt file");
assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).subagents_enabled, false);
process.stdout.write(${q(REPLY)});`;

const clixadLauncher = (modeArg) => `${PRELUDE}
const argv = process.argv.slice(2);
assert.ok(argv.includes(${q(modeArg)}), "mode flag must be passed");
assert.ok(argv.some((value) => value.includes(${q(PROMPT)})), "prompt must reach argv through stdin");
console.log(${q(REPLY)});`;

const codexScript = () => `${PRELUDE}
const readline = require("node:readline");
const args = process.argv.slice(1);
assert.ok(args.includes("app-server"), "Codex app-server must be launched");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ id: message.id, result: {} });
  if (message.method === "initialized") return;
  if (message.method === "account/read") return send({ id: message.id, result: { account: { type: "chatgpt" } } });
  if (message.method === "thread/start") return send({ id: message.id, result: { thread: { id: "thread-smoke" } } });
  if (message.method === "turn/start") {
    assert.ok(message.params.input[0].text.includes(${q(PROMPT)}), "prompt must reach turn/start");
    send({ id: message.id, result: {} });
    send({ method: "item/completed", params: { item: { type: "agentMessage", id: "message-smoke", text: ${q(REPLY)} } } });
    send({ method: "turn/completed", params: { turn: { status: "completed" } } });
    return;
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
});`;

const opencodeScript = () => `${PRELUDE}
const readline = require("node:readline");
const args = process.argv.slice(1);
assert.ok(args.includes("acp"), "OpenCode ACP must be launched");
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ id: message.id, result: { protocolVersion: 1 } });
  if (message.method === "session/new") return send({ id: message.id, result: { sessionId: "session-smoke", configOptions: [] } });
  if (message.method === "session/prompt") {
    const text = message.params.prompt.map((item) => item.text).join("");
    assert.ok(text.includes(${q(PROMPT)}), "prompt must reach session/prompt");
    send({
      method: "session/update",
      params: { sessionId: "session-smoke", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${q(REPLY)} } } },
    });
    return send({ id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2, cachedReadTokens: 0 } } });
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
});`;

const cursorScript = () => `${PRELUDE}
const readline = require("node:readline");
const args = process.argv.slice(1);
assert.ok(args.includes("stdio"), "Cursor ACP stdio must be launched");
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") return send({ id: message.id, result: { authMethods: [{ id: "cached_token" }] } });
  if (message.method === "authenticate") return send({ id: message.id, result: {} });
  if (message.method === "session/new") return send({ id: message.id, result: { sessionId: "session-smoke" } });
  if (message.method === "session/prompt") {
    assert.ok(message.params.prompt.some((item) => item.text.includes(${q(PROMPT)})), "prompt must reach session/prompt");
    send({
      method: "session/update",
      params: { sessionId: "session-smoke", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${q(REPLY)} } } },
    });
    return send({ id: message.id, result: { stopReason: "end_turn" } });
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
});`;

const claudeScript = () => `${PRELUDE}
const input = fs.readFileSync(0, "utf8");
assert.ok(input.includes(${q(PROMPT)}), "prompt must reach stdin");
console.log(JSON.stringify({
  type: "assistant",
  message: { id: "message-smoke", model: "claude-smoke", content: [{ type: "text", text: ${q(REPLY)} }] },
}));
console.log(JSON.stringify({
  type: "result", subtype: "success", is_error: false, result: ${q(REPLY)},
  usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0,
}));`;

const FIXTURES = {
  codex: {
    version: "codex-cli 1.2.3",
    run: async (provider, ctx, publish) => {
      const transport = transportFor(ctx.workDir, codexScript());
      if (ctx.role === "chat") return streamCodexChat(transport, PROMPT, undefined, publish);
      if (ctx.role === "edit") return streamCodexEdit(transport, PROMPT, undefined, publish);
      return streamProvider("codex", transport, PROMPT, undefined, undefined, publish);
    },
  },
  opencode: {
    version: "opencode 1.2.3",
    run: async (provider, ctx, publish) => {
      const transport = transportFor(ctx.workDir, opencodeScript());
      if (ctx.role === "chat") return streamOpenCodeChat(transport, PROMPT, undefined, undefined, publish);
      if (ctx.role === "edit") return streamOpenCodeEdit(transport, PROMPT, undefined, undefined, publish);
      return streamProvider("opencode", transport, PROMPT, undefined, undefined, publish);
    },
  },
  claude: {
    version: "1.2.3 (Claude Code)",
    run: async (provider, ctx, publish) => streamClaude(
      transportFor(ctx.workDir, claudeScript()),
      PROMPT,
      { chat: ctx.role === "chat", edit: ctx.role === "edit" },
      publish,
    ),
  },
  antigravity: { version: "v1.2.3", script: antigravityScript, run: runHeadless },
  "github-copilot": plainFixture,
  freecode: { version: "freecode 1.2.3" },
  kilo: { version: "tool 1.2.3", script: kiloScript, run: runHeadless },
  kiro: plainFixture,
  codebuddy: { version: "tool 1.2.3", script: codebuddyScript, run: runHeadless },
  junie: { version: "tool 1.2.3", script: junieScript, run: runHeadless },
  cline: { version: "tool 1.2.3", script: clineScript, run: runHeadless },
  darce: plainFixture,
  cursor: { version: "tool 1.2.3", script: cursorScript, run: runHeadless },
  devin: { version: "tool 1.2.3", script: devinScript, run: runHeadless },
  vibe: plainFixture,
  omi: { version: "tool 1.2.3", script: omiScript, run: runHeadless },
  alysis: plainFixture,
  clixad: {
    version: "tool 1.2.3",
    run: async (provider, ctx, publish) => {
      const launcher = join(ctx.workDir, `clixad-${ctx.role}.cjs`);
      await writeFile(launcher, clixadLauncher(ctx.role === "chat" ? "ask" : "-p"));
      const transport = { ...transportFor(ctx.workDir, "", [launcher]) };
      return streamHeadlessCli(provider, transport, PROMPT, undefined, ctx.role, publish);
    },
  },
  hermes: { version: "tool 1.2.3", script: hermesScript, run: runHeadless },
  nous: { version: "tool 1.2.3", script: hermesScript, run: runHeadless },
};

test("every registered connector is listed in this test", () => {
  const registered = [...CONNECTOR_ROLES.map((row) => row.id), CHAT_CONNECTION_ROLE.id].sort();
  assert.deepEqual(registered, [...EXPECTED_CONNECTOR_IDS].sort());
  assert.deepEqual([...providers.keys()].sort(), [...CLI_PROVIDER_IDS].sort());
  assert.deepEqual([...providers.keys()].sort(), Object.keys(FIXTURES).sort());
});

test("every CLI connector adapter runs a fake CLI and returns a reply for every allowed role", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "honeycomb-all-connectors-"));
  t.after(() => rm(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  for (const [id, provider] of providers) {
    await t.test(id, async () => {
      const row = connectorRoleRow(id);
      assert.ok(row, `${id} has a registry role row`);
      const fixture = FIXTURES[id];
      assert.ok(fixture, `${id} has a fixture`);
      assert.equal(provider.id, id);
      assert.ok(provider.name.length > 0, `${id} has a display name`);
      assert.equal(provider.parseVersion(fixture.version), "1.2.3", `${id} parses its version`);

      if (id === "freecode") {
        for (const role of ["chat", "review", "edit"]) {
          assert.throws(() => provider.command(PROMPT, undefined, undefined, role), /interactive terminals only/);
        }
        await assert.rejects(
          streamHeadlessCli(provider, { file: "must-not-be-launched", args: [], env: {}, timeoutMs: 1000 }, PROMPT, undefined, "chat", () => assert.fail("No reply expected")),
          /interactive terminals only/,
        );
        return;
      }

      const roles = ["chat", "review", "edit"].filter((role) => row.roles[role] === "yes");
      assert.ok(roles.length > 0, `${id} has at least one runnable role`);
      for (const role of roles) {
        const events = [];
        try {
          await fixture.run(provider, { workDir, role, script: fixture.script?.(role) }, (event) => events.push(event));
        } catch (error) {
          assert.fail(`${id} ${role} run failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        const text = events
          .filter((event) => event.type === "message" || event.type === "delta")
          .map((event) => event.text)
          .join("");
        assert.ok(text.includes(REPLY), `${id} ${role} returns the fixture reply`);
      }
      for (const role of ["chat", "review", "edit"]) {
        if (row.roles[role] === "yes") continue;
        if (provider.editOnly || id === "clixad") {
          assert.throws(() => provider.command(PROMPT, undefined, undefined, role), `${id} rejects ${role}`);
        }
      }
    });
  }
});

test("manual and chat-only connectors have their roles and UI placement", () => {
  for (const id of ["freebuff", "windows-copilot", "copilot-web"]) {
    assert.ok(connectorRoleRow(id), `${id} has a registry row`);
    assert.equal(providers.has(id), false, `${id} has no CLI adapter`);
  }
  assert.deepEqual(connectorRoleRow("freebuff").roles, { chat: "manual", review: "manual", edit: "manual" });
  assert.equal(isManualHandoffConnector("freebuff"), true);
  assert.ok(SMART_CONNECTORS.includes("freebuff"));
  for (const id of ["windows-copilot", "copilot-web"]) {
    assert.deepEqual(connectorRoleRow(id).roles, { chat: "yes", review: "no", edit: "no" });
    assert.equal(SMART_CONNECTORS.includes(id), false);
  }
  assert.deepEqual(connectorRoleRow("chat:local-smoke").roles, { chat: "yes", review: "no", edit: "no" });

  const ids = ["windows-copilot", "copilot-web", "chat:local-smoke"];
  const connectors = ids.map((id) => ({ id, name: id, status: "detected", chatOnly: true }));
  assert.deepEqual(composerConnectors(connectors, { mode: "chat", smart: false }).map((connector) => connector.id), ids);
  assert.deepEqual(composerConnectors(connectors, { mode: "code", smart: false }), []);
  assert.deepEqual(composerConnectors(connectors, { mode: "chat", smart: true }), []);
});
