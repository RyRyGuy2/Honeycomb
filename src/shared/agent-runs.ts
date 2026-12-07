/**
 * Honeycomb runs one agent turn at a time unless the owner raises this limit.
 * The graph's own policy can lower it for one graph, but never raises it.
 */
export interface AgentRunSettings {
  /** Agent graph turns that may overlap across Honeycomb. One keeps the single-run default. */
  maxConcurrentRuns: number;
}

export const DEFAULT_AGENT_RUN_SETTINGS: AgentRunSettings = { maxConcurrentRuns: 1 };

/** Any positive safe integer is a valid concurrency limit; there is no product ceiling below that. */
export function isConcurrencyLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Startup tolerates a missing or malformed saved file by keeping the single-run default. */
export function parseAgentRunSettings(value: unknown): AgentRunSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const limit = record.maxConcurrentRuns;
  return { maxConcurrentRuns: isConcurrencyLimit(limit) ? limit : DEFAULT_AGENT_RUN_SETTINGS.maxConcurrentRuns };
}

/** An explicit save is strict, so an invalid value never overwrites a working setting. */
export function validateAgentRunSettings(value: unknown): AgentRunSettings {
  const limit = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).maxConcurrentRuns : undefined;
  if (!isConcurrencyLimit(limit)) throw new Error("Enter a whole number of 1 or more for concurrent agent turns.");
  return { maxConcurrentRuns: limit };
}
