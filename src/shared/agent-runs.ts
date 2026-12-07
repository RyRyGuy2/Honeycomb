/**
 * Honeycomb runs one agent turn at a time unless the owner raises this limit.
 * The graph's own policy can ask for more, but it never raises this ceiling.
 */
export const MAX_PARALLEL_AGENT_RUNS = 4;

export interface AgentRunSettings {
  /** Agent graph turns that may overlap. One keeps the single-run default. */
  maxConcurrentRuns: number;
}

export const DEFAULT_AGENT_RUN_SETTINGS: AgentRunSettings = { maxConcurrentRuns: 1 };

/** A saved limit that is missing, malformed or out of range keeps the single-run default. */
export function parseAgentRunSettings(value: unknown): AgentRunSettings {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const limit = record.maxConcurrentRuns;
  const valid = typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= MAX_PARALLEL_AGENT_RUNS;
  return { maxConcurrentRuns: valid ? limit : DEFAULT_AGENT_RUN_SETTINGS.maxConcurrentRuns };
}
