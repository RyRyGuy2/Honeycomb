import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readOwnerToken, stopRuntime } from "../dist/runtime/launcher.js";
import { runtimeEndpointPath } from "../dist/runtime/ipc.js";

function connect(dataDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: { ...process.env, HONEYCOMB_RUNTIME_DATA_DIR: dataDir, HONEYCOMB_RUNTIME_EXECUTOR: "fixture" },
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-test", version: "1.0.0" }, { capabilities: {} });
  return { client, transport };
}

async function session(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-server-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "README.md"), "# fixture\n");
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true, billing: "included" }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    externalClaimWindowMs: 0,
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
    "cancel_run", "checkpoint_assignment", "claim_assignment", "get_run", "list_routes",
    "register_worker", "report_failure", "scope_project", "select_route", "start_run", "submit_result",
  ]);
  assert.equal(tools.tools.find((tool) => tool.name === "start_run").annotations?.idempotentHint, true);
  assert.equal(tools.tools.find((tool) => tool.name === "get_run").annotations?.readOnlyHint, true);
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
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

test("the adapter starts a runtime when no owner token exists yet", async (t) => {
  const { dataDir, client } = await session(t);
  const token = await readOwnerToken(dataDir);
  assert.match(token, /^[a-f0-9]{64}$/);
  const status = parse(await client.callTool({ name: "get_run", arguments: { latest: true } }));
  assert.equal(status.run, null);
});
