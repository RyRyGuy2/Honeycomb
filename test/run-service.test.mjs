import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunService } from "../dist/service/runs.js";

function controlledService(maxActiveRuns, maxRunsPerProvider) {
  const pending = new Map();
  const service = createRunService(() => {}, undefined, undefined, (id) => ["copilot-web", "windows-copilot"].includes(id) ? {
    id, name: "Test chat",
    stream(run, _messages, signal) {
      return new Promise((resolve) => {
        pending.set(run.id, resolve);
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", resolve, { once: true });
      });
    },
  } : undefined, maxActiveRuns === undefined ? undefined : { maxActiveRuns, maxRunsPerProvider });
  return { service, pending };
}

const request = { providerId: "copilot-web", mode: "chat", prompt: "Hello" };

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
  service.restore([{ id: "previous", providerId: "copilot-web", providerName: "Test chat", prompt: "Earlier",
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
  const otherProvider = service.schedule(undefined, { ...request, providerId: "windows-copilot", prompt: "Third" });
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
  const eligible = service.schedule(undefined, { ...request, providerId: "windows-copilot" });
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
