import type { WorkerExecutionMode } from "./runtime.js";

/**
 * Honeycomb runs one turn at a time unless the owner raises this limit, which chats,
 * graph agents and workflow steps share. The graph's own policy can lower it for one
 * graph, but never raises it.
 */
export interface AgentRunSettings {
  /** Turns that may overlap across Honeycomb, in separate chats, graphs and workflows. */
  maxConcurrentRuns: number;
  /** App default for work_as_worker when the call and the worker set no mode. */
  workerDefaultMode: WorkerExecutionMode;
}

export const DEFAULT_AGENT_RUN_SETTINGS: AgentRunSettings = { maxConcurrentRuns: 1, workerDefaultMode: "self" };

/** Any positive safe integer is a valid concurrency limit; there is no product ceiling below that. */
export function isConcurrencyLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isWorkerDefaultMode(value: unknown): value is WorkerExecutionMode {
  return value === "self" || value === "delegate";
}

/** Startup tolerates a missing or malformed saved file by keeping the single-run default. */
export function parseAgentRunSettings(value: unknown): AgentRunSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const limit = record.maxConcurrentRuns;
  return {
    maxConcurrentRuns: isConcurrencyLimit(limit) ? limit : DEFAULT_AGENT_RUN_SETTINGS.maxConcurrentRuns,
    workerDefaultMode: isWorkerDefaultMode(record.workerDefaultMode) ? record.workerDefaultMode : DEFAULT_AGENT_RUN_SETTINGS.workerDefaultMode,
  };
}

/** An explicit save is strict, so an invalid value never overwrites a working setting. */
export function validateAgentRunSettings(value: unknown): AgentRunSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const limit = record.maxConcurrentRuns;
  if (!isConcurrencyLimit(limit)) throw new Error("Enter a whole number of 1 or more for concurrent turns.");
  if (!isWorkerDefaultMode(record.workerDefaultMode)) {
    throw new Error("Choose self or delegate for the MCP worker default.");
  }
  return { maxConcurrentRuns: limit, workerDefaultMode: record.workerDefaultMode };
}
