import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providers, resolveJunieWindowsBuild } from "../dist/providers/index.js";
import { kilo, codebuddy, kiro, junie, cline, darce, cursor, devin } from "../dist/providers/free-tier-agents.js";
import { streamHeadlessCli } from "../dist/providers/stream.js";
import { supportsWorktreeEditing } from "../dist/shared/editing.js";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";
import { freeAgentCatalog } from "../dist/shared/free-agents.js";
import { parseSmartSettings, smartCandidates, isAutomaticSmartConnector } from "../dist/service/smart-routing.js";
import { parseUsageBudgets } from "../dist/service/usage-budgets.js";
import { validateWorkflow } from "../dist/shared/workflows.js";
import { composerConnectors } from "../dist/shared/connectors.js";
import { validateGraph } from "../dist/shared/agent-graph.js";

test("new editing agents cannot become reviewers, Chat workers, or coordinators", () => {
  for (const provider of [darce, cursor, devin]) {
    assert.equal(provider.editOnly, true);
    assert.equal(isAutomaticSmartConnector(provider.id), false);
    for (const mode of ["chat", "review"]) assert.throws(() => provider.command("Task", undefined, undefined, mode), /editing workers only/);
    const connectors = [{ id: provider.id, name: provider.name, status: "detected", editOnly: true }];
    assert.equal(composerConnectors(connectors, { mode: "chat", smart: false }).length, 0);
    assert.equal(composerConnectors(connectors, { mode: "code", smart: true }).length, 0);
    assert.equal(composerConnectors(connectors, { mode: "code", smart: false }).length, 1);
    assert.throws(() => validateWorkflow({ id: "test", name: "Review", steps: [
      { id: "review", kind: "agent", title: "Review", providerId: provider.id, mode: "code", edit: false, prompt: "Review" },
    ] }), /editing-only connector/);
    const graph = { version: 1, id: "test", name: "Test", description: "", edges: [], policies: { maxConcurrentAgents: 1, maxTasks: 5 }, agents: [
      { id: "worker", name: "Worker", providerId: provider.id, mode: "code", edit: false, model: "", effort: "", instructions: "Task", timeoutMs: 300000 },
    ] };
    assert.throws(() => validateGraph(graph), /editing Code workers only/);
    assert.equal(validateGraph({ ...graph, agents: [{ ...graph.agents[0], edit: true }] }).agents[0].providerId, provider.id);
    const settings = parseSmartSettings({ order: [provider.id] });
    const task = { action: "delegate", title: "Review", prompt: "Review", connector: provider.id, model: "", strength: "coding", mode: "code", edit: false, inputs: [], effort: "", reason: "" };
    const choices = smartCandidates({ settings, access: "edit", freebuffDirective: "default" }, [{ connector: provider.id, catalog: { models: [], selected: "" } }], task);
    assert.equal(choices.length, 0);
  }
});

test("Darce preserves auto permissions and sends literal prompts through stdin", async () => {
  const prompt = "--mode full\nTask with spaces and shell syntax $(ignored)";
  const command = darce.command(prompt, "provider/exact-model", undefined, "edit");
  assert.deepEqual(command.args, ["--print", "--mode", "auto", "--model", "provider/exact-model"]);
  assert.ok(command.input.endsWith(prompt));
  const events = [];
  await streamHeadlessCli(darce, transport(`const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');if(!input.includes('--mode full'))process.exit(2);console.log('Implemented and tested.');`), prompt, "provider/exact-model", "edit", (event) => events.push(event));
  assert.match(events.at(-1).text, /Implemented and tested/);
  assert.ok(!events.some((event) => event.type === "usage"));
});

test("Devin stages prompts and config privately, forwards exact models and cleans up", async () => {
  const command = devin.command("Private task", "exact-model", undefined, "edit");
  assert.equal(command.args[command.args.indexOf("--permission-mode") + 1], "smart");
  assert.equal(command.args[command.args.indexOf("--model") + 1], "exact-model");
  assert.ok(!command.args.includes("Private task"));
  assert.equal(JSON.parse(command.files["config.json"]).subagents_enabled, false);
  const events = [];
  const script = `const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(1);const file=args[args.indexOf('--prompt-file')+1];const config=JSON.parse(fs.readFileSync(args[args.indexOf('--config')+1],'utf8'));if(!fs.readFileSync(file,'utf8').endsWith('Private task')||config.subagents_enabled!==false)process.exit(2);console.log(JSON.stringify({directory:path.dirname(file)}));`;
  await streamHeadlessCli(devin, transport(script), "Private task", "exact-model", "edit", (event) => events.push(event));
  await assert.rejects(stat(JSON.parse(events.at(-1).text).directory), { code: "ENOENT" });
});

test("staged Devin files are removed after CLI errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-devin-test-"));
  const receipt = join(directory, "receipt.txt");
  try {
    const script = `const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(1);fs.writeFileSync(process.env.HONEYCOMB_TEST_RECEIPT,path.dirname(args[args.indexOf('--prompt-file')+1]));console.error('Quota exhausted');process.exit(1);`;
    await assert.rejects(streamHeadlessCli(devin, { ...transport(script), env: { ...process.env, HONEYCOMB_TEST_RECEIPT: receipt } }, "Task", undefined, "edit", () => {}), /Quota exhausted/);
    const { readFile } = await import("node:fs/promises");
    await assert.rejects(stat(await readFile(receipt, "utf8")), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

const acpScript = (methods = ["cached_token"], stopReason = "end_turn", rejectAuth = false) => `
  const readline=require('node:readline'),assert=require('node:assert/strict');
  const args=process.argv.slice(1);assert.ok(args.includes('stdio'));assert.ok(!args.some(a=>a.includes('PRIVATE TASK')));
  const rl=readline.createInterface({input:process.stdin});
  const send=v=>console.log(JSON.stringify({jsonrpc:'2.0',...v}));
  rl.on('line',line=>{const m=JSON.parse(line);let result={};
    if(m.method==='initialize') result={authMethods:${JSON.stringify(methods.map(id=>({id})))}};
    if(m.method==='authenticate') { assert.equal(m.params.methodId,'cached_token'); if(${rejectAuth}) {send({id:m.id,error:{code:-32000,message:'Session expired: log in again'}});return;} }
    if(m.method==='session/new'){assert.deepEqual(m.params.mcpServers,[]);result={sessionId:'test-session'};}
    if(m.method==='session/prompt'){
      assert.ok(m.params.prompt[0].text.includes('PRIVATE TASK'));
      send({method:'session/update',params:{sessionId:'foreign-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'IGNORE'}}}});
      send({method:'session/update',params:{sessionId:'test-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Completed safely.'}}}});
      result={stopReason:${JSON.stringify(stopReason)}};
    }
    if(m.id!==undefined)send({id:m.id,result});
  });
`;

test("Cursor successor uses saved-login ACP with prompts on stdin and no API fallback", async () => {
  const command = cursor.command("PRIVATE TASK", "exact-model", undefined, "edit", "high");
  assert.equal(command.env.GROK_DISABLE_AUTOUPDATER, "1");
  assert.equal(command.args[command.args.indexOf("--model") + 1], "exact-model");
  assert.equal(command.args[command.args.indexOf("--reasoning-effort") + 1], "high");
  assert.ok(!cursor.authEnvironment.includes("XAI_API_KEY"));
  const events = [];
  await streamHeadlessCli(cursor, { ...transport(acpScript()), cwd: process.cwd() }, "PRIVATE TASK\n" + "context ".repeat(10000), "exact-model", "edit", (event) => events.push(event), "high");
  assert.equal(events.at(-1).text, "Completed safely.");
  await assert.rejects(streamHeadlessCli(cursor, { ...transport(acpScript(["xai.api_key"])), cwd: process.cwd() }, "PRIVATE TASK", undefined, "edit", () => {}), /saved account authentication/);
  await assert.rejects(streamHeadlessCli(cursor, { ...transport(acpScript(["cached_token"], "end_turn", true)), cwd: process.cwd() }, "PRIVATE TASK", undefined, "edit", () => {}), /Session expired/);
  await assert.rejects(streamHeadlessCli(cursor, { ...transport(acpScript(["cached_token"], "max_tokens")), cwd: process.cwd() }, "PRIVATE TASK", undefined, "edit", () => {}), /stopped with status max_tokens/);
});

const transport = (script) => ({ file: process.execPath, args: ["-e", script, "--"], env: process.env, timeoutMs: 5000 });

test("Cline refuses read-only runs and surfaces its final result and errors", async () => {
  assert.equal(cline.editOnly, true);
  assert.throws(() => cline.command("Review", undefined, undefined, "review"), /editing tasks only/);
  assert.throws(() => cline.command("Chat", undefined, undefined, "chat"), /editing tasks only/);
  assert.throws(() => validateWorkflow({ id: "test", name: "Review", steps: [
    { id: "review", kind: "agent", title: "Review", providerId: "cline", mode: "code", edit: false, prompt: "Review" },
  ] }), /editing-only connector/);
  const command = cline.command("Task", undefined, undefined, "edit");
  assert.ok(command.args.at(-1).includes("Task"));
  assert.equal(command.input, "");
  const events = [];
  await streamHeadlessCli(cline, transport(`const argv=process.argv.slice(1);if(!argv.at(-1).includes('Task'))process.exit(2);console.log(JSON.stringify({type:'run_result',text:'Done'}));`), "Task", undefined, "edit", (event) => events.push(event));
  assert.equal(events.at(-1).text, "Done");
  await assert.rejects(streamHeadlessCli(cline, transport(`console.log(JSON.stringify({type:'run_result',success:false,error:'Limit reached'}));`), "Task", undefined, "edit", () => {}), /Limit reached/);
});

test("each new agent has a runnable adapter, install guidance, Smart routing and shared budgets", () => {
  for (const id of Object.keys(freeAgentCatalog)) {
    assert.ok(CLI_PROVIDER_IDS.includes(id));
    assert.equal(providers.get(id).headless, true);
    assert.equal(supportsWorktreeEditing(id), id !== "clixad");
    const settings = parseSmartSettings({ order: [id] });
    assert.equal(settings.order[0], id);
    const task = { action: "delegate", title: "Edit", prompt: "Implement", connector: id, model: "", strength: "coding", mode: "code", edit: id !== "clixad", inputs: [], effort: "", reason: "" };
    const choices = smartCandidates({ settings, access: "edit", freebuffDirective: "default" }, [{ connector: id, catalog: { models: [], selected: "" } }], task);
    assert.equal(choices[0].connector, id);
    assert.equal(parseUsageBudgets([{ connector: id, provider: id, limit: 10, unit: "requests", period: "day", timezone: "local", used: 0, since: 0 }])[0].connector, id);
    assert.match(freeAgentCatalog[id].source, /^https:\/\//);
  }
});

test("Kilo grants only mode-specific tools and pins background work to an explicitly selected model", () => {
  for (const mode of ["chat", "review", "edit"]) {
    const command = kilo.command("Task", "kilo/example-free", undefined, mode);
    const config = JSON.parse(command.env.KILO_CONFIG_CONTENT);
    assert.equal(config.permission["*"], "deny");
    assert.equal(config.permission.external_directory, "deny");
    assert.equal(config.permission.bash === "allow", mode === "edit");
    assert.equal(config.permission.edit === "allow", mode === "edit");
    assert.equal(Boolean(config.permission.read), mode !== "chat");
    assert.equal(config.small_model, "kilo/example-free");
    assert.ok(!command.args.includes("Task"));
    assert.match(command.input, /Task/);
  }
});

test("Kilo JSON output carries tool events and usage and returns its complete reply", async () => {
  const script = `
    const fs = require('node:fs');
    if (!fs.readFileSync(0, 'utf8').endsWith('Task')) process.exit(2);
    console.log(JSON.stringify({type:'text',part:{text:'Implemented the task.'}}));
    console.log(JSON.stringify({type:'tool_use',part:{tool:'read',state:{status:'completed'}}}));
    console.log(JSON.stringify({type:'step_finish',part:{reason:'stop',tokens:{input:12,output:4},cost:0}}));
  `;
  const events = [];
  await streamHeadlessCli(kilo, transport(script), "Task", undefined, "review", (event) => events.push(event));
  assert.ok(events.some((event) => event.type === "tool_result"));
  assert.ok(events.some((event) => event.type === "usage" && event.costUsd === 0 && event.inputTokens === 12));
  assert.equal(events.at(-1).text, "Implemented the task.");
});

test("CodeBuddy disables MCP, denies writes during review, and handles structured result errors", async () => {
  const review = codebuddy.command("Review", "free-choice", undefined, "review");
  assert.equal(review.args[review.args.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.ok(review.args.includes("--strict-mcp-config"));
  assert.ok(review.args.includes("--no-session-persistence"));
  assert.ok(!review.args.includes("--dangerously-skip-permissions"));
  const chat = codebuddy.command("Hello", undefined, undefined, "chat");
  assert.equal(chat.args[chat.args.indexOf("--tools") + 1], "");
  const events = [];
  await streamHeadlessCli(codebuddy, transport(`require('node:fs').readFileSync(0);console.log(JSON.stringify({type:'result',subtype:'success',result:'Verified',usage:{input_tokens:4,output_tokens:2}}));`), "Review", undefined, "review", (event) => events.push(event));
  assert.equal(events.at(-1).text, "Verified");
  await assert.rejects(streamHeadlessCli(codebuddy, transport(`require('node:fs').readFileSync(0);console.log(JSON.stringify({type:'result',is_error:true,result:'Usage limit reached'}));`), "Task", undefined, "edit", () => {}), /Usage limit reached/);
  await assert.rejects(streamHeadlessCli(codebuddy, transport(`require('node:fs').readFileSync(0);console.log(JSON.stringify({type:'result',is_error:true,subtype:'error_during_execution',errors_info:[{category:'quota',details:'raw quota'}],errors:['ignored']}));`), "Task", undefined, "edit", () => {}), /rate limited or out of credits/);
  await assert.rejects(streamHeadlessCli(codebuddy, transport(`require('node:fs').readFileSync(0);console.log(JSON.stringify({type:'result',is_error:true,errors_info:[{details:'Model not available'}],errors:['secondary']}));`), "Task", undefined, "edit", () => {}), /secondary/);
});

test("Kiro uses V3 and narrowly trusted tools rather than trusting everything", () => {
  assert.match(kiro.versionIssue("2.99.0"), /3.3 or newer/);
  assert.equal(kiro.versionIssue("3.6.2"), undefined);
  for (const mode of ["chat", "review", "edit"]) {
    const { args, input } = kiro.command("Task", undefined, undefined, mode);
    assert.ok(args.includes("--v3") && args.includes("--no-interactive"));
    assert.ok(!args.includes("--trust-all-tools"));
    assert.equal(args.some((arg) => arg.includes("write,shell")), mode === "edit");
    assert.match(input, /Task/);
  }
});

test("Junie scopes tools through a temporary agent profile and removes the file after a run", async () => {
  const script = `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(1);
    fs.readFileSync(0,'utf8');
    const directory = args[args.indexOf('--agent-location')+1];
    const profile = fs.readFileSync(path.join(directory,'honeycomb-worker.md'),'utf8');
    console.log(JSON.stringify({directory,profile,args}));
  `;
  const events = [];
  await streamHeadlessCli(junie, transport(script), "Review", undefined, "review", (event) => events.push(event));
  const result = JSON.parse(events.at(-1).text);
  assert.match(result.profile, /tools: \["Read","Grep","Glob"\]/);
  assert.doesNotMatch(result.profile, /"Bash"|"Edit"|"Write"/);
  assert.equal(result.args[result.args.indexOf("--mcp-default-locations") + 1], "false");
  await assert.rejects(stat(result.directory), { code: "ENOENT" });
  assert.match(junie.command("Chat", undefined, undefined, "chat").files["honeycomb-worker.md"], /tools: \[\]/);
  assert.match(junie.command("Edit", undefined, undefined, "edit").files["honeycomb-worker.md"], /"Write","Bash"/);
});

test("Junie removes terminal formatting and the result wrapper without changing plain replies", async () => {
  const events = [];
  const reply = "Hello how are you\n\n- First\n- Second";
  const output = `Authenticated successfully\r\n\x1b[38;5;78m✔\x1b[0m \x1b[1mTASK RESULT\x1b[0m\r\n\x1b[38;5;247m${reply}\x1b[0m`;
  await streamHeadlessCli(junie, transport(`require('node:fs').readFileSync(0);process.stdout.write(${JSON.stringify(output)});`), "Say hello", undefined, "chat", event => events.push(event));
  assert.equal(events.at(-1).text, reply);
  const plain = "The task result is ready.\n\nTASK RESULT\nKeep this heading.";
  const plainEvents = [];
  await streamHeadlessCli(junie, transport(`require('node:fs').readFileSync(0);process.stdout.write(${JSON.stringify(plain)});`), "Task", undefined, "chat", event => plainEvents.push(event));
  assert.equal(plainEvents.at(-1).text, plain);
});

test("new connectors never forward unrelated model-provider API keys", () => {
  assert.deepEqual(junie.authEnvironment, ["JUNIE_HOME", "JUNIE_DATA_DIR"]);
  for (const provider of [kilo, kiro, codebuddy, junie]) assert.ok(!provider.authEnvironment.includes("OPENAI_API_KEY"));
});

test("Junie's Windows batch shim resolves to its exact current native build without shell interpolation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "honeycomb-junie-discovery-"));
  try {
    const target = join(directory, "versions", "243.1.2", "junie");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "junie.exe"), "fixture");
    await writeFile(join(directory, "current"), "243.1.2\r\n");
    assert.equal((await resolveJunieWindowsBuild(directory)).file, join(target, "junie.exe"));
    await writeFile(join(directory, "current"), "../../outside");
    assert.equal(await resolveJunieWindowsBuild(directory), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
