import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readOwnerToken, stopRuntime } from "../dist/runtime/launcher.js";
import { runtimeEndpointPath } from "../dist/runtime/ipc.js";

function connect(dataDir, token) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: { ...process.env, HONEYCOMB_RUNTIME_DATA_DIR: dataDir, HONEYCOMB_RUNTIME_EXECUTOR: "fixture",
      ...(token ? { HONEYCOMB_MCP_TOKEN: token } : {}) },
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-test", version: "1.0.0" }, { capabilities: {} });
  return { client, transport };
}

async function session(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-server-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "# fixture\n");
  for (const args of [["init", "-q"], ["config", "user.email", "fixture@example.com"],
    ["config", "user.name", "Fixture"], ["add", "README.md"], ["commit", "-qm", "fixture"]]) {
    execFileSync("git", args, { cwd: project, stdio: "ignore" });
  }
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true, billing: "included" }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    externalClaimWindowMs: 0,
    ...config,
  }));
  const connection = connect(dataDir);
  const client = connection.client;
  await client.connect(connection.transport);
  t.after(async () => {
    await client.close().catch(() => undefined);
    const token = await readOwnerToken(dataDir);
    if (token) await stopRuntime({ dataDir, token, endpoint: runtimeEndpointPath(dataDir) }).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return { client, project, dataDir };
}

function parse(result) {
  const first = result.content?.[0];
  assert.equal(first?.type, "text", "the tool returns text content");
  return JSON.parse(first.text);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the stdio adapter exposes durable job and worker tools over MCP", async (t) => {
  const { client } = await session(t);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
    "cancel_run", "checkpoint_assignment", "claim_assignment", "delegate_task", "get_apply", "get_run",
    "get_worktree_diff", "list_routes", "list_runs", "register_worker", "report_failure", "request_apply",
    "scope_project", "select_route", "start_run", "submit_result", "wait_run", "withdraw_apply", "work_as_worker",
  ]);
  assert.equal(tools.tools.find((tool) => tool.name === "start_run").annotations?.idempotentHint, true);
  assert.equal(tools.tools.find((tool) => tool.name === "get_run").annotations?.readOnlyHint, true);
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
});

test("an MCP client can review a delegated edit without changing the project", async (t) => {
  const { client, project, dataDir } = await session(t, { externalClaimWindowMs: 20_000 });
  const { projectId } = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  const worker = parse(await client.callTool({ name: "register_worker", arguments: { projectId, capabilities: ["read", "edit"] } }));
  const other = connect(dataDir, worker.workerToken);
  await other.client.connect(other.transport);
  t.after(() => other.client.close().catch(() => undefined));
  const started = parse(await client.callTool({ name: "start_run", arguments: {
    projectId, prompt: "#edit Update the fixture.", requestId: "review-edit-1",
  } }));
  const claim = parse(await other.client.callTool({ name: "claim_assignment", arguments: { runId: started.runId, waitMs: 2_000 } })).claim;
  assert.ok(claim?.worktree);
  const args = { runId: started.runId, attemptId: claim.attemptId };
  assert.equal((await client.callTool({ name: "get_worktree_diff", arguments: args })).isError, true);
  await writeFile(join(claim.worktree.path, "README.md"), "# updated\n");
  await writeFile(join(claim.worktree.path, "new.txt"), "new file\n");
  assert.equal((await other.client.callTool({ name: "get_worktree_diff", arguments: args })).isError, true);
  await other.client.callTool({ name: "submit_result", arguments: {
    attemptId: claim.attemptId, leaseToken: claim.leaseToken, generation: claim.generation,
    outcome: "completed", result: "Updated the fixture.",
  } });
  const diff = parse(await client.callTool({ name: "get_worktree_diff", arguments: args }));
  assert.equal(diff.baseCommit, claim.worktree.baseCommit);
  assert.match(diff.files.find((file) => file.path === "README.md").patch, /\+\s*# updated/);
  assert.match(diff.files.find((file) => file.path === "new.txt").patch, /\+new file/);
  assert.equal(await readFile(join(project, "README.md"), "utf8"), "# fixture\n");
  assert.equal((await client.callTool({ name: "get_worktree_diff", arguments: { ...args, runId: "run-other" } })).isError, true);
});

test("a start over MCP is durable across a second adapter and deduplicates", async (t) => {
  const { client, project, dataDir } = await session(t);
  const scoped = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  assert.match(scoped.projectId, /^project-/);
  const args = { projectId: scoped.projectId, prompt: "Inspect the tests.", requestId: "mcp-repeat-1" };
  const first = parse(await client.callTool({ name: "start_run", arguments: args }));
  assert.match(first.runId, /^run-/);
  assert.equal(first.runUrl, `honeycomb://runs/${first.runId}`);
  const second = parse(await client.callTool({ name: "start_run", arguments: args }));
  assert.equal(second.runId, first.runId);
  assert.equal(second.created, false);
  await client.close();

  const next = connect(dataDir);
  t.after(() => next.client.close().catch(() => undefined));
  await next.client.connect(next.transport);
  let latest;
  for (let attempt = 0; attempt < 100; attempt++) {
    latest = parse(await next.client.callTool({ name: "get_run", arguments: { latest: true } }));
    if (latest.status === "completed") break;
    await sleep(50);
  }
  assert.equal(latest.runId, first.runId);
  assert.equal(latest.status, "completed");
  assert.match(latest.result, /Fixture result/);
});

test("work_as_worker registers, delegates one assignment to a route and records the worker", async (t) => {
  const { client, project } = await session(t, { externalClaimWindowMs: 20_000 });
  const { projectId } = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  const first = parse(await client.callTool({ name: "work_as_worker", arguments: { projectId, name: "Puller" } }));
  assert.match(first.workerId, /^worker-/);
  assert.equal(first.mode, "idle");
  assert.equal(first.claim, null);
  assert.ok(first.retryAfterMs > 0);
  const started = parse(await client.callTool({ name: "start_run", arguments: {
    projectId, prompt: "Delegate this fixture job.", requestId: "work-as-worker-1",
  } }));
  const delegated = parse(await client.callTool({ name: "work_as_worker", arguments: {
    workerId: first.workerId, projectId, mode: "delegate", waitMs: 2_000,
  } }));
  assert.equal(delegated.workerId, first.workerId);
  assert.equal(delegated.mode, "delegated");
  assert.equal(delegated.runId, started.runId);
  assert.match(delegated.assignmentId, /^assignment-/);
  assert.match(delegated.attemptId, /^attempt-/);
  assert.equal(delegated.route, "codex/codex-max");
  assert.ok(["running", "completed"].includes(delegated.status));
  let run;
  for (let attempt = 0; attempt < 100; attempt++) {
    run = parse(await client.callTool({ name: "get_run", arguments: { runId: started.runId } }));
    if (run.status === "completed") break;
    await sleep(50);
  }
  assert.equal(run.status, "completed");
  assert.match(run.result, /Fixture result/);
  const attempt = run.assignments[0].attempts.find((entry) => entry.id === delegated.attemptId);
  assert.equal(attempt.workerKind, "native");
  assert.equal(attempt.workerId, first.workerId);
  assert.ok(run.events.some((event) => event.type === "delegated"));
});

test("the adapter starts a runtime when no owner token exists yet", async (t) => {
  const { dataDir, client } = await session(t);
  const token = await readOwnerToken(dataDir);
  assert.match(token, /^[a-f0-9]{64}$/);
  const status = parse(await client.callTool({ name: "get_run", arguments: { latest: true } }));
  assert.equal(status.run, null);
});
