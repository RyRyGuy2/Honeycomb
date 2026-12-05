import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawn as spawnProcess } from "node:child_process";
import type { IPty } from "node-pty";
import type { CliProviderId } from "../shared/contracts.js";
import type { ProviderAdapter } from "../providers/types.js";

export type SetupConnectorId = CliProviderId | "freebuff" | "huawei";
export type SetupAction = "install" | "login";
export type SetupState = "running" | "completed" | "failed" | "cancelled";
export interface SetupSessionSnapshot {
  id: string; connector: SetupConnectorId; action: SetupAction; state: SetupState; output: string; sequence: number; exitCode?: number;
}
export interface SetupEvent {
  id: string; sequence: number; data?: string; state?: SetupState; exitCode?: number; message?: string;
}
export interface SetupInfo {
  connector: SetupConnectorId; name: string; installSupported: boolean; loginSupported: boolean;
  installCommand: string; loginCommand: string; instructions: string[]; installUrl: string; accountUrl?: string;
}
interface Executable { file: string; args: readonly string[] }
interface Spec {
  name: string; npm?: string; python?: string; windowsInstaller?: string; windowsInstallerArgs?: string; login?: readonly string[]; installUrl: string; accountUrl?: string; instructions?: string[];
}

// Fixed package names and CLI arguments. No command text from the renderer is executed.
const specs: Record<string, Spec> = {
  codex: { name: "Codex", npm: "@openai/codex", login: ["login", "--device-auth"], installUrl: "https://developers.openai.com/codex/cli/" },
  opencode: { name: "OpenCode", npm: "@opencode/cli", login: ["auth", "login"], installUrl: "https://opencode.ai/docs/", instructions: ["Choose your model provider during sign-in, then select a model in Honeycomb. Free models and paid provider access are separate."] },
  claude: { name: "Claude Code", npm: "@anthropic-ai/claude-code", login: ["auth", "login"], installUrl: "https://code.claude.com/docs/en/setup" },
  "github-copilot": { name: "GitHub Copilot CLI", npm: "@github/copilot", login: ["login"], installUrl: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli" },
  antigravity: { name: "Antigravity", installUrl: "https://antigravity.google/docs/cli/getting-started/", instructions: ["Use Google's installation guide, run agy in your own terminal, and complete account sign-in. Then return here and refresh detection."] },
  freecode: { name: "Freecode", npm: "freecode-sh", login: ["login"], installUrl: "https://freecode.sh/docs/terminal-install", instructions: ["Freecode is interactive-only; successful installation does not make automated Honeycomb runs available."] },
  freebuff: { name: "Freebuff", npm: "freebuff", installUrl: "https://freebuff.com/cli", instructions: ["Use Freebuff's manual handoff terminal to sign in and work. Freebuff does not expose a supported headless task interface."] },
  kilo: { name: "Kilo Code", npm: "@kilocode/cli", login: ["auth", "login"], installUrl: "https://kilo.ai/docs/code-with-ai/platforms/cli", instructions: ["After sign-in, select Auto Free or a free model and a free background model in Kilo's model settings."] },
  kiro: { name: "Kiro CLI", windowsInstaller: "https://cli.kiro.dev/install.ps1", login: ["login"], installUrl: "https://kiro.dev/docs/getting-started/installation/", instructions: ["Kiro's Windows installer installs the CLI system-wide and may require administrator privileges. Honeycomb requires Kiro CLI 3.3 or newer. Free accounts use the stored login; API-key access is separate."] },
  codebuddy: { name: "CodeBuddy Code", npm: "@tencent-ai/codebuddy-code", login: [], installUrl: "https://www.codebuddy.ai/docs/cli/installation", instructions: ["Complete sign-in in CodeBuddy's interactive CLI. Exit the CLI after sign-in, then refresh Honeycomb."] },
  junie: { name: "Junie CLI", windowsInstaller: "https://junie.jetbrains.com/install.ps1", login: [], installUrl: "https://junie.jetbrains.com/docs/junie-cli.html", instructions: ["Sign in with your JetBrains account and select Junie Lite in /model. Exit the CLI after setup. The currently published Lite offer ends December 31, 2026."] },
  cline: { name: "Cline CLI", npm: "cline", login: ["auth"], installUrl: "https://docs.cline.bot/usage/cli-overview", instructions: ["After authentication, select Cline and a model tagged FREE in /settings. Cline is an editing worker only in Honeycomb."] },
  darce: { name: "Darce", npm: "darce-cli", login: ["login"], installUrl: "https://darce.dev/docs/getting-started" },
  cursor: { name: "Cursor / Grok Build", windowsInstaller: "https://x.ai/cli/unified/install.ps1", login: ["login"], installUrl: "https://docs.grok.com/build/whats-new", instructions: ["Installs the unified Grok Build CLI. Existing Cursor installs may be migrated explicitly with cursor-agent update --channel grok; Honeycomb does not migrate them automatically. Check account eligibility and pricing."] },
  devin: { name: "Devin CLI", windowsInstaller: "https://static.devin.ai/cli/setup.ps1", login: ["auth", "login"], installUrl: "https://cli.devin.ai/", instructions: ["Confirm your account's CLI entitlement and model pricing. A recurring free CLI inference allowance is unconfirmed."] },
  nous: { name: "Nous Portal via Hermes", windowsInstaller: "https://hermes-agent.nousresearch.com/install.ps1", windowsInstallerArgs: "-NonInteractive -SkipBrowser -SkipComputerUse", login: ["setup", "--portal"], installUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/installation", accountUrl: "https://portal.nousresearch.com/", instructions: ["Install Hermes, sign in to Nous Portal, choose its Free plan and a model marked :free. The Portal account and its usage are shared with Hermes."] },
  hermes: { name: "Hermes Agent", windowsInstaller: "https://hermes-agent.nousresearch.com/install.ps1", windowsInstallerArgs: "-NonInteractive -SkipBrowser -SkipComputerUse", login: ["setup"], installUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/installation", accountUrl: "https://portal.nousresearch.com/", instructions: ["After installation, choose ‘Free, start now’ in the interactive Hermes setup when offered. The nous/welcome offer is limited and may only be available once per Windows user. Other providers may charge or share quotas with your other connectors."] },
  vibe: { name: "Mistral Vibe", python: "mistral-vibe", login: ["--setup"], installUrl: "https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli", accountUrl: "https://chat.mistral.ai", instructions: ["Use the setup wizard's browser login, or a key from Code → Vibe CLI. Generic Studio API keys do not include free API usage. Enter secrets only in the provider's terminal prompt."] },
  omi: { name: "Omi CLI", npm: "@builditomi/cli", login: ["login"], installUrl: "https://cli.builditomi.com/docs", accountUrl: "https://cli.builditomi.com/account" },
  alysis: { name: "Alysis Code", python: "alysis-code", login: ["login"], installUrl: "https://github.com/AlysisAi/AlysisCode/blob/main/docs/quickstart.md", accountUrl: "https://alysiscode.com", instructions: ["Sign in to the hosted Alysis account to use its free credits, or explicitly configure another provider. Confirm the selected model and permission mode."] },
  clixad: { name: "Clixad", npm: "clixad", login: ["login"], installUrl: "https://clixad.io/docs/install/", accountUrl: "https://app.clixad.io/account", instructions: ["Choose a budget model for the daily free allowance. Clixad's headless mode is read-only and cannot edit or run shell commands. New beta accounts may be waitlisted."] },
  huawei: { name: "Huawei CodeArts", installUrl: "https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0034.html", accountUrl: "https://codearts.huaweicloud.com/pricing", instructions: ["Install the native CodeArts CLI from Huawei's guide. Headless authentication requires Huawei Cloud access keys configured outside Honeycomb; browser login is TUI-only. The daily-credit offer currently ends December 31, 2026. Account eligibility and free-credit use in CLI remain unverified."] },
};

const OUTPUT_LIMIT = 128_000;
const ENV_NAMES = ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "COMSPEC", "ProgramFiles", "ProgramData", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "USER", "USERNAME", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];
function baseEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(ENV_NAMES.flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
}
async function fileExists(path: string) { try { return (await stat(path)).isFile(); } catch { return false; } }
function pathDirectories() { return (process.env.PATH ?? "").split(delimiter).map((value) => value.trim().replace(/^"(.*)"$/, "$1")).filter(isAbsolute); }
async function nativeTool(name: string) {
  for (const directory of [...pathDirectories(), join(homedir(), ".local", "bin"), join(homedir(), ".cargo", "bin")]) {
    const file = join(directory, process.platform === "win32" ? `${name}.exe` : name);
    if (await fileExists(file)) return file;
  }
  return undefined;
}
function stopTerminal(pty: IPty) {
  if (process.platform === "win32" && Number.isInteger(pty.pid) && pty.pid > 0) {
    const taskkill = spawnProcess(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pty.pid), "/T", "/F"], { windowsHide: true, shell: false, stdio: "ignore" });
    taskkill.once("error", () => { try { pty.kill(); } catch { /* Already exited. */ } });
    taskkill.once("exit", () => { try { pty.kill(); } catch { /* Already exited. */ } });
    return;
  }
  try { pty.kill(); } catch { /* Already exited. */ }
}
function layout(root: string) {
  const managed = join(root, "connectors", "managed");
  return { npm: join(managed, "npm"), python: join(managed, "python"), uvTools: join(managed, "python", "tools"), uvBin: join(managed, "python", "bin") };
}
export function managedConnectorDirectories(root: string) {
  const paths = layout(root);
  return [join(paths.npm, "node_modules", ".bin"), paths.uvBin];
}
export async function resolveManagedConnectorExecutable(root: string, provider: Pick<ProviderAdapter, "id" | "executableName" | "npmLaunchers">): Promise<Executable | null> {
  const paths = layout(root);
  for (const launcher of provider.npmLaunchers) {
    const file = join(paths.npm, "node_modules", ...launcher);
    if (!await fileExists(file)) continue;
    if (/\.exe$/i.test(file)) return { file, args: [] };
    const node = await nativeTool("node");
    if (node) return { file: node, args: [file] };
  }
  const file = join(paths.uvBin, (provider.executableName ?? provider.id) + (process.platform === "win32" ? ".exe" : ""));
  return await fileExists(file) ? { file, args: [] } : null;
}

/** A fixed bootstrap command; filesystem paths are passed via environment, never interpolated into PowerShell. */
export function uvWindowsBootstrap(packageName: string) {
  if (packageName !== "mistral-vibe" && packageName !== "alysis-code") throw new Error("Unsupported uv package.");
  return `$ErrorActionPreference = 'Stop'; Write-Host 'Installing uv for Honeycomb...'; & $env:HONEYCOMB_POWERSHELL -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex"; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if (-not (Test-Path -LiteralPath $env:HONEYCOMB_UV_EXE -PathType Leaf)) { throw 'uv installation did not produce uv.exe.' }; Write-Host 'Installing connector...'; & $env:HONEYCOMB_UV_EXE tool install --upgrade --python 3.12 ${packageName}; exit $LASTEXITCODE`;
}

async function installTarget(root: string, spec: Spec): Promise<Executable & { env: NodeJS.ProcessEnv }> {
  const paths = layout(root);
  const env = baseEnvironment();
  if (spec.windowsInstaller && process.platform === "win32") {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (!await fileExists(powershell)) throw new Error("Windows PowerShell was not found. Use the provider's installation guide.");
    // The URL and arguments are fixed in the provider spec, never supplied by the renderer.
    const script = `$ErrorActionPreference = 'Stop'; & ([scriptblock]::Create((Invoke-RestMethod -Uri '${spec.windowsInstaller}'))) ${spec.windowsInstallerArgs ?? ""}; if ($LASTEXITCODE -is [int]) { exit $LASTEXITCODE }`;
    return { file: powershell, args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], env };
  }
  if (spec.npm) {
    const node = await nativeTool("node");
    if (!node) throw new Error("Install Node.js 22 or newer, restart Honeycomb, and try again. Download: https://nodejs.org/en/download");
    const candidates = [...new Set([dirname(node), ...pathDirectories()])].flatMap((directory) => [
      join(directory, "node_modules", "npm", "bin", "npm-cli.js"), join(directory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ]);
    let npm: string | undefined;
    for (const file of candidates) if (await fileExists(file)) { npm = file; break; }
    if (!npm) throw new Error("Node.js was found but npm's launcher is missing. Install Node.js with npm, restart Honeycomb, and try again.");
    await mkdir(paths.npm, { recursive: true });
    return { file: node, args: [npm, "install", "--prefix", paths.npm, "--no-audit", "--no-fund", "--engine-strict", spec.npm], env: { ...env, npm_config_cache: join(paths.npm, "cache") } };
  }
  if (spec.python) {
    const bootstrapDir = join(paths.python, "uv");
    const managedUv = join(bootstrapDir, process.platform === "win32" ? "uv.exe" : "uv");
    const uv = await fileExists(managedUv) ? managedUv : await nativeTool("uv");
    await mkdir(paths.python, { recursive: true });
    const uvEnv = {
      ...env, UV_TOOL_DIR: paths.uvTools, UV_TOOL_BIN_DIR: paths.uvBin, UV_CACHE_DIR: join(paths.python, "cache"), UV_PYTHON_INSTALL_DIR: join(paths.python, "runtimes"),
    };
    if (uv) return { file: uv, args: ["tool", "install", "--upgrade", "--python", "3.12", spec.python], env: uvEnv };
    if (process.platform !== "win32") throw new Error("Install uv using https://docs.astral.sh/uv/getting-started/installation/, then try again.");
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (!await fileExists(powershell)) throw new Error("Windows PowerShell was not found. Use the provider's installation guide.");
    await mkdir(bootstrapDir, { recursive: true });
    return { file: powershell, args: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", uvWindowsBootstrap(spec.python)],
      env: { ...uvEnv, UV_UNMANAGED_INSTALL: bootstrapDir, HONEYCOMB_UV_EXE: managedUv, HONEYCOMB_POWERSHELL: powershell } };
  }
  throw new Error("This connector uses its native installer. Open the installation guide, then return here to sign in and refresh detection.");
}

export function createConnectorSetup(options: {
  root: string; send: (event: SetupEvent) => void;
  resolveExecutable: (id: SetupConnectorId) => Promise<Executable | null>;
  resolveEnvironment?: (id: SetupConnectorId) => NodeJS.ProcessEnv;
}, dependencies?: {
  spawn?: typeof import("node-pty").spawn;
  installTarget?: (root: string, spec: Spec) => Promise<Executable & { env: NodeJS.ProcessEnv }>;
  timeoutMs?: number;
  terminate?: (pty: IPty) => void;
}) {
  if (!isAbsolute(options.root)) throw new Error("Connector setup requires an absolute application data directory.");
  const sessions = new Map<string, { snapshot: SetupSessionSnapshot; pty: IPty; timer: ReturnType<typeof setTimeout>; secrets: string[] }>();
  let opening = false;
  let generation = 0;
  const terminate = dependencies?.terminate ?? stopTerminal;
  function specFor(value: unknown): [SetupConnectorId, Spec] {
    if (typeof value !== "string" || !Object.hasOwn(specs, value)) throw new Error("Choose a supported connector.");
    return [value as SetupConnectorId, specs[value]!];
  }
  function emit(session: { snapshot: SetupSessionSnapshot }, event: Omit<SetupEvent, "id" | "sequence">) {
    options.send({ id: session.snapshot.id, sequence: ++session.snapshot.sequence, ...event });
  }
  function close(value: unknown) {
    if (typeof value !== "string") return;
    const session = sessions.get(value);
    if (!session) return;
    sessions.delete(value);
    clearTimeout(session.timer);
    if (session.snapshot.state === "running") {
      session.snapshot.state = "cancelled";
      emit(session, { state: "cancelled", message: "Setup stopped." });
    }
    if (session.snapshot.state !== "completed") terminate(session.pty);
    session.snapshot.output = "";
  }
  return {
    info(value: unknown): SetupInfo {
      const [connector, spec] = specFor(value);
      return { connector, name: spec.name, installSupported: Boolean(spec.npm || spec.python || (process.platform === "win32" && spec.windowsInstaller)), loginSupported: spec.login !== undefined,
        installCommand: spec.npm ? `npm install ${spec.npm} (managed by Honeycomb)` : spec.python ? `uv tool install ${spec.python} (managed by Honeycomb)` : spec.windowsInstaller && process.platform === "win32" ? `Run official Windows installer: ${spec.windowsInstaller}` : "Use the official native installation guide",
        loginCommand: spec.login === undefined ? "Use the provider's sign-in instructions" : [connector === "cursor" ? "grok" : connector === "github-copilot" ? "copilot" : connector === "kiro" ? "kiro-cli" : connector === "nous" ? "hermes" : connector, ...spec.login].join(" "),
        instructions: ["Install the CLI, complete provider sign-in, then refresh detection. Browser approval or a device code may require your input.", ...(spec.instructions ?? []), "A successful CLI exit is not proof of account entitlement. Check the selected model and your provider's remaining usage before starting work."],
        installUrl: spec.installUrl, ...(spec.accountUrl ? { accountUrl: spec.accountUrl } : {}),
      };
    },
    async open(value: { connector: unknown; action: unknown }): Promise<SetupSessionSnapshot> {
      const [connector, spec] = specFor(value?.connector);
      if (value.action !== "install" && value.action !== "login") throw new Error("Choose install or login.");
      if (opening || [...sessions.values()].some((session) => session.snapshot.state === "running")) throw new Error("Finish or stop the current connector setup first.");
      opening = true;
      const startedGeneration = generation;
      try {
        let target: Executable;
        let env: NodeJS.ProcessEnv;
        if (value.action === "install") {
          const install = await (dependencies?.installTarget ?? installTarget)(options.root, spec);
          target = install; env = install.env;
        } else {
          if (spec.login === undefined) throw new Error("Use this connector's sign-in instructions in the setup guide.");
          const executable = await options.resolveExecutable(connector);
          if (!executable) throw new Error("Install this connector first, then start sign-in.");
          target = { file: executable.file, args: [...executable.args, ...spec.login] };
          env = options.resolveEnvironment?.(connector) ?? baseEnvironment();
        }
        if (!isAbsolute(target.file)) throw new Error("The setup executable must have an absolute path.");
        const cwd = resolve(options.root, "connectors", "setup");
        await mkdir(cwd, { recursive: true });
        const spawn = dependencies?.spawn ?? (await import("node-pty")).spawn;
        if (generation !== startedGeneration) throw new Error("Connector setup was cancelled before launch.");
        for (const [id, previous] of sessions) if (previous.snapshot.state !== "running") close(id);
        const pty = spawn(target.file, [...target.args], { name: "xterm-256color", cwd, cols: 90, rows: 24, useConptyDll: true,
          env: { ...env, PATH: [...managedConnectorDirectories(options.root), env.PATH ?? ""].join(delimiter), TERM: "xterm-256color" } });
        const snapshot: SetupSessionSnapshot = { id: randomUUID(), connector, action: value.action, state: "running", output: "", sequence: 0 };
        const secrets = Object.entries(env).filter(([key, value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value && value.length >= 8).map(([, value]) => value!);
        const session = { snapshot, pty, secrets, timer: setTimeout(() => {
          if (!sessions.has(snapshot.id) || snapshot.state !== "running") return;
          snapshot.state = "failed";
          emit(session, { state: "failed", message: "Setup reached its time limit. Stop it and retry when ready." });
          terminate(pty);
        }, dependencies?.timeoutMs ?? (connector === "hermes" || connector === "nous" ? 30 : 10) * 60_000) };
        session.timer.unref();
        sessions.set(snapshot.id, session);
        pty.onData((chunk) => {
          if (!sessions.has(snapshot.id) || snapshot.state !== "running") return;
          let data = chunk;
          for (const secret of secrets) data = data.replaceAll(secret, "[redacted]");
          snapshot.output = (snapshot.output + data).slice(-OUTPUT_LIMIT);
          emit(session, { data });
        });
        pty.onExit(({ exitCode }) => {
          clearTimeout(session.timer);
          if (!sessions.has(snapshot.id) || snapshot.state !== "running") return;
          snapshot.state = exitCode === 0 ? "completed" : "failed";
          snapshot.exitCode = exitCode;
          emit(session, { state: snapshot.state, exitCode, message: exitCode === 0 ? "Setup command finished. Refresh detection and check your account." : "Setup command exited before completing. Review the terminal output and setup instructions." });
        });
        return { ...snapshot };
      } finally { opening = false; }
    },
    input(value: { id: unknown; data: unknown }) {
      if (typeof value?.id !== "string") throw new Error("Invalid setup session.");
      if (typeof value.data !== "string" || value.data.length > 32_000) throw new Error("Setup input is too large.");
      const session = sessions.get(value.id);
      if (!session || session.snapshot.state !== "running") throw new Error("This setup session is no longer running.");
      session.pty.write(value.data);
    },
    resize(value: { id: unknown; cols: unknown; rows: unknown }) {
      if (!Number.isInteger(value?.cols) || !Number.isInteger(value.rows) || (value.cols as number) < 20 || (value.cols as number) > 240 || (value.rows as number) < 5 || (value.rows as number) > 100) throw new Error("Invalid setup terminal size.");
      const session = typeof value.id === "string" ? sessions.get(value.id) : undefined;
      if (session?.snapshot.state === "running") session.pty.resize(value.cols as number, value.rows as number);
    },
    close,
    closeAll() { generation++; for (const id of sessions.keys()) close(id); },
    snapshots() { return [...sessions.values()].map(({ snapshot }) => ({ ...snapshot })); },
  };
}
