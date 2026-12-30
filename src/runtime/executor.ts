import { basename } from "node:path";
import { providers, resolveExecutable } from "../providers/index.js";
import { createRunService } from "../service/runs.js";
import type { WorktreeManager } from "../service/worktree.js";
import type { CliProviderId, ProjectFolder, Run, RunEvent, ToolActivityState } from "../shared/contracts.js";
import {
  CONNECTOR_DEFAULT_MODEL, coordinatorPrompt, coordinatorReply, parsePlan,
  type ConnectorProbe, type RunAccessMode, type RuntimeConfig, type RuntimePlan, type RuntimePlanAssignment,
} from "../shared/runtime.js";
import type { RunRecord } from "./store.js";

/**
 * Native work goes through the app's existing provider adapters and run service. The runtime adds
 * durable identity and policy; it does not add a second way to call a provider.
 */

/** One sanitized activity observation forwarded by the native executor. Identity is added by the service. */
export interface RuntimeActivityEvent {
  kind: string;
  text: string;
  state?: ToolActivityState;
  tool?: string;
  detail?: string;
  at?: string;
}

/** Converts a run-service event into an activity observation, or nothing when it is not activity. */
export function activityFromRunEvent(event: RunEvent): RuntimeActivityEvent | undefined {
  // Streamed answer text is recorded as the attempt result, not as per-chunk activity.
  if (event.type === "message" || event.type === "usage") return undefined;
  const record = event as Record<string, unknown>;
  const state = typeof record.state === "string" ? record.state as ToolActivityState : undefined;
  const tool = typeof record.tool === "string" ? record.tool : undefined;
  const detail = typeof record.detail === "string" ? record.detail : undefined;
  return {
    kind: event.type,
    text: typeof event.text === "string" ? event.text : "",
    at: event.at,
    ...(state ? { state } : {}),
    ...(tool ? { tool } : {}),
    ...(detail ? { detail } : {}),
  };
}

export interface ExecutorPlanInput {
  goal: string;
  prompt: string;
  projectPath: string;
  /** The coordinator route the run selected. Policy already permitted it. */
  route: { connector: string; model: string };
  config: RuntimeConfig;
  /** The route the caller requires for every assignment. The plan may not replace it. */
  requiredRoute?: { connector: string; model: string };
  /** The access the caller required for the run. The planner must honour it. */
  access?: RunAccessMode;
  /** Live activity from the planning connector, correlated by the service. */
  onEvent?: (event: RuntimeActivityEvent) => void;
}

export interface ExecutorRunInput {
  run: RunRecord;
  assignment: { title: string; goal: string; acceptance: string; capabilities: readonly string[] };
  connector: string;
  model: string;
  prompt: string;
  projectPath: string;
  worktree?: { id: string; path: string; baseCommit: string };
  signal: AbortSignal;
  /** Live activity from this assignment's connector turn, correlated by the service. */
  onEvent?: (event: RuntimeActivityEvent) => void;
}

export interface ExecutorRunResult {
  status: "completed" | "failed" | "cancelled";
  text: string;
  usage?: Record<string, number>;
}

export interface RuntimeExecutor {
  plan(input: ExecutorPlanInput): Promise<RuntimePlan>;
  run(input: ExecutorRunInput): Promise<ExecutorRunResult>;
  /**
   * Reports whether this build can launch the connector. The fixture executor omits it, so
   * protocol tests do not need an installed CLI.
   */
  availability?(connector: string): Promise<ConnectorProbe>;
}

function messageText(run: Run): string {
  return run.events.flatMap((event) => event.type === "message" ? [event.text] : []).join("\n").trim();
}

function errorText(run: Run): string {
  const error = run.events.filter((event) => event.type === "error" || event.type === "notice").at(-1);
  return error && "text" in error ? error.text : "The connector did not complete the work.";
}

function project(path: string): ProjectFolder {
  return { name: basename(path) || "Project", path };
}

export function createNativeExecutor(options: {
  worktrees: WorktreeManager;
  config: () => RuntimeConfig;
  /** A Honeycomb-downloaded OpenCode executable, which discovery does not find on PATH. */
  managedOpenCode?: () => string | undefined;
}): RuntimeExecutor {
  /**
   * A scoped run service binds the live activity observer to one runtime call before the turn
   * starts, so even the first "started" event carries the right run and attempt identity. The
   * runtime scheduler already limits concurrency through its slots and leases.
   */
  function scopedRuns(onEvent?: (event: RuntimeActivityEvent) => void) {
    return createRunService(
      () => undefined,
      (provider) => ({ ...(provider === "opencode" && options.managedOpenCode?.() ? { executable: options.managedOpenCode() } : {}) }),
      options.worktrees,
      undefined,
      {
        parallelRuns: () => options.config().maxConcurrentAssignments,
        parallelCode: true,
        // The runtime does its own scheduling, so read-only assignments may overlap.
        parallelReads: true,
        ...(onEvent ? { onEvent: (_run, event) => {
          try {
            const activity = activityFromRunEvent(event);
            if (activity) onEvent(activity);
          } catch { /* An observer must not break the run. */ }
        } } : {}),
      },
    );
  }

  /**
   * The runtime scheduler admits work, so a turn waits in the run service's queue instead of
   * failing when another accepted turn is active. Cancellation removes it from the queue.
   */
  async function runToCompletion(request: Parameters<ReturnType<typeof scopedRuns>["start"]>[1], folder: ProjectFolder,
    signal: AbortSignal, timeoutMs: number, onEvent?: (event: RuntimeActivityEvent) => void) {
    const runs = scopedRuns(onEvent);
    const payload = { ...request as Record<string, unknown>, timeoutMs };
    if (signal.aborted) throw new Error("The run was cancelled before the connector started.");
    let runId = "";
    const abort = () => { if (runId) runs.stop(runId); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      try {
        runId = await runs.schedule(folder, payload, signal);
      } catch (error) {
        if (signal.aborted) throw new Error("The run was cancelled before the connector started.");
        throw error;
      }
      return await runs.waitForRun(runId);
    } finally {
      signal.removeEventListener("abort", abort);
      await runs.shutdown().catch(() => undefined);
    }
  }

  function providerId(connector: string): CliProviderId {
    if (!providers.has(connector)) throw new Error(`${connector} is not a native connector in this build.`);
    return connector as CliProviderId;
  }

  /** A default route runs with whatever model the connector saved; it sends no model override. */
  function modelOverride(model: string) {
    return model && model !== CONNECTOR_DEFAULT_MODEL ? { modelOverride: model } : {};
  }

  async function availability(connector: string): Promise<ConnectorProbe> {
    const provider = providers.get(connector);
    if (!provider) {
      return { status: "unsupported-capability", detail: `${connector} is not a CLI connector in this build.`,
        action: "Choose a connector that Honeycomb can launch." };
    }
    const canCoordinate = provider.editOnly !== true;
    const canEdit = true;
    const action = `Install ${provider.name} and choose Refresh in Connectors, or set ${provider.override} to the absolute path of its executable.`;
    try {
      const executable = await resolveExecutable(provider, options.managedOpenCode?.());
      return executable ? { status: "ready", canCoordinate, canEdit }
        : { status: "missing-executable", detail: `${provider.name} was not found on PATH or in Honeycomb's managed install folder.`, action, canCoordinate, canEdit };
    } catch (error) {
      return { status: "missing-executable", detail: error instanceof Error ? error.message : String(error), action, canCoordinate, canEdit };
    }
  }

  return {
    availability,
    async plan({ goal, prompt, projectPath, route, config, requiredRoute, access, onEvent }) {
      if (!route.connector || !route.model) throw new Error("No coordinator route is configured.");
      const controller = new AbortController();
      const run = await runToCompletion({
        providerId: providerId(route.connector),
        mode: "code",
        prompt: coordinatorPrompt({ goal, request: prompt, projectPath,
          maxAssignments: config.maxAssignmentsPerRun, connectors: config.connectors,
          ...(requiredRoute ? { requiredRoute } : {}), ...(access ? { access } : {}) }),
        ...modelOverride(route.model),
      }, project(projectPath), controller.signal, 5 * 60_000, onEvent);
      if (run.status !== "completed") throw new Error(errorText(run));
      return parsePlan(coordinatorReply(messageText(run)));
    },
    async run({ run, assignment, connector, model, prompt, projectPath, worktree, signal, onEvent }) {
      const result = await runToCompletion({
        providerId: providerId(connector),
        mode: "code",
        prompt,
        ...modelOverride(model),
        ...(worktree ? { edit: true, worktreeId: worktree.id } : {}),
      }, project(projectPath), signal, 10 * 60_000, onEvent);
      const usage = Object.fromEntries(Object.entries(result.usage).filter(([, value]) => typeof value === "number")) as Record<string, number>;
      return {
        status: result.status === "completed" ? "completed" : result.status === "cancelled" ? "cancelled" : "failed",
        text: result.status === "completed" ? messageText(result) || `Completed ${assignment.title}.` : errorText(result),
        usage,
      };
    },
  };
}

/**
 * A deterministic executor for tests and for an owner who wants to exercise the protocol without a
 * provider account. It is selected only by an explicit environment flag, never by a request.
 */
export function createFixtureExecutor(): RuntimeExecutor {
  function planFor(goal: string, access?: RunAccessMode): RuntimePlan {
    if (goal.includes("#badplan")) return { summary: "broken", assignments: [] };
    const editing = access === "edit" ? true : access === "read" ? false : goal.includes("#edit");
    const first: RuntimePlanAssignment = {
      title: "Do the work",
      goal,
      acceptance: "The result answers the goal.",
      dependsOn: [],
      capabilities: editing ? ["edit"] : ["read"],
    };
    if (!goal.includes("#two")) return { summary: "One assignment finishes the goal.", assignments: [first] };
    return {
      summary: "Inspect first, then summarize.",
      assignments: [
        { ...first, title: "Inspect the project", goal: `Inspect: ${goal}` },
        {
          title: "Summarize the inspection",
          goal: `Summarize: ${goal}`,
          acceptance: "The summary names the earlier findings.",
          dependsOn: [0],
          capabilities: ["read"],
        },
      ],
    };
  }

  return {
    async plan({ goal, access }) {
      return planFor(goal, access);
    },
    async run({ assignment, connector, model, signal }) {
      await new Promise((resolve) => setTimeout(resolve, Number(process.env.HONEYCOMB_RUNTIME_FIXTURE_DELAY_MS ?? 5)));
      if (signal.aborted) return { status: "cancelled", text: "Stopped." };
      if (assignment.goal.includes("#fail")) return { status: "failed", text: "The fixture worker reported a failure." };
      return {
        status: "completed",
        text: `Fixture result for “${assignment.title}” using ${connector}/${model}.`,
        usage: { outputTokens: 12 },
      };
    },
  };
}

export function createExecutor(options: {
  worktrees: WorktreeManager;
  config: () => RuntimeConfig;
  managedOpenCode?: () => string | undefined;
}): RuntimeExecutor {
  return process.env.HONEYCOMB_RUNTIME_EXECUTOR === "fixture"
    ? createFixtureExecutor()
    : createNativeExecutor(options);
}
