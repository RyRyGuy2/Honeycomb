import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { callRuntime } from "../runtime/ipc.js";
import { ensureRuntime, type RuntimeHandle } from "../runtime/launcher.js";

/**
 * The stdio MCP server is a thin client of the background runtime. It can start the runtime, but
 * it never owns work: exiting this process leaves accepted jobs running. Protocol output uses
 * stdout only; diagnostics use stderr.
 */

export const MCP_SERVER_NAME = "honeycomb";

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createMcpServer(handle: Pick<RuntimeHandle, "endpoint" | "token">): McpServer {
  const call = (method: string, params: Record<string, unknown> = {}) =>
    callRuntime({ path: handle.endpoint }, handle.token, method, params);
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "0.2.0" }, {
    instructions: [
      "Honeycomb accepts durable jobs and runs them in a background runtime. Call scope_project before start_run.",
      "start_run returns a run ID at once; it does not wait for planning or execution.",
      "Ask get_run with latest=true to find the newest accessible run. Reuse the same requestId on every retry.",
      "For an editing attempt, call get_worktree_diff with the run and attempt IDs after it finishes. Review the returned changes before applying them.",
      "An external session may register_worker, claim_assignment, checkpoint_assignment and submit_result.",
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
    description: "Validate an absolute project folder against Honeycomb's allowed projects and return its opaque ID. Call this before start_run.",
    inputSchema: { path: z.string().min(1).max(2_000).describe("The absolute project folder path.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path }) => json(await call("scope_project", { path })));

  server.registerTool("start_run", {
    description: "Accept a durable Honeycomb job and return runId, status and runUrl promptly. Planning and execution continue in the background even if this client exits. coordinator selects the route that plans the run; worker selects the exact route that executes every assignment. An explicit route is binding. The same requestId returns the same run; different input with the same requestId is a conflict. A route that cannot launch is refused with the step that unblocks it.",
    inputSchema: {
      projectId: z.string().min(1).max(128).describe("The project ID from scope_project."),
      prompt: z.string().min(1).max(20_000).describe("The task for Honeycomb."),
      requestId: z.string().min(1).max(120).describe("A stable ID for this request, reused on every retry."),
      goal: z.string().max(2_000).optional().describe("A short goal. Defaults to the prompt."),
      coordinator: z.string().max(300).optional().describe("The exact route ID that plans the run, from the saved coordinator order."),
      worker: z.string().max(300).optional().describe("The exact route ID that executes every assignment, from the saved worker order. Defaults to the coordinator route when coordinator is given."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ projectId, prompt, requestId, goal, coordinator, worker }) => {
    const started = await call("start_run", {
      projectId, prompt, requestId, ...(goal ? { goal } : {}),
      ...(coordinator ? { coordinator } : {}), ...(worker ? { worker } : {}),
    }) as { run: { id: string; status: string }; created: boolean; warning?: string };
    return json({
      runId: started.run.id,
      status: started.run.status,
      runUrl: `honeycomb://runs/${started.run.id}`,
      created: started.created,
      ...(started.warning ? { warning: started.warning } : {}),
    });
  });

  server.registerTool("get_run", {
    description: "Retrieve one run by ID, or the latest accessible run. Includes status, reason, summary, result, the requested coordinator and worker routes, the route each attempt used, recovery state, artifact references and bounded events. A cursor returns only newer events.",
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

  server.registerTool("get_worktree_diff", {
    description: "Read the current changes in a finished editing attempt's recorded worktree, compared with its base commit. Use run and attempt IDs from get_run. Includes new files and reports truncated patches. The worktree may change after this call; review again before applying changes.",
    inputSchema: {
      runId: z.string().min(1).max(128).describe("The run containing the attempt."),
      attemptId: z.string().min(1).max(128).describe("The finished editing attempt to review."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ runId, attemptId }) => json(await call("worktree_diff", { runId, attemptId })));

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

/** Starts the stdio server. Returns a process exit code; protocol messages never use stderr. */
export async function main(): Promise<number> {
  let handle: RuntimeHandle;
  try {
    const ensured = await ensureRuntime();
    const envToken = process.env.HONEYCOMB_MCP_TOKEN?.trim();
    handle = ensured;
    if (envToken) {
      try {
        // Any valid credential may read the latest accessible run. A scoped worker token passes.
        await callRuntime({ path: ensured.endpoint }, envToken, "get_run", { latest: true }, 5_000);
        handle = { ...ensured, token: envToken };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // An older app-level token stays in some host configs. It is not a runtime credential.
        if (!/credential is not valid/i.test(message)) throw error;
        console.error("Honeycomb MCP: ignoring a saved HONEYCOMB_MCP_TOKEN that this runtime does not know; using the runtime owner token.");
      }
    }
    console.error(`Honeycomb MCP: attached to ${handle.endpoint} in ${handle.dataDir} ` +
      `(token ${process.env.HONEYCOMB_MCP_TOKEN ? "from environment" : "from the runtime file"}).`);
  } catch (error) {
    console.error("Honeycomb MCP: the background runtime is not available.", error instanceof Error ? error.message : error);
    return 1;
  }
  const server = createMcpServer(handle);
  await server.connect(new StdioServerTransport());
  console.error(`Honeycomb MCP server ready. Runtime data: ${handle.dataDir}`);
  return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main().then((code) => {
    if (code !== 0) process.exitCode = code;
  }).catch((error: unknown) => {
    console.error("Honeycomb MCP server failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
