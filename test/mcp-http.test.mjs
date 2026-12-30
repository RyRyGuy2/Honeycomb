import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { callRuntime, runtimeEndpointPath } from "../dist/runtime/ipc.js";
import { ensureRuntime, stopRuntime } from "../dist/runtime/launcher.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-http-"));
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
  }));
  const env = { HONEYCOMB_RUNTIME_EXECUTOR: "fixture" };
  let handle = await ensureRuntime({ dataDir, env, timeoutMs: 25_000 });
  const context = {
    root, project, dataDir, env,
    get handle() { return handle; },
    call(method, params = {}, token = handle.token) {
      return callRuntime({ path: handle.endpoint }, token, method, params);
    },
    async restart() {
      handle = await ensureRuntime({ dataDir, env, timeoutMs: 25_000 });
      return handle;
    },
  };
  t.after(async () => {
    await stopRuntime(handle).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return context;
}

async function connect(url, requestInit) {
  const transport = new StreamableHTTPClientTransport(new URL(url), requestInit ? { requestInit } : undefined);
  const client = new Client({ name: "honeycomb-http-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

function parse(result) {
  const first = result.content?.[0];
  assert.equal(first?.type, "text", "the tool returns text content");
  return JSON.parse(first.text);
}

function rawRequest({ port, path, method = "POST", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const initializeBody = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1.0.0" } },
});
const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };

test("the runtime serves the same MCP tools over its localhost link and keeps the link across restarts", async (t) => {
  const context = await fixture(t);
  const status = await context.call("runtime_status");
  assert.equal(status.mcpHttp.running, true);
  assert.match(status.mcpHttp.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\?token=[a-f0-9]{64}$/);
  const saved = JSON.parse(await readFile(join(context.dataDir, "mcp-http.json"), "utf8"));
  assert.equal(status.mcpHttp.url, `http://127.0.0.1:${saved.port}/mcp?token=${saved.token}`);

  const client = await connect(status.mcpHttp.url);
  t.after(() => client.close().catch(() => undefined));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
    "cancel_run", "checkpoint_assignment", "claim_assignment", "delegate_task", "get_apply", "get_run",
    "get_worktree_diff", "list_routes", "list_runs", "register_worker", "report_failure", "request_apply",
    "scope_project", "select_route", "start_run", "submit_result", "wait_run", "withdraw_apply", "work_as_worker",
  ]);
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
  const { projectId } = parse(await client.callTool({ name: "scope_project", arguments: { path: context.project } }));
  const started = parse(await client.callTool({ name: "start_run", arguments: {
    projectId, prompt: "Inspect the tests.", requestId: "http-run-1",
  } }));
  assert.match(started.runId, /^run-/);
  let run;
  for (let attempt = 0; attempt < 100; attempt++) {
    run = parse(await client.callTool({ name: "get_run", arguments: { runId: started.runId } }));
    if (run.status === "completed") break;
    await sleep(50);
  }
  assert.equal(run.status, "completed");
  assert.match(run.result, /Fixture result/);
  await client.close();

  await context.restart();
  const afterRestart = await context.call("runtime_status");
  assert.equal(afterRestart.mcpHttp.url, status.mcpHttp.url, "the link survives a runtime restart");
  const next = await connect(afterRestart.mcpHttp.url);
  t.after(() => next.close().catch(() => undefined));
  const latest = parse(await next.callTool({ name: "get_run", arguments: { latest: true } }));
  assert.equal(latest.runId, started.runId);
  assert.equal(latest.status, "completed");
  await next.close();
});

test("the localhost endpoint accepts only the link token and rejects other credentials, hosts and methods", async (t) => {
  const context = await fixture(t);
  const status = await context.call("runtime_status");
  const link = new URL(status.mcpHttp.url);
  const port = Number(link.port);
  const path = `${link.pathname}${link.search}`;
  const token = link.searchParams.get("token");

  const missing = await rawRequest({ port, path: link.pathname, headers: mcpHeaders, body: initializeBody });
  assert.equal(missing.status, 401);
  const wrong = await rawRequest({ port, path: `${link.pathname}?token=${"0".repeat(64)}`, headers: mcpHeaders, body: initializeBody });
  assert.equal(wrong.status, 401);
  const ownerAsQuery = await rawRequest({
    port, path: `${link.pathname}?token=${context.handle.token}`, headers: mcpHeaders, body: initializeBody,
  });
  assert.equal(ownerAsQuery.status, 401, "the runtime owner token is not the link token");
  const ownerAsBearer = await rawRequest({
    port, path: link.pathname, headers: { ...mcpHeaders, authorization: `Bearer ${context.handle.token}` }, body: initializeBody,
  });
  assert.equal(ownerAsBearer.status, 401);
  const get = await rawRequest({ port, path, method: "GET", headers: { accept: "text/event-stream" } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, "POST");
  const otherPath = await rawRequest({ port, path: `/other${link.search}`, headers: mcpHeaders, body: initializeBody });
  assert.equal(otherPath.status, 404);
  const rebinding = await rawRequest({
    port, path, headers: { ...mcpHeaders, host: "evil.example" }, body: initializeBody,
  });
  assert.equal(rebinding.status, 403);
  const wrongMethod = await rawRequest({ port, path, method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  assert.equal(wrongMethod.status, 405);

  const baseUrl = `http://127.0.0.1:${port}${link.pathname}`;
  const bearer = await connect(baseUrl, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => bearer.close().catch(() => undefined));
  const routes = parse(await bearer.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
  const scoped = parse(await bearer.callTool({ name: "scope_project", arguments: { path: context.project } }));
  assert.match(scoped.projectId, /^project-/);
  await bearer.close();
});

test("the localhost endpoint chooses a new port when the saved port is in use and keeps its token", async (t) => {
  const context = await fixture(t);
  const first = await context.call("runtime_status");
  const firstPort = Number(new URL(first.mcpHttp.url).port);
  const saved = JSON.parse(await readFile(join(context.dataDir, "mcp-http.json"), "utf8"));
  await stopRuntime(context.handle);
  const blocker = createServer((_req, res) => res.end());
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(firstPort, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => { blocker.close(resolve); blocker.closeAllConnections?.(); }));
  await context.restart();
  const second = await context.call("runtime_status");
  assert.equal(second.mcpHttp.running, true);
  const secondUrl = new URL(second.mcpHttp.url);
  assert.notEqual(Number(secondUrl.port), firstPort);
  assert.equal(secondUrl.searchParams.get("token"), saved.token, "the token stays the same");
  const updated = JSON.parse(await readFile(join(context.dataDir, "mcp-http.json"), "utf8"));
  assert.equal(updated.port, Number(secondUrl.port));
  const client = await connect(second.mcpHttp.url);
  t.after(() => client.close().catch(() => undefined));
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
  await client.close();
});

test("replacing mcp-http.json and restarting the runtime retires the old link", async (t) => {
  const context = await fixture(t);
  const first = await context.call("runtime_status");
  const firstUrl = new URL(first.mcpHttp.url);
  const oldToken = firstUrl.searchParams.get("token");
  await stopRuntime(context.handle);
  await rm(join(context.dataDir, "mcp-http.json"), { force: true });
  await context.restart();
  const second = await context.call("runtime_status");
  assert.equal(second.mcpHttp.running, true);
  assert.notEqual(second.mcpHttp.url, first.mcpHttp.url);
  const secondUrl = new URL(second.mcpHttp.url);
  assert.notEqual(secondUrl.searchParams.get("token"), oldToken);
  const reused = await rawRequest({
    port: Number(secondUrl.port), path: `${secondUrl.pathname}?token=${oldToken}`,
    headers: mcpHeaders, body: initializeBody,
  });
  assert.equal(reused.status, 401, "the old link token is refused after rotation");
  const client = await connect(second.mcpHttp.url);
  t.after(() => client.close().catch(() => undefined));
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["codex/codex-max"]);
  await client.close();
});
