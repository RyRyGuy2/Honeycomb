import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentGraphStore, migrateSavedWorkflows } from "../dist/service/agent-graphs.js";
import { createWorkflowStore } from "../dist/service/workflows.js";
import { graphDraftIssues, graphTemplate, projectWorkflow, validateGraph, validateGraphLayout } from "../dist/shared/agent-graph.js";
import { builtinWorkflows } from "../dist/shared/workflows.js";

function agent(id, overrides = {}) {
  return { id, name: id, providerId: "codex", model: "", effort: "", instructions: "Do the task", mode: "chat",
    edit: false, timeoutMs: 300_000, ...overrides };
}

function graph(overrides = {}) {
  return { version: 1, id: "example", name: "Example", description: "", agents: [agent("a"), agent("b")],
    edges: [], policies: { maxConcurrentAgents: 1, maxTasks: 100 }, ...overrides };
}

function layout(graphId = "example") {
  return { version: 1, graphId, positions: [{ agentId: "a", x: 1, y: -2 }], viewport: { x: 0, y: 0, zoom: 1 } };
}

test("graph validation permits drafts but rejects unsafe data and dependency cycles", () => {
  const draft = validateGraph(graph({ agents: [agent("a", { name: "", instructions: "", providerId: "" })] }));
  assert.equal(graphDraftIssues(draft).length, 3);
  assert.throws(() => validateGraph(graph({ apiKey: "secret" })), /unsupported field/);
  assert.throws(() => validateGraph(graph({ agents: [agent("a", { executable: "cmd" })] })), /unsupported field/);
  assert.throws(() => validateGraph(graph({ agents: [agent("a"), agent("a")] })), /unique/);
  assert.throws(() => validateGraph(graph({ edges: [{ id: "x", from: "a", to: "missing", kind: "dependency" }] })), /endpoints/);
  const cycle = [{ id: "x", from: "a", to: "b", kind: "dependency" }, { id: "y", from: "b", to: "a", kind: "dependency" }];
  assert.throws(() => validateGraph(graph({ edges: cycle })), /cycle/);
  assert.equal(validateGraph(graph({ edges: [cycle[0], { ...cycle[1], kind: "communication" }] })).edges.length, 2);
  assert.throws(() => validateGraph(graph({ agents: [agent("a", { providerId: "github-copilot", mode: "code", edit: true })] })), /cannot edit/);
  assert.throws(() => validateGraph(graph({ agents: [agent("a", { providerId: "chat:profile", mode: "code" })] })), /only supports Chat/);
  assert.throws(() => validateGraphLayout({ ...layout(), viewport: { x: 0, y: 0, zoom: Infinity } }), /zoom/);
  assert.throws(() => validateGraphLayout({ ...layout(), positions: [{ agentId: "a", x: 1e20, y: 0 }] }), /Invalid x/);
});

test("portable graph templates strip personal connector references and reject legacy conversion", () => {
  const portable = graphTemplate(graph({ agents: [agent("a", { providerId: "chat:personal-connection" })] }), "new-graph");
  assert.equal(portable.id, "new-graph");
  assert.equal(portable.agents[0].providerId, "");
  assert.throws(() => graphTemplate(projectWorkflow(builtinWorkflows()[0], "legacy").definition, "copy"), /cannot yet be exported/);
});

test("graph and layout persistence detect stale edits and do not overwrite incompatible files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAgentGraphStore(() => root);
  assert.equal((await store.saveGraph(graph(), 0)).revision, 1);
  assert.equal((await store.saveLayout(layout(), 0)).revision, 1);
  assert.equal((await store.readGraph("example")).data.agents.length, 2);
  await assert.rejects(store.saveGraph(graph({ name: "Stale" }), 0), /changed/);
  await assert.rejects(store.saveLayout({ ...layout(), positions: [{ agentId: "missing", x: 0, y: 0 }] }, 1), /missing agent/);
  assert.equal((await store.saveGraph(graph({ name: "Updated" }), 1)).revision, 2);
  const file = join(root, "agent-graphs", "definitions", "example.json");
  await writeFile(file, JSON.stringify({ version: 99, revision: 1, data: {} }));
  await assert.rejects(store.saveGraph(graph(), 0), /Unsupported/);
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 99);
  assert.equal((await store.list()).issues[0].file, "example.json");
  await assert.rejects(store.readGraph("../outside"), /Invalid graph id/);
});

test("graph storage refuses a linked directory outside app data", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-link-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const external = join(root, "external");
  const app = join(root, "app");
  await mkdir(external);
  await mkdir(app);
  try {
    await symlink(external, join(app, "agent-graphs"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") return t.skip("Creating a directory link is not available.");
    throw error;
  }
  const store = createAgentGraphStore(() => app);
  await assert.rejects(store.saveGraph(graph(), 0), /regular directory/);
  assert.deepEqual(await readdir(external), []);
});

test("workflow view layouts are revision-checked and isolated from run layouts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-views-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAgentGraphStore(() => root);
  const scope = { kind: "workflow", id: "example" };
  const run = { kind: "run", id: "example" };
  const view = { positions: [{ agentId: "a", x: -50, y: 120 }], viewport: { x: 30, y: 50, zoom: 0.8 } };
  assert.equal(await store.readViewLayout(scope), undefined);
  assert.equal((await store.saveViewLayout(scope, view, 0, ["a"])).revision, 1);
  assert.equal((await store.readViewLayout(scope)).data.positions[0].x, -50);
  assert.equal(await store.readViewLayout(run), undefined);
  await assert.rejects(store.saveViewLayout(scope, view, 0, ["a"]), /changed/);
  await assert.rejects(store.saveViewLayout(scope, view, 1, ["other"]), /missing agent/);
  await assert.rejects(store.readViewLayout({ kind: "run", id: "../outside" }), /Invalid graph view/);
  await assert.rejects(store.saveViewLayout(scope, { ...view, viewport: { x: 0, y: 0, zoom: Infinity } }, 1, ["a"]), /zoom/);
});

test("legacy projection preserves gates, order and Freebuff without changing the source", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workflows = createWorkflowStore(() => root);
  const graphs = createAgentGraphStore(() => root);
  const original = builtinWorkflows()[0];
  await workflows.save(original);
  const file = join(root, "workflows", `${original.id}.json`);
  const before = await readFile(file, "utf8");
  const first = await graphs.migrateWorkflows([original, { id: "bad" }]);
  assert.deepEqual(first.migrated, [original.id]);
  assert.equal(first.issues.length, 1);
  const { graphs: saved, issues } = await graphs.list();
  assert.deepEqual(issues, []);
  const projected = saved[0].data;
  assert.deepEqual(projected.legacy.workflow, original);
  assert.equal(projected.agents.length, original.steps.filter((step) => step.kind === "agent").length);
  assert.ok(projected.agents.some((entry) => entry.providerId === "freebuff"));
  assert.ok(original.steps.some((step) => step.kind === "gate"));
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(graphs.saveGraph(projected, 1), /read-only/);
  await assert.rejects(graphs.remove(projected.id, 1), /cannot be deleted/);
  const second = await graphs.migrateWorkflows([original]);
  assert.deepEqual(second.existing, [original.id]);
  const layoutFile = join(root, "agent-graphs", "layouts", `${projected.id}.json`);
  await rm(layoutFile);
  assert.deepEqual((await graphs.migrateWorkflows([original])).existing, [original.id]);
  assert.ok(await graphs.readLayout(projected.id));
  const changed = { ...original, name: "Changed workflow" };
  assert.deepEqual((await graphs.migrateWorkflows([changed])).stale, [original.id]);
  assert.equal((await graphs.readGraph(projected.id)).data.legacy.workflow.name, original.name);
  assert.equal(await readFile(file, "utf8"), before);
});

test("migration reports collisions without overwriting unrelated graphs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-collision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createAgentGraphStore(() => root);
  const original = builtinWorkflows()[0];
  await store.migrateWorkflows([original]);
  const projected = (await store.list()).graphs[0].data;
  const path = join(root, "agent-graphs", "definitions", `${projected.id}.json`);
  const other = JSON.stringify({ version: 1, revision: 1, data: graph({ id: projected.id }) });
  await writeFile(path, other);
  const report = await store.migrateWorkflows([original]);
  assert.match(report.issues[0].error, /collision/);
  assert.equal(await readFile(path, "utf8"), other);
});

test("library migration reports unreadable workflow definitions instead of hiding them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-graph-scan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workflows = createWorkflowStore(() => root);
  const graphs = createAgentGraphStore(() => root);
  const original = builtinWorkflows()[0];
  await workflows.save(original);
  await writeFile(join(root, "workflows", "bad.json"), "not json");
  const report = await migrateSavedWorkflows(graphs, workflows);
  assert.deepEqual(report.migrated, [original.id]);
  assert.equal(report.issues[0].source, "bad.json");
  assert.equal((await workflows.list()).length, 1);
});
