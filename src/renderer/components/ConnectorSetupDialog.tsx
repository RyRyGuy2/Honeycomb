import { useEffect, useRef } from "react";
import type { Connector, ConnectorSetupEvent, ConnectorSetupInfo, ConnectorSetupSnapshot, SetupAction, SetupConnectorId } from "../../shared/contracts.js";
import { messageOf } from "../dom.js";
import { createSignal } from "../signal.js";

interface SetupTerminal {
  open(container: HTMLElement): void;
  write(text: string): void;
  focus(): void;
  dispose(): void;
  resize(cols: number, rows: number): void;
  onData(callback: (data: string) => void): void;
}
type TerminalConstructor = new (options: object) => SetupTerminal;

const api = window.honeycomb;
const signal = createSignal();
const { changed } = signal;

let refresh: () => Promise<readonly Connector[]> = async () => [];
let chooseConnector: (id: SetupConnectorId) => void = () => {};
let visible = false;
let info: ConnectorSetupInfo | undefined;
let status = "";
let current: ConnectorSetupSnapshot | undefined;
let opening = false;
let loading = false;
let detected = false;
let terminalShown = false;
let terminalOpen = false;
let early: ConnectorSetupEvent[] = [];
let followWithLogin = false;
let generation = 0;
let focusReturn: HTMLElement | null = null;
const settled = new Set<string>();
// The terminal draws itself, so it lives beside React instead of in rendered state.
let terminal: SetupTerminal | undefined;
let screen: HTMLDivElement | null = null;

const busy = () => opening || current?.state === "running";

function fail(error: unknown) {
  status = messageOf(error, String(error));
  followWithLogin = false;
  changed();
}

function clearTerminal() {
  terminal?.dispose();
  terminal = undefined;
  screen?.replaceChildren();
}

async function run(action: SetupAction) {
  if (!info || busy()) return;
  const target = info.connector;
  const activeGeneration = generation;
  const Terminal = (window as Window & { Terminal?: TerminalConstructor }).Terminal;
  if (!Terminal || !screen) return fail(new Error("Setup terminal could not load. Use the installation guide."));
  clearTerminal();
  terminalShown = true;
  terminalOpen = true;
  opening = true;
  early = [];
  current = undefined;
  status = action === "login" ? "Starting provider sign-in. Follow the terminal or browser instructions."
    : target === "vibe" || target === "alysis" ? "Installing the connector and uv if needed…" : "Downloading and installing the connector…";
  changed();
  // xterm measures its container, so the terminal opens after the panel is on screen.
  await new Promise((resolve) => requestAnimationFrame(resolve));
  if (generation !== activeGeneration || !visible) { opening = false; return changed(); }
  terminal = new Terminal({ cols: 90, rows: 20, fontSize: 13, cursorBlink: true, scrollback: 1500, allowProposedApi: false });
  terminal.open(screen);
  try {
    const session = await api.openConnectorSetup({ connector: target, action });
    if (generation !== activeGeneration || !visible) {
      await api.closeConnectorSetup(session.id);
      return;
    }
    current = session;
    terminal.write(session.output);
    terminal.onData((data) => {
      if (current?.id === session.id && current.state === "running") void api.connectorSetupInput({ id: session.id, data }).catch(fail);
    });
    opening = false;
    const buffered = early;
    early = [];
    for (const event of buffered) receive(event);
    terminal.focus();
    changed();
    if (current.state !== "running") await ended(current);
  } catch (error) {
    fail(error);
  } finally {
    opening = false;
    changed();
  }
}

async function ended(session: ConnectorSetupSnapshot) {
  if (settled.has(session.id)) return;
  settled.add(session.id);
  if (session.state === "completed") {
    status = session.action === "install" ? "Installation finished. Checking the CLI…" : "Sign-in command finished. Checking the CLI…";
    changed();
    const connector = (await refresh()).find((entry) => entry.id === session.connector);
    if (!visible || current?.id !== session.id) return;
    detected = connector?.status === "detected";
    if (session.action === "install" && followWithLogin && detected && info?.loginSupported) {
      followWithLogin = false;
      await run("login");
      return;
    }
    if (session.connector === "freebuff" && session.action === "install") {
      status = "Freebuff installation finished. Close this dialog, choose Use Freebuff, and complete sign-in in its terminal.";
      terminalOpen = false;
    } else if (connector && detected) {
      const next = session.connector === "kilo" ? " For Kilo's free tier, look for kilo-auto/free."
        : " Check the provider's free-model and account terms before running a task.";
      status = session.action === "login"
        ? `${connector.name} is installed and the sign-in command finished. Choose a model to continue.${next}`
        : `${connector.name} is installed. Choose a model to continue; sign in if you haven't already.`;
      terminalOpen = false;
    } else {
      followWithLogin = false;
      status = session.connector === "kiro" && session.action === "install"
        ? `Kiro's installer finished, but Honeycomb could not detect a usable CLI${connector?.detail ? `: ${connector.detail}` : "."} The installer runs quietly and may require administrator permission. Review the setup terminal or open the installation guide.`
        : connector?.detail || "The command finished, but the CLI was not detected. Review the setup terminal and installation guide.";
      terminalOpen = true;
    }
  } else {
    followWithLogin = false;
    terminalOpen = true;
    const exit = session.exitCode === undefined ? "" : ` (exit ${session.exitCode})`;
    status = session.state === "cancelled" ? "Setup stopped."
      : `Setup failed${exit}. Review the setup terminal and installation guide.${session.connector === "kiro" ? " Kiro's Windows installer may require administrator permission." : ""}`;
  }
  changed();
}

function receive(event: ConnectorSetupEvent) {
  if (opening && !current) {
    if (early.length < 300) early.push(event);
    return;
  }
  if (!current || event.id !== current.id || event.sequence <= current.sequence) return;
  current.sequence = event.sequence;
  if (event.data) terminal?.write(event.data);
  if (event.message) status = event.message;
  if (event.state) {
    const wasRunning = current.state === "running";
    current.state = event.state;
    current.exitCode = event.exitCode;
    if (wasRunning && event.state !== "running") void ended(current).catch(fail);
  }
  // Plain output only reaches the terminal, so it does not render the dialog again.
  if (event.message || event.state) changed();
}
api.onConnectorSetup(receive);

async function dismiss() {
  followWithLogin = false;
  generation++;
  if (current?.state === "running") await api.closeConnectorSetup(current.id).catch(fail);
  current = undefined;
  clearTerminal();
  visible = false;
  changed();
  focusReturn?.focus();
}

async function check() {
  if (!info || busy()) return;
  loading = true;
  changed();
  try {
    const connector = (await refresh()).find((entry) => entry.id === info?.connector);
    detected = connector?.status === "detected";
    status = connector && detected
      ? `${connector.name} CLI detected${connector.version ? ` (${connector.version})` : ""}. Sign in if needed, then choose a model. Free-model access depends on your account.`
      : connector?.detail || "CLI not detected yet. Finish installation or check the guide, then try again.";
  } catch (error) {
    fail(error);
  } finally {
    loading = false;
    changed();
  }
}

function install() {
  if (!info) return;
  if (!info.installSupported) return void api.openReplyLink(info.installUrl).catch(fail);
  followWithLogin = true;
  void run("install");
}

/** Connects the dialog to the app's connector list. */
export function startConnectorSetup(options: { refresh: typeof refresh; chooseConnector: typeof chooseConnector }) {
  ({ refresh, chooseConnector } = options);
}

/** Opens setup for a connector. With `login`, sign-in starts as soon as the dialog is ready. */
export async function openConnectorSetup(id: SetupConnectorId, action?: "login") {
  if (busy()) {
    visible = true;
    changed();
    terminal?.focus();
    return;
  }
  focusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  visible = true;
  detected = false;
  info = undefined;
  terminalShown = false;
  terminalOpen = false;
  loading = true;
  status = "Loading setup instructions…";
  changed();
  try {
    info = await api.connectorSetupInfo(id);
    status = "Choose Install and sign in, or Sign in if the CLI is already installed.";
  } catch (error) {
    fail(error);
  } finally {
    loading = false;
    changed();
  }
  if (action === "login" && info?.connector === id && info.loginSupported && visible) await run("login");
}

function introduction(id: SetupConnectorId | undefined) {
  if (id === "nous") return "Install Hermes, then sign in to Nous Portal and choose the Free plan. Select a model marked :free. This shares the same Portal account as Hermes.";
  if (id === "hermes") return "After installation, choose ‘Free, start now’ in the interactive setup if it is offered. The welcome offer is limited and may only be available once per user.";
  if (id && ["kiro", "junie", "cursor", "devin"].includes(id)) {
    return "Honeycomb runs the provider's official installer on Windows. It may install outside Honeycomb or request system permissions. Complete sign-in when prompted.";
  }
  return "Install the CLI, connect your account, then check detection. Complete browser consent or device-code prompts yourself.";
}

export function ConnectorSetupDialog() {
  signal.use();
  const dialog = useRef<HTMLDialogElement>(null);
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (visible && !dialog.current?.open) dialog.current?.showModal();
    else if (!visible) dialog.current?.close();
  }, [visible]);
  useEffect(() => {
    screen = container.current;
    if (!screen) return;
    const observer = new ResizeObserver(() => {
      if (!terminal || !current || !visible || !screen) return;
      const cols = Math.max(30, Math.min(160, Math.floor((screen.clientWidth - 20) / 8)));
      terminal.resize(cols, 20);
      if (current.state === "running") void api.resizeConnectorSetup({ id: current.id, cols, rows: 20 }).catch(fail);
    });
    observer.observe(screen);
    return () => observer.disconnect();
  }, []);

  const waiting = loading || !info || busy();
  const link = (url: string | undefined) => { if (url) void api.openReplyLink(url).catch(fail); };
  return (
    <dialog id="connector-setup-dialog" ref={dialog} className="apply-dialog connector-setup-dialog" aria-labelledby="connector-setup-title"
      onCancel={(event) => { event.preventDefault(); void dismiss(); }}>
      <h2 id="connector-setup-title">{info ? `Set up ${info.name}` : "Connector quick setup"}</h2>
      <p className="connector-note">{introduction(info?.connector)}</p>
      <ol className="handoff-steps">
        {info && ["Install the CLI", "Sign in", "Choose a model in Honeycomb"].map((step) => <li key={step}>{step}</li>)}
      </ol>
      <div className="connector-setup-instructions">
        {info && (
          <details key={info.connector} className="connector-setup-guidance">
            <summary>Provider instructions and commands</summary>
            {info.instructions.map((text) => <p key={text} className="connector-note">{text}</p>)}
            {info.installCommand && <code className="connector-setup-command">{info.installCommand}</code>}
            {info.loginCommand && <code className="connector-setup-command">{info.loginCommand}</code>}
          </details>
        )}
      </div>
      <p className="connector-note" role="status">{status}</p>
      <div className="connector-actions">
        <button type="button" className="button button-primary" hidden={!detected || info?.connector === "freebuff" || info?.connector === "huawei"}
          disabled={loading || busy()} onClick={() => {
            const target = info?.connector;
            if (target && detected) void dismiss().then(() => chooseConnector(target));
          }}>Choose model</button>
        <button type="button" className="button button-primary" disabled={waiting} onClick={install}>
          {info && !info.installSupported ? "Open download guide" : info && !info.loginSupported ? "Install CLI" : "Install and sign in"}
        </button>
        <button type="button" className="button" disabled={waiting || !info?.loginSupported}
          onClick={() => { followWithLogin = false; void run("login"); }}>Sign in</button>
        <button type="button" className="button" disabled={waiting} onClick={() => void check()}>Check installation</button>
        <button type="button" className="button" disabled={!info} onClick={() => link(info?.installUrl)}>Installation guide</button>
        <button type="button" className="button" hidden={!info?.accountUrl} onClick={() => link(info?.accountUrl)}>Account / model settings</button>
        <button type="button" className="button" disabled={!busy()} onClick={() => {
          followWithLogin = false;
          if (current) void api.closeConnectorSetup(current.id).catch(fail);
        }}>Stop setup</button>
        <button type="button" className="button" onClick={() => void dismiss()}>{detected ? "Done" : "Close"}</button>
      </div>
      <details className="connector-setup-output" hidden={!terminalShown} open={terminalOpen}
        onToggle={(event) => { terminalOpen = event.currentTarget.open; changed(); }}>
        <summary>Setup terminal</summary>
        <div ref={container} className="connector-setup-terminal" aria-label="Interactive connector setup terminal" />
        <p className="connector-note">The terminal is interactive. Sign-in stays with the provider's CLI; setup output is not saved to chat history. Closing this dialog stops setup.</p>
      </details>
    </dialog>
  );
}
