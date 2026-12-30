import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callRuntime, runtimeEndpointPath } from "../dist/runtime/ipc.js";
import { readOwnerToken, stopRuntime } from "../dist/runtime/launcher.js";

function connect(dataDir, token) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: {
      ...process.env, HONEYCOMB_RUNTIME_DATA_DIR: dataDir, HONEYCOMB_RUNTIME_EXECUTOR: "fixture",
      ...(token ? { HONEYCOMB_MCP_TOKEN: token } : {}),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-delegation-test", version: "1.0.0" }, { capabilities: {} });
  return { client, transport };
}

async function session(t, config = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-delegation-"));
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
  await connection.client.connect(connection.transport);
  t.after(async () => {
    await connection.client.close().catch(() => undefined);
    const token = await readOwnerToken(dataDir);
    if (token) await stopRuntime({ dataDir, token, endpoint: runtimeEndpointPath(dataDir) }).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return { client: connection.client, project, dataDir };
}

function parse(result) {
  const first = result.content?.[0];
  assert.equal(first?.type, "text", "the tool returns text content");
  return JSON.parse(first.text);
}

test("delegate_task runs a read-only subagent task and reports it in list_runs and wait_run", async (t) => {
  const { client, project, dataDir } = await session(t);
  const realProject = await realpath(project);
  const args = {
    projectPath: project, prompt: "Inspect the fixture.", requestId: "delegate-read-1",
    access: "read", waitMs: 10_000,
  };
  const result = parse(await client.callTool({ name: "delegate_task", arguments: args }));
  assert.match(result.runId, /^run-/);
  assert.equal(result.status, "completed");
  assert.equal(result.created, true);
  assert.match(result.projectId, /^project-/);
  assert.equal(result.projectPath, realProject);
  assert.equal(result.access, "read");
  assert.match(result.result, /Fixture result/);
  assert.deepEqual(result.applies, []);
  assert.equal(result.editAttempt, undefined);
  assert.match(result.next, /completed/i);
  assert.equal(result.runUrl, `honeycomb://runs/${result.runId}`);

  const runs = parse(await client.callTool({ name: "list_runs", arguments: { projectId: result.projectId } }));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runId, result.runId);
  assert.equal(runs[0].status, "completed");
  assert.equal(runs[0].access, "read");

  const waited = parse(await client.callTool({ name: "wait_run", arguments: { runId: result.runId, waitMs: 5_000 } }));
  assert.equal(waited.runId, result.runId);
  assert.equal(waited.status, "completed");

  const again = parse(await client.callTool({ name: "delegate_task", arguments: {
    projectId: result.projectId, prompt: args.prompt, requestId: args.requestId, access: "read", waitMs: 0,
  } }));
  assert.equal(again.created, false);
  assert.equal(again.runId, result.runId);

  assert.equal((await client.callTool({ name: "delegate_task", arguments: { prompt: "No project." } })).isError, true);
  assert.equal((await client.callTool({ name: "get_apply", arguments: {} })).isError, true);
  const tools = await client.listTools();
  const names = tools.tools.map((tool) => tool.name);
  assert.equal(names.includes("decide_apply"), false, "approval is not an MCP tool");
  assert.equal(tools.tools.find((tool) => tool.name === "wait_run").annotations?.readOnlyHint, true);
  assert.equal(tools.tools.find((tool) => tool.name === "delegate_task").annotations?.readOnlyHint, false);
  assert.ok(dataDir);
});

test("delegate_task edit work is reviewed, approved only by the desktop owner and then applied", async (t) => {
  const { client, project, dataDir } = await session(t, { externalClaimWindowMs: 20_000 });
  const realProject = await realpath(project);
  const scoped = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  const worker = parse(await client.callTool({ name: "register_worker", arguments: {
    projectId: scoped.projectId, capabilities: ["read", "edit"],
  } }));
  const other = connect(dataDir, worker.workerToken);
  await other.client.connect(other.transport);
  t.after(() => other.client.close().catch(() => undefined));

  const started = parse(await client.callTool({ name: "delegate_task", arguments: {
    projectPath: project, prompt: "Update the fixture.", requestId: "delegate-edit-1", access: "edit", waitMs: 0,
  } }));
  assert.match(started.runId, /^run-/);
  assert.match(started.next, /wait_run|get_run/);

  const claim = parse(await other.client.callTool({ name: "claim_assignment", arguments: {
    runId: started.runId, waitMs: 2_000,
  } })).claim;
  assert.ok(claim?.worktree);
  await writeFile(join(claim.worktree.path, "README.md"), "# updated\n");
  await writeFile(join(claim.worktree.path, "new.txt"), "new file\n");
  const submitted = parse(await other.client.callTool({ name: "submit_result", arguments: {
    attemptId: claim.attemptId, leaseToken: claim.leaseToken, generation: claim.generation,
    outcome: "completed", result: "Updated the fixture.",
  } }));
  assert.equal(submitted.status, "accepted");

  const waited = parse(await client.callTool({ name: "wait_run", arguments: {
    runId: started.runId, waitMs: 5_000, eventLimit: 100,
  } }));
  assert.equal(waited.status, "completed");
  assert.equal(waited.access, "edit");
  assert.equal(waited.applies.length, 0);
  const attempt = waited.assignments.flatMap((assignment) => assignment.attempts).find((entry) => entry.worktree);
  assert.ok(attempt?.worktree?.path);

  const requested = parse(await client.callTool({ name: "request_apply", arguments: {
    runId: started.runId, attemptId: attempt.id,
  } }));
  assert.match(requested.applyId, /^apply-/);
  assert.equal(requested.status, "pending");
  assert.equal(requested.branch, execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: project, encoding: "utf8" }).trim());
  assert.match(requested.targetCommit, /^[0-9a-f]{40}$/);
  assert.match(requested.message, /desktop/i);
  assert.equal(requested.patch, undefined);
  assert.equal(await readFile(join(project, "README.md"), "utf8"), "# fixture\n",
    "no project change before desktop approval");

  const single = parse(await client.callTool({ name: "get_apply", arguments: { applyId: requested.applyId } }));
  assert.equal(single.apply.status, "pending");
  assert.match(single.apply.patch, /\+# updated/);
  assert.match(single.apply.patch, /\+new file/);
  assert.equal(single.apply.projectPath, realProject);

  const byRun = parse(await client.callTool({ name: "get_apply", arguments: { runId: started.runId } }));
  assert.equal(byRun.apply.applyId, requested.applyId);
  assert.equal(byRun.applies.length, 1);
  assert.equal(byRun.applies[0].applyId, requested.applyId);
  assert.equal(byRun.applies[0].patch, undefined);
  const beforeApproval = parse(await client.callTool({ name: "get_run", arguments: { runId: started.runId } }));
  assert.equal(beforeApproval.applies[0].status, "pending");

  await assert.rejects(
    callRuntime({ path: runtimeEndpointPath(dataDir) }, worker.workerToken, "decide_apply", {
      applyId: requested.applyId, approve: true,
    }),
    /credential cannot use|owner/i,
  );
  assert.equal(await readFile(join(project, "README.md"), "utf8"), "# fixture\n");

  const ownerToken = await readOwnerToken(dataDir);
  assert.ok(ownerToken);
  const approved = await callRuntime({ path: runtimeEndpointPath(dataDir) }, ownerToken, "decide_apply", {
    applyId: requested.applyId, approve: true,
  });
  assert.equal(approved.status, "applied");
  assert.match(approved.commit, /^[0-9a-f]{40}$/);
  assert.equal(approved.branch, requested.branch);
  const lineText = async (path) => (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
  assert.equal(await lineText(join(project, "README.md")), "# updated\n");
  assert.equal(await lineText(join(project, "new.txt")), "new file\n");

  const final = parse(await client.callTool({ name: "get_apply", arguments: { applyId: requested.applyId } }));
  assert.equal(final.apply.status, "applied");
  assert.equal(final.apply.commit, approved.commit);
  const finalRun = parse(await client.callTool({ name: "get_run", arguments: { runId: started.runId } }));
  assert.equal(finalRun.applies[0].status, "applied");
  assert.equal(finalRun.applies[0].commit, approved.commit);
  assert.equal((await client.callTool({ name: "request_apply", arguments: {
    runId: started.runId, attemptId: attempt.id,
  } })).isError, true);
});

test("withdraw_apply retires a pending request and the owner cannot apply it", async (t) => {
  const { client, project, dataDir } = await session(t, { externalClaimWindowMs: 20_000 });
  const scoped = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  const worker = parse(await client.callTool({ name: "register_worker", arguments: {
    projectId: scoped.projectId, capabilities: ["read", "edit"],
  } }));
  const other = connect(dataDir, worker.workerToken);
  await other.client.connect(other.transport);
  t.after(() => other.client.close().catch(() => undefined));

  const started = parse(await client.callTool({ name: "start_run", arguments: {
    projectId: scoped.projectId, prompt: "Update again.", requestId: "delegate-edit-2", access: "edit",
  } }));
  const claim = parse(await other.client.callTool({ name: "claim_assignment", arguments: {
    runId: started.runId, waitMs: 2_000,
  } })).claim;
  assert.ok(claim?.worktree);
  await writeFile(join(claim.worktree.path, "README.md"), "# withdrawn\n");
  await other.client.callTool({ name: "submit_result", arguments: {
    attemptId: claim.attemptId, leaseToken: claim.leaseToken, generation: claim.generation,
    outcome: "completed", result: "Updated.",
  } });
  const waited = parse(await client.callTool({ name: "wait_run", arguments: { runId: started.runId, waitMs: 5_000 } }));
  assert.equal(waited.status, "completed");
  const attempt = waited.assignments.flatMap((assignment) => assignment.attempts).find((entry) => entry.worktree);
  const requested = parse(await client.callTool({ name: "request_apply", arguments: {
    runId: started.runId, attemptId: attempt.id,
  } }));
  const withdrawn = parse(await client.callTool({ name: "withdraw_apply", arguments: {
    applyId: requested.applyId,
  } }));
  assert.equal(withdrawn.status, "withdrawn");
  assert.match(withdrawn.reason, /withdrew/);

  const fetched = parse(await client.callTool({ name: "get_apply", arguments: { runId: started.runId } }));
  assert.equal(fetched.apply.status, "withdrawn");
  const ownerToken = await readOwnerToken(dataDir);
  assert.ok(ownerToken);
  const decision = await callRuntime({ path: runtimeEndpointPath(dataDir) }, ownerToken, "decide_apply", {
    applyId: requested.applyId, approve: true,
  });
  assert.equal(decision.status, "withdrawn");
  assert.equal(await readFile(join(project, "README.md"), "utf8"), "# fixture\n");
});
