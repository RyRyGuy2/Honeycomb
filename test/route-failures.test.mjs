import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffFor, BASE_BACKOFF_MS, decideFailure, MAX_BACKOFF_MS } from "../dist/shared/route-failures.js";

const fresh = { transientRetries: 0, maxTransientRetries: 2 };

test("a quota exhaustion blocks the whole pool and rotates, it is never retried on the same route", () => {
  assert.deepEqual(decideFailure({ text: "Free usage limit reached" }, fresh), { action: "rotate", block: "pool" });
});

test("a 429 throttle retries the same route with bounded backoff before it rotates", () => {
  assert.deepEqual(decideFailure({ status: 429 }, fresh), { action: "retry-same", backoffMs: BASE_BACKOFF_MS });
  assert.deepEqual(decideFailure({ status: 429 }, { transientRetries: 2, maxTransientRetries: 2 }),
    { action: "rotate", block: "route" });
});

test("retry-after from the provider is honored when it is sane", () => {
  assert.deepEqual(decideFailure({ status: 429, retryAfterSeconds: 7 }, fresh), { action: "retry-same", backoffMs: 7_000 });
});

test("an absurd retry-after is ignored and bounded backoff applies", () => {
  assert.equal(backoffFor(0, 60 * 60), BASE_BACKOFF_MS);
  assert.equal(backoffFor(0, -5), BASE_BACKOFF_MS);
  assert.equal(backoffFor(0, Number.NaN), BASE_BACKOFF_MS);
});

test("backoff never exceeds its cap, however many attempts", () => {
  for (let attempt = 0; attempt < 40; attempt++) {
    assert.ok(backoffFor(attempt) <= MAX_BACKOFF_MS);
  }
  assert.equal(backoffFor(100), MAX_BACKOFF_MS);
});

test("a timeout never consumes quota and never rotates the chain", () => {
  const action = decideFailure({ timedOut: true, text: "free usage limit reached" }, fresh);
  assert.equal(action.action, "stop");
  assert.match(action.reason, /runtime limit/);
});

test("a cancelled attempt is never retried or rotated", () => {
  const action = decideFailure({ cancelled: true, status: 429 }, fresh);
  assert.equal(action.action, "stop");
});

test("an authentication failure asks for a reconnect, not a rotation", () => {
  assert.deepEqual(decideFailure({ status: 401 }, fresh), { action: "reconnect" });
});

test("an unknown failure stops and never rotates blindly", () => {
  const action = decideFailure({ text: "something odd" }, fresh);
  assert.equal(action.action, "stop");
  assert.match(action.reason, /not recognized/);
});

test("a capacity failure retries the same route, then rotates when the budget is spent", () => {
  assert.equal(decideFailure({ status: 503 }, fresh).action, "retry-same");
  assert.deepEqual(decideFailure({ status: 503 }, { transientRetries: 2, maxTransientRetries: 2 }),
    { action: "rotate", block: "route" });
});
