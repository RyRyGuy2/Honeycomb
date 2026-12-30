import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { chmod, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeConfig } from "../shared/runtime.js";
import type { McpHttpStatus } from "../shared/mcp-setup.js";
import { tokenHash, type RuntimeStore } from "./store.js";
import type { RunAccess, RuntimeService } from "./service.js";

/**
 * Authenticated local IPC. The credential decides the owner and role; no caller-supplied owner
 * string is trusted. One newline-delimited JSON request per connection keeps framing simple and
 * makes a client exit harmless to the runtime.
 */

const MAX_LINE = 2 * 1024 * 1024;
const OWNER_ONLY = new Set([
  "routes", "select_route", "scope_project", "start_run", "cancel_run", "register_worker", "worktree_diff",
  "list_runs", "runtime_status", "shutdown_runtime", "report_failure", "reload_config",
  "request_apply", "decide_apply", "withdraw_apply", "list_applies",
]);

export interface RuntimeEndpoint {
  path: string;
  dataDir: string;
}

export function runtimeEndpointPath(dataDir: string): string {
  // The data folder is already per user. Do not add USERNAME: a host can start the adapter with a
  // filtered environment, and both sides must derive the same endpoint.
  const normalized = dataDir.replace(/\\/g, "/").toLowerCase();
  const suffix = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\honeycomb-runtime-${suffix}`
    : join(tmpdir(), `honeycomb-runtime-${suffix}.sock`);
}

function text(value: unknown, label: string, max: number, required = true): string {
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new Error(`${label} must be text of 1 to ${max} characters.`);
  }
  return value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

interface Request {
  id?: unknown;
  token?: unknown;
  method?: unknown;
  params?: unknown;
}

export function createRuntimeIpc(options: {
  store: RuntimeStore;
  service: RuntimeService;
  endpoint: RuntimeEndpoint;
  config: () => RuntimeConfig;
  reloadConfig?: () => RuntimeConfig | Promise<RuntimeConfig>;
  mcpHttp?: () => McpHttpStatus;
  onShutdown?: () => void;
  log?: (message: string) => void;
}): {
  server: Server;
  listen: () => Promise<void>;
  close: () => Promise<void>;
} {
  const log = options.log ?? ((message: string) => console.error(message));
  const server = createServer((socket: Socket) => {
    let buffer = "";
    let answered = false;
    socket.setEncoding("utf8");
    const reply = (payload: unknown) => {
      if (answered) return;
      answered = true;
      socket.end(`${JSON.stringify(payload)}\n`);
    };
    socket.on("error", () => undefined);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return reply({ ok: false, error: { message: "The request is too large.", code: "too-large" } });
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      let request: Request;
      try { request = JSON.parse(buffer.slice(0, newline)) as Request; } catch {
        return reply({ ok: false, error: { message: "The request is not valid JSON.", code: "invalid-json" } });
      }
      void handle(request).then((result) => reply({ id: request.id ?? null, ok: true, result }),
        (error: unknown) => reply({ id: request.id ?? null, ok: false,
          error: { message: error instanceof Error ? error.message : "The runtime request failed.",
            code: error instanceof Error && "code" in error ? String((error as { code?: unknown }).code ?? "failed") : "failed" } }));
    });

    async function handle(request: Request): Promise<unknown> {
      const method = typeof request.method === "string" ? request.method : "";
      if (method === "ping") return { ok: true, pid: process.pid };
      if (!method) throw new Error("The method is missing.");
      const token = typeof request.token === "string" ? request.token : "";
      const credential = token.length >= 32 ? options.store.credential(tokenHash(token)) : undefined;
      if (!credential) {
        log(`Rejected an unknown credential for ${method} at ${options.endpoint.path} ` +
          `(data folder ${options.endpoint.dataDir}; presented ${tokenHash(token).slice(0, 12)}).`);
        throw Object.assign(new Error("The Honeycomb credential is not valid."), { code: "unauthorized" });
      }
      const params = record(request.params);
      const access: RunAccess = { ownerId: credential.ownerId, ...(credential.workerId ? { workerId: credential.workerId } : {}) };
      if (OWNER_ONLY.has(method) && credential.role !== "owner") {
        throw Object.assign(new Error("This credential cannot use this method."), { code: "forbidden" });
      }
      switch (method) {
        case "runtime_status":
          return { pid: process.pid, endpoint: options.endpoint.path, dataDir: options.endpoint.dataDir,
            configRevision: options.config().revision, runs: options.store.listRuns(access.ownerId, 100).length,
            mcpHttp: options.mcpHttp?.() ?? { running: false } };
        case "reload_config": {
          const config = (await options.reloadConfig?.()) ?? options.config();
          options.service.configChanged();
          return { revision: config.revision };
        }
        case "routes":
          return options.service.routes(access.ownerId);
        case "select_route":
          return await options.service.selectRoute(access.ownerId, {
            ...(typeof params.model === "string" ? { model: params.model } : {}),
            ...(Array.isArray(params.needs) ? { needs: params.needs.filter((need): need is string => typeof need === "string") } : {}),
          }) ?? null;
        case "scope_project":
          return options.service.scopeProject(access.ownerId, text(params.path, "The project path", 2_000));
        case "start_run":
          return options.service.startRun({
            ownerId: access.ownerId,
            projectId: text(params.projectId, "The project ID", 128),
            goal: typeof params.goal === "string" ? params.goal : text(params.prompt, "The prompt", 20_000),
            prompt: text(params.prompt, "The prompt", 20_000),
            requestId: text(params.requestId, "The request ID", 120),
            ...(typeof params.coordinator === "string" ? { coordinator: params.coordinator } : {}),
            ...(typeof params.worker === "string" ? { worker: params.worker } : {}),
            ...(typeof params.access === "string" ? { access: params.access } : {}),
          });
        case "get_run": {
          const run = await options.service.get(access, {
            ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
            latest: params.latest === true,
            ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
            ...(typeof params.eventsAfter === "number" ? { eventsAfter: params.eventsAfter } : {}),
            ...(typeof params.eventLimit === "number" ? { eventLimit: params.eventLimit } : {}),
          });
          return run ?? null;
        }
        case "wait_run": {
          const run = await options.service.wait(access, {
            ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
            latest: params.latest !== false,
            ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
            ...(typeof params.eventsAfter === "number" ? { eventsAfter: params.eventsAfter } : {}),
            ...(typeof params.eventLimit === "number" ? { eventLimit: params.eventLimit } : {}),
            ...(typeof params.waitMs === "number" ? { waitMs: params.waitMs } : {}),
          });
          return run ?? null;
        }
        case "worktree_diff":
          return options.service.worktreeDiff(access, text(params.runId, "The run ID", 128), text(params.attemptId, "The attempt ID", 128));
        case "list_runs":
          return options.service.list(access.ownerId, typeof params.limit === "number" ? params.limit : 20,
            typeof params.projectId === "string" ? params.projectId : undefined);
        case "cancel_run":
          return await options.service.cancel(access, text(params.runId, "The run ID", 128)) ?? null;
        case "request_apply":
          return await options.service.requestApply(access, {
            runId: text(params.runId, "The run ID", 128),
            attemptId: text(params.attemptId, "The attempt ID", 128),
          });
        case "list_applies":
          return await options.service.listApplies(access, {
            ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
            ...(typeof params.applyId === "string" ? { applyId: params.applyId } : {}),
            ...(typeof params.status === "string" ? { status: params.status } : {}),
            ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
          });
        case "decide_apply": {
          if (typeof params.approve !== "boolean") throw new Error("approve must be true or false.");
          return await options.service.decideApply(access, {
            applyId: text(params.applyId, "The apply ID", 128),
            approve: params.approve,
          });
        }
        case "withdraw_apply":
          return await options.service.withdrawApply(access, { applyId: text(params.applyId, "The apply ID", 128) });
        case "register_worker":
          return await options.service.registerWorker(access.ownerId, {
            projectId: text(params.projectId, "The project ID", 128),
            ...(typeof params.name === "string" ? { name: params.name } : {}),
            ...(Array.isArray(params.capabilities) ? { capabilities: params.capabilities.filter((entry): entry is string => typeof entry === "string") } : {}),
          });
        case "work_as_worker":
          return await options.service.workAsWorker(access, {
            ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
            ...(typeof params.workerId === "string" ? { workerId: params.workerId } : {}),
            ...(typeof params.name === "string" ? { name: params.name } : {}),
            ...(Array.isArray(params.capabilities)
              ? { capabilities: params.capabilities.filter((entry): entry is string => typeof entry === "string") } : {}),
            ...(typeof params.waitMs === "number" ? { waitMs: params.waitMs } : {}),
            ...(typeof params.mode === "string" ? { mode: params.mode } : {}),
            ...(typeof params.route === "string" ? { route: params.route } : {}),
            ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
            ...(typeof params.defaultMode === "string" ? { defaultMode: params.defaultMode } : {}),
            ...(typeof params.defaultRoute === "string" ? { defaultRoute: params.defaultRoute } : {}),
          });
        case "claim_assignment":
          return options.service.claim(access, {
            ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
            ...(typeof params.projectId === "string" ? { projectId: params.projectId } : {}),
            ...(typeof params.workerId === "string" ? { workerId: params.workerId } : {}),
            ...(typeof params.waitMs === "number" ? { waitMs: params.waitMs } : {}),
          });
        case "checkpoint_assignment":
          return options.service.checkpoint(access, {
            attemptId: text(params.attemptId, "The attempt ID", 128),
            leaseToken: text(params.leaseToken, "The lease token", 128),
            generation: typeof params.generation === "number" ? params.generation : -1,
            ...(typeof params.summary === "string" ? { summary: params.summary } : {}),
            ...(params.artifacts !== undefined ? { artifacts: params.artifacts } : {}),
          });
        case "submit_result":
          return await options.service.submitResult(access, {
            attemptId: text(params.attemptId, "The attempt ID", 128),
            leaseToken: text(params.leaseToken, "The lease token", 128),
            generation: typeof params.generation === "number" ? params.generation : -1,
            outcome: params.outcome === "failed" ? "failed" : params.outcome === "released" ? "released" : "completed",
            ...(typeof params.summary === "string" ? { summary: params.summary } : {}),
            ...(typeof params.result === "string" ? { result: params.result } : {}),
            ...(typeof params.evidence === "string" ? { evidence: params.evidence } : {}),
            ...(params.usage !== undefined ? { usage: params.usage } : {}),
            ...(params.artifacts !== undefined ? { artifacts: params.artifacts } : {}),
          });
        case "report_failure": {
          const run = options.store.runForOwner(access.ownerId, text(params.runId, "The run ID", 128));
          if (!run) return { recorded: false };
          const detail = typeof params.text === "string" ? params.text.slice(0, 1_000) : "";
          options.store.insertEvent(run.id, "reported-failure", {
            text: detail || "A caller reported a failure.", cancelled: params.cancelled === true, timedOut: params.timedOut === true,
          });
          return { recorded: true };
        }
        case "shutdown_runtime": {
          setTimeout(() => options.onShutdown?.(), 20);
          return { stopping: true };
        }
        default:
          throw new Error("Unknown runtime method.");
      }
    }
  });

  return {
    server,
    async listen() {
      if (process.platform !== "win32") {
        await unlink(options.endpoint.path).catch(() => undefined);
      }
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (error: Error) => rejectListen(error);
        server.once("error", onError);
        server.listen(options.endpoint.path, () => {
          server.off("error", onError);
          resolveListen();
        });
      });
      if (process.platform !== "win32") await chmod(options.endpoint.path, 0o600).catch(() => undefined);
      log(`Honeycomb runtime IPC listening on ${options.endpoint.path}.`);
    },
    close() {
      return new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        if (process.platform !== "win32") void unlink(options.endpoint.path).catch(() => undefined);
      });
    },
  };
}

export function callRuntime(endpoint: { path: string }, token: string, method: string,
  params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
  return new Promise((resolveCall, rejectCall) => {
    const socket = connect(endpoint.path);
    let buffer = "";
    let settled = false;
    const finish = (error: Error | undefined, result?: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) rejectCall(error);
      else resolveCall(result);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(timeoutMs, () => finish(new Error("The Honeycomb runtime did not answer in time.")));
    socket.on("error", (error) => finish(new Error(`The Honeycomb runtime is not reachable: ${error.message}`)));
    socket.on("connect", () => socket.write(`${JSON.stringify({ token, method, params })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return finish(new Error("The runtime answer is too large."));
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const answer = JSON.parse(buffer.slice(0, newline)) as { ok?: unknown; error?: { message?: unknown; code?: unknown }; result?: unknown };
        if (answer.ok === true) finish(undefined, answer.result);
        else {
          const message = typeof answer.error?.message === "string" ? answer.error.message : "The runtime request failed.";
          const error = Object.assign(new Error(message), { code: answer.error?.code });
          finish(error);
        }
      } catch {
        finish(new Error("The runtime answer is not valid JSON."));
      }
    });
  });
}

export function sameCredential(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
