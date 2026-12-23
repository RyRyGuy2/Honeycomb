import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunNotices } from "../dist/service/run-notices.js";

const ids = (runs) => runs.map((run) => run.runId);
const run = (runId, status, waitingReason) => ({ runId, status, ...(waitingReason && { waitingReason }) });

test("runs from before the app opened are not announced, and later changes are announced once", () => {
  const notices = createRunNotices();
  assert.deepEqual(notices([run("old", "completed"), run("active", "running")]), []);
  assert.deepEqual(ids(notices([run("old", "completed"), run("active", "completed")])), ["active"]);
  assert.deepEqual(notices([run("old", "completed"), run("active", "completed")]), []);
});

test("a run that starts and finishes between two checks is announced", () => {
  const notices = createRunNotices();
  notices([]);
  assert.deepEqual(ids(notices([run("quick", "failed")])), ["quick"]);
});

test("a repeated wait for the same reason is announced once, and cancelling is not announced", () => {
  const notices = createRunNotices();
  notices([run("a", "running")]);
  assert.equal(notices([run("a", "waiting", "quota reset")]).length, 1);
  assert.equal(notices([run("a", "running")]).length, 0);
  assert.equal(notices([run("a", "waiting", "quota reset")]).length, 0);
  assert.equal(notices([run("a", "waiting", "authorization")]).length, 1);
  assert.equal(notices([run("a", "cancelled")]).length, 0);
});
