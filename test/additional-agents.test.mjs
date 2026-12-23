import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alysis, cleanAlysisOutput, clixad, hermes, nous, omi, vibe } from "../dist/providers/additional-agents.js";
import { streamHeadlessCli } from "../dist/providers/stream.js";

const fixture = (script) => ({ file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000 });
const prompt = "A multiline task\nTreat $(ignored), `text`, and --yes as literal content.";

test("editing adapters explicitly refuse unsupported Chat and read-only roles", () => {
  for (const adapter of [vibe, omi, alysis]) {
    assert.equal(adapter.editOnly, true);
    for (const mode of ["chat", "review"]) assert.throws(() => adapter.command(prompt, undefined, undefined, mode), /editing workers only/);
    const command = adapter.command(prompt, "exact-model", undefined, "edit");
    if (adapter === omi) {
      assert.ok(command.args.at(-1).endsWith(prompt));
      assert.equal(command.input, "");
    } else {
      assert.ok(command.input.endsWith(prompt));
      assert.ok(!command.args.some((arg) => arg.includes(prompt)));
    }
    assert.equal(command.args[command.args.indexOf("--model") + 1], "exact-model");
  }
});

test("Vibe uses accept-edits rather than bypassing all permissions, forwards thinking and stdin", async () => {
  const command = vibe.command(prompt, "devstral", undefined, "edit", "high");
  assert.deepEqual(command.args, ["-p", "--output", "text", "--approval-policy", "accept-edits", "--model", "devstral", "--thinking", "high"]);
  assert.ok(!command.args.includes("--auto-approve"));
  const events = [];
  await streamHeadlessCli(vibe, fixture(`const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');if(!input.includes('--yes as literal content.'))process.exit(2);console.log('Implemented. Checks requiring approval were declined.');`), prompt, "devstral", "edit", (event) => events.push(event), "high");
  assert.match(events.at(-1).text, /Implemented/);
  assert.ok(!events.some((event) => event.type === "usage"));
});

test("Omi uses scoped edit approval and passes the task as a positional argument", async () => {
  const command = omi.command(prompt, "fast", undefined, "edit");
  assert.deepEqual(command.args.slice(0, 6), ["-p", "--auto-edit", "--output-format", "json", "--model", "fast"]);
  assert.ok(command.args.at(-1).endsWith(prompt));
  assert.equal(command.args.length, 7);
  assert.equal(command.input, "");
  assert.throws(() => omi.command(prompt, "fast", undefined, "edit", "high"), /no verified per-run thinking flag/);
  const events = [];
  await streamHeadlessCli(omi, fixture(`const argv=process.argv.slice(1);if(!argv.at(-1).includes(${JSON.stringify(prompt)}))process.exit(2);console.log(JSON.stringify({ok:true,result:'Implemented with Omi',tokens:100,filesChanged:['app.js']}));`), prompt, "fast", "edit", (event) => events.push(event));
  assert.equal(events.at(-1).text, "Implemented with Omi");
  assert.ok(!events.some((event) => event.type === "usage"));
  await assert.rejects(streamHeadlessCli(omi, fixture(`console.log(JSON.stringify({ok:false,result:'',error:'Weekly usage limit reached'}));`), prompt, undefined, "edit", () => {}), /Weekly usage limit reached/);
});

test("Alysis uses managed stdin, explicit auto mode and retains sensitive-command confirmations", async () => {
  assert.equal(alysis.probeEnvironment.COLUMNS, "240");
  const command = alysis.command(prompt, "exact-model", undefined, "edit");
  assert.deepEqual(command.args, ["run", "--instruction-stdin", "--mode", "auto", "--no-stream", "--model", "exact-model"]);
  assert.ok(!command.args.includes("--yes") && !command.args.includes("--benchmark"));
  assert.equal(command.env.PYTHONUTF8, "1");
  assert.throws(() => alysis.command(prompt, undefined, undefined, "edit", "high"), /no verified per-run thinking flag/);
  const events = [];
  await streamHeadlessCli(alysis, fixture(`const fs=require('node:fs'),assert=require('node:assert/strict');assert.ok(fs.readFileSync(0,'utf8').endsWith(${JSON.stringify(prompt)}));console.log('Implemented and verified.');`), prompt, "exact-model", "edit", (event) => events.push(event));
  assert.match(events.at(-1).text, /verified/);
});

test("Alysis keeps only the final answer after its one-shot transcript and rule line", async () => {
  const transcript = [
    "honeycomb-chat-xHetYE · gpt-6-luna · auto │ Work only in the supplied Honeycomb Git worktree.",
    "│ Connector test for Alysis Code. Reply with the single word OK.",
    "• Understanding your request.",
    "• Writing the final response.",
    "──────────────────────────────────────────────── 5s",
    "OK",
  ].join("\n");
  assert.equal(cleanAlysisOutput(transcript), "OK");
  assert.equal(cleanAlysisOutput("\x1b[2K\r\n" + transcript + "\r\n"), "OK");
  const multi = [
    "header │ prompt",
    "─".repeat(40) + " 12s",
    "First line.",
    "",
    "Second line.",
  ].join("\n");
  assert.equal(cleanAlysisOutput(multi), "First line.\n\nSecond line.");
  assert.equal(cleanAlysisOutput("Plain reply without a rule.\n"), "Plain reply without a rule.");
});

test("Clixad never edits or silently accepts an unsupported model override", () => {
  assert.throws(() => clixad.command(prompt, undefined, undefined, "edit"), /read-only/);
  assert.throws(() => clixad.command(prompt, "different-model", undefined, "review"), /saved model/);
  assert.throws(() => clixad.command(prompt, undefined, undefined, "chat", "high"), /saved model/);
  assert.deepEqual(clixad.command(prompt, undefined, undefined, "review").args, ["-p"]);
  assert.deepEqual(clixad.command(prompt, undefined, undefined, "chat").args, ["ask"]);
  assert.equal(clixad.command(prompt, undefined, undefined, "chat").promptInArgvFromStdin, true);
});

test("Clixad JS bridge delivers literal prompts in-process and recognizes exit-zero auth failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-clixad-test-"));
  try {
    const launcher = join(directory, "clixad.mjs");
    await writeFile(launcher, `import assert from 'node:assert/strict';assert.equal(process.argv[2],'-p');assert.ok(process.argv[3].endsWith(${JSON.stringify(prompt)}));console.log('Review complete.');`);
    const transport = { file: process.execPath, args: [launcher], env: process.env, timeoutMs: 5000 };
    const events = [];
    await streamHeadlessCli(clixad, transport, prompt, undefined, "review", (event) => events.push(event));
    assert.equal(events.at(-1).text.trim(), "Review complete.");
    await writeFile(launcher, "console.log('Not logged in. Run `clixad login` first.');");
    await assert.rejects(streamHeadlessCli(clixad, transport, prompt, undefined, "review", () => {}), /not signed in/);
    assert.equal(clixad.diagnoseOutput("The review says login handling is correct."), undefined);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test("Hermes uses stdin, limited coding toolsets and structured JSONL in editing worktrees", async () => {
  assert.equal(hermes.editOnly, true);
  assert.equal(hermes.jsonOutput, true);
  for (const mode of ["chat", "review"]) assert.throws(() => hermes.command(prompt, undefined, undefined, mode), /editing workers only/);
  assert.throws(() => hermes.command(prompt, undefined, undefined, "edit", "high"), /no verified per-run thinking flag/);
  const command = hermes.command(prompt, "example/model", undefined, "edit");
  assert.deepEqual(command.args, ["chat", "--query-file", "-", "--oneshot", "--format", "stream-json",
    "--toolsets", "file,terminal", "--model", "example/model"]);
  const events = [];
  await streamHeadlessCli(hermes, fixture(`const fs=require('node:fs'),assert=require('node:assert/strict');const text=fs.readFileSync(0,'utf8');assert.ok(text.endsWith(${JSON.stringify(prompt)}));const send=(v)=>console.log(JSON.stringify(v));send({type:'system',subtype:'init',session_id:'local-1'});send({type:'text',text:'Hermes '});send({type:'result',session_id:'local-1',exit_code:0,text:'Hermes completed.',tokens:{input:12,output:4,cache_read:1}});`), prompt, "example/model", "edit", event => events.push(event));
  assert.equal(events.at(-1).text, "Hermes completed.");
  assert.ok(events.some((event) => event.type === "usage" && event.inputTokens === 12 && event.outputTokens === 4));
  await assert.rejects(streamHeadlessCli(hermes, fixture(`require('node:fs').readFileSync(0);console.error('Session: local-1 session_id: local-1');console.log(JSON.stringify({type:'result',session_id:'local-1',exit_code:1,error:'Rate limit reached'}));`), prompt, undefined, "edit", () => {}), /Rate limit reached/);
});

test("Nous uses Hermes with a free default model and disables configured fallback routes", async () => {
  const command = nous.command(prompt, undefined, undefined, "edit");
  assert.equal(nous.executableName, "hermes");
  assert.equal(nous.jsonOutput, true);
  assert.deepEqual(command.args.slice(-4), ["--toolsets", "file,terminal", "--model", "nvidia/nemotron-3-ultra:free"]);
  assert.equal(command.args[command.args.indexOf("--provider") + 1], "nous");
  assert.ok(command.args.includes("--ignore-user-config"));
  assert.ok(command.args.includes("--format") && command.args.includes("stream-json"));
  assert.ok(command.input.endsWith(prompt));
  assert.throws(() => nous.command(prompt, undefined, undefined, "chat"), /editing workers only/);
  const events = [];
  await streamHeadlessCli(nous, fixture(`require('node:fs').readFileSync(0);console.log(JSON.stringify({type:'result',session_id:'local-1',exit_code:0,text:'Nous completed.'}));`), prompt, undefined, "edit", event => events.push(event));
  assert.match(events.at(-1).text, /Nous completed/);
});
