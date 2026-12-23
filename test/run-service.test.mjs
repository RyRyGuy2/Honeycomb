import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunService } from "../dist/service/runs.js";

function controlledService(maxActiveRuns, maxRunsPerProvider, parallelRuns) {
  const pending = new Map();
  const service = createRunService(() => {}, undefined, undefined, (id) => typeof id === "string" && id.startsWith("chat:") ? {
    id, name: "Test chat",
    stream(run, _messages, signal) {
      return new Promise((resolve) => {
        pending.set(run.id, resolve);
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", resolve, { once: true });
      });
    },
  } : undefined, {
    ...(maxActiveRuns === undefined ? {} : { maxActiveRuns, maxRunsPerProvider }),
    ...(parallelRuns === undefined ? {} : { parallelRuns }),
  });
  return { service, pending };
}

const request = { providerId: "chat:test", mode: "chat", prompt: "Hello" };

test("the default admission limit preserves one active turn", async () => {
  const { service } = controlledService();
  const id = service.start(undefined, request);
  assert.throws(() => service.start(undefined, request), /active run/);
  await assert.rejects(service.deleteChat(id, async () => true), /Stop the run/);
  const completed = service.waitForRun(id);
  service.stop(id);
  assert.equal((await completed).status, "cancelled");
  assert.equal(service.hasActiveRun(), false);
  await service.shutdown();
});

test("parallel turns stop independently and retain the remaining admission slot", async () => {
  const { service, pending } = controlledService(2);
  const first = service.start(undefined, request);
  const second = service.start(undefined, { ...request, prompt: "Other chat" });
  assert.throws(() => service.start(undefined, request), /active run/);
  const firstDone = service.waitForRun(first);
  const secondDone = service.waitForRun(second);
  service.stop(first);
  assert.equal((await firstDone).status, "cancelled");
  assert.equal(service.runById(second).status, "running");
  assert.equal(service.hasActiveRun(), true);
  const third = service.start(undefined, { ...request, prompt: "Third chat" });
  pending.get(second)();
  assert.equal((await secondDone).status, "completed");
  assert.equal(service.runById(third).status, "running");
  await service.shutdown();
  assert.equal((await service.waitForRun(third)).status, "cancelled");
  assert.equal(service.hasActiveRun(), false);
});

test("a conversation cannot have simultaneous turns or be deleted while active", async () => {
  const { service, pending } = controlledService(2);
  const first = service.start(undefined, request);
  pending.get(first)();
  await service.waitForRun(first);
  const followUp = service.start(undefined, { ...request, conversationId: first, prompt: "Follow up" });
  assert.throws(() => service.start(undefined, { ...request, conversationId: first }), /chat.*active|active.*chat/i);
  await assert.rejects(service.deleteChat(first, async () => true), /Stop the run/);
  const other = service.start(undefined, { ...request, prompt: "Other chat" });
  await service.shutdown();
  assert.equal(service.runById(followUp).status, "cancelled");
  assert.equal(service.runById(other).status, "cancelled");
  assert.throws(() => service.start(undefined, request), /closing/);
});

test("Code runs remain exclusive even when the internal limit is raised", async () => {
  const project = { name: "Example", path: process.cwd() };
  const code = { providerId: "opencode", mode: "code", prompt: "Inspect" };
  const { service } = controlledService(2);
  const chatId = service.start(undefined, request);
  assert.throws(() => service.start(project, code), /active run/);
  service.stop(chatId);
  await service.waitForRun(chatId);
  service.start(project, code);
  assert.throws(() => service.start(undefined, request), /active run/);
  await service.shutdown();
});

test("restored unfinished runs are interrupted and never become active", () => {
  const { service } = controlledService();
  service.restore([{ id: "previous", providerId: "chat:test", providerName: "Test chat", prompt: "Earlier",
    mode: "chat", startedAt: "2026-01-01T00:00:00.000Z", status: "running", events: [], usage: {}, revision: 1 }]);
  const run = service.runById("previous");
  assert.equal(run.status, "failed");
  assert.match(run.events.at(-1).text, /app closed/);
  assert.equal(service.hasActiveRun(), false);
});

test("queued runs observe provider limits and FIFO admission", async () => {
  const { service } = controlledService(2, 1);
  const first = service.start(undefined, request);
  const sameProvider = service.schedule(undefined, { ...request, prompt: "Second" });
  const otherProvider = service.schedule(undefined, { ...request, providerId: "chat:other", prompt: "Third" });
  assert.equal(service.history().length, 1, "a later request cannot bypass the first queued request");
  assert.throws(() => service.start(undefined, request), /queued runs/);
  service.stop(first);
  await service.waitForRun(first);
  const [second, third] = await Promise.all([sameProvider, otherProvider]);
  assert.equal(service.runById(second).status, "running");
  assert.equal(service.runById(third).status, "running");
  await service.shutdown();
});

test("queued cancellation and shutdown never start waiting runs", async () => {
  const { service } = controlledService(1);
  const first = service.start(undefined, request);
  const controller = new AbortController();
  const cancelled = service.schedule(undefined, request, controller.signal);
  const cancelledCheck = assert.rejects(cancelled, /cancelled/);
  const closing = service.schedule(undefined, request);
  const closingCheck = assert.rejects(closing, /closing/);
  controller.abort();
  await cancelledCheck;
  await service.shutdown();
  await closingCheck;
  assert.equal(service.runById(first).status, "cancelled");
  assert.equal(service.history().length, 1);
});

test("cancelling a blocked queue head admits the next eligible provider", async () => {
  const { service } = controlledService(2, 1);
  service.start(undefined, request);
  const controller = new AbortController();
  const blocked = service.schedule(undefined, request, controller.signal);
  const blockedCheck = assert.rejects(blocked, /cancelled/);
  const eligible = service.schedule(undefined, { ...request, providerId: "chat:other" });
  assert.equal(service.history().length, 1);
  controller.abort();
  await blockedCheck;
  const second = await eligible;
  assert.equal(service.runById(second).status, "running");
  await service.shutdown();
});

test("a notice reaches a running turn and is refused once it finished", async () => {
  const { service, pending } = controlledService();
  const id = service.start(undefined, request);
  assert.equal(service.notice(id, "12% of Codex · weekly remains."), true);
  assert.equal(service.runById(id).events.at(-1).type, "notice");
  assert.match(service.runById(id).events.at(-1).text, /12%/);
  pending.get(id)();
  await service.waitForRun(id);
  assert.equal(service.notice(id, "Too late."), false);
  await service.shutdown();
});

test("a queued request keeps the task that was submitted", async () => {
  const { service } = controlledService(1);
  const first = service.start(undefined, request);
  const draft = { ...request, prompt: "Original task" };
  const queued = service.schedule(undefined, draft);
  draft.prompt = "Changed after scheduling";
  service.stop(first);
  const id = await queued;
  assert.equal(service.runById(id).prompt, "Original task");
  await service.shutdown();
});

test("graph agents overlap only when the owner raised the agent run limit", async () => {
  const { service, pending } = controlledService(undefined, undefined, () => 2);
  const graph = { ...request, graphExecutionId: "graph-1" };
  const first = service.start(undefined, graph);
  const second = service.start(undefined, { ...graph, prompt: "Second agent" });
  assert.throws(() => service.start(undefined, { ...request, prompt: "A plain chat" }), /active run/);
  assert.throws(() => service.start(undefined, { ...graph, prompt: "Third agent" }), /active run/);
  service.stop(first);
  assert.equal((await service.waitForRun(first)).status, "cancelled");
  assert.equal(service.runById(second).status, "running");
  pending.get(second)();
  assert.equal((await service.waitForRun(second)).status, "completed");
  await service.shutdown();
});

test("graph agents wait their turn until the owner raises the limit", async () => {
  const { service } = controlledService();
  const first = service.start(undefined, { ...request, graphExecutionId: "graph-1" });
  assert.throws(() => service.start(undefined, { ...request, graphExecutionId: "graph-1", prompt: "Next agent" }), /active run/);
  await service.shutdown();
  assert.equal(service.runById(first).status, "cancelled");
});

test("an unsupported agent run limit keeps one active turn and a configured one is honored", async () => {
  for (const limit of [0, 1.5, Number.NaN, 2 ** 53]) {
    const { service } = controlledService(undefined, undefined, () => limit);
    const first = service.start(undefined, { ...request, graphExecutionId: "graph-1" });
    assert.throws(() => service.start(undefined, { ...request, graphExecutionId: "graph-1", prompt: "Other" }), /active run/);
    await service.shutdown();
    assert.equal(service.runById(first).status, "cancelled");
  }
  const { service } = controlledService(undefined, undefined, () => 12);
  const graph = { ...request, graphExecutionId: "graph-1" };
  for (let index = 0; index < 12; index++) {
    service.start(undefined, { ...graph, prompt: `Agent ${index + 1}` });
  }
  assert.throws(() => service.start(undefined, { ...graph, prompt: "Extra agent" }), /active run/);
  await service.shutdown();
});

test("the owner limit admits turns above four and a raised limit wakes the queue", async () => {
  let limit = 2;
  const { service, pending } = controlledService(undefined, undefined, () => limit);
  const graph = { ...request, graphExecutionId: "graph-1" };
  const first = service.start(undefined, { ...graph, prompt: "Agent 1" });
  service.start(undefined, { ...graph, prompt: "Agent 2" });
  const queued = service.schedule(undefined, { ...graph, prompt: "Agent 3" });
  assert.equal(service.history().length, 2, "a third turn waits while the limit is two");
  limit = 8;
  service.wake();
  const third = await queued;
  assert.equal(service.runById(third).status, "running");
  assert.equal(service.history().filter((run) => run.status === "running").length, 3);
  pending.get(first)();
  await service.waitForRun(first);
  await service.shutdown();
});

test("an owner limit of eight is shared by graphs and admits one replacement per finished turn", async () => {
  const { service, pending } = controlledService(undefined, undefined, () => 8);
  const active = [];
  for (let index = 0; index < 8; index++) {
    active.push(service.start(undefined, { ...request, graphExecutionId: index < 5 ? "graph-1" : "graph-2", prompt: `Agent ${index}` }));
  }
  const queued = [1, 2].map((index) => service.schedule(undefined, { ...request, graphExecutionId: "graph-2", prompt: `Queued ${index}` }));
  assert.equal(service.history().filter((run) => run.status === "running").length, 8, "eight turns run across both graphs");
  pending.get(active[0])();
  await service.waitForRun(active[0]);
  const replacement = await queued[0];
  assert.equal(service.runById(replacement).status, "running");
  assert.equal(service.history().filter((run) => run.status === "running").length, 8);
  const waitingCheck = assert.rejects(queued[1], /closing/);
  await service.shutdown();
  await waitingCheck;
});

test("lowering the owner limit lets active turns finish before queued turns start", async () => {
  let limit = 8;
  const { service, pending } = controlledService(undefined, undefined, () => limit);
  const graph = { ...request, graphExecutionId: "graph-1" };
  const active = [];
  for (let index = 0; index < 5; index++) active.push(service.start(undefined, { ...graph, prompt: `Agent ${index}` }));
  limit = 2;
  const queued = service.schedule(undefined, { ...graph, prompt: "Waiting" });
  for (const id of active.slice(0, 3)) {
    pending.get(id)();
    await service.waitForRun(id);
  }
  assert.equal(service.history().filter((run) => run.status === "running").length, 2);
  pending.get(active[3])();
  await service.waitForRun(active[3]);
  assert.equal(service.runById(await queued).status, "running");
  await service.shutdown();
});

test("an explicit provider restriction stays below the owner limit", async () => {
  const { service } = controlledService(2, 1, () => 8);
  const graph = { ...request, graphExecutionId: "graph-1" };
  service.start(undefined, graph);
  assert.throws(() => service.start(undefined, { ...graph, prompt: "Same connector" }), /connector/);
  await service.shutdown();
});

test("Code agents wait for the running graph turns even when the limit is raised", async () => {
  const project = { name: "Example", path: process.cwd() };
  const { service } = controlledService(undefined, undefined, () => 2);
  const chat = service.start(undefined, { ...request, graphExecutionId: "graph-1" });
  assert.throws(() => service.start(project, {
    providerId: "opencode", mode: "code", prompt: "Inspect", graphExecutionId: "graph-1",
  }), /active run/);
  await service.shutdown();
  assert.equal(service.runById(chat).status, "cancelled");
});

test("a queued graph agent starts in order once a slot frees up", async () => {
  const { service } = controlledService(undefined, undefined, () => 2);
  const graph = { ...request, graphExecutionId: "graph-1" };
  const first = service.start(undefined, graph);
  const second = service.start(undefined, { ...graph, prompt: "Second agent" });
  const third = service.schedule(undefined, { ...graph, prompt: "Third agent" });
  assert.equal(service.history().length, 2, "a queued graph agent does not start early");
  service.stop(first);
  await service.waitForRun(first);
  const thirdId = await third;
  assert.equal(service.runById(thirdId).status, "running");
  assert.equal(service.runById(second).status, "running");
  await service.shutdown();
});

test("ordinary chats share the owner's limit and report capacity", async () => {
  const { service, pending } = controlledService(undefined, undefined, () => 2);
  const first = service.start(undefined, { ...request, prompt: "First chat" });
  assert.deepEqual(service.capacity(), { active: 1, limit: 2 });
  const second = service.start(undefined, { ...request, prompt: "Second chat" });
  assert.equal(service.runById(second).status, "running");
  assert.throws(() => service.start(undefined, { ...request, prompt: "Third chat" }), /active run/);
  service.stop(first);
  assert.equal((await service.waitForRun(first)).status, "cancelled");
  assert.deepEqual(service.capacity(), { active: 1, limit: 2 });
  pending.get(second)();
  assert.equal((await service.waitForRun(second)).status, "completed");
  assert.deepEqual(service.capacity(), { active: 0, limit: 2 });
  await service.shutdown();
});

test("a blocked launch leaves the scheduler's capacity untouched", async () => {
  const { service } = controlledService(2);
  assert.throws(() => service.start(undefined, { ...request, mode: "code" }), /project folder/);
  assert.deepEqual(service.capacity(), { active: 0, limit: 2 });
  await service.shutdown();
});

test("a caller that schedules read-only Code work may overlap its runs", async () => {
  const project = { name: "Example", path: process.cwd() };
  const code = { providerId: "codex", mode: "code", prompt: "Inspect the project" };
  const service = createRunService(() => {}, () => ({ executable: "/nonexistent/honeycomb-test-codex" }), undefined, undefined, {
    maxActiveRuns: 2, parallelCode: true, parallelReads: true,
  });
  const first = service.start(project, code);
  const second = service.start(project, { ...code, prompt: "Also inspect the project" });
  assert.notEqual(first, second);
  assert.equal(service.runById(first).status, "running");
  assert.equal(service.runById(second).status, "running");
  await service.shutdown();
});

test("a Code run without a leased worktree stays exclusive", async () => {
  const project = { name: "Example", path: process.cwd() };
  const code = { providerId: "codex", mode: "code", prompt: "Inspect the project" };
  // A missing executable keeps the review from starting a real connector in this checkout.
  const service = createRunService(() => {}, () => ({ executable: "/nonexistent/honeycomb-test-codex" }), undefined, undefined, {
    maxActiveRuns: 2, parallelCode: true,
  });
  const first = service.start(project, code);
  assert.equal(service.runById(first).status, "running");
  assert.throws(() => service.start(project, { ...code, prompt: "Also inspect the project" }), /active run/);
  await service.shutdown();
});

test("a removed CLI connector cannot start runs", async () => {
  const service = createRunService(() => {}, undefined, undefined, undefined, {
    isProviderAvailable: (id) => id !== "codex",
  });
  const project = { name: "Example", path: process.cwd() };
  assert.throws(() => service.start(project, { providerId: "codex", mode: "code", prompt: "Inspect" }), /removed from Honeycomb/);
  assert.throws(() => service.start(undefined, { providerId: "codex", mode: "chat", prompt: "Hello" }), /removed from Honeycomb/);
  await service.shutdown();
});
