import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  callBridge, createBridgeToken, createMcpBridge, readBridgeToken, runBridgeMethod, startBridgeServer,
} from "../dist/service/mcpbridge.js";

const ROUTES = [
  { id: "kilo/big-pickle", connector: "kilo", model: "big-pickle", kind: "exact", billing: "free", status: "available" },
  { id: "codex/codex-max", connector: "codex", model: "codex-max", kind: "exact", billing: "included", status: "unavailable" },
];

function fakeHost(routes = ROUTES) {
  const starts = [];
  return {
    starts,
    routes,
    async listRoutes() { return routes; },
    async selectRoute(_owner, request) {
      return routes.find((route) => route.status === "available" && (!request.model || route.model === request.model));
    },
    async startRun(input) {
      starts.push(input);
      return { runId: `run-${starts.length}`, routeId: input.routeId, status: "running" };
    },
    async reportFailure(input) { return { recorded: true, ...input }; },
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-"));
  const project = join(root, "project");
  await mkdir(project);
  const outside = await mkdtemp(join(tmpdir(), "honeycomb-other-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
    await rm(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  const host = fakeHost();
  const bridge = createMcpBridge({ host, allowedProjects: () => [root] });
  return { root, project, outside, host, bridge };
}

const endpointPath = () => process.platform === "win32"
  ? `\\\\.\\pipe\\honeycomb-test-${randomUUID()}`
  : join(tmpdir(), `honeycomb-test-${randomUUID()}.sock`);

test("a project inside an allowed folder gets a stable opaque ID that never shows the path", async (t) => {
  const { project, bridge } = await fixture(t);
  const first = await bridge.scopeProject("owner-1", project);
  const second = await bridge.scopeProject("owner-1", project);
  assert.equal(first.projectId, second.projectId);
  assert.match(first.projectId, /^project-[a-f0-9]{24}$/);
  assert.equal(first.projectId.includes("honeycomb-mcp-"), false);
  assert.equal(first.path, second.path);
});

test("a project outside the allowed folders or a relative path is refused", async (t) => {
  const { outside, bridge } = await fixture(t);
  await assert.rejects(bridge.scopeProject("owner-1", outside), /outside the folders/);
  await assert.rejects(bridge.scopeProject("owner-1", "relative/project"), /must be absolute/);
});

test("one request ID launches once, including two calls at the same time", async (t) => {
  const { project, host, bridge } = await fixture(t);
  const { projectId } = await bridge.scopeProject("owner-1", project);
  const request = { routeId: "kilo/big-pickle", prompt: "Inspect the tests.", requestId: "request-1" };
  const [first, second] = await Promise.all([
    bridge.startRun("owner-1", projectId, request),
    bridge.startRun("owner-1", projectId, request),
  ]);
  const third = await bridge.startRun("owner-1", projectId, request);
  assert.equal(first.runId, "run-1");
  assert.equal(second.runId, "run-1");
  assert.equal(third.runId, "run-1");
  assert.equal(host.starts.length, 1);
  assert.equal(host.starts[0].projectPath, project);
});

test("a start refuses an unknown project, an unavailable or unknown route, and a secret field", async (t) => {
  const { project, host, bridge } = await fixture(t);
  const { projectId } = await bridge.scopeProject("owner-1", project);
  await assert.rejects(bridge.startRun("owner-1", "project-unknown", { routeId: "kilo/big-pickle", prompt: "x", requestId: "r1" }),
    /Scope it with scope_project/);
  await assert.rejects(bridge.startRun("owner-1", projectId, { routeId: "codex/codex-max", prompt: "x", requestId: "r2" }),
    /not available: unavailable/);
  await assert.rejects(bridge.startRun("owner-1", projectId, { routeId: "kilo/gone", prompt: "x", requestId: "r3" }),
    /not in the registry/);
  await assert.rejects(bridge.startRun("owner-2", projectId, { routeId: "kilo/big-pickle", prompt: "x", requestId: "r4" }),
    /Unknown project/);
  assert.equal(host.starts.length, 0);
  await assert.rejects(runBridgeMethod(bridge, "start_run", {
    owner: "owner-1", projectId, routeId: "kilo/big-pickle", prompt: "x", requestId: "r5", apiKey: "sk-live-secret",
  }), /must not contain a secret field/);
});

test("a distinct request ID starts a second run and the route list is bounded", async (t) => {
  const { project, host, bridge } = await fixture(t);
  const { projectId } = await bridge.scopeProject("owner-1", project);
  await bridge.startRun("owner-1", projectId, { routeId: "kilo/big-pickle", prompt: "one", requestId: "a" });
  await bridge.startRun("owner-1", projectId, { routeId: "kilo/big-pickle", prompt: "two", requestId: "b" });
  assert.equal(host.starts.length, 2);
  const routes = await bridge.listRoutes("owner-1");
  assert.deepEqual(routes.map((route) => route.id), ["kilo/big-pickle", "codex/codex-max"]);
});

test("select_route asks the service and forwards a failure without a secret", async (t) => {
  const { bridge } = await fixture(t);
  const route = await bridge.selectRoute("owner-1", { model: "big-pickle" });
  assert.equal(route.id, "kilo/big-pickle");
  assert.equal(await bridge.selectRoute("owner-1", { model: "missing" }), undefined);
  const recorded = await bridge.reportFailure("owner-1", { runId: "run-1", text: "Free usage limit reached" });
  assert.equal(recorded.recorded, true);
  await assert.rejects(bridge.reportFailure("owner-1", { runId: "run-1", token: "abc" }), /must not contain a secret field/);
});

test("a saved token is reused and a damaged token file is ignored", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-mcp-token-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));
  const file = join(root, "mcp-token");
  assert.equal(await readBridgeToken(file), undefined);
  const token = createBridgeToken();
  await writeFile(file, `${token}\n`);
  assert.equal(await readBridgeToken(file), token);
  await writeFile(file, "not-a-token\n");
  assert.equal(await readBridgeToken(file), undefined);
});

test("the bridge answers only its token and only known methods", async (t) => {
  const { project, host, bridge } = await fixture(t);
  const endpoint = { path: endpointPath(), token: createBridgeToken() };
  const server = await startBridgeServer({ bridge, endpoint });
  t.after(() => server.close());
  const projects = await callBridge(endpoint, "scope_project", { owner: "owner-1", path: project });
  assert.match(projects.projectId, /^project-/);
  const started = await callBridge(endpoint, "start_run", {
    owner: "owner-1", projectId: projects.projectId, routeId: "kilo/big-pickle", prompt: "x", requestId: "ipc-1",
  });
  const again = await callBridge(endpoint, "start_run", {
    owner: "owner-1", projectId: projects.projectId, routeId: "kilo/big-pickle", prompt: "x", requestId: "ipc-1",
  });
  assert.equal(started.runId, again.runId);
  assert.equal(host.starts.length, 1);
  await assert.rejects(callBridge({ ...endpoint, token: "wrong" }, "list_routes", { owner: "owner-1" }), /token is not valid/);
  await assert.rejects(runBridgeMethod(bridge, "drop_tables", {}), /Unknown bridge method/);
});
