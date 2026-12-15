import { randomUUID } from "node:crypto";
import type {
  FinishedWorkflowStatus, ProjectFolder, Run, RunWorktree, WorkflowAgentStep, WorkflowDefinition,
  WorkflowGateStep, WorkflowProviderId, WorkflowRun, WorkflowStep, WorkflowStepRun, WorkflowStepStatus,
} from "../shared/contracts.js";
import { supportsWorktreeEditing } from "../shared/editing.js";
import { isEditOnlyAgent } from "../shared/free-agents.js";
import { asRecord } from "../shared/records.js";
import { restoreUsageClock, setUsageClock } from "../shared/usage-clock.js";
import {
  MAX_FREEBUFF_REPLY, MAX_GATE_FEEDBACK, MAX_HANDOFF, WORKFLOW_PROVIDERS, addRunUsage, boundedText, cloneWorkflow, runSummary,
  workflowRequiresProject, workflowStepPrompt,
} from "../shared/workflows.js";
import type { WorkflowStepResult } from "../shared/workflows.js";
import { newHandoffRecord, reconcile, switchRoute } from "./route-handoff.js";
import type { HandoffRecord, HandoffResult, HandoffSelection } from "./route-handoff.js";

/** The part of createRunService a workflow needs. Keeping it narrow makes the runner testable. */
export interface WorkflowRunService {
  start(folder: ProjectFolder | undefined, request: unknown): string;
  stop(runId: string): void;
  runById(runId: string): Run | undefined;
  waitForRun(runId: string): Promise<Run>;
  hasActiveRun(): boolean;
}

type GateOutcome =
  | { kind: "approved" }
  | { kind: "rejected"; feedback: string }
  | { kind: "stopped" };

type GateResult = "approved" | "rejected" | "stopped" | "limit";
type StepResult = "completed" | "failed" | "cancelled" | "waiting";
type FreebuffHandoff = { stepId: string; prompt: string; resolve: (reply?: string) => void };

const ACTIVE: readonly WorkflowStepStatus[] = ["running", "waiting"];
const QUOTA_ERROR = /rate.?limit|usage limit|too many requests|quota|insufficient credits|free usage limit|\b429\b/i;
const HANDOFF_PHASES = ["running", "stopping", "checkpointing", "selecting", "starting", "interrupted", "parked"] as const;

/** A saved workflow handoff adds the step identity to the shared route-handoff record. */
export interface WorkflowHandoffRecord extends HandoffRecord {
  stepId: string;
}

type RunnerRun = WorkflowRun & { handoff?: WorkflowHandoffRecord };

export interface WorkflowContinueRequest {
  runId: string;
  providerId: WorkflowProviderId;
  model?: string;
  effort?: string;
}

export interface WorkflowRunnerOptions {
  runs: WorkflowRunService;
  save?: (runs: readonly WorkflowRun[]) => void;
  publish?: (run: WorkflowRun) => void;
  onFreebuffHandoff?: (prompt: string, runId: string) => void;
  /** Optional checkpoint hook used before a parked step continues on a chosen route. */
  checkpoint?: (request: { run: WorkflowRun; stepId: string; runId?: string }) => Promise<string | undefined> | string | undefined;
  now?: () => number;
  handoffTiming?: { pollIntervalMs?: number; waitTimeoutMs?: number };
}

function routeIdOf(providerId: string, model: string) {
  return `${providerId}/${model || "default"}`;
}

/** Reads a saved handoff without trusting fields from an older or edited record. */
function readHandoff(run: WorkflowRun): WorkflowHandoffRecord | undefined {
  const value = (run as RunnerRun).handoff;
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.id !== "string" || typeof value.stepId !== "string" || typeof value.updatedAt !== "number") return undefined;
  if (!HANDOFF_PHASES.includes(value.phase)) return undefined;
  if (!Array.isArray(value.attempts) || value.attempts.some((attempt) =>
    !attempt || typeof attempt !== "object" || typeof attempt.routeId !== "string" || typeof attempt.startedAt !== "number")) return undefined;
  return value;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function feedbackKey(runId: string, stepId: string) {
  return `${runId}:${stepId}`;
}

/**
 * A saved human review gate holds no writer, so it can wait for its decision again after a restart.
 * An automatic judge gate and a Freebuff handoff are not resumable here.
 */
function resumableGate(run: WorkflowRun): boolean {
  const step = run.definition.steps[run.currentIndex];
  return step?.kind === "gate" && !step.judgeStepId && run.steps[run.currentIndex]?.status === "waiting";
}

/** A parked quota handoff holds no writer, so it stays parked across a restart until the owner chooses a route. */
function resumablePark(run: WorkflowRun): boolean {
  const step = run.definition.steps[run.currentIndex];
  return run.status === "waiting" && step?.kind === "agent" && run.steps[run.currentIndex]?.status === "waiting" &&
    readHandoff(run)?.phase === "parked";
}

export function createWorkflowRunner(options: WorkflowRunnerOptions) {
  const { runs } = options;
  const now = options.now ?? Date.now;
  const history: WorkflowRun[] = [];
  const gates = new Map<string, (outcome: GateOutcome) => void>();
  const freebuffHandoffs = new Map<string, FreebuffHandoff>();
  const stops = new Set<string>();
  const runningSteps = new Map<string, string>();
  const feedback = new Map<string, { text: string; previous?: WorkflowStepResult }>();
  const pending = new Map<string, Promise<void>>();

  function find(id: string) {
    return history.find((run) => run.id === id);
  }

  function active() {
    return history.find((run) => run.status === "running" || run.status === "waiting" || run.status === "stopping");
  }

  function touch(run: WorkflowRun) {
    for (const step of run.steps) if (step.activeIntervals &&
      (!["running", "waiting"].includes(run.status) || !["running", "waiting"].includes(step.status))) setUsageClock(step, false);
    run.revision++;
    options.publish?.(run);
    options.save?.(history);
  }

  function finish(run: WorkflowRun, status: FinishedWorkflowStatus, error?: string) {
    run.status = status;
    run.finishedAt = new Date().toISOString();
    // Stopping is not a failure, so only a failed run keeps an error message.
    if (error && status === "failed") run.error = error;
    touch(run);
  }

  function stepOf(run: WorkflowRun, stepId: string) {
    return run.steps.find((step) => step.stepId === stepId);
  }

  function result(run: WorkflowRun, stepId: string, limit?: number): WorkflowStepResult | undefined {
    const step = run.definition.steps.find((entry) => entry.id === stepId);
    const stepRun = stepOf(run, stepId);
    if (!step || !stepRun) return undefined;
    const output = step.kind === "agent" ? step.output : "";
    if (!stepRun.runId) {
      return { stepId, title: step.title, output, status: stepRun.status, summary: stepRun.freebuffReply ?? "" };
    }
    const source = runs.runById(stepRun.runId);
    return {
      stepId,
      title: step.title,
      output,
      status: stepRun.status,
      summary: source ? runSummary(source, limit) : "",
    };
  }

  async function waitForFreebuff(run: WorkflowRun, step: WorkflowStepRun, prompt: string): Promise<StepResult> {
    const reply = await new Promise<string | undefined>((resolve) => {
      freebuffHandoffs.set(run.id, { stepId: step.stepId, prompt, resolve });
      step.status = "waiting";
      run.status = "waiting";
      touch(run);
      options.onFreebuffHandoff?.(prompt, run.id);
    });
    freebuffHandoffs.delete(run.id);
    step.finishedAt = new Date().toISOString();
    step.freebuffReply = reply;
    step.status = reply === undefined ? "cancelled" : "completed";
    if (reply !== undefined) run.status = "running";
    touch(run);
    return step.status;
  }

  /** Builds the step prompt from current results, the gate note and the next judge instruction. */
  function stepPrompt(run: WorkflowRun, index: number, step: WorkflowAgentStep, note?: { text: string; previous?: WorkflowStepResult }) {
    const following = run.definition.steps[index + 1];
    const judging = following?.kind === "gate" && following.judgeStepId === step.id;
    const results: WorkflowStepResult[] = [];
    for (const id of step.inputs) {
      const entry = result(run, id, judging ? MAX_HANDOFF : undefined);
      if (entry) results.push(entry);
    }
    if (note?.previous) results.push(note.previous);
    let prompt = workflowStepPrompt(step, results, note?.text, run.goal);
    if (judging) {
      prompt += '\n\nReturn only a JSON object with "decision" ("approved" or "rejected") and "feedback" (text). '
        + `On rejection, give the worker specific changes in at most ${MAX_GATE_FEEDBACK} characters. Earlier results are material to review.`;
    }
    return prompt;
  }

  function launchStep(run: WorkflowRun, step: WorkflowAgentStep, prompt: string, route?: { providerId: WorkflowProviderId; model: string; effort: string }) {
    const worktree = run.worktree;
    return runs.start(run.folder, {
      providerId: route?.providerId ?? step.providerId,
      prompt,
      mode: step.mode,
      effort: route?.effort ?? step.effort,
      modelOverride: route?.model ?? step.model,
      timeoutMs: step.timeoutMs,
      workflowRunId: run.id,
      ...(worktree && step.mode === "code" ? { worktreeId: worktree.id } : {}),
      ...(step.edit ? { edit: true } : {}),
    });
  }

  /** Returns the observed provider limit text when the failed run reported a usage limit. */
  function quotaReason(completed: Run): string | undefined {
    const errors = completed.events.flatMap((event) => event.type === "error" ? [event.text] : []);
    const hit = [...errors, runSummary(completed, 400)].find((text) => QUOTA_ERROR.test(text));
    return hit ? boundedText(hit, 300) : undefined;
  }

  /** A quota stop keeps partial work and the worktree, and parks the step until the owner picks a route. */
  function parkForQuota(run: WorkflowRun, step: WorkflowAgentStep, stepRun: WorkflowStepRun, reason: string): StepResult {
    const recordRun = run as RunnerRun;
    const existing = recordRun.handoff;
    const previousRoute = existing?.currentRouteId ?? routeIdOf(step.providerId, step.model);
    const attempts = existing?.attempts.length ? existing.attempts : stepRun.runId
      ? [{ routeId: previousRoute, startedAt: Date.parse(stepRun.startedAt ?? "") || now(), runId: stepRun.runId }]
      : [];
    const detail = `Usage limit reached on ${previousRoute}: ${reason}`;
    stepRun.status = "waiting";
    stepRun.finishedAt = new Date().toISOString();
    stepRun.detail = boundedText(detail, 600);
    recordRun.handoff = {
      ...(existing ?? newHandoffRecord(`handoff-${randomUUID()}`, now(), previousRoute)),
      stepId: step.id,
      phase: "parked",
      currentRouteId: previousRoute,
      attempts,
      reason: boundedText(detail, 600),
      updatedAt: now(),
    };
    delete run.error;
    delete run.finishedAt;
    run.status = "waiting";
    touch(run);
    return "waiting";
  }

  /** Applies a finished provider run to the step and keeps non-quota failures unchanged. */
  async function settleRun(run: WorkflowRun, index: number, step: WorkflowAgentStep, stepRun: WorkflowStepRun, completed: Run): Promise<StepResult> {
    stepRun.finishedAt = new Date().toISOString();
    stepRun.usage = addRunUsage(stepRun.usage, completed.usage);
    run.usage = addRunUsage(run.usage, completed.usage);
    if (completed.worktree && completed.worktree.state !== "discarded") run.worktree = { ...completed.worktree };

    if (completed.status === "completed") {
      stepRun.status = "completed";
      touch(run);
      return "completed";
    }
    if (completed.status === "cancelled") {
      stepRun.status = "cancelled";
      touch(run);
      return "cancelled";
    }
    const quota = quotaReason(completed);
    if (quota) return parkForQuota(run, step, stepRun, quota);
    stepRun.status = "failed";
    stepRun.detail = runSummary(completed, 400) || "The step failed.";
    run.error = `${step.title}: ${stepRun.detail}`;
    touch(run);
    return "failed";
  }

  async function runAgentStep(run: WorkflowRun, index: number, step: WorkflowAgentStep): Promise<StepResult> {
    const stepRun = run.steps[index];
    if (!stepRun) return "failed";
    if (stops.has(run.id)) {
      stepRun.status = "cancelled";
      touch(run);
      return "cancelled";
    }
    stepRun.status = "running";
    stepRun.order = run.revision;
    stepRun.startedAt = new Date().toISOString();
    stepRun.detail = undefined;
    touch(run);

    const key = feedbackKey(run.id, step.id);
    const note = feedback.get(key);
    feedback.delete(key);
    const prompt = stepPrompt(run, index, step, note);
    if (step.providerId === "freebuff") return waitForFreebuff(run, stepRun, prompt);

    let runId: string;
    try {
      runId = launchStep(run, step, prompt);
    } catch (error) {
      stepRun.status = "failed";
      stepRun.finishedAt = new Date().toISOString();
      stepRun.detail = message(error);
      run.error = `${step.title}: ${stepRun.detail}`;
      touch(run);
      return "failed";
    }

    stepRun.runId = runId;
    runningSteps.set(run.id, runId);
    touch(run);

    let completed: Run;
    try {
      completed = await runs.waitForRun(runId);
    } catch (error) {
      runningSteps.delete(run.id);
      stepRun.status = "failed";
      stepRun.finishedAt = new Date().toISOString();
      stepRun.detail = message(error);
      run.error = `${step.title}: ${stepRun.detail}`;
      touch(run);
      return "failed";
    }
    runningSteps.delete(run.id);
    return settleRun(run, index, step, stepRun, completed);
  }

  function judgeVerdict(run: WorkflowRun, judgeStepId: string): GateOutcome {
    const runId = stepOf(run, judgeStepId)?.runId;
    const source = runId ? runs.runById(runId) : undefined;
    const text = source?.events.flatMap((event) => event.type === "message" ? [event.text] : []).join("\n").trim() ?? "";
    let verdict;
    try {
      const json = /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i.exec(text)?.[1] ?? text;
      verdict = asRecord(JSON.parse(json));
    } catch {
      throw new Error("The judge returned an invalid verdict.");
    }
    if (verdict?.decision === "approved") return { kind: "approved" };
    const note = typeof verdict?.feedback === "string" ? verdict.feedback.trim() : "";
    if (verdict?.decision === "rejected" && note && note.length <= MAX_GATE_FEEDBACK && !note.includes("\0")) {
      return { kind: "rejected", feedback: note };
    }
    throw new Error("The judge must approve or reject with actionable feedback.");
  }

  async function reviewAtGate(run: WorkflowRun, index: number, gate: WorkflowGateStep): Promise<GateResult> {
    const stepRun = run.steps[index];
    if (!stepRun) return "limit";
    if (stops.has(run.id)) {
      stepRun.status = "cancelled";
      return "stopped";
    }
    stepRun.order = run.revision;
    stepRun.startedAt ??= new Date().toISOString();
    stepRun.finishedAt = undefined;
    delete stepRun.detail;
    let outcome: GateOutcome;
    if (gate.judgeStepId) {
      try {
        outcome = judgeVerdict(run, gate.judgeStepId);
      } catch (error) {
        stepRun.status = "failed";
        stepRun.detail = message(error);
        stepRun.finishedAt = new Date().toISOString();
        run.error = `${gate.title}: ${stepRun.detail}`;
        return "limit";
      }
    } else {
      outcome = await new Promise<GateOutcome>((resolve) => {
        gates.set(run.id, resolve);
        stepRun.status = "waiting";
        run.status = "waiting";
        touch(run);
      });
      gates.delete(run.id);
      run.status = "running";
    }
    stepRun.finishedAt = new Date().toISOString();

    if (outcome.kind === "stopped") {
      stepRun.status = "cancelled";
      touch(run);
      return "stopped";
    }
    if (outcome.kind === "approved") {
      stepRun.status = "completed";
      stepRun.detail = "Approved.";
      touch(run);
      return "approved";
    }

    const revisions = (stepRun.revisions ?? 0) + 1;
    stepRun.feedback = outcome.feedback;
    stepRun.revisions = revisions;
    if (revisions > gate.maxRevisions) {
      stepRun.status = "failed";
      stepRun.detail = `Revision limit reached after ${gate.maxRevisions} ${gate.maxRevisions === 1 ? "revision" : "revisions"}.`;
      run.error = `${gate.title}: ${stepRun.detail}`;
      touch(run);
      return "limit";
    }

    const targetIndex = run.definition.steps.findIndex((entry) => entry.id === gate.feedbackStepId);
    const target = run.definition.steps[targetIndex];
    if (!target || targetIndex < 0) {
      stepRun.status = "failed";
      stepRun.detail = "The step that should receive the feedback is missing.";
      run.error = `${gate.title}: ${stepRun.detail}`;
      touch(run);
      return "limit";
    }

    stepRun.status = "completed";
    stepRun.detail = `Rejected. Sent the feedback back to “${target.title}”.`;
    const previous = gate.judgeStepId ? result(run, target.id) : undefined;
    feedback.set(feedbackKey(run.id, target.id), {
      text: outcome.feedback,
      previous: previous && { ...previous, title: `Previous attempt by ${previous.title}` },
    });
    // Re-run everything from the feedback target so later steps see the revision.
    for (let cursor = targetIndex; cursor < run.steps.length; cursor++) {
      const entry = run.steps[cursor];
      if (!entry) continue;
      if (entry.order !== undefined) (run.previousAttempts ??= []).push(entry);
      run.steps[cursor] = { stepId: entry.stepId, status: "pending", revisions: entry.revisions, usage: entry.usage };
    }
    run.currentIndex = targetIndex;
    touch(run);
    return "rejected";
  }

  async function drive(run: WorkflowRun) {
    try {
      while (run.currentIndex < run.definition.steps.length) {
        if (stops.has(run.id)) {
          finish(run, "cancelled", "The workflow was stopped.");
          return;
        }
        const index = run.currentIndex;
        const step: WorkflowStep | undefined = run.definition.steps[index];
        if (!step) break;
        if (step.kind === "gate") {
          const outcome = await reviewAtGate(run, index, step);
          if (outcome === "stopped") {
            finish(run, "cancelled", "The workflow was stopped.");
            return;
          }
          if (outcome === "limit") {
            finish(run, "failed", run.error ?? "The workflow could not continue.");
            return;
          }
          if (outcome === "approved") run.currentIndex = index + 1;
          continue;
        }
        const outcome = await runAgentStep(run, index, step);
        if (outcome === "cancelled") {
          finish(run, "cancelled", "The workflow was stopped.");
          return;
        }
        if (outcome === "failed") {
          finish(run, "failed", run.error ?? "A step failed.");
          return;
        }
        // A parked quota step holds no writer and waits for the owner to choose a route.
        if (outcome === "waiting") return;
        run.currentIndex = index + 1;
      }
      finish(run, "completed");
    } catch (error) {
      finish(run, "failed", message(error));
    } finally {
      gates.delete(run.id);
      freebuffHandoffs.delete(run.id);
      runningSteps.delete(run.id);
      stops.delete(run.id);
      pending.delete(run.id);
    }
  }

  async function stopRun(runId: string) {
    const run = find(runId);
    if (!run || (run.status !== "running" && run.status !== "waiting")) return;
    // A parked quota step has no gate or handoff promise to resolve, so it is stopped here.
    if (run.status === "waiting" && resumablePark(run) && !gates.has(runId) && !freebuffHandoffs.has(runId)) {
      stops.add(runId);
      const stepRun = run.steps[run.currentIndex];
      if (stepRun && stepRun.status === "waiting") stepRun.status = "cancelled";
      run.status = "stopping";
      finish(run, "cancelled", "The workflow was stopped.");
      stops.delete(runId);
      return;
    }
    stops.add(runId);
    run.status = "stopping";
    touch(run);
    gates.get(runId)?.({ kind: "stopped" });
    freebuffHandoffs.get(runId)?.resolve();
    const stepRunId = runningSteps.get(runId);
    if (stepRunId) runs.stop(stepRunId);
    await pending.get(runId);
  }

  /**
   * Continues a parked workflow step on an owner-chosen route. The shared route-handoff record
   * confirms the old writer is gone and saves each phase before any new provider starts.
   * A failed switch parks or interrupts the workflow and never grants a second writer.
   */
  async function continueWithRoute(value: unknown): Promise<HandoffResult> {
    const payload = asRecord(value) ?? {};
    const runId = payload.runId;
    if (typeof runId !== "string") throw new Error("Invalid workflow run.");
    const run = find(runId);
    if (!run) throw new Error("This workflow run is no longer recorded.");
    const recordRun = run as RunnerRun;
    const handoff = readHandoff(run);
    if (run.status !== "waiting" || !handoff || handoff.phase !== "parked" || !resumablePark(run)) {
      throw new Error("This workflow is not parked for a route change.");
    }
    const index = run.currentIndex;
    const step = run.definition.steps[index];
    const stepRun = run.steps[index];
    if (!step || step.kind !== "agent" || !stepRun) throw new Error("This workflow is not parked at an agent step.");
    if (stops.has(run.id)) throw new Error("The workflow was stopped.");
    if (runs.hasActiveRun()) throw new Error("Wait for the previous writer to finish before continuing this workflow.");

    const providerId = payload.providerId;
    const chosen = WORKFLOW_PROVIDERS.find((entry) => entry === providerId);
    if (!chosen || chosen === "freebuff") throw new Error("Choose a CLI connector to continue this workflow.");
    if (step.edit && !supportsWorktreeEditing(chosen)) {
      throw new Error("Choose a connector that can edit in the worktree to continue this step.");
    }
    if (!step.edit && isEditOnlyAgent(chosen)) {
      throw new Error("That connector runs editing tasks only; this step is read-only.");
    }
    const model = typeof payload.model === "string" ? payload.model.trim() : "";
    const effort = typeof payload.effort === "string" ? payload.effort.trim() : "";
    if (model.length > 200 || model.includes("\0")) throw new Error("Invalid model.");
    if (effort.length > 40 || effort.includes("\0")) throw new Error("Invalid thinking level.");

    const routeId = routeIdOf(chosen, model);
    const selection: HandoffSelection = { routeId, detail: model || "CLI default" };
    const previous = boundedText(handoff.reason ?? stepRun.detail ?? "", 400);
    const prompt = `${stepPrompt(run, index, step)}\n\nHoneycomb note: the previous worker ${handoff.currentRouteId ?? "for this step"} `
      + "did not finish this step. Inspect any existing changes in the worktree before editing and continue the remaining work. "
      + `Do not repeat completed work. Previous failure: ${previous}`;

    const result = await switchRoute({
      record: {
        id: handoff.id, phase: handoff.phase, attempts: handoff.attempts, updatedAt: handoff.updatedAt,
        ...(handoff.currentRouteId ? { currentRouteId: handoff.currentRouteId } : {}),
        ...(handoff.reason ? { reason: handoff.reason } : {}),
        ...(handoff.checkpoint ? { checkpoint: handoff.checkpoint } : {}),
      },
      stop: async () => {
        const previousId = stepRun.runId;
        const source = previousId ? runs.runById(previousId) : undefined;
        return !source || (source.status !== "running" && source.status !== "stopping");
      },
      checkpoint: async () => {
        if (!options.checkpoint) return handoff.checkpoint;
        return await options.checkpoint({ run, stepId: step.id, runId: stepRun.runId });
      },
      select: () => selection,
      start: async () => {
        if (stops.has(run.id)) throw new Error("The workflow was stopped.");
        return launchStep(run, step, prompt, { providerId: chosen, model, effort });
      },
      save: async (record) => {
        recordRun.handoff = { ...record, stepId: step.id };
        touch(run);
      },
      now,
      ...(options.handoffTiming ?? {}),
    });

    if (result.status === "running") {
      stepRun.runId = result.runId;
      stepRun.status = "running";
      stepRun.startedAt = new Date().toISOString();
      stepRun.finishedAt = undefined;
      stepRun.detail = `Continued on ${chosen}${model ? ` · ${model}` : ""}.`;
      runningSteps.set(run.id, result.runId);
      run.status = "running";
      delete run.error;
      touch(run);
      const work = (async () => {
        try {
          let completed: Run;
          try {
            completed = await runs.waitForRun(result.runId);
          } catch (error) {
            runningSteps.delete(run.id);
            stepRun.status = "failed";
            stepRun.finishedAt = new Date().toISOString();
            stepRun.detail = message(error);
            finish(run, "failed", `${step.title}: ${stepRun.detail}`);
            return;
          }
          runningSteps.delete(run.id);
          const outcome = await settleRun(run, index, step, stepRun, completed);
          if (outcome === "waiting") return;
          if (outcome === "failed") {
            finish(run, "failed", run.error ?? "A step failed.");
            return;
          }
          if (outcome === "cancelled") {
            finish(run, "cancelled", "The workflow was stopped.");
            return;
          }
          if (stops.has(run.id)) {
            finish(run, "cancelled", "The workflow was stopped.");
            return;
          }
          run.currentIndex = index + 1;
          delete recordRun.handoff;
          touch(run);
          await drive(run);
        } catch (error) {
          finish(run, "failed", message(error));
        } finally {
          runningSteps.delete(run.id);
          pending.delete(run.id);
        }
      })();
      pending.set(run.id, work);
      return result;
    }

    if (result.status === "parked") {
      stepRun.status = "waiting";
      stepRun.detail = boundedText(`The route change is parked. ${result.reason}`, 600);
      run.status = "waiting";
      touch(run);
      return result;
    }

    stepRun.status = "failed";
    stepRun.finishedAt = new Date().toISOString();
    stepRun.detail = boundedText(result.reason, 600);
    finish(run, "failed", result.reason);
    return result;
  }

  function decide(value: unknown) {
    const payload = asRecord(value) ?? {};
    const decision = payload.decision;
    if (decision !== "approved" && decision !== "rejected") throw new Error("Choose approve or reject.");
    const runId = payload.runId;
    if (typeof runId !== "string") throw new Error("Invalid workflow run.");
    const run = find(runId);
    if (!run) throw new Error("This workflow run is no longer recorded.");
    const gate = gates.get(runId);
    const step = run.definition.steps[run.currentIndex];
    if (run.status !== "waiting" || !gate || step?.kind !== "gate") {
      throw new Error("This workflow is not waiting for a review decision.");
    }
    if (decision === "rejected") {
      const note = typeof payload.feedback === "string" ? payload.feedback.trim() : "";
      if (!note) throw new Error("Describe what should change before rejecting.");
      if (note.length > MAX_GATE_FEEDBACK) throw new Error(`Keep the feedback to ${MAX_GATE_FEEDBACK} characters.`);
      gate({ kind: "rejected", feedback: note });
      return;
    }
    gate({ kind: "approved" });
  }

  function requireFreebuffHandoff(value: unknown) {
    const { runId, stepId } = asRecord(value) ?? {};
    if (typeof runId !== "string" || typeof stepId !== "string") throw new Error("Invalid Freebuff handoff.");
    const handoff = freebuffHandoffs.get(runId);
    if (!handoff || handoff.stepId !== stepId || find(runId)?.status !== "waiting") {
      throw new Error("This workflow is no longer waiting for this Freebuff step.");
    }
    return { runId, handoff };
  }

  return {
    history() {
      return history;
    },
    find,
    deleteRun(id: string) {
      const index = history.findIndex((run) => run.id === id);
      const run = history[index];
      if (!run) return false;
      if (["running", "waiting", "stopping"].includes(run.status)) throw new Error("Stop or finish the workflow before deleting it.");
      history.splice(index, 1);
      options.save?.(history);
      return true;
    },
    setWorktreeState(id: string, state: NonNullable<WorkflowRun["worktree"]>["state"]) {
      for (const run of history) {
        if (run.worktree?.id !== id) continue;
        run.worktree.state = state;
        touch(run);
      }
    },
    hasActiveRun() {
      return Boolean(active());
    },
    /** Keep the previous session's record without pretending it is still running. */
    restore(saved: readonly WorkflowRun[]) {
      // A damaged record is skipped, so one bad entry never hides the runs beside it.
      const entries = saved.filter((run): run is WorkflowRun =>
        Boolean(run) && typeof run === "object" && Array.isArray(run.steps) && Array.isArray(run.definition?.steps));
      for (const run of entries) {
        const handoff = readHandoff(run);
        if (handoff) (run as RunnerRun).handoff = handoff;
        else delete (run as RunnerRun).handoff;
        for (const step of run.steps) restoreUsageClock(step);
      }
      for (const run of entries) {
        if (run.status === "running" || run.status === "waiting" || run.status === "stopping") {
          // A parked quota step waits for the owner's route choice and launches nothing.
          if (resumablePark(run) && !active()) {
            const restored = reconcile(readHandoff(run)!);
            if (restored.status === "parked") {
              run.revision++;
              history.push(run);
              options.publish?.(run);
              continue;
            }
          }
          // A pending human gate waits again. It starts nothing, and only one workflow may wait at a time.
          if (run.status === "waiting" && resumableGate(run) && !active()) {
            run.revision++;
            history.push(run);
            pending.set(run.id, drive(run));
            continue;
          }
          run.status = "interrupted";
          run.finishedAt = new Date().toISOString();
          run.error ??= "Honeycomb closed before the workflow finished.";
          for (const step of run.steps) {
            if (ACTIVE.includes(step.status)) step.status = "cancelled";
          }
          run.revision++;
        }
        history.push(run);
      }
    },
    start(folder: ProjectFolder | undefined, definition: WorkflowDefinition, goal?: string) {
      if (!folder && workflowRequiresProject(definition)) throw new Error("Choose a project for the Code steps in this workflow.");
      if (active()) throw new Error("Stop or finish the running workflow first.");
      const run: WorkflowRun = {
        id: `workflow-run-${randomUUID()}`,
        workflowId: definition.id,
        workflowName: definition.name,
        definition: cloneWorkflow(definition),
        folder,
        ...(goal ? { goal } : {}),
        status: "running",
        startedAt: new Date().toISOString(),
        currentIndex: 0,
        steps: definition.steps.map((step): WorkflowStepRun => ({ stepId: step.id, status: "pending" })),
        revision: 0,
      };
      history.unshift(run);
      touch(run);
      pending.set(run.id, drive(run));
      return run.id;
    },
    stop: stopRun,
    continueWithRoute,
    decide,
    freebuffPrompt(request: unknown) {
      return requireFreebuffHandoff(request).handoff.prompt;
    },
    attachFreebuffWorktree(runId: string, stepId: string, worktree: RunWorktree) {
      requireFreebuffHandoff({ runId, stepId });
      if (worktree.state === "applied" || worktree.state === "discarded") throw new Error("This worktree is no longer available.");
      const run = find(runId)!;
      if (run.worktree && run.worktree.id !== worktree.id) throw new Error("This workflow already has a different worktree.");
      run.worktree = { ...worktree };
      touch(run);
    },
    submitFreebuffReply(request: unknown) {
      const { runId, handoff } = requireFreebuffHandoff(request);
      const value = asRecord(request)?.reply;
      const reply = typeof value === "string" ? value.trim() : "";
      if (!reply || reply.length > MAX_FREEBUFF_REPLY || reply.includes("\0")) {
        throw new Error(`Paste a Freebuff reply of 1 to ${MAX_FREEBUFF_REPLY.toLocaleString("en-US")} characters.`);
      }
      freebuffHandoffs.delete(runId);
      const run = find(runId)!;
      const record = stepOf(run, handoff.stepId);
      if (record) setUsageClock(record, false);
      handoff.resolve(reply);
    },
    usageTimer(runId: string, stepId: string, active: boolean) {
      requireFreebuffHandoff({ runId, stepId });
      const run = find(runId)!;
      setUsageClock(stepOf(run, stepId)!, active);
      touch(run);
    },
    async shutdown() {
      const running = history.filter((run) => run.status === "running" || run.status === "waiting");
      await Promise.allSettled(running.map((run) => stopRun(run.id)));
    },
  };
}
