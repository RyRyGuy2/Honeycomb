import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { mergeOpenCodeModels } from "../dist/providers/opencode-models.js";
import { codexQuotaWindows, openCodeGoQuotaWindows, remainingPercent } from "../dist/service/connector-quota.js";
import { createModelSubmissionDetector } from "../dist/service/freebuff-session.js";
import { freebuffDirective, parseSmartSettings, smartCandidates } from "../dist/service/smart-routing.js";
import { createSmartWorkflows } from "../dist/service/smart-workflow.js";

const connector = (id, ...models) => ({
  connector: id, catalog: {
    selected: models[0],
    models: models.map((id) => ({ id, name: id, available: true, online: false, efforts: ["low", "medium", "high"] })),
  },
});
const catalog = [
  connector("opencode", "opencode-go/fast-flash"),
  connector("codex", "codex-max"),
  connector("freebuff", "Freebuff Pro"),
];
const task = (fields = {}) => ({
  action: "delegate", title: "Gather evidence", prompt: "Inspect the evidence", strength: "coding",
  mode: "chat", edit: false, model: "", effort: "", reason: "", inputs: [], ...fields,
});
const request = { goal: "Resolve the reported issue", access: "chat",
  orchestrator: { connector: "opencode", model: "opencode-go/fast-flash", effort: "" },
};

function state(fields = {}) {
  return { access: "chat", settings: parseSmartSettings({ agentControl: 2 }), freebuffDirective: "default", ...fields };
}

function quota(id, remaining) {
  return { connector: id, status: "available", windows: [{
    id: id === "codex" ? "codex:primary" : "opencode-go:rolling",
    remaining, unit: "percent", resetsAt: Date.now() + 300_000,
  }] };
}

test("normalizes rate limits per window and keeps shared OpenCode quota scoped to Go models", () => {
  const window = { usedPercent: 32, windowDurationMins: 60, resetsAt: 1900000000 };
  assert.deepEqual(codexQuotaWindows({ rateLimits: { primary: window } }), [{
    id: "codex:primary", label: "Codex", remaining: 68, unit: "percent", durationMinutes: 60, resetsAt: 1900000000000,
  }]);
  const usage = {
    rolling: { status: "ok", percent: 10, resetsAt: "2030-01-01T12:00:00.000Z" },
    weekly: { status: "rate-limited", percent: 98, resetsAt: "2030-01-07T00:00:00.000Z" },
  };
  const snapshot = { connector: "opencode", status: "available", windows: openCodeGoQuotaWindows({ usage }) };
  const now = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(remainingPercent(snapshot, "opencode-go/fast-flash", now), 0);
  assert.equal(remainingPercent(snapshot, "anthropic/sonnet", now), undefined);
  assert.equal(remainingPercent({ ...snapshot, status: "stale" }, "opencode-go/fast-flash", now), undefined);
});

test("prefers OpenCode when capable, escalates for deep reasoning, and keeps explicit exclusions", () => {
  assert.equal(smartCandidates(state(), catalog, task())[0].connector, "opencode");
  assert.equal(smartCandidates(state(), catalog, task({ strength: "deep" }))[0].connector, "codex");
  const exhausted = [{ ...catalog[0], quota: quota("opencode", 0) }, ...catalog.slice(1)];
  assert.equal(smartCandidates(state(), exhausted, task())[0].connector, "codex");
  assert.equal(freebuffDirective("Use a strong model, but NO Freebuff"), "exclude");
  assert.deepEqual(smartCandidates(state({ freebuffDirective: "exclude" }), exhausted, task()).map(({ connector }) => connector), ["codex"]);
  assert.equal(smartCandidates(state({ freebuffDirective: "request" }), catalog, task())[0].connector, "freebuff");
  assert.deepEqual(smartCandidates(state({ access: "review" }), catalog, task({ mode: "code", edit: true })), []);
  assert.deepEqual(smartCandidates(state({ access: "review" }), catalog.slice(2), task({ mode: "code" })), []);
});

test("copies the Freebuff prompt only on the Enter submitting /model", () => {
  const input = createModelSubmissionDetector();
  assert.equal(input("login", false), false);
  assert.equal(input("\r", true), false);
  assert.equal(input("\x1b[200~/model\x1b[201~", false), false);
  assert.equal(input("\r", true), true);
  assert.equal(input("/model", false), false);
  assert.equal(input("\r", true), false);
  const pasted = createModelSubmissionDetector();
  assert.equal(pasted("/model\r", false), false);
  assert.equal(pasted("\r", true), false);
});

test("prefers an advertised free model when capable and preserves stronger models for harder work", () => {
  const opencode = connector("opencode");
  opencode.catalog.models = mergeOpenCodeModels("opencode/fast-flash\nopencode/pro", { data: [
    { id: "fast-flash", cost: { text: { input: { price: 0 }, output: { price: 0 } } } },
    { id: "pro", cost: { text: { input: { price: 3 }, output: { price: 10 } } } },
  ] });
  opencode.catalog.selected = "opencode/pro";
  const entries = [opencode, ...catalog.slice(1)];
  const settings = parseSmartSettings({ order: ["codex", "opencode"] });
  assert.equal(smartCandidates(state({ settings }), entries, task({ finishWithReply: true }))[0].model, "opencode/fast-flash");
  assert.equal(smartCandidates(state({ settings }), entries, task({ strength: "deep" }))[0].connector, "codex");
  const override = parseSmartSettings({ strengths: [{ connector: "codex", model: "codex-max", strengths: [], billing: "free" }],
    order: ["codex", "opencode"] });
  assert.equal(smartCandidates(state({ settings: override }), entries, task())[0].model, "codex-max");
});

test("quota fallback recognizes separate providers behind the OpenCode CLI", () => {
  const flint = "opencode/flint-40b-free";
  const opencode = connector("opencode", flint, "opencode/big-pickle", "anthropic/sonnet", "opencode-go/fast-flash");
  opencode.catalog.models[1].price = { input: 0, output: 0 };
  opencode.quota = quota("opencode", 0);
  const routing = { quotaLimited: new Set([`opencode:${flint}`]) };
  const settings = parseSmartSettings({ allowOverage: true });

  assert.deepEqual(smartCandidates(state({ settings }), [opencode], task(), routing).map(({ model }) => model), [
    "anthropic/sonnet", "opencode/big-pickle", "opencode-go/fast-flash",
  ]);
});

function service(replies, entries = catalog, slots = { allowed: true }) {
  const requests = [];
  const saved = [];
  const notifications = [];
  const switches = [];
  const history = new Map();
  let busy = false;
  const smart = createSmartWorkflows({
    runs: {
      hasActiveRun: () => busy,
      start(folder, request) {
        assert.equal(busy, false);
        busy = true;
        requests.push({ ...request, folder });
        return String(requests.length);
      },
      async waitForRun(id) {
        await setImmediate();
        busy = false;
        const reply = replies.shift();
        assert.ok(reply);
        const run = { status: "completed", usage: { inputTokens: 10 }, events: [
          { type: "message", text: typeof reply === "string" ? reply : JSON.stringify(reply) },
        ], ...reply?.run };
        history.set(id, run);
        return run;
      },
      stop() {},
      runById: (id) => history.get(id),
    },
    async available() { return entries; },
    canStart: () => slots.allowed,
    async save(runs) { saved.push(structuredClone(runs)); return true; },
    publish() {},
    notify: ({ id }) => notifications.push(id),
    notifyOrchestratorSwitch: (run, from, to) => switches.push({ id: run.id, from, to }),
    async inspectChanges() { return "modified app.ts"; },
  });
  return { smart, requests, saved, notifications, switches };
}

async function waitFor(predicate) {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  assert.fail("The workflow did not transition.");
}

test("uses chat context, repairs malformed decisions, and adapts the next model to worker results", async () => {
  const { smart, requests } = service([
    "invalid draft", task(), "Import parsing is the bottleneck",
    task({ title: "Analyze parser design", strength: "deep", inputs: ["step-1"] }), "Reviewed cross-module behavior",
    { action: "finish", reply: "The parsing strategy needs a bounded cache." },
  ]);
  const id = smart.start(request, undefined, '[{"user":"This runs on Windows"}]', parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(smart.find(id).smart.reply, "The parsing strategy needs a bounded cache.");
  assert.deepEqual(smart.find(id).definition.steps.map(({ providerId }) => providerId), ["opencode", "codex"]);
  assert.match(requests[0].prompt, /This runs on Windows/);
  assert.match(requests[1].prompt, /invalid JSON/);
  assert.match(requests[3].prompt, /Import parsing is the bottleneck/);
  assert.match(requests[4].prompt, /Import parsing is the bottleneck/);
  assert.equal(smart.find(id).usage.inputTokens, 60);
});

test("the composer selection controls the orchestrator while worker routing stays independent", async () => {
  const { smart, requests } = service([task(), "Verified", { action: "finish", reply: "Done." }]);
  const orchestrator = { connector: "codex", model: "codex-max", effort: "high" };
  const id = smart.start({ ...request, orchestrator }, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.deepEqual(requests.map(({ providerId, modelOverride, effort }) => [providerId, modelOverride, effort]), [
    ["codex", "codex-max", "high"], ["opencode", "opencode-go/fast-flash", "medium"], ["codex", "codex-max", "high"],
  ]);
});

test("a straightforward edit returns the worker's verified reply without another orchestrator call", async () => {
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }), "Added the icon. Typecheck passed."]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Test", path: "C:/test" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].edit, true);
  assert.match(requests[1].prompt, /Complete and verify the whole task/);
  assert.equal(smart.find(id).smart.reply, "Added the icon. Typecheck passed.");
  assert.equal(smart.find(id).smart.replyFrom, "opencode");
});

test("switches both orchestrator and worker away from a connector that reports a rate limit", async () => {
  const { smart, requests, switches } = service([
    { run: { status: "failed", events: [{ type: "error", text: "Provider rate limit reached." }] } },
    task(), "The logs confirmed the issue.", { action: "finish", reply: "Evidence confirmed." },
  ]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.deepEqual(requests.map(({ providerId }) => providerId), ["opencode", "codex", "codex", "codex"]);
  assert.deepEqual(switches.map(({ from, to }) => [from.connector, to.connector]), [["opencode", "codex"]]);
});

test("a model-specific free usage limit falls back to another model on the same connector", async () => {
  const onlyOpenCode = [connector("opencode", "opencode/flint-40b-free", "opencode/big-pickle")];
  const { smart, requests, switches } = service([
    { run: { status: "failed", events: [{ type: "error", text: "Free usage limit reached. Switch models or subscribe." }] } },
    task(), "The repository uses a main process, renderer and services.", { action: "finish", reply: "Explained." },
  ], onlyOpenCode);
  const id = smart.start({ ...request, goal: "Use flint 40b free to explain the repo",
    orchestrator: { connector: "opencode", model: "opencode/flint-40b-free", effort: "" } },
  undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests[0].modelOverride, "opencode/flint-40b-free");
  assert.equal(requests[1].modelOverride, "opencode/big-pickle");
  assert.deepEqual(switches.map(({ from, to }) => [from.model, to.model]), [["opencode/flint-40b-free", "opencode/big-pickle"]]);
  assert.equal(smart.find(id).smart.reply, "Explained.");
});

test("Smart prefers another backend for both planning and work after an OpenCode free usage limit", async () => {
  const flint = "opencode/flint-40b-free";
  const free = connector("opencode", flint, "opencode/beam-free", "opencode/big-pickle");
  for (const model of free.catalog.models) model.price = { input: 0, output: 0 };
  const entries = [free, catalog[1]];
  const limit = { run: { status: "failed", events: [{ type: "error", text: "Internal error: Free usage limit reached. Switch models." }] } };
  const instruction = task({ finishWithReply: true });
  const selection = { ...request, orchestrator: { connector: "opencode", model: flint, effort: "" } };
  const settings = parseSmartSettings({ agentControl: 2 });

  const preview = service([limit, instruction], entries);
  const plan = await preview.smart.preview(selection, undefined, "[]", settings);
  assert.equal(plan.orchestrator.connector, "codex");
  assert.equal(plan.choice.connector, "codex");
  assert.deepEqual(preview.requests.map(({ providerId }) => providerId), ["opencode", "codex"]);
  assert.equal(preview.smart.history().length, 0);

  const run = service([limit, instruction, "Verified."], entries);
  const id = run.smart.start(selection, undefined, "[]", settings);
  await waitFor(() => run.smart.find(id)?.status === "completed");
  assert.deepEqual(run.requests.map(({ providerId }) => providerId), ["opencode", "codex", "codex"]);
  assert.equal(run.smart.find(id).smart.reply, "Verified.");
});

test("orchestrator failover carries forward completed results and skips known exhausted quota", async () => {
  const { smart, requests, switches } = service([
    task(), "The composer is shared across two screens.",
    { run: { status: "failed", events: [{ type: "error", text: "You've hit your usage limit." }] } },
    { action: "finish", reply: "Both screens are covered." },
  ]);
  const orchestrator = { connector: "codex", model: "codex-max", effort: "high" };
  const id = smart.start({ ...request, orchestrator }, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.match(requests[3].prompt, /shared across two screens/);
  assert.equal(requests[3].providerId, "opencode");
  assert.equal(switches.length, 1);
  assert.deepEqual(smart.find(id).smart.orchestratorSwitches[0], { from: switches[0].from, to: switches[0].to });

  const exhausted = service([{ action: "finish", reply: "Done." }],
    [catalog[0], { ...catalog[1], quota: quota("codex", 0) }]);
  const fallback = exhausted.smart.start({ ...request, orchestrator }, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => exhausted.smart.find(fallback)?.status === "completed");
  assert.deepEqual(exhausted.requests.map(({ providerId }) => providerId), ["opencode"]);
  assert.equal(exhausted.switches.length, 1);
});

test("parks a Freebuff handoff across restart without sending another notification", async () => {
  const slots = { allowed: true };
  const first = service([task()], catalog, slots);
  const id = first.smart.start({ ...request, goal: "Use Freebuff to investigate" }, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => !first.smart.busy() && first.notifications.length === 1);
  assert.equal(first.smart.pendingFreebuff(id).step.providerId, "freebuff");
  const second = service([{ action: "finish", reply: "Combined the manual findings." }], catalog, slots);
  second.smart.restore(first.saved.at(-1));
  assert.equal(second.smart.busy(), false);
  assert.deepEqual(second.notifications, []);
  slots.allowed = false;
  second.smart.replyFreebuff(id, "Manual findings", "Freebuff model");
  assert.equal(second.smart.find(id).status, "waiting");
  assert.equal(second.smart.find(id).smart.pending, undefined);
  slots.allowed = true;
  second.smart.resume(id);
  await waitFor(() => second.smart.find(id)?.status === "completed");
  assert.match(second.requests[0].prompt, /Manual findings/);
  assert.equal(second.smart.find(id).steps[0].detail, "Model used: Freebuff model");
  assert.deepEqual(second.notifications, []);
});

test("uses one worktree and supplies partial-change evidence before another edit", async () => {
  const project = { name: "Project", path: "C:/example" };
  const worktree = { id: "shared", path: "C:/tree", state: "active" };
  const { smart, requests } = service([
    task({ mode: "code", edit: true }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Test run failed" }] } },
    task({ mode: "code", edit: true, inputs: ["step-1"] }),
    { run: { worktree } },
    { action: "finish", reply: "Repaired the remaining failure." },
  ]);
  const id = smart.start({ ...request, access: "edit" }, project, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests[3].worktreeId, "shared");
  assert.match(requests[2].prompt, /Partial changes: modified app.ts/);
  assert.match(requests[3].prompt, /Partial changes: modified app.ts/);
});


test("follow-up during a direct worker reaches the next decision instead of being lost", async () => {
  const { smart, requests } = service([
    task({ finishWithReply: true }), "Original work done",
    { action: "finish", reply: "Follow-up addressed" },
  ]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => requests.length === 2);
  smart.message(id, "Also explain the tests. No Freebuff.");
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(smart.find(id).smart.reply, "Follow-up addressed");
  assert.match(requests[2].prompt, /Also explain the tests/);
  assert.equal(smart.find(id).smart.freebuffDirective, "exclude");
  assert.equal(smart.find(id).smart.messages.length, 1);
  assert.equal(smart.find(id).smart.messages.length, 1);
});

test("a finished Smart workflow continues with its prior results and worktree", async () => {
  const worktree = { id: "shared", path: "C:/tree", state: "active" };
  const { smart, requests } = service([
    task({ mode: "code", edit: true, finishWithReply: true }),
    { run: { worktree, events: [{ type: "message", text: "First edit done" }] } },
    task({ mode: "code", edit: true, finishWithReply: true, inputs: ["step-1"] }), "Second edit done",
  ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  smart.message(id, "Also fix the tests");
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(smart.find(id).smart.reply, "Second edit done");
  assert.equal(requests[3].worktreeId, "shared");
  assert.match(requests[2].prompt, /First edit done/);
  assert.match(requests[2].prompt, /Also fix the tests/);
  assert.equal(smart.find(id).steps.length, 2);
});

test("continuation supplies the prior direct answer to the coordinator", async () => {
  const { smart, requests } = service([{ action: "finish", reply: "Original answer" }, { action: "finish", reply: "Follow-up answer" }]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  smart.message(id, "Explain further");
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.match(requests[1].prompt, /Original answer/);
  assert.match(requests[1].prompt, /Explain further/);
  assert.equal(smart.find(id).smart.reply, "Follow-up answer");
});

test("an unavailable approved worker asks for a new choice without proposing repeatedly", async () => {
  const entries = [...catalog];
  const { smart, requests } = service([task()], entries);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  entries.splice(0, 1);
  await smart.answer(id, "Select worker 0");
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.match(smart.find(id).smart.pending.question, /unavailable or out of usage/i);
  assert.equal(requests.length, 1);
  assert.equal(smart.find(id).steps.length, 0);
});

test("a failed unavailable worker is not proposed again and its error remains visible", async () => {
  const { smart, requests } = service([
    task({ mode: "code", edit: true }),
    { run: { status: "failed", events: [{ type: "error", text: "OpenCode executable not found" }] } },
    task({ mode: "code", edit: true }),
  ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  await smart.answer(id, "Select worker 0");
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.equal(smart.find(id).smart.workerOptions.find((option) => option.available).connector, "codex");
  assert.match(smart.find(id).steps[0].detail, /executable not found/);
  assert.match(requests[2].prompt, /executable not found/);
});

test("a deliberate follow-up permits retrying a previously unavailable connector", async () => {
  const { smart } = service([
    task({ mode: "code", edit: true }),
    { run: { status: "failed", events: [{ type: "error", text: "OpenCode executable not found" }] } },
    { action: "finish", reply: "Worker unavailable." }, task({ mode: "code", edit: true, finishWithReply: true }), "Reconnected and completed.",
  ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  smart.message(id, "I reconnected OpenCode; try again");
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(smart.find(id).definition.steps[1].providerId, "opencode");
  assert.match(smart.find(id).steps[0].detail, /executable not found/);
});

test("authentication failure excludes the disconnected worker from the next proposal", async () => {
  const { smart } = service([
    task({ mode: "code", edit: true }),
    { run: { status: "failed", events: [{ type: "error", text: "Authentication required: please sign in" }] } },
    task({ mode: "code", edit: true }),
  ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  await smart.answer(id, "Select worker 0");
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.equal(smart.find(id).smart.workerOptions.find((option) => option.available).connector, "codex");
  assert.match(smart.find(id).steps[0].detail, /Authentication required/);
});

test("continuation validates inherited worktrees and leaves a finished run untouched when busy", async () => {
  const slots = { allowed: true };
  const { smart } = service([{ action: "finish", reply: "Done" }], catalog, slots);
  const project = { name: "Project", path: "C:/example" };
  const worktree = { id: "shared", path: "C:/tree", state: "active" };
  const settings = parseSmartSettings(undefined);
  const id = smart.start(request, project, "[]", settings, worktree);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(smart.find(id).worktree.id, "shared");
  const before = structuredClone(smart.find(id));
  slots.allowed = false;
  assert.throws(() => smart.message(id, "Follow up"), /Finish or stop/);
  assert.deepEqual(smart.find(id), before);
  slots.allowed = true;
  for (const state of ["applied", "discarded"]) {
    assert.throws(() => smart.start(request, project, "[]", settings, { ...worktree, state }), /no longer available/);
    smart.find(id).worktree.state = state;
    assert.throws(() => smart.message(id, "Follow up"), /no longer available/);
  }
});

test("follow-up supersedes an orchestrator decision made before the message", async () => {
  const { smart, requests } = service([
    { action: "finish", reply: "Stale answer" },
    { action: "finish", reply: "Updated answer" },
  ]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => requests.length === 1);
  assert.throws(() => smart.message(id, " "), /Enter a message/);
  smart.message(id, "New requirement");
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(smart.find(id).smart.reply, "Updated answer");
  assert.match(requests[1].prompt, /New requirement/);
});


test("Smart defaults to proposing agents and launches only the approved worker", async () => {
  const settings = parseSmartSettings(undefined);
  assert.equal(settings.agentControl, 1);
  const { smart, requests } = service([task({ finishWithReply: true }), "Approved work done"]);
  const id = smart.start(request, undefined, "[]", settings);
  await waitFor(() => smart.find(id)?.status === "waiting");
  assert.equal(requests.length, 1);
  assert.ok(smart.find(id).smart.proposedTask);
  assert.match(smart.find(id).smart.pending.question, /do the work myself, or delegate/);
  await smart.answer(id, "Select worker 0");
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests.length, 2);
  assert.equal(smart.find(id).smart.reply, "Approved work done");
});

test("declining a proposal does not launch its worker", async () => {
  const { smart, requests } = service([task(), { action: "finish", reply: "Direct answer" }]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting");
  smart.answer(id, "Do not launch this agent. Answer directly.");
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests.length, 2);
  assert.equal(smart.find(id).steps.length, 0);
});

test("explicit Copilot connector and model cannot be replaced by a cheaper OpenCode route", async () => {
  const entries = [...catalog, connector("github-copilot", "copilot-model")];
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }), "Built with Copilot"], entries);
  const id = smart.start({ ...request, goal: "Use github copilot copilot-model to build Snake", access: "edit" },
    { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests[1].providerId, "github-copilot");
  assert.equal(requests[1].modelOverride, "copilot-model");
});

test("new connector names and aliases bind editing workers without overriding the coordinator", async () => {
  for (const [alias, expected] of [["darce", "darce"], ["cursor", "cursor"], ["grok build", "cursor"], ["devin", "devin"], ["windsurf", "devin"]]) {
    const entries = [...catalog, connector(expected, "exact-worker-model")];
    const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }), "Done"], entries);
    const id = smart.start({ ...request, goal: `Use ${alias} exact-worker-model to build Snake`, access: "edit" },
      { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
    await waitFor(() => smart.find(id)?.status === "completed");
    assert.equal(requests[0].providerId, "opencode");
    assert.equal(requests[1].providerId, expected);
    assert.equal(requests[1].modelOverride, "exact-worker-model");
  }
});

test("incidental alias mentions do not select a provider", async () => {
  const entries = [...catalog, connector("cursor", "cursor-model"), connector("devin", "devin-model")];
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }), "Done"], entries);
  const id = smart.start({ ...request, goal: "Build Snake with controls inspired by Grok and Windsurf", access: "edit" },
    { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "completed");
  assert.equal(requests[1].providerId, "opencode");
});

test("an explicit exhausted route offers alternatives instead of silently replacing it", async () => {
  const entries = [catalog[0], { ...catalog[1], quota: quota("codex", 0) }];
  const { smart, requests } = service([task({ connector: "codex", model: "codex-max" })], entries);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.equal(requests.length, 1);
  assert.ok(smart.find(id).smart.workerOptions.some((option) => option.connector === "opencode" && option.available));
  assert.equal(smart.find(id).smart.workerOptions.find((option) => option.connector === "codex").available, false);
});

test("do it myself launches the current orchestrator model with the task's project access", async () => {
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }), "Completed myself"]);
  const id = smart.start({ ...request, access: "edit", orchestrator: { connector: "codex", model: "codex-max", effort: "high" } },
    { name: "Project", path: "C:/example" }, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  const index = smart.find(id).smart.workerOptions.findIndex((option) => option.self);
  assert.ok(index >= 0);
  await smart.answer(id, `Select worker ${index}`);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(requests[1].providerId, "codex");
  assert.equal(requests[1].modelOverride, "codex-max");
  assert.equal(requests[1].edit, true);
});

test("Copilot's soft daily pacing excludes automatic selection but permits an explicit override", () => {
  const entry = connector("github-copilot", "copilot-model");
  entry.quota = { connector: "github-copilot", status: "available", windows: [{ id: "local-budget:0", unit: "percent", remaining: 0, soft: true }] };
  assert.equal(smartCandidates(state(), [entry], task()).length, 0);
  assert.equal(smartCandidates(state(), [entry], task({ connector: "github-copilot", model: "copilot-model" }))[0].model, "copilot-model");
});

test("mid-task exhaustion pauses even in automatic mode, preserves the worktree and resumes the selected route", async () => {
  const worktree = { id: "partial", path: "C:/partial", state: "active" };
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "Usage limit reached" }] } }, "Finished partial work" ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.equal(requests.length, 2);
  assert.match(smart.find(id).smart.pending.question, /ran out of usage/);
  const index = smart.find(id).smart.workerOptions.findIndex((option) => option.connector === "codex" && option.available);
  await smart.answer(id, `Select worker ${index}`);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(requests[2].providerId, "codex");
  assert.equal(requests[2].worktreeId, "partial");
  assert.match(requests[2].prompt, /Inspect existing changes/);
});

test("structured selections log route names and never leak worker numbers to the coordinator", async () => {
  const { smart, requests } = service([task(), "Worker result", { action: "finish", reply: "Done" }]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  const run = smart.find(id);
  smart.selectWorker(id, "codex", "codex-max", run.revision);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(requests[1].providerId, "codex");
  assert.match(requests[2].prompt, /Selected connector: codex/);
  assert.doesNotMatch(requests[2].prompt, /Select worker \d+/);
});

test("numbered selections from old pickers cannot become model instructions after restore", async () => {
  const { smart, requests } = service([{ action: "ask", reply: "Which connector?" }]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  await assert.rejects(() => smart.answer(id, "Select worker 18"), /expired/);
  assert.equal(requests.length, 1);
  assert.equal(smart.find(id).smart.pending.question, "Which connector?");
});

test("a stale structured choice cannot launch a different route", async () => {
  const { smart, requests } = service([task()]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.throws(() => smart.selectWorker(id, "codex", "codex-max", smart.find(id).revision - 1), /choices changed/);
  assert.throws(() => smart.selectWorker(id, "codex", "not-a-model", smart.find(id).revision), /unavailable/);
  assert.equal(requests.length, 1);
});

test("runtime limits offer continuation on the saved worktree without claiming quota exhaustion", async () => {
  const worktree = { id: "timeout-tree", path: "C:/timeout-tree", state: "active" };
  const { smart, requests } = service([task({ mode: "code", edit: true, finishWithReply: true }),
    { run: { status: "failed", worktree, events: [{ type: "error", text: "The run reached its five-minute limit." }] } }, "Finished" ]);
  const id = smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings({ agentControl: 2, workerTimeoutMs: 300000 }));
  await waitFor(() => smart.find(id)?.status === "waiting" && !smart.busy());
  assert.match(smart.find(id).smart.pending.question, /not a provider usage limit/);
  assert.ok(smart.find(id).smart.workerOptions.find((choice) => choice.connector === "opencode").available);
  smart.selectWorker(id, "opencode", "opencode-go/fast-flash", smart.find(id).revision);
  await waitFor(() => smart.find(id)?.status === "completed" && !smart.busy());
  assert.equal(requests[2].worktreeId, "timeout-tree");
  assert.match(requests[2].prompt, /Inspect existing changes/);
  assert.doesNotMatch(requests[2].prompt, /Select worker \d+/);
});

test("restoring an orphaned worker-number question recovers provider choices and partial work", async () => {
  const first = service([task({ mode: "code", edit: true })]);
  const id = first.smart.start({ ...request, access: "edit" }, { name: "Project", path: "C:/example" }, "[]", parseSmartSettings(undefined));
  await waitFor(() => first.smart.find(id)?.status === "waiting" && !first.smart.busy());
  const saved = structuredClone(first.smart.find(id));
  saved.worktree = { id: "recovered", path: "C:/recovered", state: "active" };
  delete saved.smart.proposedTask;
  delete saved.smart.workerOptions;
  saved.smart.answer = "Answer: Select worker 18";
  saved.smart.pending = { kind: "question", question: "Which connector and model does worker 18 refer to?" };
  const restored = service([]);
  restored.smart.restore([saved]);
  assert.match(restored.smart.find(id).smart.proposedTask.prompt, /Inspect and preserve existing changes/);
  assert.doesNotMatch(restored.smart.find(id).smart.answer, /Select worker 18/);
  assert.equal(restored.smart.find(id).worktree.id, "recovered");
  await restored.smart.answer(id, "Refresh worker options");
  assert.ok(restored.smart.find(id).smart.workerOptions.length);
  assert.equal(restored.requests.length, 0);
});

test("a saved routing policy keeps its order and rotates a worker without a prompt", async () => {
  const policy = {
    schemaVersion: 1, id: "default", revision: 1, name: "Default policy",
    workerRoutes: ["opencode/opencode-go/fast-flash", "codex/codex-max"],
    coordinatorRoutes: ["codex/codex-max", "opencode/opencode-go/fast-flash"],
    fallback: "cross-model", allowedBilling: ["free", "included", "metered", "unknown"],
  };
  const { smart, requests } = service([
    task(), { run: { status: "failed", events: [{ type: "error", text: "You've hit your usage limit." }] } },
    "Verified.", { action: "finish", reply: "Done." },
  ]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 2, routingPolicy: policy }));
  await waitFor(() => smart.find(id)?.status === "completed");
  // The policy order decides the worker, a quota failure rotates to the next route, and no question is asked.
  assert.deepEqual(requests.map(({ providerId, modelOverride }) => [providerId, modelOverride]), [
    ["opencode", "opencode-go/fast-flash"], ["opencode", "opencode-go/fast-flash"],
    ["codex", "codex-max"], ["codex", "codex-max"],
  ]);
  assert.equal(smart.find(id).smart.pending, undefined);
  assert.equal(smart.find(id).steps.length, 2);
  assert.equal(smart.find(id).smart.reply, "Done.");
});

test("disabled agents cannot launch workers and direct answers need no approval", async () => {
  const { smart, requests } = service([task()]);
  const id = smart.start(request, undefined, "[]", parseSmartSettings({ agentControl: 0 }));
  await waitFor(() => smart.find(id)?.status === "waiting");
  assert.equal(requests.length, 1);
  assert.equal(smart.find(id).smart.proposedTask, undefined);
  assert.match(smart.find(id).smart.pending.question, /disabled/);
  const direct = service([{ action: "finish", reply: "Hello" }]);
  const directId = direct.smart.start(request, undefined, "[]", parseSmartSettings(undefined));
  await waitFor(() => direct.smart.find(directId)?.status === "completed");
  assert.equal(direct.requests.length, 1);
});
