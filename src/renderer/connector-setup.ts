import type { Connector, ConnectorSetupEvent, ConnectorSetupInfo, ConnectorSetupSnapshot, HoneycombApi, SetupAction, SetupConnectorId } from "../shared/contracts.js";

interface SetupTerminal {
  open(container: HTMLElement): void;
  write(text: string): void;
  focus(): void;
  dispose(): void;
  resize(cols: number, rows: number): void;
  onData(callback: (data: string) => void): void;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}

export function createConnectorSetupUi(api: HoneycombApi, refresh: () => Promise<readonly Connector[]>, chooseConnector: (id: SetupConnectorId) => void) {
  const dialog = node("dialog", "", "apply-dialog connector-setup-dialog");
  dialog.id = "connector-setup-dialog";
  dialog.setAttribute("aria-labelledby", "connector-setup-title");
  const heading = node("h2", "Connector quick setup");
  heading.id = "connector-setup-title";
  const intro = node("p", "Install the CLI, connect your account, then check detection. Complete browser consent or device-code prompts yourself.", "connector-note");
  const steps = node("ol", "", "handoff-steps");
  const instructions = node("div", "", "connector-setup-instructions");
  const actions = node("div", "", "connector-actions");
  const start = node("button", "Install and sign in", "button button-primary");
  const login = node("button", "Sign in", "button");
  const check = node("button", "Check installation", "button");
  const next = node("button", "Choose model", "button button-primary");
  const guide = node("button", "Installation guide", "button");
  const account = node("button", "Account / model settings", "button");
  const cancel = node("button", "Stop setup", "button");
  const close = node("button", "Close", "button");
  for (const button of [start, login, check, next, guide, account, cancel, close]) button.type = "button";
  actions.append(next, start, login, check, guide, account, cancel, close);
  const status = node("p", "", "connector-note");
  status.setAttribute("role", "status");
  const screen = node("div", "", "connector-setup-terminal");
  screen.setAttribute("aria-label", "Interactive connector setup terminal");
  const terminalNote = node("p", "The terminal is interactive. Sign-in stays with the provider's CLI; setup output is not saved to chat history. Closing this dialog stops setup.", "connector-note");
  const terminalDetails = node("details", "", "connector-setup-output");
  terminalDetails.append(node("summary", "Setup terminal"), screen, terminalNote);
  terminalDetails.hidden = true;
  dialog.append(heading, intro, steps, instructions, status, actions, terminalDetails);
  document.body.append(dialog);

  let info: ConnectorSetupInfo | undefined;
  let terminal: SetupTerminal | undefined;
  let current: ConnectorSetupSnapshot | undefined;
  let opening = false;
  let loading = false;
  let early: ConnectorSetupEvent[] = [];
  let followWithLogin = false;
  let generation = 0;
  let focusReturn: HTMLElement | null = null;
  let detected = false;
  const settled = new Set<string>();

  function busy() { return opening || current?.state === "running"; }
  function controls() {
    start.disabled = loading || !info || busy();
    login.disabled = loading || !info?.loginSupported || busy();
    check.disabled = loading || !info || busy();
    guide.disabled = !info;
    account.hidden = !info?.accountUrl;
    cancel.disabled = !busy();
    next.hidden = !detected || info?.connector === "freebuff" || info?.connector === "huawei";
    next.disabled = loading || busy();
    close.textContent = detected ? "Done" : "Close";
    start.textContent = info?.installSupported ? (info.loginSupported ? "Install and sign in" : "Install CLI") : "Open download guide";
  }
  function error(error: unknown) {
    status.textContent = error instanceof Error ? error.message : String(error);
    followWithLogin = false;
    controls();
  }
  const observer = new ResizeObserver(() => {
    if (!terminal || !current || !dialog.open) return;
    const cols = Math.max(30, Math.min(160, Math.floor((screen.clientWidth - 20) / 8)));
    terminal.resize(cols, 20);
    if (current.state === "running") void api.resizeConnectorSetup({ id: current.id, cols, rows: 20 }).catch(error);
  });
  observer.observe(screen);

  async function run(action: SetupAction) {
    if (!info || busy()) return;
    const target = info.connector;
    const activeGeneration = generation;
    const Terminal = (window as Window & { Terminal?: new (options: object) => SetupTerminal }).Terminal;
    if (!Terminal) return error(new Error("Setup terminal could not load. Use the installation guide."));
    terminal?.dispose();
    screen.replaceChildren();
    terminalDetails.hidden = false;
    terminalDetails.open = true;
    terminal = new Terminal({ cols: 90, rows: 20, fontSize: 13, cursorBlink: true, scrollback: 1500, allowProposedApi: false });
    terminal.open(screen);
    opening = true;
    early = [];
    current = undefined;
    status.textContent = action === "install" ? "Downloading and installing the connector…" : "Starting provider sign-in. Follow the terminal or browser instructions.";
    controls();
    try {
      const session = await api.openConnectorSetup({ connector: target, action });
      if (generation !== activeGeneration || !dialog.open) {
        await api.closeConnectorSetup(session.id);
        return;
      }
      current = session;
      terminal.write(session.output);
      terminal.onData((data) => {
        if (current?.id === session.id && current.state === "running") void api.connectorSetupInput({ id: session.id, data }).catch(error);
      });
      opening = false;
      const buffered = early;
      early = [];
      for (const event of buffered) receive(event);
      terminal.focus();
      controls();
      if (current.state !== "running") await ended(current);
    } catch (reason) { error(reason); }
    finally { opening = false; controls(); }
  }
  async function ended(session: ConnectorSetupSnapshot) {
    if (settled.has(session.id)) return;
    settled.add(session.id);
    if (session.state === "completed") {
      status.textContent = session.action === "install" ? "Installation finished. Checking the CLI…" : "Sign-in command finished. Checking the CLI…";
      const available = await refresh();
      if (!dialog.open || current?.id !== session.id) return;
      const connector = available.find((entry) => entry.id === session.connector);
      detected = connector?.status === "detected";
      if (session.action === "install" && followWithLogin && info?.loginSupported && dialog.open && current?.id === session.id) {
        followWithLogin = false;
        await run("login");
        return;
      }
      if (session.connector === "freebuff" && session.action === "install") {
        status.textContent = "Freebuff installation finished. Close this dialog, choose Use Freebuff, and complete sign-in in its terminal.";
        terminalDetails.open = false;
      } else if (detected) {
        status.textContent = session.action === "login"
          ? `${connector!.name} is installed and the sign-in command finished. Choose a model to continue.${session.connector === "kilo" ? " For Kilo's free tier, look for kilo-auto/free." : " Check the provider's free-model and account terms before running a task."}`
          : `${connector!.name} is installed. Choose a model to continue; sign in if you haven't already.`;
        terminalDetails.open = false;
      } else status.textContent = connector?.detail || "The command finished, but the CLI was not detected. Check the setup terminal and installation guide.";
    } else status.textContent = session.state === "cancelled" ? "Setup stopped." : `Setup failed${session.exitCode === undefined ? "" : ` (exit ${session.exitCode})`}. See the terminal and installation guide.`;
    controls();
  }
  function receive(event: ConnectorSetupEvent) {
    if (opening && !current) { if (early.length < 300) early.push(event); return; }
    if (!current || event.id !== current.id || event.sequence <= current.sequence) return;
    current.sequence = event.sequence;
    if (event.data) terminal?.write(event.data);
    if (event.message) status.textContent = event.message;
    if (event.state) {
      const wasRunning = current.state === "running";
      current.state = event.state;
      current.exitCode = event.exitCode;
      if (wasRunning && event.state !== "running") void ended(current).catch(error);
    }
    controls();
  }
  api.onConnectorSetup(receive);

  start.addEventListener("click", () => {
    if (!info) return;
    if (!info.installSupported) { void api.openReplyLink(info.installUrl).catch(error); return; }
    followWithLogin = true;
    void run("install");
  });
  login.addEventListener("click", () => { followWithLogin = false; void run("login"); });
  guide.addEventListener("click", () => { if (info) void api.openReplyLink(info.installUrl).catch(error); });
  account.addEventListener("click", () => { if (info?.accountUrl) void api.openReplyLink(info.accountUrl).catch(error); });
  check.addEventListener("click", async () => {
    if (!info || busy()) return;
    loading = true;
    controls();
    try {
      const connector = (await refresh()).find((entry) => entry.id === info?.connector);
      detected = connector?.status === "detected";
      status.textContent = detected
        ? `${connector!.name} CLI detected${connector!.version ? ` (${connector!.version})` : ""}. Sign in if needed, then choose a model. Free-model access depends on your account.`
        : connector?.detail || "CLI not detected yet. Finish installation or check the guide, then try again.";
    } catch (reason) { error(reason); }
    finally { loading = false; controls(); }
  });
  cancel.addEventListener("click", () => { followWithLogin = false; if (current) void api.closeConnectorSetup(current.id).catch(error); });
  async function dismiss() {
    followWithLogin = false;
    generation++;
    if (current?.state === "running") await api.closeConnectorSetup(current.id).catch(error);
    current = undefined;
    terminal?.dispose();
    terminal = undefined;
    screen.replaceChildren();
    dialog.close();
    focusReturn?.focus();
  }
  close.addEventListener("click", () => { void dismiss(); });
  next.addEventListener("click", () => {
    const target = info?.connector;
    if (!target || !detected) return;
    void dismiss().then(() => chooseConnector(target));
  });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); void dismiss(); });

  return {
    async open(id: SetupConnectorId) {
      if (busy()) { if (!dialog.open) dialog.showModal(); terminal?.focus(); return; }
      focusReturn = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      detected = false;
      info = undefined;
      terminalDetails.hidden = true;
      terminalDetails.open = false;
      loading = true;
      status.textContent = "Loading setup instructions…";
      instructions.replaceChildren();
      steps.replaceChildren();
      if (!dialog.open) dialog.showModal();
      controls();
      try {
        info = await api.connectorSetupInfo(id);
        heading.textContent = `Set up ${info.name}`;
        for (const text of ["Install the CLI", "Sign in", "Choose a model in Honeycomb"]) steps.append(node("li", text));
        const details = node("details", "", "connector-setup-guidance");
        details.append(node("summary", "Provider instructions and commands"));
        for (const text of info.instructions) details.append(node("p", text, "connector-note"));
        if (info.installCommand) details.append(node("code", info.installCommand, "connector-setup-command"));
        if (info.loginCommand) details.append(node("code", info.loginCommand, "connector-setup-command"));
        instructions.append(details);
        status.textContent = "Choose Install and sign in, or Sign in if the CLI is already installed.";
      } catch (reason) { error(reason); }
      finally { loading = false; controls(); }
    },
  };
}
