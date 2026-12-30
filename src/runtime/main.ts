import { appendFileSync, openSync, closeSync, writeSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { configureManagedConnectorPaths, managedConnectorRoot } from "../providers/index.js";
import { managedOpenCodePath } from "../providers/opencode-install.js";
import { createWorktreeManager } from "../service/worktree.js";
import { DEFAULT_RUNTIME_CONFIG, parseRuntimeConfig, type RuntimeConfig } from "../shared/runtime.js";
import { createExecutor } from "./executor.js";
import { createRuntimeIpc, runtimeEndpointPath } from "./ipc.js";
import { startMcpHttpServer, type McpHttpServer } from "./mcp-http.js";
import { createRuntimeService } from "./service.js";
import { newToken, RuntimeStore, tokenHash } from "./store.js";

/**
 * The per-user background runtime. It creates no window, imports no Electron API and keeps the
 * accepted job after the MCP adapter or desktop window exits. A packaged desktop starts this file
 * with its own executable in ELECTRON_RUN_AS_NODE mode.
 */

const TOKEN_FILE = "owner-token";
const CONFIG_FILE = "config.json";
const PID_FILE = "runtime.json";
const OWNER_LOCK = "runtime.owner";

let logFile: string | undefined;

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    if (logFile) appendFileSync(logFile, line);
    else process.stderr.write(line);
  } catch {
    process.stderr.write(line);
  }
}

function dataDirFromArgs(): string {
  const index = process.argv.indexOf("--data-dir");
  const value = index >= 0 ? process.argv[index + 1] : process.env.HONEYCOMB_RUNTIME_DATA_DIR;
  if (!value) throw new Error("The runtime needs --data-dir.");
  return value;
}

function fallbackConfig(): RuntimeConfig {
  return { revision: 1, allowedProjects: [], ...DEFAULT_RUNTIME_CONFIG };
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function lockOwner(dataDir: string, endpoint: string): Promise<() => Promise<void>> {
  const file = join(dataDir, OWNER_LOCK);
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const handle = openSync(file, "wx", 0o600);
      writeSync(handle, String(process.pid));
      closeSync(handle);
      return async () => {
        try {
          const current = (await readFile(file, "utf8")).trim();
          if (current === String(process.pid)) await rm(file, { force: true });
        } catch { /* The lock is already gone. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = Number((await readFile(file, "utf8").catch(() => "")).trim());
      if (pidAlive(existing) && existing !== process.pid) {
        const { pingRuntime } = await import("./launcher.js");
        if (await pingRuntime(endpoint)) {
          log("Another Honeycomb runtime owns this data folder. This process will exit.");
          process.exit(0);
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
        continue;
      }
      try {
        const age = Date.now() - (await stat(file)).mtimeMs;
        if (!pidAlive(existing) || age > 15_000) await rm(file, { force: true });
      } catch { /* Another process removed it. */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("Could not take ownership of the runtime data folder.");
}

async function ownerToken(dataDir: string): Promise<string> {
  const file = join(dataDir, TOKEN_FILE);
  try {
    const saved = (await readFile(file, "utf8")).trim();
    if (/^[a-f0-9]{64}$/.test(saved)) return saved;
  } catch { /* Create a new owner credential. */ }
  const token = newToken();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return token;
}

async function main(): Promise<void> {
  const dataDir = dataDirFromArgs();
  await mkdir(dataDir, { recursive: true });
  logFile = join(dataDir, "runtime.log");
  const endpointPath = runtimeEndpointPath(dataDir);
  const releaseOwner = await lockOwner(dataDir, endpointPath);

  const store = new RuntimeStore(join(dataDir, "runtime.db"));
  const ownerId = process.env.HONEYCOMB_RUNTIME_OWNER?.trim() || "local-user";
  const token = await ownerToken(dataDir);
  store.saveCredential(tokenHash(token), { ownerId, role: "owner" });
  const extra = process.env.HONEYCOMB_RUNTIME_OWNER_TOKENS;
  if (extra) {
    try {
      const entries = JSON.parse(extra) as Array<{ token?: unknown; ownerId?: unknown }>;
      if (!Array.isArray(entries)) throw new Error("Owner tokens must be a list.");
      for (const entry of entries) {
        if (typeof entry.token !== "string" || !/^[a-f0-9]{64}$/.test(entry.token) ||
            typeof entry.ownerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(entry.ownerId)) {
          throw new Error("An extra owner token is invalid.");
        }
        store.saveCredential(tokenHash(entry.token), { ownerId: entry.ownerId, role: "owner" });
      }
    } catch (error) {
      log(`Ignoring extra owner tokens: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let config = fallbackConfig();
  const configFile = join(dataDir, CONFIG_FILE);
  /**
   * The managed installs live beside the runtime folder in the default layout. The desktop also
   * writes the root explicitly, so an MCP-only data folder finds the same connectors.
   */
  function connectorRoot(current: RuntimeConfig): string | undefined {
    return managedConnectorRoot(current.managedConnectorRoot, dataDir);
  }
  function applyConnectorDiscovery(current: RuntimeConfig): void {
    const root = connectorRoot(current);
    if (root) configureManagedConnectorPaths(root);
  }
  async function reloadConfig(): Promise<RuntimeConfig> {
    try {
      const parsed = parseRuntimeConfig(JSON.parse(await readFile(configFile, "utf8")));
      if (parsed.revision >= config.revision) {
        config = parsed;
        applyConnectorDiscovery(config);
      }
      return config;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        log(`Ignoring runtime configuration: ${error instanceof Error ? error.message : String(error)}`);
      }
      return config;
    }
  }
  await reloadConfig();
  log(`Runtime owns ${dataDir}. Configuration revision ${config.revision}. Allowed projects: ${config.allowedProjects.length}.`);

  // Runtime worktrees must survive a restart so a reviewed apply still finds its worktree.
  const worktrees = createWorktreeManager(() => join(dataDir, "worktrees"), () => {
    try {
      store.setMeta("worktrees", JSON.stringify(worktrees.records()));
    } catch (error) {
      log(`Could not persist runtime worktrees: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  try {
    const saved = store.meta("worktrees");
    if (saved) worktrees.restore(JSON.parse(saved) as Parameters<typeof worktrees.restore>[0]);
  } catch (error) {
    log(`Ignoring saved runtime worktrees: ${error instanceof Error ? error.message : String(error)}`);
  }
  const executor = createExecutor({
    worktrees, config: () => config,
    managedOpenCode: () => config.managedOpenCode ?? (connectorRoot(config) ? managedOpenCodePath(connectorRoot(config)!) : undefined),
  });
  const service = createRuntimeService({
    store, config: () => config, executor, worktrees,
    log,
    notify: (notification) => log(`Notification ${notification.type} for ${notification.runId}: ${notification.title}`),
  });

  const reconciled = store.reconcile();
  if (reconciled.interrupted.length) log(`Marked ${reconciled.interrupted.length} interrupted run(s) after restart.`);
  if (reconciled.expiredLeases) log(`Expired ${reconciled.expiredLeases} lease(s) after restart.`);
  service.resume();

  // Start the localhost MCP endpoint before the IPC listener, so a runtime that answers ping
  // already reports and serves its link. A failed HTTP listener never stops durable IPC work.
  let mcpHttp: McpHttpServer | undefined;
  let mcpHttpError: string | undefined;
  try {
    mcpHttp = await startMcpHttpServer({ dataDir, endpoint: endpointPath, ownerToken: token, log });
  } catch (error) {
    mcpHttpError = error instanceof Error ? error.message : String(error);
    log(`Honeycomb MCP HTTP endpoint did not start: ${mcpHttpError}`);
  }

  const ipc = createRuntimeIpc({
    store, service, endpoint: { path: endpointPath, dataDir }, config: () => config, reloadConfig, log,
    mcpHttp: () => mcpHttp ? { running: true, url: mcpHttp.url } : { running: false, ...(mcpHttpError ? { detail: mcpHttpError } : {}) },
    onShutdown: () => void shutdown(0),
  });
  await ipc.listen();
  await writeFile(join(dataDir, PID_FILE), JSON.stringify({ pid: process.pid, endpoint: endpointPath, startedAt: new Date().toISOString() }, null, 2));
  await writeFile(join(dataDir, "runtime.version"), "1\n").catch(() => undefined);

  const leases = setInterval(() => {
    try { service.expireLeases(); } catch (error) { log(`Lease sweep failed: ${error instanceof Error ? error.message : String(error)}`); }
  }, 10_000);
  leases.unref();

  let stopping = false;
  async function shutdown(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    clearInterval(leases);
    log("Runtime shutdown requested.");
    try { await mcpHttp?.close(); } catch { /* The HTTP listener may already be closed. */ }
    try { await ipc.close(); } catch { /* The listener may already be closed. */ }
    try { await service.shutdown(); } catch (error) { log(`Shutdown failed: ${error instanceof Error ? error.message : String(error)}`); }
    try { store.close(); } catch { /* A closed store is already durable. */ }
    await rm(join(dataDir, PID_FILE), { force: true }).catch(() => undefined);
    await releaseOwner().catch(() => undefined);
    process.exit(code);
  }

  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));
  process.on("uncaughtException", (error) => {
    log(`Uncaught error: ${error.stack ?? error.message}`);
    void shutdown(1);
  });
  log(`Honeycomb runtime ready. PID ${process.pid}, endpoint ${endpointPath}.`);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main().catch((error: unknown) => {
    log(`Honeycomb runtime failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    // A startup failure after a listener opens must not leave a half-ready runtime alive.
    process.exit(1);
  });
}
