import { basename } from "node:path";
import { providers } from "../providers/index.js";
import { createRunService } from "../service/runs.js";
import type { WorktreeManager } from "../service/worktree.js";
import type { CliProviderId, ProjectFolder, Run } from "../shared/contracts.js";
import {
  CONNECTOR_DEFAULT_MODEL, coordinatorPrompt, coordinatorReply, parsePlan,
  type RuntimeConfig, type RuntimePlan, type RuntimePlanAssignment,
} from "../shared/runtime.js";
import type { RunRecord } from "./store.js";

/**
 * Native work goes through the app's existing provider adapters and run service. The runtime adds
 * durable identity and policy; it does not add a second way to call a provider.
 */

export interface ExecutorPlanInput {
  goal: string;
  projectPath: string;
  config: RuntimeConfig;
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
}

export interface ExecutorRunResult {
  status: "completed" | "failed" | "cancelled";
  text: string;
  usage?: Record<string, number>;
}

export interface RuntimeExecutor {
  plan(input: ExecutorPlanInput): Promise<RuntimePlan>;
  run(input: ExecutorRunInput): Promise<ExecutorRunResult>;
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
}): RuntimeExecutor {
  const runs = createRunService(
    () => undefined,
    undefined,
    options.worktrees,
    undefined,
    {
      parallelRuns: () => options.config().maxConcurrentAssignments,
      parallelCode: true,
    },
  );

  async function runToCompletion(request: Parameters<typeof runs.start>[1], folder: ProjectFolder,
    signal: AbortSignal, timeoutMs: number) {
    const payload = { ...request as Record<string, unknown>, timeoutMs };
    const runId = runs.start(folder, payload);
    const abort = () => runs.stop(runId);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await runs.waitForRun(runId);
    } finally {
      signal.removeEventListener("abort", abort);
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

  return {
    async plan({ goal, projectPath, config }) {
      const coordinator = config.coordinatorRoutes[0];
      if (!coordinator) throw new Error("No coordinator route is configured.");
      const slash = coordinator.indexOf("/");
      const connector = coordinator.slice(0, slash);
      const model = coordinator.slice(slash + 1);
      const controller = new AbortController();
      const run = await runToCompletion({
        providerId: providerId(connector),
        mode: "code",
        prompt: coordinatorPrompt({ goal, projectPath, maxAssignments: config.maxAssignmentsPerRun, connectors: config.connectors }),
        ...modelOverride(model),
      }, project(projectPath), controller.signal, 5 * 60_000);
      if (run.status !== "completed") throw new Error(errorText(run));
      return parsePlan(coordinatorReply(messageText(run)));
    },
    async run({ run, assignment, connector, model, prompt, projectPath, worktree, signal }) {
      const result = await runToCompletion({
        providerId: providerId(connector),
        mode: "code",
        prompt,
        ...modelOverride(model),
        ...(worktree ? { edit: true, worktreeId: worktree.id } : {}),
      }, project(projectPath), signal, 10 * 60_000);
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
  function planFor(goal: string): RuntimePlan {
    if (goal.includes("#badplan")) return { summary: "broken", assignments: [] };
    const editing = goal.includes("#edit");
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
    async plan({ goal }) {
      return planFor(goal);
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
}): RuntimeExecutor {
  return process.env.HONEYCOMB_RUNTIME_EXECUTOR === "fixture"
    ? createFixtureExecutor()
    : createNativeExecutor(options);
}
