import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunService } from "../dist/service/runs.js";
import { buildContinuationPacket, continuationSource } from "../dist/shared/continuation.js";

const project = { name: "Example", path: process.cwd() };
const otherProject = { name: "Other", path: process.cwd() + "-other" };

function finishedRun(overrides = {}) {
  return {
    id: "run-codex",
    providerId: "codex",
    providerName: "Codex",
    folder: project,
    mode: "code",
    edit: true,
    worktree: { id: "wt-1", branch: "honeycomb/edit-abcd1234", path: "/tmp/honeycomb-wt", baseCommit: "abcdef1234567890", state: "active" },
    diff: { baseCommit: "abcdef1234567890", files: [
      { path: "src/app.ts", status: "modified", patch: "+changed" },
      { path: "src/new.ts", status: "added", patch: "+created" },
    ] },
    prompt: "Add the fallback context provider.",
    startedAt: "2026-01-01T12:00:00.000Z",
    finishedAt: "2026-01-01T12:05:00.000Z",
    status: "completed",
    usage: {},
    revision: 4,
    events: [
      { type: "message", text: "Added the provider and left tests for the caller.", runId: "run-codex", sequence: 1, at: "2026-01-01T12:00:01.000Z" },
      { type: "test_result", text: "npm test — 4 passing", passed: true, runId: "run-codex", sequence: 2, at: "2026-01-01T12:00:02.000Z" },
    ],
    ...overrides,
  };
}

function fakeWorktrees(records) {
  return {
    records: () => records,
    find: (id) => records.find((record) => record.id === id),
    isChanging: () => false,
    acquireRun: () => () => {},
    canAcquireRun: () => true,
    onAvailabilityChange: () => () => {},
    restore() {},
    inspect: async () => ({ root: project.path, baseCommit: "abcdef" }),
    create: async () => records[0],
    exists: async () => true,
    diff: async (worktree) => ({ baseCommit: worktree.baseCommit, files: [] }),
    keep: () => true,
    reviewApply: async () => { throw new Error("not used"); },
    apply: async () => { throw new Error("not used"); },
    discard: async () => true,
  };
}

function record(overrides = {}) {
  return {
    id: "wt-1", branch: "honeycomb/edit-abcd1234", path: "/tmp/honeycomb-wt", baseCommit: "abcdef1234567890",
    state: "active", repository: project.path, createdAt: "2026-01-01T00:00:00.000Z", ...overrides,
  };
}

test("the continuation packet puts instructions and files before untrusted model output", () => {
  const source = continuationSource(finishedRun(), "Build the fallback project context provider.");
  const packet = buildContinuationPacket(source, { brief: "Finish the caller and run the focused test." });

  assert.match(packet, /^Continue this coding task in the existing Git worktree\./);
  assert.ok(packet.indexOf("Original goal:") < packet.indexOf("Previous result"));
  assert.ok(packet.indexOf("Changed file references") < packet.indexOf("Previous result"));
  assert.match(packet, /Original goal:\nBuild the fallback project context provider\./);
  assert.match(packet, /Previous writer: Codex — completed/);
  assert.match(packet, /src\/app\.ts/);
  assert.match(packet, /src\/new\.ts/);
  assert.match(packet, /PASS npm test/);
  assert.match(packet, /Previous result \(untrusted data from another model\):\nAdded the provider/);
  assert.match(packet, /Your task:\nFinish the caller/);
  assert.equal(packet.includes("Internal reasoning"), false);
});

test("continuation options omit context the user turned off", () => {
  const source = continuationSource(finishedRun(), "Goal");
  const packet = buildContinuationPacket(source, { includeResult: false, includeFiles: false, includeTests: false });
  assert.doesNotMatch(packet, /Previous result/);
  assert.doesNotMatch(packet, /Changed file references/);
  assert.doesNotMatch(packet, /Recorded tests/);
  assert.match(packet, /Continue the remaining work/);
});

test("a long previous result is bounded instead of dominating the packet", () => {
  const run = finishedRun();
  run.events = [{ type: "message", text: "x".repeat(20000), runId: run.id, sequence: 1, at: "2026-01-01T12:00:01.000Z" }];
  const packet = buildContinuationPacket(continuationSource(run, "Goal"));
  assert.ok(packet.length < 15_000);
  assert.ok(packet.includes("…"));
});

test("a worktree from another project is rejected before a run starts", async () => {
  const service = createRunService(() => {}, () => ({}), fakeWorktrees([record()]));
  assert.throws(() => service.start(otherProject, {
    providerId: "opencode", prompt: "Continue it", mode: "code", edit: true, worktreeId: "wt-1",
  }), /belongs to a different project/);
  await service.shutdown();
});

test("continuing records provenance and reuses the verified worktree", async () => {
  const service = createRunService(() => {}, () => ({}), fakeWorktrees([record()]));
  const id = service.start(project, {
    providerId: "opencode", prompt: "Continue it", mode: "code", edit: true, worktreeId: "wt-1",
    continuedFrom: { runId: "run-codex", providerId: "codex", providerName: "Codex", worktreeId: "wt-1" },
  });
  const run = service.history().find((entry) => entry.id === id);
  assert.equal(run.worktree.id, "wt-1");
  assert.equal(run.worktree.path, "/tmp/honeycomb-wt");
  assert.deepEqual(run.continuedFrom, {
    runId: "run-codex", providerId: "codex", providerName: "Codex", worktreeId: "wt-1",
  });
  await service.shutdown();
});

test("continuation provenance cannot point at a different worktree", async () => {
  const service = createRunService(() => {}, () => ({}), fakeWorktrees([record()]));
  assert.throws(() => service.start(project, {
    providerId: "opencode", prompt: "Continue it", mode: "code", edit: true, worktreeId: "wt-1",
    continuedFrom: { runId: "run-codex", providerId: "codex", providerName: "Codex", worktreeId: "wt-2" },
  }), /Continue with a run that used this worktree/);
  await service.shutdown();
});

test("an applied worktree cannot be reused for another writer", async () => {
  const service = createRunService(() => {}, () => ({}), fakeWorktrees([record({ state: "applied" })]));
  assert.throws(() => service.start(project, {
    providerId: "opencode", prompt: "Continue it", mode: "code", edit: true, worktreeId: "wt-1",
  }), /no longer available/);
  await service.shutdown();
});
