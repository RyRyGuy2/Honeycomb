import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const page = await readFile(new URL("../src/renderer/index.html", import.meta.url), "utf8");
const smart = await readFile(new URL("../src/renderer/smart.ts", import.meta.url), "utf8");
const view = await readFile(new URL("../src/renderer/activity-view.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/main/index.ts", import.meta.url), "utf8");

test("the right panel offers Live activity and Freebuff sessions modes", () => {
  assert.match(page, /id="terminal-mode-activity"[^>]*role="tab"[^>]*aria-controls="activity-panel"/);
  assert.match(page, /id="terminal-mode-terminal"[^>]*role="tab"[^>]*aria-controls="freebuff-terminal-panel-body"/);
  assert.match(page, /id="activity-panel"[^>]*role="tabpanel"/);
  assert.match(page, /id="freebuff-terminal-panel-body"[^>]*role="tabpanel"[^>]*hidden/);
  // Existing interactive Freebuff controls stay inside the shared panel.
  for (const id of ["freebuff-terminal-tabs", "freebuff-terminal-screens", "freebuff-terminal-status", "terminal-copy-model", "terminal-copy-task"]) {
    assert.ok(page.includes(`id="${id}"`), `missing ${id}`);
  }
});

test("the activity panel has a real log, run selector, status and truthful notes", () => {
  assert.match(page, /id="activity-run-select"/);
  assert.match(page, /id="activity-status"[^>]*role="status"/);
  assert.match(page, /id="activity-log"[^>]*role="log"/);
  assert.match(page, /id="activity-capability"/);
  assert.match(page, /id="activity-empty"/);
  assert.match(page, /id="activity-trimmed"/);
});

test("provider activity is rendered as plain text from shared support helpers", () => {
  assert.match(view, /from "\.\.\/shared\/activity\.js"/);
  assert.match(view, /activitySupport\(run\.providerId\)/);
  assert.match(view, /activityText\(/);
  assert.match(view, /textContent =/);
  assert.doesNotMatch(view, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(view, /activityEntries\(run\)/);
  assert.match(view, /scrollHeight - log\.scrollTop - log\.clientHeight/);
});

test("the panel follows the selected chat run by run ID and keeps explicit run selection", () => {
  assert.match(smart, /followRun\(runId: string \| undefined\) \{ activityView\.followRun\(runId\); \}/);
  assert.match(smart, /refreshActivity\(\) \{ activityView\.refresh\(\); \}/);
  const app = main;
  assert.ok(app.includes('"/activity-view.js"'));
  assert.ok(app.includes('"/shared/activity.js"'));
  const appSource = smart;
  assert.match(appSource, /getRun: \(id\) => id \? \[\.\.\.sources\.runs\(\)\]\.find\(\(run\) => run\.id === id\)/);
});

test("panel mode switching keeps Freebuff pending-handoff protection", () => {
  assert.match(smart, /applyPanelMode\(mode: "activity" \| "terminal"\)/);
  assert.match(smart, /elem\("terminal-mode-activity"\)/);
  assert.match(smart, /elem\("terminal-mode-terminal"\)/);
  assert.match(smart, /sessionPending/);
  assert.match(smart, /A Freebuff handoff is still active/);
});

test("activity view and shared capability helpers describe events honestly", async () => {
  const { describeActivityEvent, activityStatusLabel } = await import("../dist/renderer/activity-view.js");
  const { activitySupport, activityText, activityStateLabel } = await import("../dist/shared/activity.js");

  assert.equal(activityStatusLabel("running"), "Running");
  assert.equal(activitySupport("codex").detail, "tools");
  assert.equal(activitySupport("kilo").detail, "lifecycle");
  assert.match(activitySupport("chat:ollama").note, /Tool activity is unavailable/);

  const tool = describeActivityEvent({
    type: "tool_call", text: "Codex command started.", tool: "command", state: "started", detail: "npm test",
    runId: "run-1", sequence: 2, at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(tool.kind, "command · started");
  assert.match(tool.text, /npm test/);

  const failed = describeActivityEvent({
    type: "tool_result", text: "OpenCode read failed.", tool: "read", state: "failed",
    runId: "run-1", sequence: 3, at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(failed.kind, "read · failed");
  assert.equal(failed.state, "failed");

  const answer = describeActivityEvent({
    type: "message", text: "Answer text", runId: "run-1", sequence: 4, at: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(answer.kind, "Answer");

  assert.equal(activityStateLabel(undefined, "call"), "started");
  assert.equal(activityStateLabel("awaiting-approval", "call"), "waiting for approval");
  assert.equal(activityText("\u001b[31mred\u001b[0m\u0000"), "red");
  assert.match(activityText("x".repeat(50), 10), /truncated/);
});
