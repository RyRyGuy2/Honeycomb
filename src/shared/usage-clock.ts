import type { WorkflowStepRun } from "./contracts.js";

export function setUsageClock(step: WorkflowStepRun, active: boolean, now = Date.now()) {
  const intervals = step.activeIntervals ??= [];
  const current = intervals.at(-1);
  if (current && current.end === undefined) {
    if (!active) current.end = now;
  } else if (active) intervals.push({ start: now });
}

/** An unclosed timer cannot prove activity while Honeycomb was offline. */
export function restoreUsageClock(step: WorkflowStepRun) {
  const current = step.activeIntervals?.at(-1);
  if (current && current.end === undefined) current.end = current.start;
}
