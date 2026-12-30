import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callRuntime } from "../runtime/ipc.js";
import type { RuntimeHandle } from "../runtime/launcher.js";

/**
 * The Honeycomb MCP tools. The stdio adapter and the runtime localhost HTTP endpoint share
 * these tools, so both act on the same background runtime.
 */
export const MCP_SERVER_NAME = "honeycomb";
const MCP_SERVER_VERSION = "0.3.0";
const DELEGATE_RESULT_LIMIT = 16_000;

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

interface StartedRun {
  run: { id: string; status: string };
  created: boolean;
  warning?: string;
}

interface AttemptOutcome {
  id?: string;
  status?: string;
  connector?: string;
  model?: string;
  workerKind?: string;
  workerId?: string;
  worktree?: { id?: string; path?: string; baseCommit?: string };
  result?: string;
}

interface AssignmentOutcome {
  id?: string;
  title?: string;
  status?: string;
  connector?: string;
  model?: string;
  capabilities?: string[];
  result?: string;
  attempts?: AttemptOutcome[];
}

interface ApplyOutcome {
  applyId: string;
  attemptId: string;
  status: string;
  branch: string;
  targetCommit: string;
  commit?: string;
  reason?: string;
  requestedAt: string;
  decidedAt?: string;
}

interface RunOutcome {
  runId?: string;
  status?: string;
  runUrl?: string;
  projectId?: string;
  projectPath?: string;
  goal?: string;
  access?: string;
  summary?: string;
  result?: string;
  reason?: string;
  error?: string;
  waitingReason?: string;
  coordinator?: string;
  coordinatorModel?: string;
  routeId?: string;
  workerRoute?: string;
  createdAt?: string;
  updatedAt?: string;
  assignments?: AssignmentOutcome[];
  applies?: ApplyOutcome[];
}

interface EditAttemptOutcome {
  attemptId: string;
  assignmentId: string;
  title: string;
  status: string;
  connector?: string;
  model?: string;
  worktree: { id: string; path: string; baseCommit: string };
  result?: string;
}

/** The newest finished or failed attempt that has a worktree to review. */
function editAttemptOf(run: RunOutcome): EditAttemptOutcome | undefined {
  const entries = (run.assignments ?? []).flatMap((assignment) =>
    (assignment.attempts ?? []).flatMap((attempt) => {
      if (!attempt.worktree) return [];
      if (attempt.status === "leased" || attempt.status === "cancelled") return [];
      return [{
        attempt,
        assignmentId: assignment.id ?? "",
        title: assignment.title ?? "",
      }];
    }));
  const latest = entries.at(-1);
  if (!latest || !latest.attempt.worktree) return undefined;
  return {
    attemptId: latest.attempt.id ?? "",
    assignmentId: latest.assignmentId,
    title: latest.title,
    status: latest.attempt.status ?? "",
    ...(latest.attempt.connector ? { connector: latest.attempt.connector } : {}),
    ...(latest.attempt.model ? { model: latest.attempt.model } : {}),
    worktree: {
      id: latest.attempt.worktree.id ?? "",
      path: latest.attempt.worktree.path ?? "",
      baseCommit: latest.attempt.worktree.baseCommit ?? "",
    },
    ...(latest.attempt.result ? { result: latest.attempt.result } : {}),
  };
}

function nextStep(status: string, editAttemptId: string | undefined, applies: ApplyOutcome[]): string {
  if (["queued", "planning", "running", "cancelling"].includes(status)) {
    return "Call wait_run with this runId to keep waiting.";
  }
  if (status === "waiting") {
    return "The run needs attention. Read reason, fix the route or budget, or call cancel_run.";
  }
  if (status === "completed") {
    if (!editAttemptId) return "The run completed. Read result.";
    if (applies.some((apply) => apply.status === "pending")) {
      return "An apply request is pending desktop approval. Call get_apply with the applyId or runId to check it.";
    }
    if (applies.some((apply) => apply.status === "applied")) {
      return "The change is applied in the project.";
    }
    return `Call get_worktree_diff with runId and attemptId=${editAttemptId}, then request_apply to request desktop approval.`;
  }
  return "The run did not complete. Read reason and error; start a new run with a new requestId if needed.";
}

/** A compact subagent report for delegate_task. Long result text is bounded and marked. */
function summarizeRun(run: RunOutcome, started: StartedRun): Record<string, unknown> {
  const runId = run.runId ?? started.run.id;
  const status = run.status ?? started.run.status;
  const editAttempt = editAttemptOf(run);
  const applies = Array.isArray(run.applies) ? run.applies : [];
  const resultText = typeof run.result === "string" ? run.result : "";
  const resultTruncated = resultText.length > DELEGATE_RESULT_LIMIT;
  return {
    runId,
    status,
    runUrl: run.runUrl ?? `honeycomb://runs/${runId}`,
    created: started.created,
    ...(started.warning ? { warning: started.warning } : {}),
    ...(run.projectId ? { projectId: run.projectId } : {}),
    ...(run.projectPath ? { projectPath: run.projectPath } : {}),
    ...(run.access ? { access: run.access } : {}),
    ...(run.goal ? { goal: run.goal } : {}),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(resultText ? { result: resultTruncated ? resultText.slice(0, DELEGATE_RESULT_LIMIT) : resultText } : {}),
    ...(resultTruncated ? { resultTruncated: true } : {}),
    ...(run.reason ? { reason: run.reason } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.waitingReason ? { waitingReason: run.waitingReason } : {}),
    ...(run.coordinator ? { coordinator: run.coordinator } : {}),
    ...(run.coordinatorModel ? { coordinatorModel: run.coordinatorModel } : {}),
    ...(run.routeId ? { routeId: run.routeId } : {}),
    ...(run.workerRoute ? { workerRoute: run.workerRoute } : {}),
    ...(editAttempt ? { editAttempt } : {}),
    applies,
    next: nextStep(status, editAttempt?.attemptId, applies),
  };
}

export function createMcpServer(handle: Pick<RuntimeHandle, "endpoint" | "token">): McpServer {
  const call = (method: string, params: Record<string, unknown> = {}, timeoutMs?: number) =>
    callRuntime({ path: handle.endpoint }, handle.token, method, params, timeoutMs);
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, {
    instructions: [
      "Honeycomb runs durable coding jobs through local connector routes in a background runtime.",
      "The easiest way to assign work is delegate_task with projectPath, prompt and access=edit for changes in an isolated Git worktree or access=read for read-only work. It scopes the project, starts a run and waits up to waitMs.",
      "If a run is still active, call wait_run with its runId; ask get_run with latest=true for the newest accessible run. start_run and delegate_task return at once when waitMs is 0; reuse the same requestId on every retry.",
      "For an editing attempt, call get_worktree_diff with the run and attempt IDs, then request_apply. The Honeycomb desktop owner must approve the apply; no project change happens without that approval. Follow it with get_apply or get_run (applies). A stale review is refused and needs a fresh request_apply.",
      "list_runs lists recent runs and list_routes lists usable connector and model routes. An external session may also register_worker, claim_assignment, checkpoint_assignment and submit_result.",
      "work_as_worker registers or reuses a worker and pulls one assignment. With mode=self the caller does the work; with mode=delegate Honeycomb runs it on the chosen route and returns the attempt IDs at once.",
      "An empty claim returns retryAfterMs. Do not poll in a tight loop.",
    ].join(" "),
  });

  server.registerTool("list_routes", {
    description: "List the connector and model routes that Honeycomb's saved configuration permits, with the role each route can serve and why it is not ready. Status is ready, missing-executable, auth-required, unsupported-capability or excluded-by-policy; detail and action say what Honeycomb observed and what unblocks the route. checkedAt is the ISO time route discovery last ran, or is absent when discovery has not run.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => json(await call("routes")));

  server.registerTool("select_route", {
    description: "Ask the saved routing policy which route would run a step. An exact model is binding. Only a route that supports the requested role is returned: an editing-only adapter is never returned for coordinator, chat or review, and a route without edit support is never returned for edit.",
    inputSchema: {
      model: z.string().max(200).optional().describe("An exact model ID the caller needs."),
      needs: z.array(z.enum(["chat", "review", "edit", "coordinator"])).max(4).optional()
        .describe("Capabilities the step needs, such as coordinator."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ model, needs }) => json(await call("select_route", {
    ...(model ? { model } : {}), ...(needs ? { needs } : {}),
  }) ?? { route: null, reason: "No saved route can run this step right now." }));

  server.registerTool("scope_project", {
    description: "Validate an absolute project folder against Honeycomb's allowed projects and return its opaque ID. Call this before start_run when you do not use delegate_task.",
    inputSchema: { path: z.string().min(1).max(2_000).describe("The absolute project folder path.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path }) => json(await call("scope_project", { path })));

  server.registerTool("start_run", {
    description: "Accept a durable Honeycomb job and return runId, status and runUrl promptly. Planning and execution continue in the background even if this client exits. coordinator selects the route that plans the run; worker selects the exact route that executes every assignment. An explicit route is binding. access=read requires read-only work; access=edit requires at least one assignment that edits files in an isolated Git worktree, which is reviewed with get_worktree_diff and applied through request_apply with desktop approval. Omit access to let the coordinator decide. The same requestId returns the same run; different input with the same requestId is a conflict. A route that cannot launch is refused with the step that unblocks it.",
    inputSchema: {
      projectId: z.string().min(1).max(128).describe("The project ID from scope_project."),
      prompt: z.string().min(1).max(20_000).describe("The task for Honeycomb."),
      requestId: z.string().min(1).max(120).describe("A stable ID for this request, reused on every retry."),
      goal: z.string().max(2_000).optional().describe("A short goal. Defaults to the prompt."),
      access: z.enum(["read", "edit"]).optional()
        .describe("Require read-only work or an editing run that changes files in an isolated Git worktree. Omit to let the coordinator decide."),
      coordinator: z.string().max(300).optional().describe("The exact route ID that plans the run, from the saved coordinator order."),
      worker: z.string().max(300).optional().describe("The exact route ID that executes every assignment, from the saved worker order. Defaults to the coordinator route when coordinator is given."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ projectId, prompt, requestId, goal, access, coordinator, worker }) => {
    const started = await call("start_run", {
      projectId, prompt, requestId, ...(goal ? { goal } : {}), ...(access ? { access } : {}),
      ...(coordinator ? { coordinator } : {}), ...(worker ? { worker } : {}),
    }, 60_000) as StartedRun;
    return json({
      runId: started.run.id,
      status: started.run.status,
      runUrl: `honeycomb://runs/${started.run.id}`,
      created: started.created,
      ...(started.warning ? { warning: started.warning } : {}),
    });
  });

  server.registerTool("delegate_task", {
    description: "Assign one task to Honeycomb as a subagent in a single call. Provide the absolute project folder (projectPath) or a projectId from scope_project, and the task prompt. access=edit runs the work in an isolated Git worktree and returns its editAttempt for review; access=read keeps the work read-only; omit access to let the coordinator decide. The call scopes the project, starts a durable run and waits up to waitMs (default 20000) for it to finish or need attention. If it is still active, call wait_run with the returned runId. coordinator and worker select exact saved routes. When an editing run completes, review it with get_worktree_diff and request_apply.",
    inputSchema: {
      projectPath: z.string().min(1).max(2_000).optional().describe("The absolute project folder path. Used with scope_project when projectId is absent."),
      projectId: z.string().min(1).max(128).optional().describe("A project ID from scope_project. Takes precedence over projectPath."),
      prompt: z.string().min(1).max(20_000).describe("The task for Honeycomb."),
      goal: z.string().max(2_000).optional().describe("A short goal. Defaults to the prompt."),
      requestId: z.string().min(1).max(120).optional().describe("A stable ID for this request, reused on every retry. Generated when omitted."),
      access: z.enum(["read", "edit"]).optional()
        .describe("Require read-only work or an editing run that changes files in an isolated Git worktree. Omit to let the coordinator decide."),
      coordinator: z.string().max(300).optional().describe("The exact route ID that plans the run, from the saved coordinator order."),
      worker: z.string().max(300).optional().describe("The exact route ID that executes every assignment, from the saved worker order."),
      waitMs: z.number().int().min(0).max(25_000).optional().describe("How long to wait for completion or attention before returning. Defaults to 20000; use 0 to return at once."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ projectPath, projectId, prompt, goal, requestId, access, coordinator, worker, waitMs }) => {
    let resolvedProjectId = projectId;
    if (!resolvedProjectId) {
      if (!projectPath) throw new Error("Provide projectPath or projectId.");
      const scoped = await call("scope_project", { path: projectPath }) as { projectId: string };
      resolvedProjectId = scoped.projectId;
    }
    const effectiveRequestId = requestId ?? `mcp-${randomUUID()}`;
    const started = await call("start_run", {
      projectId: resolvedProjectId, prompt, requestId: effectiveRequestId,
      ...(goal ? { goal } : {}), ...(access ? { access } : {}),
      ...(coordinator ? { coordinator } : {}), ...(worker ? { worker } : {}),
    }, 60_000) as StartedRun;
    const wait = waitMs ?? 20_000;
    let run = await call("wait_run", {
      runId: started.run.id, waitMs: wait, eventLimit: 50,
    }, wait + 10_000) as RunOutcome | null;
    if (!run) run = await call("get_run", { runId: started.run.id, eventLimit: 50 }) as RunOutcome | null;
    if (!run) {
      return json({
        runId: started.run.id,
        status: started.run.status,
        runUrl: `honeycomb://runs/${started.run.id}`,
        created: started.created,
        ...(started.warning ? { warning: started.warning } : {}),
        next: "Call get_run with this runId to read the run.",
      });
    }
    return json(summarizeRun(run, started));
  });

  server.registerTool("get_run", {
    description: "Retrieve one run by ID, or the latest accessible run. Includes status, reason, summary, result, access, the requested coordinator and worker routes, the route each attempt used, recovery state, artifact references, applies (reviewed-apply requests) and bounded events such as live activity. A cursor returns only newer events.",
    inputSchema: {
      runId: z.string().min(1).max(128).optional().describe("The run ID. Omit to read the latest run."),
      latest: z.boolean().optional().describe("Read the latest accessible run. Defaults to true when runId is absent."),
      projectId: z.string().max(128).optional().describe("Limit the latest run to one project."),
      eventsAfter: z.number().int().min(0).optional().describe("Return events after this sequence number."),
      eventLimit: z.number().int().min(1).max(200).optional().describe("Maximum events to return."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ runId, latest, projectId, eventsAfter, eventLimit }) => {
    const run = await call("get_run", {
      ...(runId ? { runId } : { latest: latest ?? true }),
      ...(projectId ? { projectId } : {}),
      ...(eventsAfter !== undefined ? { eventsAfter } : {}),
      ...(eventLimit !== undefined ? { eventLimit } : {}),
    });
    return json(run ?? { run: null, reason: "No accessible run was found." });
  });

  server.registerTool("wait_run", {
    description: "Wait for a run to reach a terminal status (completed, failed, cancelled or interrupted) or waiting, or until waitMs passes. Returns the same run view as get_run, including result, assignments, applies and events. If the run is still active after waitMs, call wait_run again with the same runId.",
    inputSchema: {
      runId: z.string().min(1).max(128).optional().describe("The run ID. Omit to wait on the latest accessible run."),
      latest: z.boolean().optional().describe("Wait on the latest accessible run. Defaults to true when runId is absent."),
      projectId: z.string().max(128).optional().describe("Limit the latest run to one project."),
      waitMs: z.number().int().min(0).max(30_000).optional()
        .describe("Maximum wait in milliseconds, up to 30000. Defaults to 15000."),
      eventsAfter: z.number().int().min(0).optional().describe("Return events after this sequence number."),
      eventLimit: z.number().int().min(1).max(200).optional().describe("Maximum events to return."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ runId, latest, projectId, waitMs, eventsAfter, eventLimit }) => {
    const wait = waitMs ?? 15_000;
    const run = await call("wait_run", {
      ...(runId ? { runId } : { latest: latest ?? true }),
      ...(projectId ? { projectId } : {}),
      waitMs: wait,
      ...(eventsAfter !== undefined ? { eventsAfter } : {}),
      ...(eventLimit !== undefined ? { eventLimit } : {}),
    }, wait + 10_000);
    return json(run ?? { run: null, reason: "No accessible run was found." });
  });

  server.registerTool("list_runs", {
    description: "List recent durable runs for this owner, newest first, with a compact summary of each. Use get_run for the full events and artifacts of one run.",
    inputSchema: {
      limit: z.number().int().min(1).max(50).optional().describe("Maximum runs to return. Defaults to 20."),
      projectId: z.string().max(128).optional().describe("List only runs for this project."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ limit, projectId }) => {
    const rows = await call("list_runs", {
      ...(limit !== undefined ? { limit } : {}), ...(projectId ? { projectId } : {}),
    }) as RunOutcome[];
    return json(rows.map((run) => ({
      runId: run.runId,
      status: run.status,
      ...(run.projectId ? { projectId: run.projectId } : {}),
      ...(run.projectPath ? { projectPath: run.projectPath } : {}),
      ...(run.goal ? { goal: run.goal } : {}),
      ...(run.access ? { access: run.access } : {}),
      ...(run.summary ? { summary: run.summary } : {}),
      ...(run.reason ? { reason: run.reason } : {}),
      ...(run.createdAt ? { createdAt: run.createdAt } : {}),
      ...(run.updatedAt ? { updatedAt: run.updatedAt } : {}),
    })));
  });

  server.registerTool("get_worktree_diff", {
    description: "Read the current changes in a finished editing attempt's recorded worktree, compared with its base commit. Use run and attempt IDs from get_run or delegate_task. Includes new files and reports truncated patches. The worktree may change after this call; review again before requesting an apply with request_apply.",
    inputSchema: {
      runId: z.string().min(1).max(128).describe("The run containing the attempt."),
      attemptId: z.string().min(1).max(128).describe("The finished editing attempt to review."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ runId, attemptId }) => json(await call("worktree_diff", { runId, attemptId })));

  server.registerTool("request_apply", {
    description: "Request a reviewed apply for a finished editing attempt's worktree. The request is saved as pending; the Honeycomb desktop owner must approve it before the project changes. No apply happens without that approval, and a stale review is refused. Review the change with get_worktree_diff first, then follow the request with get_apply or get_run (applies).",
    inputSchema: {
      runId: z.string().min(1).max(128).describe("The run containing the editing attempt."),
      attemptId: z.string().min(1).max(128).describe("The finished editing attempt to apply."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ runId, attemptId }) => {
    const result = await call("request_apply", { runId, attemptId }, 60_000) as Record<string, unknown>;
    return json({
      ...result,
      message: "The apply request waits for approval in the Honeycomb desktop. Poll get_apply with applyId or runId.",
    });
  });

  server.registerTool("get_apply", {
    description: "Read the status of a reviewed-apply request. Pass applyId for one request (with its bounded patch preview), or runId for the newest apply and a summary of every apply for that run. Status is pending, applied, rejected, withdrawn, stale or failed. Applied requests include the project commit.",
    inputSchema: {
      applyId: z.string().min(1).max(128).optional().describe("The apply request ID from request_apply."),
      runId: z.string().min(1).max(128).optional().describe("The run whose newest apply request to read."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ applyId, runId }) => {
    if (!applyId && !runId) throw new Error("Provide an applyId or a runId.");
    if (applyId) {
      const rows = await call("list_applies", { applyId, limit: 1 }) as Array<Record<string, unknown>>;
      const apply = rows[0] ?? null;
      return json({ apply, ...(apply ? {} : { reason: "No apply request was found for that ID." }) });
    }
    const rows = await call("list_applies", { runId, limit: 20 }) as Array<Record<string, unknown>>;
    const applies = rows.map((row) => Object.fromEntries(
      Object.entries(row).filter(([key]) => key !== "patch" && key !== "patchTruncated"),
    ));
    return json({
      apply: rows[0] ?? null,
      applies,
      ...(rows.length ? {} : { reason: "No apply request is recorded for that run." }),
    });
  });

  server.registerTool("withdraw_apply", {
    description: "Withdraw a pending apply request before the desktop owner approves it. An already decided request keeps its status.",
    inputSchema: {
      applyId: z.string().min(1).max(128).describe("The apply request ID to withdraw."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ applyId }) => json(await call("withdraw_apply", { applyId })));

  server.registerTool("cancel_run", {
    description: "Persist cancellation intent for a run and stop its native work. Saved worktrees and artifacts are kept.",
    inputSchema: { runId: z.string().min(1).max(128).describe("The run ID to cancel.") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ runId }) => json(await call("cancel_run", { runId })));

  server.registerTool("register_worker", {
    description: "Register this external session as a worker for one allowed project. Returns a scoped workerId and a worker credential usable from another connection. Registration does not guarantee that work is waiting.",
    inputSchema: {
      projectId: z.string().min(1).max(128).describe("The project ID from scope_project."),
      name: z.string().max(80).optional().describe("A short worker name."),
      capabilities: z.array(z.enum(["read", "edit"])).min(1).max(2).optional()
        .describe("Work this worker will accept. Defaults to read."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ projectId, name, capabilities }) => json(await call("register_worker", {
    projectId, ...(name ? { name } : {}), ...(capabilities ? { capabilities } : {}),
  })));

  server.registerTool("work_as_worker", {
    description: "Register or reuse an external worker, then pull one assignment with a short optional wait. mode=self returns the claim for this session to do itself; mode=delegate hands the assignment to a Honeycomb connector route and returns runId, assignmentId, attemptId, route and status at once. Mode precedence is the call mode, then the worker default, then the Honeycomb Settings default. Route precedence for delegated work is the call route, then the worker default route, then the assignment's planned route. projectId is required only to register a new worker; a worker credential reuses its own worker.",
    inputSchema: {
      projectId: z.string().min(1).max(128).optional().describe("The project ID from scope_project. Required when no workerId or worker credential is given."),
      workerId: z.string().min(1).max(128).optional().describe("A registered worker to reuse. Not needed with a worker credential."),
      name: z.string().max(80).optional().describe("A short worker name for a new worker."),
      capabilities: z.array(z.enum(["read", "edit"])).min(1).max(2).optional()
        .describe("Work a new worker will accept. Defaults to read."),
      waitMs: z.number().int().min(0).max(5_000).optional().describe("A short bounded wait for eligible work."),
      mode: z.enum(["self", "delegate"]).optional().describe("Do the claimed work here (self) or delegate it to a Honeycomb route (delegate)."),
      route: z.string().min(3).max(300).optional().describe("The exact connector/model route for delegated work."),
      runId: z.string().min(1).max(128).optional().describe("Pull work only from this run."),
      defaultMode: z.enum(["self", "delegate"]).optional().describe("Saved mode for a new worker. Registration only."),
      defaultRoute: z.string().min(3).max(300).optional().describe("Saved delegated route for a new worker. Registration only."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ projectId, workerId, name, capabilities, waitMs, mode, route, runId, defaultMode, defaultRoute }) =>
    json(await call("work_as_worker", {
      ...(projectId ? { projectId } : {}), ...(workerId ? { workerId } : {}),
      ...(name ? { name } : {}), ...(capabilities ? { capabilities } : {}),
      ...(waitMs !== undefined ? { waitMs } : {}), ...(mode ? { mode } : {}),
      ...(route ? { route } : {}), ...(runId ? { runId } : {}),
      ...(defaultMode ? { defaultMode } : {}), ...(defaultRoute ? { defaultRoute } : {}),
    })));

  server.registerTool("claim_assignment", {
    description: "Atomically claim one eligible assignment. Returns the assignment, attempt ID, lease token and generation, deadline, context and acceptance criteria. An empty result returns retryAfterMs; a short optional waitMs may be used instead of polling.",
    inputSchema: {
      workerId: z.string().min(1).max(128).optional().describe("The worker from register_worker. Not needed with a worker credential."),
      runId: z.string().max(128).optional().describe("Claim only from this run."),
      projectId: z.string().max(128).optional().describe("Claim only from this project."),
      waitMs: z.number().int().min(0).max(5_000).optional().describe("A short bounded wait for eligible work."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ workerId, runId, projectId, waitMs }) => json(await call("claim_assignment", {
    ...(workerId ? { workerId } : {}), ...(runId ? { runId } : {}),
    ...(projectId ? { projectId } : {}), ...(waitMs !== undefined ? { waitMs } : {}),
  })));

  server.registerTool("checkpoint_assignment", {
    description: "Save progress and artifact references for a claimed attempt and renew its lease. The lease token and generation fence this write.",
    inputSchema: {
      attemptId: z.string().min(1).max(128),
      leaseToken: z.string().min(1).max(128),
      generation: z.number().int().min(1),
      summary: z.string().max(2_000).optional().describe("What was saved and what remains."),
      artifacts: z.array(z.object({
        kind: z.string().min(1).max(40),
        path: z.string().max(2_000).optional(),
        sha256: z.string().max(64).optional(),
        bytes: z.number().int().min(0).optional(),
      })).max(50).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ attemptId, leaseToken, generation, summary, artifacts }) => json(await call("checkpoint_assignment", {
    attemptId, leaseToken, generation, ...(summary ? { summary } : {}), ...(artifacts ? { artifacts } : {}),
  })));

  server.registerTool("submit_result", {
    description: "Idempotently report completion, failure or voluntary release for a claimed attempt. A stale lease generation is refused and its saved result is kept as a recoverable artifact. External usage is recorded as unverified.",
    inputSchema: {
      attemptId: z.string().min(1).max(128),
      leaseToken: z.string().min(1).max(128),
      generation: z.number().int().min(1),
      outcome: z.enum(["completed", "failed", "released"]),
      summary: z.string().max(2_000).optional(),
      result: z.string().max(100_000).optional().describe("The final result text. Honeycomb keeps submitted text, not unsaved conversation content."),
      evidence: z.string().max(2_000).optional(),
      usage: z.object({
        model: z.string().max(200).optional(),
        account: z.string().max(120).optional(),
        inputTokens: z.number().optional(),
        outputTokens: z.number().optional(),
        costUsd: z.number().optional(),
      }).optional().describe("Self-reported usage. Honeycomb marks it unverified."),
      artifacts: z.array(z.object({
        kind: z.string().min(1).max(40),
        path: z.string().max(2_000).optional(),
        sha256: z.string().max(64).optional(),
        bytes: z.number().int().min(0).optional(),
      })).max(50).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ attemptId, leaseToken, generation, outcome, summary, result, evidence, usage, artifacts }) =>
    json(await call("submit_result", {
      attemptId, leaseToken, generation, outcome,
      ...(summary ? { summary } : {}), ...(result ? { result } : {}), ...(evidence ? { evidence } : {}),
      ...(usage ? { usage } : {}), ...(artifacts ? { artifacts } : {}),
    })));

  server.registerTool("report_failure", {
    description: "Record a caller-observed failure text on a run without changing its state. Kept for compatibility with earlier clients.",
    inputSchema: {
      runId: z.string().min(1).max(128),
      text: z.string().max(1_000).optional(),
      cancelled: z.boolean().optional(),
      timedOut: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ runId, text, cancelled, timedOut }) => json(await call("report_failure", {
    runId, ...(text ? { text } : {}), ...(cancelled ? { cancelled } : {}), ...(timedOut ? { timedOut } : {}),
  })));

  return server;
}
