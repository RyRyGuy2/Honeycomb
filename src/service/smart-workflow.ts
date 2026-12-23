import { randomUUID } from "node:crypto";
import type {
  ContinuousJob, ProjectFolder, Run, RunDiff, RunWorktree, SmartChoice, SmartOrchestrator, SmartRunRequest, SmartRunState, SmartSettings,
  WorkflowAgentStep, WorkflowRun, WorkflowStepRun,
} from "../shared/contracts.js";
import {
  completeMilestone, continuousBudget, continuousElapsed, continuousFinishRepair, createContinuousJob, normalizeContinuousJob, updateContinuousHandoff,
} from "../shared/continuous.js";
import { addRunUsage, boundedText, MAX_FREEBUFF_REPLY, MAX_STEP_PROMPT, runSummary, workflowStepPrompt } from "../shared/workflows.js";
import { asRecord } from "../shared/records.js";
import type { WorkflowStepResult } from "../shared/workflows.js";
import {
  freebuffDirective, isAutomaticSmartConnector, MAX_SMART_ATTEMPTS, modelStrengths, namesModel, parseSmartAction, smartCandidates, smartCoordinatorPrompt, smartEffort, userText, withoutUnaskedModel,
} from "./smart-routing.js";
import type { SmartCatalogEntry, SmartDelegation } from "./smart-routing.js";
import { selectRouteForSmart } from "./smart-route-bridge.js";
import { decideFailure } from "../shared/route-failures.js";
import type { ModelRouteCapability } from "../shared/model-routes.js";
import type { WorkflowRunService } from "./workflow-runner.js";
import { remainingPercent } from "./connector-quota.js";
import { restoreUsageClock, setUsageClock } from "../shared/usage-clock.js";

const COORDINATE: SmartDelegation = {
  action: "delegate", title: "Coordinate", prompt: "", strength: "coding", mode: "chat", edit: false,
  model: "", effort: "", reason: "", inputs: [],
};
const STEP_TIMEOUT = 5 * 60_000;
const QUOTA_ERROR = /rate.?limit|usage limit|too many requests|quota|insufficient credits|\b429\b/i;
// OpenCode reports exhausted anonymous/free-model allowance with this message and explicitly
// suggests switching models. It is a limit on one model, not on the whole connector.
const MODEL_LIMIT_ERROR = /free usage limit reached/i;
const RUNTIME_LIMIT_ERROR = /(?:run|worker) reached (?:its|the) .*?(?:minute|time).*?limit|timed out/i;
// A transient retry never waits longer than this, even when the provider asked for more.
const POLICY_MAX_WAIT_MS = 120_000;
const UNAVAILABLE_ERROR = /\bunavailable\b|not (?:installed|found|available|connected|authenticated)|cannot (?:find|launch|start)|could not (?:find|launch|start)|enoent|\b(?:sign[ -]?in|log[ -]?in|authentication) required\b|\b(?:please |must )?(?:sign|log) in\b|\binvalid api key\b/i;

function runError(run: Run) {
  const errors = run.events.flatMap((event) => event.type === "error" ? [event.text] : []);
  return boundedText(errors.at(-1) ?? runSummary(run), 1_000);
}

export function createSmartWorkflows(options: {
  runs: WorkflowRunService;
  available: (settings: SmartSettings, refreshQuota?: boolean) => Promise<SmartCatalogEntry[]>;
  openCodeEfforts?: (model: string) => Promise<string[]>;
  canStart: () => boolean;
  save: (runs: readonly WorkflowRun[]) => Promise<boolean>;
  publish: (run: WorkflowRun) => void;
  notify: (run: WorkflowRun) => void;
  notifyOrchestratorSwitch: (run: WorkflowRun, from: SmartOrchestrator, to: SmartOrchestrator) => void;
  inspectChanges: (run: WorkflowRun) => Promise<string>;
}) {
  const records: WorkflowRun[] = [];
  let active: { run: WorkflowRun; task?: Promise<void>; providerRunId?: string; limited: Set<string>; stopped: boolean } | undefined;
  type Activity = NonNullable<typeof active>;

  function touch(run: WorkflowRun) {
    for (const step of run.steps) if (step.activeIntervals &&
      (!["running", "waiting"].includes(run.status) || !["running", "waiting"].includes(step.status))) setUsageClock(step, false);
    run.revision++;
    const saved = options.save(records);
    options.publish(run);
    return saved;
  }

  function find(id: unknown) {
    return records.find((run) => run.id === id);
  }

  function requireRun(id: unknown) {
    const run = find(id);
    if (!run?.smart) throw new Error("This Smart workflow is no longer recorded.");
    return run as WorkflowRun & { smart: NonNullable<WorkflowRun["smart"]> };
  }

  function newRun(request: SmartRunRequest, folder: ProjectFolder | undefined, context: string, settings: SmartSettings) {
    const id = `smart-${randomUUID()}`;
    const messages: unknown = JSON.parse(context || "[]");
    const current = freebuffDirective(request.goal);
    const earlier = Array.isArray(messages) ? messages.flatMap((message) => {
      const user = asRecord(message)?.user;
      const directive = typeof user === "string" ? freebuffDirective(user) : "default";
      return directive === "default" ? [] : [directive];
    }).at(-1) : undefined;
    return {
      id, workflowId: id, workflowName: "Smart workflow",
      definition: { id, name: "Smart workflow", description: "", steps: [] },
      folder, goal: request.goal, status: "running", startedAt: new Date().toISOString(), currentIndex: 0,
      steps: [], revision: 0,
      smart: {
        access: request.access, context, settings, freebuffDirective: current === "default" ? earlier ?? "default" : current,
        selection: {}, attempts: 0, orchestrator: request.orchestrator,
        ...(request.continuous ? { continuous: createContinuousJob(request.goal, request.continuous) } : {}),
      },
    } satisfies WorkflowRun;
  }

  function occupy(run: WorkflowRun): Activity {
    if (active || options.runs.hasActiveRun() || !options.canStart()) throw new Error("Finish or stop the current run first.");
    return active = { run, limited: new Set(), stopped: false };
  }

  function results(run: WorkflowRun): WorkflowStepResult[] {
    return run.steps.flatMap((entry, index) => {
      const step = run.definition.steps[index];
      if (step?.kind !== "agent") return [];
      const source = entry.runId ? options.runs.runById(entry.runId) : undefined;
      return [{
        stepId: step.id, title: step.title, status: entry.status, output: step.output,
        summary: boundedText(entry.freebuffReply ?? entry.detail ?? (source ? runSummary(source) : ""), 1_200),
      }];
    });
  }

  function continuousOf(run: WorkflowRun) {
    return run.smart?.continuous;
  }

  function openMilestone(job: NonNullable<SmartRunState["continuous"]>) {
    return job.milestones.find((milestone) => milestone.state !== "completed");
  }

  function markActive(run: WorkflowRun) {
    const job = continuousOf(run);
    if (!job) return;
    job.status = "active";
    delete job.waitingReason;
    job.clockStartedAt ??= new Date().toISOString();
    job.updatedAt = new Date().toISOString();
  }

  function pauseJob(run: WorkflowRun, status: ContinuousJob["status"], reason?: string) {
    const job = continuousOf(run);
    if (!job) return;
    if (job.clockStartedAt) {
      job.elapsedMs += Math.max(0, Date.now() - (Date.parse(job.clockStartedAt) || Date.now()));
      delete job.clockStartedAt;
    }
    job.status = status;
    job.waitingReason = reason ? boundedText(reason, 600) : undefined;
    job.updatedAt = new Date().toISOString();
  }

  function addJobUsage(run: WorkflowRun, usage: Run["usage"] | undefined) {
    const job = continuousOf(run);
    if (!job) return;
    job.usage = addRunUsage(job.usage, usage ?? {});
    if (!usage || usage.costUsd === undefined) job.unknownCost = true;
    if (!usage || usage.inputTokens === undefined || usage.outputTokens === undefined) job.unknownTokens = true;
  }

  function refreshHandoff(run: WorkflowRun, summary?: string) {
    const job = continuousOf(run);
    if (job) updateContinuousHandoff(job, run, summary);
  }

  /** Parks a continuous job at a safe boundary and asks the owner what to do next. */
  async function park(activity: Activity, status: ContinuousJob["status"], reason: string) {
    const { run } = activity;
    pauseJob(run, status, reason);
    const job = continuousOf(run);
    if (job) {
      if (status !== "completed") job.stopReason = boundedText(reason, 1_000);
      job.blockers.push({ at: new Date().toISOString(), reason: boundedText(reason, 500) });
      if (job.blockers.length > 20) job.blockers.splice(0, job.blockers.length - 20);
    }
    run.smart!.pending = { kind: "question", question: boundedText(reason, 2_000) };
    run.status = "waiting";
    refreshHandoff(run, reason);
    if (await touch(run)) options.notify(run);
  }

  /** A deliberate owner reply extends a bounded budget without resetting recorded progress. */
  function extendBudget(job: ContinuousJob) {
    if (job.status !== "budget-exhausted") return;
    if (job.budget.maxWorkerAttempts !== undefined) job.budget.maxWorkerAttempts = Math.min(200, job.attempts + 5);
    if (job.budget.maxElapsedMs !== undefined) job.budget.maxElapsedMs = Math.min(7 * 24 * 60 * 60_000,
      Math.max(job.budget.maxElapsedMs + 30 * 60_000, continuousElapsed(job) + 30 * 60_000));
    if (job.budget.maxTokens !== undefined) job.budget.maxTokens = Math.round(job.budget.maxTokens * 1.5);
    if (job.budget.maxUsd !== undefined) job.budget.maxUsd = Math.round(job.budget.maxUsd * 150) / 100;
    // An owner who chooses to continue accepts a best-effort guard for usage that was not reported.
    job.unknownCost = false;
    job.unknownTokens = false;
    job.status = "active";
    job.updatedAt = new Date().toISOString();
  }

  function budgetPause(run: WorkflowRun) {
    const job = continuousOf(run);
    if (!job) return undefined;
    const budget = continuousBudget(job);
    return budget.exhausted ? `Continuous job paused: ${budget.reason}. Raise the budget or reply to continue deliberately.` : undefined;
  }

  function recordJobResult(
    run: WorkflowRun, task: SmartDelegation, step: { id: string; title: string }, status: WorkflowStepRun["status"], summary: string,
  ) {
    const job = continuousOf(run);
    if (!job) return;
    const milestone = job.milestones.find((entry) => entry.tasks.includes(step.id));
    if (!milestone) return;
    job.consecutiveFailures = status === "completed" ? 0 : job.consecutiveFailures + 1;
    milestone.evidence = boundedText(`${milestone.evidence ? `${milestone.evidence}\n` : ""}${boundedText(step.title, 80)} · ${status}: ${summary || "No result text was recorded."}`, 1_200);
    if (status !== "completed" || milestone.state === "completed") {
      refreshHandoff(run, summary);
      return;
    }
    if (run.smart!.access !== "edit") {
      completeMilestone(job, milestone, "Completed without project edits; chat evidence recorded.");
    } else if (task.edit) {
      if (milestone.state === "active" || milestone.state === "pending") milestone.state = "implemented";
    } else if (milestone.state === "implemented" && task.mode === "code" && task.inputs.some((id) => milestone.tasks.includes(id))) {
      completeMilestone(job, milestone, "Reviewed the implementation with project access.");
    }
    refreshHandoff(run, summary);
  }

  function excludedWorkers(run: WorkflowRun) {
    const smart = run.smart!;
    const latestMessage = Math.max(0, ...(smart.messages ?? []).map((message) => Date.parse(message.sentAt) || 0));
    return [...(smart.blockedRoutes ?? []), ...run.steps.flatMap((step) => {
      const choice = smart.selection[step.stepId];
      if (!choice) return [];
      if (step.status === "skipped" && choice.connector === "freebuff" && step.detail === "The user requested an automatic connector.") return ["freebuff"];
      if (step.status === "failed" && UNAVAILABLE_ERROR.test(step.detail ?? "") &&
          (!step.finishedAt || (Date.parse(step.finishedAt) || 0) >= latestMessage)) return [choice.connector];
      return [];
    })];
  }

  async function offerWorkers(activity: Activity, task: SmartDelegation, catalog: readonly SmartCatalogEntry[], question: string) {
    const { run } = activity;
    const smart = run.smart!;
    const workerOptions = catalog.flatMap((entry) => {
      if (smart.settings.disabled.includes(entry.connector)) return [];
      const models = entry.catalog.models.filter((model) => model.available);
      return (models.length ? models : [{ id: "" }]).map((model) => {
        const candidate = { ...task, connector: entry.connector, model: model.id };
        const route = smartCandidates(smart, catalog, candidate, { excluded: excludedWorkers(run), quotaLimited: activity.limited })[0];
        return { connector: entry.connector, model: model.id, effort: route?.effort ?? "", reason: route?.reason ?? "Unavailable with current access, usage or connector settings.",
          available: Boolean(route), quota: entry.quota,
          self: entry.connector === smart.orchestrator?.connector && model.id === (smart.orchestrator.model || entry.catalog.selected) };
      });
    });
    smart.proposedTask = task;
    smart.workerOptions = workerOptions;
    smart.pending = { kind: "question", question };
    pauseJob(run, "paused", question);
    run.status = "waiting";
    await touch(run);
    options.notify(run);
  }

  function requestedWorker(run: WorkflowRun, task: SmartDelegation, catalog: readonly SmartCatalogEntry[]) {
    // Only the user's current instruction supplies this constraint, never worker output.
    const text = userText(run);
    const aliases = [
      ["github-copilot", "(?:github\\s+)?copilot"], ["opencode", "open\\s?code"],
      ["codex", "codex"], ["antigravity", "antigravity"], ["claude", "claude(?:\\s+code)?"], ["freebuff", "freebuff"],
      ["kilo", "kilo(?:\\s+code)?"], ["kiro", "kiro(?:\\s+cli)?"], ["codebuddy", "code\\s?buddy"], ["junie", "junie"],
      ["cline", "cline"],
      ["darce", "darce"], ["cursor", "cursor|grok(?:\\s+build)?"], ["devin", "devin|windsurf"],
      ["vibe", "(?:mistral\\s+)?vibe"], ["omi", "omi(?:\\s+cli)?"], ["alysis", "alysis(?:\\s+code)?"], ["clixad", "clixad"], ["nous", "nous(?:\\s+portal)?"], ["hermes", "hermes(?:\\s+agent)?"],
    ] as const;
    let latest = -1;
    let requested = task;
    for (const [connector, alias] of aliases) {
      const expression = new RegExp(`\\b(?:use|using|spawn|launch|delegate\\s+to|run|with)\\s+(?:(?:a|an|the)\\s+)?(?:${alias})\\b`, "gi");
      for (const match of text.matchAll(expression)) if (match.index! > latest) {
        latest = match.index!;
        const model = catalog.find((entry) => entry.connector === connector)?.catalog.models
          .filter((entry) => entry.manualOnly ? namesModel(text.slice(match.index), entry.id) : text.slice(match.index).includes(entry.id)).sort((a, b) => b.id.length - a.id.length)[0]?.id;
        requested = { ...task, connector, model: model ?? (task.connector === connector ? task.model : "") };
      }
    }
    return withoutUnaskedModel(requested, catalog, text);
  }

  async function invoke(activity: Activity, project: ProjectFolder | undefined, request: unknown) {
    if (activity.stopped) throw new Error("The Smart workflow was stopped.");
    const id = options.runs.start(project, request);
    activity.providerRunId = id;
    try {
      return await options.runs.waitForRun(id);
    } finally {
      activity.providerRunId = undefined;
    }
  }

  async function withEffort(choice: SmartChoice, task: SmartDelegation) {
    if (choice.connector !== "opencode" || choice.effort || !options.openCodeEfforts) return choice;
    const efforts = await options.openCodeEfforts(choice.model).catch(() => []);
    return { ...choice, effort: smartEffort(task, efforts) };
  }

  async function next(activity: Activity, catalog: readonly SmartCatalogEntry[], repair?: string) {
    const { run } = activity;
    const smart = run.smart!;
    let available = catalog;
    let lastFailure = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const automatic = available.filter((entry) => isAutomaticSmartConnector(entry.connector));
      const selected = smart.orchestrator;
      let coordinator: SmartOrchestrator | undefined;
      if (selected && !activity.limited.has(selected.connector) &&
          !activity.limited.has(`${selected.connector}:${selected.model}`)) {
        const entry = automatic.find(({ connector }) => connector === selected.connector);
        if (!entry) throw new Error("The selected orchestrator connector is unavailable.");
        if (remainingPercent(entry.quota, selected.model || entry.catalog.selected) === 0) activity.limited.add(selected.connector);
        else coordinator = selected;
      }
      if (!coordinator) {
        const strengths = smart.settings.strengths.find((entry) => entry.connector === selected?.connector && entry.model === selected?.model)?.strengths;
        const wantsDeep = selected && (/^(high|xhigh|max|ultra)$/.test(selected.effort) ||
          (strengths?.length ? strengths : modelStrengths(selected.model, "")).includes("deep"));
        const preferred = wantsDeep ? { ...COORDINATE, strength: "deep" as const } : COORDINATE;
        const policy = smart.settings.routingPolicy;
        let route: SmartChoice | undefined;
        if (policy && policy.fallback !== "smart") {
          // The saved coordinator chain decides. It is never reordered by price or billing.
          route = selectRouteForSmart(policy, automatic, {
            role: "coordinator", needs: ["coordinator"], allowOverage: smart.settings.allowOverage,
            excluded: [...activity.limited],
          }).choice;
        } else {
          const routing = { quotaLimited: activity.limited };
          route = smartCandidates(smart, automatic, preferred, routing)[0]
            ?? (wantsDeep ? smartCandidates(smart, automatic, COORDINATE, routing)[0] : undefined);
        }
        if (!route || !isAutomaticSmartConnector(route.connector)) break;
        coordinator = { ...await withEffort(route, preferred), connector: route.connector };
      }
      if (activity.stopped) throw new Error("The Smart workflow was stopped.");
      smart.orchestrator = coordinator;
      if (selected && (selected.connector !== coordinator.connector || selected.model !== coordinator.model)) {
        (smart.orchestratorSwitches ??= []).push({ from: selected, to: coordinator });
        if (find(run.id)) {
          void touch(run);
          options.notifyOrchestratorSwitch(run, selected, coordinator);
        }
      }
      const response = await invoke(activity, undefined, {
        providerId: coordinator.connector, mode: "chat", modelOverride: coordinator.model, effort: coordinator.effort,
        workflowPlanner: true, workflowRunId: run.id, timeoutMs: STEP_TIMEOUT,
        prompt: smartCoordinatorPrompt(run, available, results(run), repair),
      });
      run.usage = addRunUsage(run.usage, response.usage);
      addJobUsage(run, response.usage);
      if (activity.stopped) throw new Error("The Smart workflow was stopped.");
      const failure = runError(response);
      if (response.status !== "failed") return parseSmartAction(response);
      if (!QUOTA_ERROR.test(failure)) throw new Error(`Smart coordinator ${coordinator.connector} failed: ${failure}`);
      lastFailure = failure;
      if (MODEL_LIMIT_ERROR.test(failure)) activity.limited.add(`${coordinator.connector}:${coordinator.model}`);
      else activity.limited.add(coordinator.connector);
      available = await options.available(smart.settings, true);
    }
    throw new Error(lastFailure
      ? `Smart could not coordinate the workflow. The last provider error was: ${boundedText(lastFailure, 300)}`
      : "Smart needs an available automatic connector with sufficient quota to coordinate the workflow.");
  }

  function addWorker(run: WorkflowRun, step: WorkflowAgentStep) {
    run.definition.steps.push(step);
    run.currentIndex = run.steps.length;
    const result: WorkflowRun["steps"][number] = {
      stepId: step.id, status: "running", startedAt: new Date().toISOString(),
    };
    run.steps.push(result);
    return result;
  }

  async function delegate(activity: Activity, task: SmartDelegation, catalog: readonly SmartCatalogEntry[]) {
    const messageCount = activity.run.smart?.messages?.length ?? 0;
    const { run } = activity;
    const smart = run.smart!;
    const job = continuousOf(run);
    const target = job ? job.milestones.find((milestone) => milestone.id === task.milestone) ?? openMilestone(job) : undefined;
    const excluded = excludedWorkers(run);
    let available = catalog;
    const policy = smart.settings.routingPolicy;
    const usesPolicy = Boolean(policy && policy.fallback !== "smart");
    const maxAttempts = policy ? Math.max(2, policy.budgets.maxRouteChanges + 1) : 2;
    let transientRetries = 0;
    let retryRoute = "";
    for (let retry = 0; retry < maxAttempts && (job || smart.attempts < MAX_SMART_ATTEMPTS); retry++) {
      const needs: ModelRouteCapability[] = [task.edit ? "edit" : "chat"];
      const requested = task.connector ? available.filter((entry) => entry.connector === task.connector) : available;
      const bridged = usesPolicy && policy
        ? selectRouteForSmart(policy, requested, {
            role: "worker", ...(task.model ? { model: task.model } : {}), needs,
            excluded: [...excluded, ...activity.limited], allowOverage: smart.settings.allowOverage,
          }).choice
        : undefined;
      const routes = smartCandidates(smart, available, task, { excluded, quotaLimited: activity.limited });
      const route = usesPolicy ? bridged
        : smart.settings.agentControl === 2 ? routes[0]
        : routes.find((candidate) => candidate.connector === task.connector && candidate.model === task.model);
      if (!route) {
        if (usesPolicy && job) {
          // A continuous job parks once when the saved chain has no route left. It never asks twice.
          await park(activity, "blocked", "Every route the saved policy allows is exhausted, unavailable or skipped. Add a route to the policy or wait for a reset.");
          return "waiting";
        }
        await offerWorkers(activity, task, available, usesPolicy
          ? "Every route the saved policy allows for this step is unavailable, out of usage, or was skipped. Partial work has been kept. Which model would you like to use?"
          : `${task.connector ?? "The requested connector"} · ${task.model || "default model"} is unavailable or out of usage. Which model would you like to use?`);
        return "waiting";
      }
      const choice = await withEffort(route, task);
      if (usesPolicy && retryRoute !== `${choice.connector}:${choice.model}`) {
        retryRoute = `${choice.connector}:${choice.model}`;
        transientRetries = 0;
      }
      if (activity.stopped) return "cancelled";
      if (job) {
        if (!target) return "continue";
        // Persist the attempt and the lease-owning milestone before any provider starts.
        job.attempts++;
        target.attempts++;
        markActive(run);
      }
      const earlier = results(run);
      const inputs = task.inputs.filter((id) => earlier.some((entry) => entry.stepId === id));
      const step: WorkflowAgentStep = {
        id: `step-${run.steps.length + 1}`, kind: "agent", title: task.title, providerId: choice.connector,
        model: choice.model, effort: choice.effort, mode: task.mode, edit: task.edit,
        prompt: task.finishWithReply
          ? `Complete and verify the whole task. Reply directly to the user with the result, checks you ran, and any limitations.\n\n${task.prompt}`
          : task.prompt,
        inputs, output: "", timeoutMs: smart.settings.workerTimeoutMs ?? 15 * 60_000,
      };
      const record = addWorker(run, step);
      smart.selection[step.id] = choice;
      smart.attempts++;
      if (job && target) {
        target.tasks.push(step.id);
        if (target.state === "pending") target.state = "active";
        refreshHandoff(run);
      }
      const prompt = workflowStepPrompt(step, earlier.filter((entry) => inputs.includes(entry.stepId)), smart.answer, boundedText(run.goal ?? "", 2_000));
      if (choice.connector === "freebuff") {
        record.status = "waiting";
        smart.pending = { kind: "freebuff", stepId: step.id, prompt, finishWithReply: task.finishWithReply };
        run.status = "waiting";
        if (await touch(run)) {
          if (!activity.stopped && run.status === "waiting") options.notify(run);
        } else {
          delete smart.pending;
          record.status = "failed";
          throw new Error("Could not save the Freebuff handoff.");
        }
        return "waiting";
      }
      await touch(run);
      let directReply = "";
      let workerOutput = "";
      try {
        const workerId = options.runs.start(run.folder, {
          providerId: choice.connector, mode: task.mode, edit: task.edit, prompt,
          modelOverride: choice.model, effort: choice.effort, timeoutMs: step.timeoutMs, workflowRunId: run.id,
          ...(run.worktree && task.mode === "code" ? { worktreeId: run.worktree.id } : {}),
        });
        activity.providerRunId = record.runId = workerId;
        void touch(run);
        const completed = await options.runs.waitForRun(workerId);
        record.status = completed.status === "completed" ? "completed" : completed.status === "cancelled" ? "cancelled" : "failed";
        record.usage = completed.usage;
        workerOutput = runSummary(completed, 900);
        if (completed.worktree && completed.worktree.state !== "discarded") {
          run.worktree = completed.worktree;
          if (completed.diff) run.diff = completed.diff;
        }
        if (record.status === "failed") record.detail = runError(completed);
        if (record.status === "completed" && task.finishWithReply) {
          directReply = boundedText(completed.events.flatMap((event) => event.type === "message" ? [event.text] : []).join("\n\n"), 12_000);
        }
      } catch (error) {
        record.status = "failed";
        record.detail = boundedText(error instanceof Error ? error.message : String(error), 1_000);
      } finally {
        activity.providerRunId = undefined;
      }
      record.finishedAt = new Date().toISOString();
      run.usage = addRunUsage(run.usage, record.usage);
      addJobUsage(run, record.usage);
      if (job) recordJobResult(run, task, step, record.status,
        boundedText(directReply || (record.status === "completed" ? workerOutput : record.detail ?? ""), 600));
      if (record.status === "failed" && task.edit && run.worktree && !activity.stopped) {
        record.detail = boundedText(`${record.detail ?? ""}\nPartial changes: ${await options.inspectChanges(run)}`, 1_200);
      }
      const detail = record.detail ?? "";
      const timedOut = record.status === "failed" && RUNTIME_LIMIT_ERROR.test(detail);
      // A saved policy replaces text matching with one classified decision per failure.
      const decision = record.status === "failed" && policy
        ? decideFailure({ text: detail, timedOut }, { transientRetries, maxTransientRetries: policy.budgets.maxTransientRetries })
        : undefined;
      const limited = decision ? decision.action === "rotate" : record.status === "failed" && QUOTA_ERROR.test(detail);
      const modelLimited = !decision && limited && MODEL_LIMIT_ERROR.test(detail);
      if (limited) {
        const blocked = decision
          ? decision.action === "rotate" && decision.block === "route" ? `${choice.connector}:${choice.model}` : choice.connector
          : modelLimited ? `${choice.connector}:${choice.model}` : choice.connector;
        activity.limited.add(blocked);
        (smart.blockedRoutes ??= []).push(blocked);
      }
      void touch(run);
      if (activity.stopped || record.status === "cancelled") return "cancelled";
      if (decision?.action === "retry-same") {
        transientRetries++;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(decision.backoffMs, POLICY_MAX_WAIT_MS)));
        if (activity.stopped) return "cancelled";
        continue;
      }
      if (decision?.action === "rotate") {
        // The saved policy picks the next route for the same step, with no user prompt.
        continue;
      }
      if (decision?.action === "reconnect") {
        const refreshed = await options.available(smart.settings, true);
        await offerWorkers(activity, { ...task, connector: undefined, model: "", inputs: [...new Set([...task.inputs, step.id])] }, refreshed,
          `${choice.connector} needs a new sign-in before it can run this step. Reconnect it, or choose another model. Partial work has been kept.`);
        return "waiting";
      }
      if (job && record.status === "failed" && !limited && !timedOut) {
        const limit = job.budget.maxConsecutiveFailures ?? 3;
        if (job.consecutiveFailures >= limit) {
          await park(activity, "blocked", `Continuous job paused after ${job.consecutiveFailures} consecutive worker failures. Last error: ${boundedText(detail || "none", 400)}`);
          return "waiting";
        }
        // In a continuous job the coordinator decides whether to revise, retry or ask; never silently swap routes.
        return "continue";
      }
      if (limited || timedOut) {
        const refreshed = await options.available(smart.settings, true);
        const explanation = limited ? "ran out of usage" : "reached Honeycomb's task time limit";
        const continuation = { ...task, connector: undefined, model: "", inputs: [...new Set([...task.inputs, step.id])],
          prompt: boundedText(`${task.prompt}\n\nContinue the interrupted task. Inspect existing changes before editing. Previous worker ${choice.connector} / ${choice.model} ${explanation}.\n${detail}`, MAX_STEP_PROMPT) };
        await offerWorkers(activity, continuation, refreshed, limited
          ? `Model ${choice.model || "default"} for ${choice.connector} ran out of usage. Which model would you like to rotate to? Partial work has been kept.`
          : `${choice.connector} · ${choice.model || "default model"} reached Honeycomb's ${Math.round(step.timeoutMs! / 60_000)}-minute task time limit. This is not a provider usage limit. Continue with the same model or choose another provider. Partial work has been kept.`);
        return "waiting";
      }
      if (directReply && (smart.messages?.length ?? 0) === messageCount && !smart.continuous) {
        smart.reply = directReply;
        smart.replyFrom = choice.connector;
        return "completed";
      }
      if (record.status === "completed" || task.edit) return "continue";
      if (smart.settings.agentControl !== 2) return "continue";
      if (limited) {
        available = await options.available(smart.settings, true);
      } else {
        excluded.push(UNAVAILABLE_ERROR.test(detail) ? choice.connector : `${choice.connector}:${choice.model}`);
      }
    }
    return "continue";
  }

  async function drive(activity: Activity) {
    const { run } = activity;
    const smart = run.smart!;
    try {
      while (!activity.stopped) {
        run.currentIndex = run.steps.length;
        void touch(run);
        const exhausted = budgetPause(run);
        if (exhausted) {
          await park(activity, "budget-exhausted", exhausted);
          return;
        }
        const catalog = await options.available(smart.settings);
        let repair = "";
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const messageCount = smart.messages?.length ?? 0;
            const approved = smart.approvedTask;
            delete smart.approvedTask;
            const nextAction = approved ?? await next(activity, catalog, repair);
            const action = !approved && nextAction.action === "delegate" ? requestedWorker(run, nextAction, catalog) : nextAction;
            if ((smart.messages?.length ?? 0) !== messageCount) break;
            const job = continuousOf(run);
            if (job && action.action === "delegate") {
              const target = action.milestone ? job.milestones.find((milestone) => milestone.id === action.milestone) : openMilestone(job);
              if (action.milestone && !target) {
                repair = `Milestone ${action.milestone} is not part of this job. Choose one of: ${job.milestones.map((milestone) => milestone.id).join(", ")}.`;
                continue;
              }
              if (!target) {
                repair = "Every milestone is complete. Finish with the reviewed evidence.";
                continue;
              }
              if (target.state === "completed") {
                repair = `Milestone ${target.id} is already complete with its evidence. Choose the next open milestone or finish.`;
                continue;
              }
              const signature = `${target.id}\u0000${action.edit}\u0000${action.mode}\u0000${action.inputs.join(",")}\u0000${action.title}\u0000${action.prompt}`;
              if (job.lastTaskSignature === signature) job.repeatedTasks++;
              else {
                job.lastTaskSignature = signature;
                job.repeatedTasks = 0;
              }
              if (job.repeatedTasks >= 1) {
                await park(activity, "blocked", `Continuous job paused: the coordinator repeated the same task for milestone ${target.id} without new evidence. Review the milestone or choose a different approach.`);
                return;
              }
              action.milestone = target.id;
              const budgetStop = budgetPause(run);
              if (budgetStop) {
                await park(activity, "budget-exhausted", budgetStop);
                return;
              }
            }
            if (action.action === "finish") {
              if (job) {
                const open = job.milestones.filter((milestone) => milestone.state !== "completed");
                if (open.length) {
                  job.prematureFinishes++;
                  if (job.prematureFinishes >= 2) {
                    await park(activity, "blocked", `Continuous job paused: the coordinator tried to finish before the acceptance evidence existed for ${open.map((milestone) => `${milestone.id} (${milestone.state})`).join(", ")}.`);
                    return;
                  }
                  repair = continuousFinishRepair(job);
                  continue;
                }
              }
              smart.reply = action.reply;
              if (job) {
                pauseJob(run, "completed");
                job.stopReason = "All milestones completed with reviewed evidence.";
                refreshHandoff(run, action.reply);
              }
              run.status = "completed";
              return;
            }
            if (action.action === "ask") {
              smart.pending = { kind: "question", question: action.reply };
              if (job) pauseJob(run, "paused", action.reply);
              run.status = "waiting";
              return;
            }
            if (!job && smart.attempts >= MAX_SMART_ATTEMPTS) throw new Error("Worker limit reached. Summarize what completed.");
            if (!approved && smart.settings.agentControl !== 2) {
              if (smart.settings.agentControl === 0) {
                smart.pending = { kind: "question", question: "This task needs an agent. Agents are disabled in Settings. Enable proposals to review a worker before launching it." };
              } else {
                await offerWorkers(activity, action, catalog, "Would you like me to do the work myself, or delegate to a different model?");
              }
              run.status = "waiting";
              return;
            }
            const outcome = await delegate(activity, action, catalog);
            if (outcome === "continue") break;
            if (outcome === "cancelled" || outcome === "completed") run.status = outcome;
            return;
          } catch (error) {
            if (activity.stopped) break;
            if (error instanceof Error && error.message.startsWith("Smart coordinator ")) throw error;
            if (error instanceof Error && error.message.startsWith("The approved worker is unavailable.")) {
              smart.pending = { kind: "question", question: error.message };
              run.status = "waiting";
              return;
            }
            if (attempt) throw error;
            repair = boundedText(error instanceof Error ? error.message : String(error), 1_000);
          }
        }
      }
      run.status = "cancelled";
    } catch (error) {
      run.status = "failed";
      run.error = error instanceof Error ? error.message : String(error);
      pauseJob(run, "blocked", run.error);
    } finally {
      if (activity.stopped) {
        run.status = "cancelled";
        pauseJob(run, "paused", "Stopped by the owner.");
      }
      if (run.status !== "waiting") {
        delete smart.pending;
        run.finishedAt = new Date().toISOString();
      }
      active = undefined;
      await touch(run);
    }
  }

  /** Restores continuous milestone state from a checkpoint. Nothing is launched until the owner resumes. */
  function adoptContinuousJob(id: unknown, job: unknown) {
    const run = requireRun(id);
    if (run.status === "running" || run.status === "stopping" || active?.run === run) {
      throw new Error("Stop the workflow before restoring a continuous checkpoint.");
    }
    const normalized = normalizeContinuousJob(job);
    if (!normalized) throw new Error("This checkpoint has invalid continuous job state.");
    run.smart.continuous = normalized;
    delete run.smart.pending;
    delete run.finishedAt;
    delete run.error;
    run.status = "interrupted";
    void touch(run);
    return run.id;
  }

  function resume(id: unknown) {
    const run = requireRun(id);
    // An interrupted continuous job is deliberately recoverable: the owner chooses to resume it.
    const recovering = run.status === "interrupted" && Boolean(run.smart.continuous);
    if ((run.status !== "waiting" && !recovering) || run.smart.pending) throw new Error("This workflow is not ready to resume.");
    const activity = occupy(run);
    if (recovering) {
      delete run.finishedAt;
      delete run.error;
    }
    run.status = "running";
    markActive(run);
    activity.task = drive(activity);
  }

  function pendingFreebuff(id: unknown) {
    const run = requireRun(id);
    const pending = run.smart.pending;
    const step = run.definition.steps.find((entry) => entry.id === (pending?.kind === "freebuff" ? pending.stepId : undefined));
    const record = run.steps.find((entry) => entry.stepId === step?.id);
    if (run.status !== "waiting" || pending?.kind !== "freebuff" || step?.kind !== "agent" || !record) {
      throw new Error("This Smart workflow is not waiting for Freebuff.");
    }
    return { run, pending, step, record };
  }

  function advanceWhenIdle(run: WorkflowRun) {
    void touch(run);
    if (!active && !options.runs.hasActiveRun() && options.canStart()) resume(run.id);
  }

  function selectWorker(id: unknown, connector: unknown, model: unknown, revision: unknown) {
    const run = requireRun(id);
    if (run.status !== "waiting" || run.smart.pending?.kind !== "question" || !run.smart.proposedTask || !run.smart.workerOptions) {
      throw new Error("This model picker has expired. Open the current provider choices to continue.");
    }
    if (revision !== run.revision) throw new Error("The provider choices changed. Select from the latest choices.");
    const choice = run.smart.workerOptions.find((entry) => entry.connector === connector && entry.model === model);
    if (!choice?.available) throw new Error("That connector and model are unavailable. Choose another model.");
    run.smart.approvedTask = { ...run.smart.proposedTask, connector: choice.connector, model: choice.model, effort: choice.effort };
    const prior = (run.smart.answer ?? "").replace(/Select worker \d+/gi, "A model was selected through the provider picker");
    run.smart.answer = boundedText(`${prior}\nSelected connector: ${choice.connector}. Selected model: ${choice.model || "CLI default"}. Continue the proposed task with this route.`, 4_000);
    delete run.smart.workerOptions;
    delete run.smart.proposedTask;
    delete run.smart.pending;
    advanceWhenIdle(run);
  }

  return {
    history: () => records,
    find,
    selectWorker,
    async deleteRun(id: string) {
      const index = records.findIndex((run) => run.id === id);
      const run = records[index];
      if (!run) return false;
      if (["running", "waiting", "stopping"].includes(run.status) || active?.run.id === id) throw new Error("Stop or finish the workflow before deleting it.");
      records.splice(index, 1);
      await options.save(records);
      return true;
    },
    busy: () => Boolean(active),
    restore(saved: readonly WorkflowRun[]) {
      for (const run of saved) {
        if (!run.smart) continue;
        const smart = run.smart;
        const restoredJob = normalizeContinuousJob(smart.continuous);
        if (restoredJob) smart.continuous = restoredJob;
        else delete smart.continuous;
        if (run.status === "waiting" && smart.pending?.kind === "question" && !smart.proposedTask && /worker\s*\d+/i.test(smart.pending.question)) {
          const last = [...run.definition.steps].reverse().find((step) => step.kind === "agent");
          smart.proposedTask = { action: "delegate", title: last?.title ?? "Continue the interrupted task", strength: "coding",
            prompt: boundedText(`${last?.kind === "agent" ? last.prompt : run.goal ?? ""}\n\nContinue the interrupted task. Inspect and preserve existing changes in the saved worktree before editing.`, MAX_STEP_PROMPT),
            mode: last?.kind === "agent" ? last.mode : smart.access === "chat" ? "chat" : "code",
            edit: last?.kind === "agent" ? last.edit : smart.access === "edit", connector: undefined, model: "", effort: "", reason: "Recover an interrupted task", inputs: last ? [last.id] : [] };
          smart.workerOptions = [];
          smart.pending.question = "The previous numbered model selection could not be resolved. Partial work has been kept. Refresh provider choices to select a connector and model and continue.";
        }
        smart.answer = smart.answer?.replace(/Select worker \d+/gi, "A model was selected through the provider picker");
        for (const step of run.steps) restoreUsageClock(step);
        if (run.status === "running" || run.status === "stopping") {
          run.status = "interrupted";
          run.finishedAt = new Date().toISOString();
          for (const step of run.steps) if (step.status === "running") step.status = "cancelled";
          if (smart.continuous) {
            pauseJob(run, "interrupted", "Honeycomb closed before this continuous job finished. Completed milestones and worktree changes are preserved; resume to continue.");
            // No-progress detection belongs to one active session; an interrupted retry is deliberate.
            delete smart.continuous.lastTaskSignature;
            smart.continuous.repeatedTasks = 0;
            delete smart.pending;
            for (const step of run.steps) if (step.status === "waiting" || step.status === "running") step.status = "cancelled";
          }
          run.revision++;
        }
        records.push(run);
      }
    },
    start(request: SmartRunRequest, folder: ProjectFolder | undefined, context: string, settings: SmartSettings, worktree?: RunWorktree) {
      const run = newRun(request, folder, context, settings);
      if (worktree) {
        if (worktree.state === "applied" || worktree.state === "discarded") throw new Error("This worktree is no longer available for continuation.");
        Object.assign(run, { worktree });
      }
      const activity = occupy(run);
      records.unshift(run);
      activity.task = drive(activity);
      return run.id;
    },
    async preview(request: SmartRunRequest, folder: ProjectFolder | undefined, context: string, settings: SmartSettings) {
      const activity = occupy(newRun(request, folder, context, settings));
      let release!: () => void;
      activity.task = new Promise((resolve) => { release = resolve; });
      try {
        const catalog = await options.available(settings);
        const action = await next(activity, catalog);
        const orchestrator = activity.run.smart?.orchestrator;
        if (action.action !== "delegate") return { reply: action.reply, orchestrator };
        const task = withoutUnaskedModel(action, catalog, userText(activity.run));
        const choice = smartCandidates(activity.run.smart!, catalog, task, { quotaLimited: activity.limited })[0];
        return choice ? { choice: await withEffort(choice, action), orchestrator }
          : { reply: "No available model matches the step with the approved access and quota.", orchestrator };
      } finally {
        active = undefined;
        release();
      }
    },
    message(id: unknown, value: unknown) {
      const run = requireRun(id);
      const text = typeof value === "string" ? value.trim() : "";
      if (!text || text.length > 2_000 || text.includes("\0")) throw new Error("Enter a message of up to 2,000 characters.");
      const terminal = ["completed", "failed", "cancelled", "interrupted"].includes(run.status);
      if (!terminal && run.status !== "running" && run.status !== "waiting") throw new Error("This workflow is no longer accepting messages.");
      if (terminal && run.worktree && (run.worktree.state === "applied" || run.worktree.state === "discarded")) {
        throw new Error("This workflow's worktree is no longer available for continuation. Start a new workflow.");
      }
      const continuation = terminal ? occupy(run) : undefined;
      const lastFinished = Math.max(0, ...run.steps.map((step) => Date.parse(step.finishedAt ?? "") || 0));
      (run.smart.messages ??= []).push({ text, sentAt: new Date(Math.max(Date.now(), lastFinished + 1)).toISOString() });
      run.smart.answer = `${run.smart.answer ?? ""}\nFollow-up from user: ${text}`.slice(-8_000);
      if (run.smart.pending?.kind === "freebuff") run.smart.pending.finishWithReply = false;
      const directive = freebuffDirective(text);
      if (directive === "request") for (const step of run.steps) {
        if (step.status === "skipped" && run.smart.selection[step.stepId]?.connector === "freebuff" && step.detail === "The user requested an automatic connector.") step.detail = "Previously skipped; the user requested Freebuff again.";
      }
      if (directive !== "default" && run.smart.freebuffDirective !== "exclude") run.smart.freebuffDirective = directive;
      if (continuation) {
        if (run.smart.reply) {
          let history: unknown = [];
          try { history = JSON.parse(run.smart.context || "[]"); } catch { /* Ignore malformed saved context. */ }
          const messages = Array.isArray(history) ? history.slice(-19) : [];
          messages.push({ assistant: boundedText(run.smart.reply, 8_000) });
          run.smart.context = JSON.stringify(messages);
        }
        delete run.error;
        delete run.finishedAt;
        delete run.smart.reply;
        delete run.smart.replyFrom;
        delete run.smart.pending;
        delete run.smart.proposedTask;
        delete run.smart.approvedTask;
        run.smart.attempts = 0;
        const job = run.smart.continuous;
        if (job) {
          job.status = "active";
          delete job.waitingReason;
          delete job.stopReason;
          job.prematureFinishes = 0;
          job.repeatedTasks = 0;
          delete job.lastTaskSignature;
          job.clockStartedAt ??= new Date().toISOString();
          job.updatedAt = new Date().toISOString();
        }
        run.status = "running";
        continuation.task = drive(continuation);
      } else if (run.smart.pending?.kind === "question") {
        delete run.smart.proposedTask;
        const job = run.smart.continuous;
        if (job) extendBudget(job);
        delete run.smart.pending;
        advanceWhenIdle(run);
      } else void touch(run);
    },
    async answer(id: unknown, value: unknown) {
      const run = requireRun(id);
      if (run.status !== "waiting" || run.smart.pending?.kind !== "question") throw new Error("This workflow is not waiting for an answer.");
      const answer = typeof value === "string" ? value.trim() : "";
      if (!answer || answer.length > 2_000 || answer.includes("\0")) throw new Error("Enter an answer of up to 2,000 characters.");
      const legacySelection = /^Select worker (\d+)$/i.exec(answer);
      if (legacySelection) {
        const choice = run.smart.workerOptions?.[Number(legacySelection[1])];
        if (!choice) throw new Error("This numbered model selection has expired. Choose a provider and model from the current picker.");
        selectWorker(id, choice.connector, choice.model, run.revision);
        return;
      }
      if (answer === "Refresh worker options" && run.smart.proposedTask) {
        const catalog = await options.available(run.smart.settings, true);
        run.smart.blockedRoutes = (run.smart.blockedRoutes ?? []).filter((blocked) => {
          const entry = catalog.find((item) => blocked === item.connector || blocked.startsWith(`${item.connector}:`));
          const model = entry && blocked.startsWith(`${entry.connector}:`) ? blocked.slice(entry.connector.length + 1) : entry?.catalog.selected ?? "";
          return !entry || remainingPercent(entry.quota, model) !== undefined && remainingPercent(entry.quota, model)! <= 0;
        });
        await offerWorkers({ run, limited: new Set(), stopped: false }, run.smart.proposedTask, catalog, run.smart.pending.question);
        return;
      }
      if (run.smart.proposedTask) {
        if (answer === "Approve agent") {
          if (run.smart.workerOptions) throw new Error("Choose a model from the available options.");
          run.smart.approvedTask = run.smart.proposedTask;
        }
        delete run.smart.workerOptions;
        delete run.smart.proposedTask;
      }
      const directive = freebuffDirective(answer);
      if (directive === "request") for (const step of run.steps) {
        if (step.status === "skipped" && run.smart.selection[step.stepId]?.connector === "freebuff" && step.detail === "The user requested an automatic connector.") step.detail = "Previously skipped; the user requested Freebuff again.";
      }
      if (directive !== "default" && run.smart.freebuffDirective !== "exclude") run.smart.freebuffDirective = directive;
      run.smart.answer = boundedText(`${run.smart.answer ?? ""}\nQuestion: ${run.smart.pending.question}\nAnswer: ${answer}`, 4_000);
      const job = run.smart.continuous;
      if (job) extendBudget(job);
      delete run.smart.pending;
      advanceWhenIdle(run);
    },
    resume,
    adoptContinuousJob,
    pendingFreebuff,
    usageTimer(id: string, active: boolean) {
      const { run, record } = pendingFreebuff(id);
      setUsageClock(record, active);
      void touch(run);
    },
    async attachFreebuffWorktree(id: unknown, worktree: NonNullable<WorkflowRun["worktree"]>) {
      const { run } = pendingFreebuff(id);
      run.worktree = worktree;
      if (!await touch(run)) throw new Error("Could not save the workflow worktree.");
    },
    replyFreebuff(id: unknown, value: unknown, reportedModel: unknown, diff?: RunDiff) {
      const { run, pending, record } = pendingFreebuff(id);
      const reply = typeof value === "string" ? value.trim() : "";
      if (!reply || reply.length > MAX_FREEBUFF_REPLY || reply.includes("\0")) throw new Error("Enter a completed Freebuff reply.");
      if (typeof reportedModel === "string" && reportedModel.trim() && reportedModel.length <= 200 && !/[\u0000-\u001f]/.test(reportedModel)) {
        record.detail = `Model used: ${reportedModel.trim()}`;
      }
      record.freebuffReply = reply;
      setUsageClock(record, false);
      if (diff) run.diff = diff;
      record.status = "completed";
      record.finishedAt = new Date().toISOString();
      delete run.smart.pending;
      if (pending.finishWithReply) {
        run.smart.reply = reply;
        run.smart.replyFrom = "freebuff";
        run.status = "completed";
        run.finishedAt = record.finishedAt;
        void touch(run);
        return;
      }
      advanceWhenIdle(run);
    },
    reroute(id: unknown) {
      const { run, record } = pendingFreebuff(id);
      record.status = "skipped";
      record.detail = "The user requested an automatic connector.";
      record.finishedAt = new Date().toISOString();
      delete run.smart.pending;
      advanceWhenIdle(run);
    },
    async stop(id: unknown) {
      const run = requireRun(id);
      if (active?.run === run) {
        const { task, providerRunId } = active;
        if (run.status === "waiting") {
          const step = run.steps[run.currentIndex];
          if (step?.status === "waiting") {
            step.status = "cancelled";
            step.finishedAt = new Date().toISOString();
          }
        }
        active.stopped = true;
        run.status = "stopping";
        const job = continuousOf(run);
        if (job) {
          job.stopReason = "Stopped by the owner.";
          pauseJob(run, "paused", job.stopReason);
        }
        void touch(run);
        if (providerRunId) options.runs.stop(providerRunId);
        await task;
      } else if (run.status === "waiting") {
        const step = run.steps[run.currentIndex];
        if (step?.status === "waiting") {
          step.status = "cancelled";
          step.finishedAt = new Date().toISOString();
        }
        delete run.smart.pending;
        const job = continuousOf(run);
        if (job) {
          job.stopReason = "Stopped by the owner.";
          pauseJob(run, "paused", job.stopReason);
        }
        run.status = "cancelled";
        run.finishedAt = new Date().toISOString();
        await touch(run);
      }
    },
    async shutdown() {
      const activity = active;
      if (!activity) return;
      if (activity.run.status !== "waiting") {
        activity.stopped = true;
        if (activity.providerRunId) options.runs.stop(activity.providerRunId);
      }
      await activity.task;
    },
    setWorktreeState(id: string, state: NonNullable<WorkflowRun["worktree"]>["state"]) {
      for (const run of records) {
        if (run.worktree?.id !== id) continue;
        run.worktree.state = state;
        void touch(run);
      }
    },
  };
}
