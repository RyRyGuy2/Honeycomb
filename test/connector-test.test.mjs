import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";
import { supportsConnectorRole } from "../dist/shared/connector-roles.js";
import { createRunService } from "../dist/service/runs.js";
import {
  CONNECTOR_TEST_TIMEOUT_MS, connectorTestErrorResult, connectorTestMode, connectorTestPrompt, connectorTestSummary,
} from "../dist/service/connector-smoke.js";

test("every CLI connector chooses the lightest role the registry allows", () => {
  for (const id of CLI_PROVIDER_IDS) {
    const expected = supportsConnectorRole(id, "chat") ? "chat"
      : supportsConnectorRole(id, "review") ? "review"
        : supportsConnectorRole(id, "edit") ? "edit" : undefined;
    assert.equal(connectorTestMode(id), expected, `${id} test mode`);
  }
  assert.equal(connectorTestMode("freecode"), undefined);
  assert.equal(connectorTestMode("freebuff"), undefined);
});

test("the test prompt names the connector and asks for a short reply", () => {
  const prompt = connectorTestPrompt("Claude Code");
  assert.match(prompt, /Claude Code/);
  assert.match(prompt, /single word OK/);
});

test("a visible chat test reports a passed reply and keeps its run flag", async () => {
  const service = createRunService(() => {}, undefined, undefined, (id) => id === "chat:smoke" ? {
    id, name: "Smoke API",
    async stream(_run, messages, _signal, receive) {
      assert.match(messages.at(-1).content, /Smoke API/);
      receive({ type: "message", id: "reply-1", text: "OK" });
    },
  } : undefined);
  const started = Date.now();
  const runId = service.start(undefined, {
    providerId: "chat:smoke", mode: "chat", prompt: connectorTestPrompt("Smoke API"),
    connectorTest: true, model: "smoke-model", timeoutMs: CONNECTOR_TEST_TIMEOUT_MS,
  });
  const run = await service.waitForRun(runId);
  assert.equal(run.connectorTest, true);
  assert.equal(run.mode, "chat");
  const result = connectorTestSummary(run, Date.now() - started);
  assert.equal(result.status, "passed");
  assert.equal(result.mode, "chat");
  assert.equal(result.reply, "OK");
  await service.shutdown();
});

test("a failed visible chat test keeps the error message", async () => {
  const service = createRunService(() => {}, undefined, undefined, (id) => id === "chat:broken" ? {
    id, name: "Broken API",
    async stream() { throw new Error("Access denied. Check the API key."); },
  } : undefined);
  const runId = service.start(undefined, {
    providerId: "chat:broken", mode: "chat", prompt: connectorTestPrompt("Broken API"),
    connectorTest: true, model: "broken-model",
  });
  const run = await service.waitForRun(runId);
  const result = connectorTestSummary(run, 12);
  assert.equal(result.status, "failed");
  assert.match(result.message, /Access denied/);
  await service.shutdown();
});

test("a stopped test run reports a timeout and a start error keeps its message", async () => {
  const service = createRunService(() => {}, undefined, undefined, (id) => id === "chat:slow" ? {
    id, name: "Slow API",
    async stream(_run, _messages, signal) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  } : undefined);
  const runId = service.start(undefined, {
    providerId: "chat:slow", mode: "chat", prompt: connectorTestPrompt("Slow API"),
    connectorTest: true, model: "slow-model",
  });
  service.stop(runId);
  const run = await service.waitForRun(runId);
  const timedOut = connectorTestSummary(run, 50);
  assert.equal(timedOut.status, "failed");
  assert.match(timedOut.message, /timed out after 120 seconds/);

  const error = connectorTestErrorResult("claude", "Claude Code", new Error("Could not start."));
  assert.equal(error.status, "failed");
  assert.equal(error.mode, "chat");
  assert.match(error.message, /Could not start/);
  await service.shutdown();
});
