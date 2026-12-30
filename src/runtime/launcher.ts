import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { mkdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { callRuntime, runtimeEndpointPath } from "./ipc.js";

/**
 * Starts the background runtime when no owned instance is reachable. The runtime is detached, so
 * closing the adapter or the desktop window never stops accepted work. Concurrent callers use one
 * atomic start lock and then converge on the single listening endpoint.
 */

const TOKEN_FILE = "owner-token";
const LOCK = "start.lock";
const START_TIMEOUT_MS = 25_000;

export function defaultRuntimeDataDir(): string {
  const override = process.env.HONEYCOMB_RUNTIME_DATA_DIR;
  if (override) return override;
  if (process.platform === "win32") return join(process.env.APPDATA ?? homedir(), "Honeycomb", "runtime");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Honeycomb", "runtime");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Honeycomb", "runtime");
}

export async function readOwnerToken(dataDir: string): Promise<string | undefined> {
  try {
    const token = (await readFile(join(dataDir, TOKEN_FILE), "utf8")).trim();
    return /^[a-f0-9]{64}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pingRuntime(path: string, timeoutMs = 500): Promise<boolean> {
  try {
    const answer = await callRuntime({ path }, "", "ping", {}, timeoutMs) as { ok?: boolean };
    return answer.ok === true;
  } catch {
    return false;
  }
}

export interface RuntimeHandle {
  dataDir: string;
  endpoint: string;
  token: string;
  started: boolean;
}

/**
 * Returns a reachable runtime and its owner credential, starting a detached runtime if needed.
 * A packaged desktop uses its own executable with ELECTRON_RUN_AS_NODE, so no global Node is used.
 */
export async function ensureRuntime(options: {
  dataDir?: string;
  entry?: string;
  execPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<RuntimeHandle> {
  const dataDir = options.dataDir ?? defaultRuntimeDataDir();
  const endpoint = runtimeEndpointPath(dataDir);
  const entry = options.entry ?? fileURLToPath(new URL("./main.js", import.meta.url));
  const execPath = options.execPath ?? process.execPath;
  const timeout = options.timeoutMs ?? START_TIMEOUT_MS;
  await mkdir(dataDir, { recursive: true });

  const token = await readOwnerToken(dataDir);
  if (token && await pingRuntime(endpoint)) return { dataDir, endpoint, token, started: false };

  const lock = join(dataDir, LOCK);
  const lockDeadline = Date.now() + timeout;
  let owned = false;
  while (Date.now() < lockDeadline) {
    try {
      await mkdir(lock);
      owned = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await pingRuntime(endpoint)) {
        const ready = await waitForToken(dataDir, timeout);
        if (ready) return { dataDir, endpoint, token: ready, started: false };
      }
      try {
        const age = Date.now() - (await stat(lock)).mtimeMs;
        if (age > timeout) await rm(lock, { recursive: true, force: true });
      } catch { /* Another caller released it. */ }
      await sleep(150);
    }
  }
  if (!owned) throw new Error("Another Honeycomb startup did not finish. Close it and try again.");

  try {
    if (await pingRuntime(endpoint)) {
      const ready = await waitForToken(dataDir, timeout);
      if (ready) return { dataDir, endpoint, token: ready, started: false };
      throw new Error("A Honeycomb runtime is listening but has no owner credential.");
    }
    const env = { ...process.env, ...options.env, ELECTRON_RUN_AS_NODE: "1", HONEYCOMB_RUNTIME_DATA_DIR: dataDir };
    // A host can kill its whole process tree when it exits. On Windows, prefer the WMI provider,
    // which starts the runtime outside that tree. A normal detached spawn is the fallback.
    let startScript: string | undefined;
    if (process.platform === "win32") {
      startScript = await startOutsideHostTree(execPath, entry, dataDir, env).catch((error: unknown) => {
        console.error("Honeycomb runtime: the outside-tree start failed.", error instanceof Error ? error.message : error);
        return undefined;
      });
    }
    // A failed outside-tree launch has no process to wait for.
    let ready = startScript ? await waitForToken(dataDir, timeout) : undefined;
    if (!ready) {
      const log = openSync(join(dataDir, "runtime-start.log"), "a");
      try {
        const child = spawn(execPath, [entry, "--data-dir", dataDir], {
          detached: true,
          stdio: ["ignore", log, log],
          windowsHide: true,
          cwd: dataDir,
          env,
        });
        child.on("error", () => undefined);
        child.unref();
      } finally {
        closeSync(log);
      }
      ready = await waitForToken(dataDir, timeout);
    }
    if (startScript) await unlink(startScript).catch(() => undefined);
    if (!ready) throw new Error("The Honeycomb runtime did not start. See runtime.log in the Honeycomb data folder.");
    return { dataDir, endpoint, token: ready, started: true };
  } finally {
    await rm(lock, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Starts the runtime outside the caller's process tree. Single-instance ownership makes an extra
 * copy exit at once if another copy already owns the data folder. Returns the start script, which
 * must stay on disk until the runtime has read it.
 */
async function startOutsideHostTree(execPath: string, entry: string, dataDir: string,
  env: NodeJS.ProcessEnv): Promise<string> {
  const scriptFile = join(dataDir, "runtime-start.cmd");
  const safe = (value: string) => value.replace(/%/g, "%%").replace(/[\r\n]/g, " ");
  const lines = ["@echo off", "setlocal"];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string") continue;
    if (!(key.startsWith("HONEYCOMB_") || key === "ELECTRON_RUN_AS_NODE")) continue;
    lines.push(`set "${key}=${safe(value)}"`);
  }
  // Do not redirect to runtime.log: the runtime opens that file itself, and Windows keeps a second
  // handle from cmd.exe locked.
  lines.push(`"${execPath}" "${entry}" --data-dir "${dataDir}" >> "${join(dataDir, "runtime-start.log")}" 2>&1`);
  await writeFile(scriptFile, `${lines.join("\r\n")}\r\n`, { mode: 0o600 });
  const command = `cmd.exe /d /s /c ""${scriptFile}""`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${command.replace(/'/g, "''")}'; CurrentDirectory = '${dataDir.replace(/'/g, "''")}' }`,
    "if ($r.ReturnValue -ne 0) { exit 1 }",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  await new Promise<void>((resolveStart, rejectStart) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], {
      stdio: "ignore", windowsHide: true,
    });
    const timer = setTimeout(() => { child.kill(); rejectStart(new Error("WMI start timed out.")); }, 20_000);
    child.once("error", (error) => { clearTimeout(timer); rejectStart(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveStart();
      else rejectStart(new Error(`WMI start exited with ${code}.`));
    });
  });
  return scriptFile;
}

async function waitForToken(dataDir: string, timeoutMs: number, endpoint?: string): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  const path = endpoint ?? runtimeEndpointPath(dataDir);
  while (Date.now() < deadline) {
    const token = await readOwnerToken(dataDir);
    if (token && await pingRuntime(path)) return token;
    await sleep(100);
  }
  return undefined;
}

export async function stopRuntime(handle: Pick<RuntimeHandle, "dataDir" | "endpoint" | "token">): Promise<void> {
  if (!await pingRuntime(handle.endpoint)) return;
  await callRuntime({ path: handle.endpoint }, handle.token, "shutdown_runtime", {}, 5_000).catch(() => undefined);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && await pingRuntime(handle.endpoint)) await sleep(100);
}
