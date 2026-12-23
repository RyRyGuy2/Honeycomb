import type { Connector, Run, WorkflowRun } from "../shared/contracts.js";
import { createSignal } from "./signal.js";

export const api = window.honeycomb;

/** Records shared by every view. Change them, then call `appSignal.changed()`. */
export const app = {
  connectors: [] as Connector[],
  runs: new Map<string, Run>(),
  workflowRuns: new Map<string, WorkflowRun>(),
};

export const appSignal = createSignal();
