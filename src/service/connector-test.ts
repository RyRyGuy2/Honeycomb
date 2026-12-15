import { supportsConnectorRole } from "../shared/connector-roles.js";
import type { ConnectorTestResult, ProviderId, Run } from "../shared/contracts.js";

export const CONNECTOR_TEST_PROMPT = "Reply with the single word OK. Do not use tools or change files.";
export const CONNECTOR_TEST_TIMEOUT_MS = 120_000;

type TestMode = "chat" | "review" | "edit";

/** Picks the lightest role the connector supports, so the prompt never needs a worktree. */
export function connectorTestMode(id: unknown): TestMode | undefined {
  if (supportsConnectorRole(id, "chat")) return "chat";
  if (supportsConnectorRole(id, "review")) return "review";
  if (supportsConnectorRole(id, "edit")) return "edit";
  return undefined;
}

export function connectorTestPrompt(name: string) {
  return `Connector test for ${name}. ${CONNECTOR_TEST_PROMPT}`;
}

/** Turns a finished test run into the short result row shown in Connectors. */
export function connectorTestSummary(run: Run, durationMs: number): ConnectorTestResult {
  const mode = connectorTestMode(run.providerId) ?? "chat";
  const base = { id: run.providerId, name: run.providerName, mode };
  if (run.status === "completed") {
    const reply = run.events.filter((event) => event.type === "message")
      .map((event) => event.text).join(" ").replace(/\s+/g, " ").trim().slice(0, 300);
    return { ...base, status: "passed", durationMs, ...(reply ? { reply } : {}) };
  }
  if (run.status === "cancelled") {
    return {
      ...base, status: "failed", durationMs,
      message: `The test prompt timed out after ${Math.round(CONNECTOR_TEST_TIMEOUT_MS / 1000)} seconds.`,
    };
  }
  let failure = "";
  for (let index = run.events.length - 1; index >= 0; index--) {
    const event = run.events[index];
    if (event?.type === "error") { failure = event.text; break; }
  }
  return { ...base, status: "failed", durationMs, message: failure || "The connector did not return a reply." };
}

export function connectorTestErrorResult(id: ProviderId, name: string, error: unknown): ConnectorTestResult {
  const mode = connectorTestMode(id);
  const message = (error instanceof Error ? error.message : String(error)).trim();
  return {
    id, name, ...(mode ? { mode } : {}), status: "failed",
    message: message || "Could not start the connector test.",
  };
}
