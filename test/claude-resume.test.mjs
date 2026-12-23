import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { createRunService } from "../dist/service/runs.js";

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

// A stand-in Claude CLI. It logs each launch, and "forgets" sessions while the `expired` file exists.
const cli = String.raw`
(() => {
const { appendFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) return console.log("2.1.332 (Claude Code)");
if (args.includes("--help")) return console.log("--setting-sources --strict-mcp-config --tools --include-partial-messages --disable-slash-commands --no-session-persistence --resume --effort");
let prompt = "";
process.stdin.on("data", (chunk) => { prompt += chunk; }).on("end", () => {
  const at = args.indexOf("--resume");
  const resume = at < 0 ? undefined : args[at + 1];
  appendFileSync(join(__dirname, "log"), JSON.stringify({ resume, prompt, cwd: process.cwd(), saved: !args.includes("--no-session-persistence") }) + "\n");
  const write = (value) => console.log(JSON.stringify(value));
  if (resume && existsSync(join(__dirname, "expired"))) {
    write({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: " + resume] });
    process.exitCode = 1;
    return;
  }
  write({ type: "system", subtype: "init", session_id: resume ?? (existsSync(join(__dirname, "expired")) ? "${SECOND}" : "${FIRST}") });
  write({ type: "assistant", message: { id: "m1", model: "claude", content: [{ type: "text", text: "Reply to " + prompt.slice(-6) }] } });
  write({ type: "result", subtype: "success", is_error: false, usage: {} });
});
})();
`;

/** Puts an npm-style launcher on PATH, so discovery runs the stand-in through node without a shell. */
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-claude-resume-"));
  const saved = { PATH: process.env.PATH, HONEYCOMB_CLAUDE_PATH: process.env.HONEYCOMB_CLAUDE_PATH };
  let folder = root;
  if (process.platform === "win32") {
    folder = join(root, "node_modules", "@anthropic-ai", "claude-code");
    await mkdir(folder, { recursive: true });
    await writeFile(join(root, "claude.cmd"), "");
    await writeFile(join(folder, "cli.js"), cli);
  } else {
    await writeFile(join(root, "claude"), `#!${process.execPath}\n${cli}`);
    await chmod(join(root, "claude"), 0o755);
  }
  delete process.env.HONEYCOMB_CLAUDE_PATH;
  process.env.PATH = [root, dirname(process.execPath), saved.PATH].join(delimiter);
  const service = createRunService(() => {});
  t.after(async () => {
    await service.shutdown();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  return {
    service, folder,
    launches: async () => (await readFile(join(folder, "log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
    send: async (prompt, extra = {}, project) => {
      const run = await service.waitForRun(service.start(project, { providerId: "claude", mode: "chat", prompt, keepSession: true, ...extra }));
      assert.equal(run.status, "completed", JSON.stringify(run.events));
      return run;
    },
  };
}

test("a Claude follow-up resumes the saved session in the same folder and sends only the new message", async (t) => {
  const { send, launches } = await setup(t);
  const first = await send("Turn 1");
  assert.equal(first.session.id, FIRST);
  const second = await send("Turn 2", { conversationId: first.id });
  await send("Turn 3", { conversationId: first.id });
  const log = await launches();
  assert.deepEqual(log.map(({ resume }) => resume), [undefined, FIRST, FIRST]);
  assert.deepEqual(log.map(({ prompt }) => prompt), ["Turn 1", "Turn 2", "Turn 3"]);
  assert.equal(new Set(log.map(({ cwd }) => cwd)).size, 1);
  assert.deepEqual(second.context, { includedTurns: 1, omittedTurns: 0, shortenedTurns: 0, resumed: true });
});

test("an expired session falls back to the saved history and starts a new session", async (t) => {
  const { send, launches, folder } = await setup(t);
  const first = await send("Turn 1");
  await writeFile(join(folder, "expired"), "");
  const second = await send("Turn 2", { conversationId: first.id });
  const log = await launches();
  assert.equal(log.length, 3);
  assert.equal(log[1].resume, FIRST);
  assert.equal(log[2].resume, undefined);
  assert.match(log[2].prompt, /Turn 1[\s\S]*Turn 2$/);
  assert.equal(second.session.id, SECOND);
  assert.equal(second.context.resumed, undefined);
  assert.ok(second.events.some(({ type, text }) => type === "notice" && /saved history/.test(text)));
});

test("a run that did not ask to keep its session saves nothing and is followed up from history", async (t) => {
  const { send, launches } = await setup(t);
  const first = await send("Turn 1", { keepSession: undefined });
  assert.equal(first.session, undefined);
  await send("Turn 2", { conversationId: first.id });
  const log = await launches();
  assert.equal(log[0].saved, false);
  assert.equal(log[1].resume, undefined);
  assert.match(log[1].prompt, /Turn 1/);
});

test("a session is not resumed from a different folder", async (t) => {
  const { service, send, launches, folder } = await setup(t);
  const project = { name: "Example", path: folder };
  const first = await send("Turn 1", { mode: "code" }, project);
  service.runById(first.id).session.cwd = join(folder, "elsewhere");
  await send("Turn 2", { mode: "code", conversationId: first.id }, project);
  assert.equal((await launches())[1].resume, undefined);
});
