import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Run, WorkflowRun } from "../shared/contracts.js";
import type { UsageRun, UsageWorkflow } from "./usage-budgets.js";
import { restoreUsageClock } from "../shared/usage-clock.js";

/** Separate from chat history: deleting a conversation must not replenish an allowance. */
export function createUsageLedger(path: () => string) {
  const runs = new Map<string, UsageRun>();
  const workflows = new Map<string, UsageWorkflow>();
  let writes = Promise.resolve();
  function save() {
    const value = JSON.stringify({ version: 1, runs: [...runs.values()], workflows: [...workflows.values()] });
    const job = writes.then(async () => {
      const file = path();
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, value, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    writes = job.catch((error) => { console.error("Could not save usage ledger", error); });
    return job;
  }
  return {
    async load() {
      try {
        const data = JSON.parse(await readFile(path(), "utf8"));
        if (data.version !== 1 || !Array.isArray(data.runs) || !Array.isArray(data.workflows)) throw new Error("Unsupported usage ledger.");
        for (const run of data.runs) if (typeof run.id === "string" && typeof run.startedAt === "string" && run.usage && Array.isArray(run.events)) {
          if (!run.finishedAt) run.finishedAt = run.startedAt;
          runs.set(run.id, run);
        }
        for (const workflow of data.workflows) if (typeof workflow.id === "string" && Array.isArray(workflow.steps) && Array.isArray(workflow.definition?.steps)) {
          for (const step of workflow.steps) restoreUsageClock(step);
          workflows.set(workflow.id, workflow);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    recordRun(run: Run) {
      runs.set(run.id, { id: run.id, providerId: run.providerId, model: run.model, modelOverride: run.modelOverride,
        status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, usage: { ...run.usage },
        events: run.events.some((event) => event.type === "error" && /free usage limit reached/i.test(event.text))
          ? [{ type: "error", text: "Free usage limit reached", runId: run.id, sequence: 0, at: run.finishedAt ?? run.startedAt }] : [] });
    },
    recordWorkflow(run: WorkflowRun) {
      const steps = [...(run.previousAttempts ?? []), ...run.steps].filter((step) => run.definition.steps.some((definition) =>
        definition.id === step.stepId && definition.kind === "agent" && definition.providerId === "freebuff"));
      if (!steps.length) return;
      workflows.set(run.id, { id: run.id, definition: { steps: run.definition.steps.flatMap((step) => step.kind === "agent" && step.providerId === "freebuff"
        ? [{ id: step.id, kind: step.kind, providerId: step.providerId, model: step.model }] : []) },
        steps: steps.map((step) => ({ stepId: step.stepId, status: step.status, startedAt: step.startedAt, finishedAt: step.finishedAt,
          activeIntervals: step.activeIntervals?.map((interval) => ({ ...interval })) })) });
    },
    runs: () => [...runs.values()],
    workflows: () => [...workflows.values()],
    save,
    flush: () => writes,
  };
}
