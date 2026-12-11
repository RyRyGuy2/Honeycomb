import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { runProcess } from "../service/process.js";
import { managedConnectorDirectories, resolveManagedConnectorExecutable } from "../service/connector-setup.js";
import type { Connector } from "../shared/contracts.js";
import { antigravity } from "./antigravity.js";
import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { freecode } from "./freecode.js";
import { githubCopilot } from "./github-copilot.js";
import { opencode } from "./opencode.js";
import { freeTierAgents } from "./free-tier-agents.js";
import { additionalAgents } from "./additional-agents.js";
import type { ProviderAdapter } from "./types.js";

export const providers = new Map<string, ProviderAdapter>([
  [codex.id, codex],
  [opencode.id, opencode],
  [claude.id, claude],
  [antigravity.id, antigravity],
  [githubCopilot.id, githubCopilot],
  [freecode.id, freecode],
  ...freeTierAgents.map((provider): [string, ProviderAdapter] => [provider.id, provider]),
  ...additionalAgents.map((provider): [string, ProviderAdapter] => [provider.id, provider]),
]);

interface Executable {
  file: string;
  args: string[];
}

interface ProviderCheck {
  connector: Connector;
  executable?: Executable;
}

const WINDOWS = process.platform === "win32";

/**
 * The managed installs live beside the default `runtime` data folder. A config value wins; an
 * MCP-only data folder finds the same connectors as the desktop when it uses that layout.
 */
export function managedConnectorRoot(configured: string | undefined, dataDir: string): string | undefined {
  if (configured) return configured;
  return basename(dataDir).toLowerCase() === "runtime" ? dirname(dataDir) : undefined;
}

let managedConnectorRootPath: string | undefined;

/** Point discovery at Honeycomb-owned installs without changing the process-wide PATH. */
export function configureManagedConnectorPaths(root: string) {
  if (!isAbsolute(root)) throw new Error("The managed connector root must be an absolute path.");
  managedConnectorRootPath = root;
}

const COMMON_ENVIRONMENT = [
  "PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "ProgramFiles",
  "ProgramData", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE",
  "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432",
  "HOMEPATH", "TEMP", "TMP", "TMPDIR", "HOME", "USER", "USERNAME", "SHELL",
  "LANG", "LC_ALL", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
];

export function providerEnvironment(provider?: ProviderAdapter): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const key of [...COMMON_ENVIRONMENT, ...(provider?.authEnvironment ?? [])]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (managedConnectorRootPath) env.PATH = [...managedConnectorDirectories(managedConnectorRootPath), env.PATH ?? ""].join(delimiter);
  return env;
}

async function isFile(path: string, executable = false) {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (executable && !WINDOWS) await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathDirectories() {
  return (process.env.PATH ?? "").split(delimiter)
    .map((directory) => directory.trim().replace(/^"(.*)"$/, "$1"))
    .filter(isAbsolute);
}

/** Junie's Windows installer uses a batch shim; resolve its current native build without a shell. */
export async function resolveJunieWindowsBuild(directory: string): Promise<Executable | null> {
  if (!isAbsolute(directory)) return null;
  try {
    const version = (await readFile(join(directory, "current"), "utf8")).trim();
    if (!/^[a-z0-9][a-z0-9._+-]{0,150}$/i.test(version) || version.includes("..")) return null;
    const file = join(directory, "versions", version, "junie", "junie.exe");
    if (await isFile(file, true)) return { file, args: [] };
  } catch { /* Not installed, or the installer has not committed its current build yet. */ }
  return null;
}

async function resolveNpmLauncher(provider: ProviderAdapter, directory: string): Promise<Executable | null> {
  // Use the npm package's entry point without interpreting the command shim. Packages ship either
  // a native executable or a JS launcher that needs node.
  for (const parts of provider.npmLaunchers) {
    const launcher = join(directory, "node_modules", ...parts);
    if (!(await isFile(launcher))) continue;
    if (/\.exe$/i.test(launcher)) return { file: launcher, args: [] };
    for (const nodeDirectory of [directory, ...pathDirectories(), ...(provider.installDirectories ?? []).filter(isAbsolute)]) {
      const node = join(nodeDirectory, "node.exe");
      if (await isFile(node)) return { file: node, args: [launcher] };
    }
  }
  return null;
}

export async function resolveExecutable(provider: ProviderAdapter, managedOpenCode?: string): Promise<Executable | null> {
  const override = process.env[provider.override];
  if (override) {
    if (!isAbsolute(override) || !(await isFile(override, true))) {
      throw new Error(`${provider.override} must point to an absolute executable path.`);
    }
    if (!WINDOWS || /\.exe$/i.test(override)) return { file: override, args: [] };
    // A Windows npm shim is a .cmd or .bat file. Run its package entry through node instead.
    if (/\.(cmd|bat)$/i.test(override)) {
      const launcher = await resolveNpmLauncher(provider, dirname(override));
      if (launcher) return launcher;
      throw new Error(`${provider.override} points to a command shim. Set it to the native .exe, or install the package so its Node entry can be found.`);
    }
    throw new Error(`${provider.override} must point to an absolute executable path (.exe on Windows).`);
  }

  if (provider.id === "opencode" && managedOpenCode && await isFile(managedOpenCode, true)) {
    return { file: managedOpenCode, args: [] };
  }
  if (managedConnectorRootPath) {
    const managed = await resolveManagedConnectorExecutable(managedConnectorRootPath, provider);
    if (managed) return { file: managed.file, args: [...managed.args] };
  }
  if (WINDOWS && provider.id === "junie") {
    const build = await resolveJunieWindowsBuild(process.env.JUNIE_DATA_DIR || join(homedir(), ".local", "share", "junie"));
    if (build) return build;
  }

  const directories = [...new Set([...pathDirectories(), ...(provider.installDirectories ?? []).filter(isAbsolute)])];
  const name = provider.executableName ?? provider.id;
  for (const directory of directories) {
    const file = join(directory, WINDOWS ? `${name}.exe` : name);
    if (await isFile(file, true)) return { file, args: [] };

    if (WINDOWS && (await isFile(join(directory, `${name}.cmd`)) || await isFile(join(directory, `${name}.bat`)))) {
      const launcher = await resolveNpmLauncher(provider, directory);
      if (launcher) return launcher;
    }
  }
  return null;
}

export async function checkProvider(provider: ProviderAdapter, signal?: AbortSignal, managedOpenCode?: string): Promise<ProviderCheck> {
  const connector: Connector = { id: provider.id, name: provider.name, status: "missing", ...(provider.editOnly ? { editOnly: true } : {}) };
  try {
    const executable = await resolveExecutable(provider, managedOpenCode);
    if (!executable) return { connector };

    const result = await runProcess({
      file: executable.file,
      args: [...executable.args, "--version"],
      env: { ...providerEnvironment(), ...provider.probeEnvironment },
      timeoutMs: 8_000,
      signal,
    });
    const version = result.output && provider.parseVersion(result.output);

    if (result.code !== 0 || !version) {
      return { connector: { ...connector, status: "unavailable", detail: "The CLI did not return a version." } };
    }
    const detected: Connector = { ...connector, status: "detected", version, managed: executable.file === managedOpenCode };
    const detail = provider.versionIssue?.(version);
    if (detail) {
      return { connector: { ...detected, status: "unavailable", detail } };
    }
    if (provider.requiredHelpFlags?.length) {
      const help = await runProcess({
        file: executable.file,
        args: [...executable.args, ...(provider.helpArgs ?? ["--help"])],
        env: { ...providerEnvironment(), ...provider.probeEnvironment },
        timeoutMs: 8_000,
        outputLimit: 256 * 1024,
        stderrLimit: 256 * 1024,
        signal,
      });
      const helpText = `${help.output}\n${help.stderr}`;
      if (help.code !== 0 || provider.requiredHelpFlags.some((flag) => !helpText.includes(flag))) {
        const issue = provider.helpIssue ?? `This ${provider.name} CLI is missing options Honeycomb needs.`;
        return { connector: { ...detected, status: "unavailable", detail: issue } };
      }
    }
    return { connector: detected, executable };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { connector: { ...connector, status: "unavailable", detail } };
  }
}

export function inspectProviders(managedOpenCode?: string) {
  return Promise.all([...providers.values()].map(async (provider) => {
    const { connector } = await checkProvider(provider, undefined, managedOpenCode);
    return connector;
  }));
}
