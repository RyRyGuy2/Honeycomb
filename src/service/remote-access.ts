import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GraphDefinition, GraphExecution, StoredGraph } from "../shared/agent-graph.js";
import type { Connector, ProjectFolder, Run, RunDiff, WorkflowRun } from "../shared/contracts.js";
import {
  DEFAULT_REMOTE_SETTINGS, REMOTE_COMMAND_TIER, REMOTE_PROTOCOL_VERSION, RemoteRequestError, isRemoteCommand,
} from "../shared/remote-contracts.js";
import type {
  RemoteAccessSettings, RemoteAccessStatus, RemoteDeviceSummary, RemotePairingOffer, RemoteReview, RemoteSnapshot,
} from "../shared/remote-contracts.js";
import { asRecord } from "../shared/records.js";
import type { RemoteCommands } from "./remote-commands.js";
import { createRemoteDeviceAuthority } from "./remote-devices.js";
import type { RemoteDeviceAuthority } from "./remote-devices.js";
import { createRemoteEvents, remoteErrorBody } from "./remote-events.js";
import { createRemoteOperationLedger } from "./remote-operations.js";
import type { RemoteOperationLedger } from "./remote-operations.js";
import { createRemoteMapper } from "./remote-snapshot.js";
import { createRemoteGatewayServer } from "./remote-server.js";

const HOST = "127.0.0.1";
const MAX_RECENT_ACTIONS = 20;
const MAX_REQUESTS_PER_DEVICE_PER_MINUTE = 300;

export interface WorktreeSummary {
  id: string;
  repository: string;
  branch: string;
  state: string;
  baseCommit: string;
  path: string;
  createdAt: string;
}

export interface RemoteUsagePayload {
  checkedAt: string;
  windows: Array<{
    connector: string; label: string; remaining: number; unit: string;
    source?: "reported" | "estimated" | "manual"; resetsAt?: number; detail?: string;
  }>;
  unknown: string[];
}

export interface RemoteAccessHost {
  computerName(): string;
  userData(): string;
  settingsPath(): string;
  devicesPath(): string;
  operationsPath(): string;
  /** The published static PWA bundle, when it is on disk. */
  webAppDirectory?: string;
  projects(): readonly ProjectFolder[];
  /** Fresh connector status, checked on each snapshot. */
  inspectConnectors(): Promise<readonly Connector[]>;
  runs(): readonly Run[];
  worktrees(): readonly WorktreeSummary[];
  graphs(): Promise<StoredGraph<GraphDefinition>[]>;
  executions(): readonly GraphExecution[];
  workflows(): readonly WorkflowRun[];
  /** Live worktree diffs, keyed by worktree id, for review counts and review screens. */
  diffs(): Promise<Map<string, RunDiff | undefined>>;
  usage(): Promise<RemoteUsagePayload>;
  commands(): RemoteCommands;
  hostBusy(): boolean;
  worktreeProject(worktreeId: string): ProjectFolder | undefined;
  /** The existing review service, which owns the apply token. */
  reviewApply(worktreeId: string): Promise<{ token: string; branch: string; targetCommit: string; patch: string }>;
  log(message: string): void;
}

export interface RemoteAccess {
  load(): Promise<void>;
  status(): RemoteAccessStatus;
  settings(): RemoteAccessSettings;
  saveSettings(value: unknown): Promise<RemoteAccessSettings>;
  enable(): Promise<RemoteAccessStatus>;
  disable(reason?: string): Promise<RemoteAccessStatus>;
  createPairingOffer(): Promise<RemotePairingOffer>;
  /** Starts the real gateway and pairs its same-origin app on this computer only. */
  createLocalPairingOffer(): Promise<RemotePairingOffer>;
  approveClaim(claimId: unknown, grants: unknown): Promise<RemoteDeviceSummary>;
  rejectClaim(claimId: unknown): Promise<boolean>;
  revoke(id: unknown): Promise<boolean>;
  setGrants(id: unknown, grants: unknown): Promise<RemoteDeviceSummary>;
  publishRun(run: Run): void;
  publishExecution(execution: GraphExecution): void;
  publishWorkflow(run: WorkflowRun): void;
  publishWorktree(worktreeId: string): void;
  shutdown(): Promise<void>;
  listening(): { host: string; port: number } | undefined;
}

export function createRemoteAccess(host: RemoteAccessHost): RemoteAccess {
  const events = createRemoteEvents({ serverEpoch: `epoch-${randomUUID()}` });
  const mapper = createRemoteMapper();
  let authority: RemoteDeviceAuthority | undefined;
  let operations: RemoteOperationLedger | undefined;
  let running = false;
  let settings: RemoteAccessSettings = { ...DEFAULT_REMOTE_SETTINGS };
  let computerId = "";
  let listening: { host: string; port: number } | undefined;
  let startedAt: string | undefined;
  let lastConnectionAt: string | undefined;
  let lastConnectionOrigin: string | undefined;
  let writes = Promise.resolve();
  const recentActions: Array<{ at: string; deviceId: string; deviceName: string; action: string; outcome: string }> = [];
  const requestCounts = new Map<string, { windowStart: number; count: number }>();

  const server = createRemoteGatewayServer({
    handlers: {
      info: () => info(),
      request: (pathname, url, body, request) => route(pathname, url, body, request),
      authorizeEventSocket(token) {
        const device = requireSession(token);
        lastConnectionAt = new Date().toISOString();
        return { deviceId: device.id, projectIds: device.grants.projectIds };
      },
      stillAuthorized(deviceId) {
        // A revoked device or an ended session must not keep reading the stream.
        return Boolean(authority?.device(deviceId)) && authority?.hasActiveSession(deviceId) === true;
      },
      mayReceive(deviceId, event) {
        const device = authority?.device(deviceId);
        if (!device) return false;
        const projectId = typeof event.payload.projectId === "string" ? event.payload.projectId : undefined;
        return projectId === undefined || device.grants.projectIds.includes(projectId);
      },
      replayFrom(since, deviceId) {
        const device = authority?.device(deviceId);
        if (!device) return { events: [], resync: true };
        const missed = events.replay(since);
        // An unserviceable cursor, or a reconnect from another epoch, needs a snapshot.
        if (!missed) return { events: [], resync: true };
        // Replay obeys today's grants, so a narrowed project leaks no history.
        return {
          events: missed.filter((event) => {
            const projectId = typeof event.payload.projectId === "string" ? event.payload.projectId : undefined;
            return projectId === undefined || device.grants.projectIds.includes(projectId);
          }),
          resync: false,
        };
      },
      watermark: () => events.watermark(),
      enabled: () => running,
      epoch: () => events.serverEpoch,
    },
    allowedOrigins: () => allowedOrigins(),
    log: (message) => host.log(message),
  });

  function info(): Record<string, unknown> {
    return {
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      minProtocolVersion: REMOTE_PROTOCOL_VERSION,
      computerId,
      computerName: host.computerName(),
      remoteEnabled: running,
      pairingOpen: authority?.invitationStatus().open === true,
    };
  }

  function audit(deviceId: string | undefined, deviceName: string, action: string, outcome: string) {
    recentActions.unshift({ at: new Date().toISOString(), deviceId: deviceId ?? "unknown", deviceName, action, outcome });
    if (recentActions.length > MAX_RECENT_ACTIONS) recentActions.length = MAX_RECENT_ACTIONS;
  }

  function rateLimit(key: string) {
    const now = Date.now();
    const entry = requestCounts.get(key) ?? { windowStart: now, count: 0 };
    if (now - entry.windowStart > 60_000) {
      entry.windowStart = now;
      entry.count = 0;
    }
    entry.count++;
    requestCounts.set(key, entry);
    if (requestCounts.size > 1_000) requestCounts.clear();
    if (entry.count > MAX_REQUESTS_PER_DEVICE_PER_MINUTE) {
      throw new RemoteRequestError("rate_limited", "Too many requests from this app. Wait a moment and try again.", { retryable: true });
    }
  }

  /**
   * The configured app addresses are full URLs, so a GitHub Pages subpath keeps
   * working. Only their origins are allowed through CORS.
   */
  function allowedOrigins() {
    const origins = new Set<string>();
    for (const address of settings.allowedOrigins) {
      try { origins.add(new URL(address).origin); } catch { /* An invalid address adds nothing. */ }
    }
    if (settings.publicEndpoint) {
      try { origins.add(new URL(settings.publicEndpoint).origin); } catch { /* An invalid endpoint adds nothing. */ }
    }
    if (listening) origins.add(`http://${listening.host}:${listening.port}`);
    return [...origins];
  }

  function requireSession(token: string) {
    if (!authority || !running) throw new RemoteRequestError("unauthenticated", "Remote access is off on this computer.");
    return authority.sessionDevice(token).device;
  }

  function bearer(headers: Record<string, string | string[] | undefined>) {
    const value = headers.authorization;
    const text = Array.isArray(value) ? value[0] : value;
    return typeof text === "string" && text.startsWith("Bearer ") ? text.slice(7).trim() : "";
  }

  function projectIdOf(project: ProjectFolder) {
    return mapper.idForPath(project.path)!;
  }

  /** The project a command names, resolved on this PC, or the device's first granted one. */
  function contextFor(device: RemoteDeviceSummary, requested: string | undefined) {
    const folder = requested !== undefined
      ? host.projects().find((project) => projectIdOf(project) === requested)
      : host.projects().find((project) => device.grants.projectIds.includes(projectIdOf(project)));
    if (requested !== undefined && !folder) {
      throw new RemoteRequestError("not_found", "This project is no longer enrolled on this PC.");
    }
    return {
      folder,
      projectById: (id: string) => host.projects().find((project) => projectIdOf(project) === id),
    };
  }

  async function snapshot(device: RemoteDeviceSummary): Promise<RemoteSnapshot> {
    const [graphs, diffs, connectors] = await Promise.all([host.graphs(), host.diffs(), host.inspectConnectors()]);
    const unavailable: RemoteSnapshot["capabilities"]["unavailable"] = [];
    for (const connector of mapper.connectors({ projects: [], connectors, runs: [], worktrees: [], graphs: [], executions: [], workflows: [], hostBusy: false })) {
      if (!connector.remote && connector.reason) unavailable.push({ feature: `connector:${connector.id}`, reason: connector.reason });
    }
    if (!settings.publicEndpoint) {
      unavailable.push({
        feature: "public-endpoint",
        reason: "No address for phones is configured yet. Set a Tailscale or tunnel address in Remote access settings.",
      });
    }
    return mapper.snapshot({
      projects: host.projects(),
      connectors,
      runs: host.runs(),
      worktrees: host.worktrees(),
      graphs,
      executions: host.executions(),
      workflows: host.workflows(),
      hostBusy: host.hostBusy(),
    }, {
      device,
      computerId,
      computerName: host.computerName(),
      serverEpoch: events.serverEpoch,
      watermark: events.watermark(),
      projectIds: device.grants.projectIds,
      unavailable,
      diffs,
    });
  }

  async function reviewFor(device: RemoteDeviceSummary, worktreeId: string): Promise<RemoteReview> {
    if (!authority) throw new RemoteRequestError("no_access", "Remote access is off on this computer.");
    authority.requireTier(device, "review");
    const project = host.worktreeProject(worktreeId);
    if (!project || !device.grants.projectIds.includes(projectIdOf(project))) {
      throw new RemoteRequestError("no_access", "This worktree belongs to a project this phone is not granted.");
    }
    // The existing review service owns the token; a phone never invents one.
    const [review, diff] = await Promise.all([host.reviewApply(worktreeId), host.diffs().then((map) => map.get(worktreeId))]);
    return mapper.review(diff?.files ?? [], review.patch, diff?.truncated === true, {
      worktreeId, token: review.token, branch: review.branch, targetCommit: review.targetCommit,
    });
  }

  async function route(
    pathname: string, url: URL | undefined, body: unknown,
    request: { origin: string; headers: Record<string, string | string[] | undefined>; requestId: string },
  ) {
    if (pathname === "/info") return info();
    // Pairing and sign-in are the only unauthenticated routes, and both are rate-limited.
    if (pathname === "/pair/claim" || pathname === "/pair/status" || pathname === "/auth/challenge" || pathname === "/auth/session") {
      rateLimit(`pre:${request.origin}`);
      if (!authority) throw new RemoteRequestError("no_access", "Remote access is off on this computer.");
      const payload = asRecord(body) ?? {};
      if (pathname === "/pair/claim") {
        const claimed = await authority.claim(payload.secret, payload.deviceName, request.origin, payload.publicKey);
        audit(undefined, String(payload.deviceName ?? "A phone"), "pairing requested", `code ${claimed.comparisonCode}`);
        return {
          claimId: claimed.claimId,
          receipt: claimed.receipt,
          comparisonCode: claimed.comparisonCode,
          expiresAt: claimed.expiresAt,
          computerName: host.computerName(),
          computerId,
          protocolVersion: REMOTE_PROTOCOL_VERSION,
        };
      }
      if (pathname === "/pair/status") {
        const status = authority.claimStatus(payload.claimId, payload.receipt);
        if (!status) throw new RemoteRequestError("not_found", "This pairing request has expired. Create a new link on the PC.");
        return {
          status: status.status,
          comparisonCode: status.comparisonCode,
          expiresAt: status.expiresAt,
          ...(status.device
            ? { deviceId: status.device.id, grants: status.device.grants, computerName: host.computerName(), computerId }
            : {}),
        };
      }
      if (pathname === "/auth/challenge") {
        if (typeof payload.computerId !== "string" || payload.computerId !== computerId) {
          throw new RemoteRequestError("not_found", "This app is paired with a different computer.");
        }
        return authority.challenge(payload.computerId, payload.protocolVersion, request.origin);
      }
      const session = authority.openSession({
        computerId: payload.computerId, deviceId: payload.deviceId, origin: request.origin,
        nonce: payload.nonce, signature: payload.signature, protocolVersion: payload.protocolVersion,
      });
      lastConnectionAt = new Date().toISOString();
      lastConnectionOrigin = request.origin;
      const device = authority.device(session.deviceId);
      audit(device?.id, device?.name ?? "A phone", "connected", "ok");
      return { token: session.token, expiresAt: session.expiresAt, deviceId: session.deviceId };
    }

    if (!running || !authority || !operations) {
      throw new RemoteRequestError("no_access", "Remote access is off on this computer. Turn it on in Honeycomb settings.");
    }
    const device = requireSession(bearer(request.headers));
    rateLimit(`device:${device.id}`);

    if (pathname === "/snapshot") return snapshot(device);
    if (pathname === "/usage") {
      authority.requireTier(device, "view");
      return host.usage();
    }
    if (pathname === "/self") {
      return { device, computerName: host.computerName(), computerId, protocolVersion: REMOTE_PROTOCOL_VERSION };
    }
    if (pathname === "/run") {
      authority.requireTier(device, "view");
      const run = host.runs().find((entry) => entry.id === url?.searchParams.get("id"));
      if (!run) throw new RemoteRequestError("not_found", "This run is no longer recorded.");
      const projectId = run.folder ? mapper.idForPath(run.folder.path) : undefined;
      if (projectId !== undefined && !device.grants.projectIds.includes(projectId)) {
        throw new RemoteRequestError("no_access", "This run belongs to a project this phone is not granted.");
      }
      return mapper.runDetail(run);
    }
    if (pathname === "/worktrees/review") {
      return reviewFor(device, url?.searchParams.get("id") ?? "");
    }
    if (pathname === "/commands") {
      const payload = asRecord(body) ?? {};
      if (!isRemoteCommand(payload.command)) {
        throw new RemoteRequestError("unsupported_action", "This app sent an action this version does not support.");
      }
      const name = payload.command;
      authority.requireTier(device, REMOTE_COMMAND_TIER[name]);
      const commandPayload = asRecord(payload.payload) ?? {};
      const requestedId = typeof commandPayload.projectId === "string" ? commandPayload.projectId : undefined;
      if (requestedId !== undefined && !device.grants.projectIds.includes(requestedId)) {
        throw new RemoteRequestError("no_access", "This phone is not granted that project.");
      }
      // A worktree names a project indirectly; that grant is checked before any side effect,
      // and the worktree's own project becomes the command's context.
      const worktreeId = typeof commandPayload.worktreeId === "string" ? commandPayload.worktreeId : undefined;
      let worktreeProjectId: string | undefined;
      if (worktreeId) {
        const project = host.worktreeProject(worktreeId);
        if (!project || !device.grants.projectIds.includes(projectIdOf(project))) {
          throw new RemoteRequestError("no_access", "This worktree belongs to a project this phone is not granted.");
        }
        worktreeProjectId = projectIdOf(project);
      }
      // Everything that can refuse the request happens before the intent is recorded,
      // so an operation is only persisted once it will actually be attempted.
      const projectId = requestedId ?? worktreeProjectId;
      const context = contextFor(device, projectId);
      const began = operations.begin({
        deviceId: device.id, commandId: payload.commandId, command: name, payload: commandPayload,
      });
      // A duplicate id is answered from the durable record, never by running it again.
      if (began.replay) return { operation: began.operation, replayed: true };
      const commandId = payload.commandId as string;
      try {
        await operations.markStarted(commandId);
        const result = await host.commands().run(name, commandPayload, context, projectId);
        const resourceId = typeof result.runId === "string" ? result.runId
          : typeof result.workflowId === "string" ? result.workflowId
          : typeof result.executionId === "string" ? result.executionId
          : typeof result.worktreeId === "string" ? result.worktreeId
          : undefined;
        await operations.complete(commandId, result, resourceId);
        audit(device.id, device.name, name, "ok");
        return { operation: operations.find(commandId) };
      } catch (error) {
        const errorBody = remoteErrorBody(error, request.requestId);
        await operations.fail(commandId, errorBody);
        audit(device.id, device.name, name, errorBody.code);
        throw error;
      }
    }
    if (pathname === "/operations") {
      const operation = operations.find(url?.searchParams.get("id") ?? "");
      // An expired id is not a new action; the phone must look at current state.
      if (!operation) throw new RemoteRequestError("not_found", "This action is no longer recorded. Check the current state before trying again.");
      if (operation.deviceId !== device.id) throw new RemoteRequestError("no_access", "This action belongs to another device.");
      return operation;
    }
    throw new RemoteRequestError("not_found", "That address is not part of Honeycomb Remote.");
  }

  function persistSettings() {
    const path = host.settingsPath();
    const data = JSON.stringify({
      version: 1, port: settings.port, publicEndpoint: settings.publicEndpoint, allowedOrigins: settings.allowedOrigins,
    });
    writes = writes.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, data, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    }).catch((error) => console.error("Could not save remote settings", error));
    return writes;
  }

  async function loadIdentity() {
    try {
      const identity = JSON.parse(await readFile(join(host.userData(), "remote-identity.json"), "utf8"));
      if (typeof identity?.computerId === "string" && /^computer-[0-9a-f]{32}$/.test(identity.computerId)) {
        computerId = identity.computerId;
        return;
      }
    } catch { /* The first launch writes a fresh identity. */ }
    computerId = `computer-${randomUUID().replace(/-/g, "")}`;
    await mkdir(host.userData(), { recursive: true }).catch(() => undefined);
    await writeFile(join(host.userData(), "remote-identity.json"), JSON.stringify({ computerId }), { mode: 0o600 })
      .catch((error) => console.error("Could not save the computer identity", error));
  }

  async function requireLocalWebApp() {
    try {
      const directory = host.webAppDirectory;
      if (!directory) throw new Error("No local web app configured.");
      const files = await Promise.all(["index.html", "app.js"].map((file) => stat(join(directory, file))));
      if (files.some((file) => !file.isFile())) throw new Error("The local web app is incomplete.");
    } catch {
      throw new RemoteRequestError("not_found", "The local phone app is missing. Run npm run build, then restart Honeycomb.");
    }
  }

  function pairingOffer(address: string, endpoint: string): RemotePairingOffer {
    if (!authority || !running) throw new RemoteRequestError("no_access", "Turn on Remote access before pairing a phone.");
    const app = new URL(address);
    const invitation = authority.createInvitation();
    // The secret stays in the fragment; app subpaths remain intact.
    const query = new URLSearchParams({ c: computerId, e: endpoint, s: invitation.secret });
    return {
      url: `${app.origin}${app.pathname}#/pair?${query.toString()}`,
      origin: app.origin,
      comparisonCode: invitation.code,
      expiresAt: invitation.expiresAt,
      computerName: host.computerName(),
    };
  }

  const access: RemoteAccess = {
    async load() {
      await loadIdentity();
      try {
        const raw = asRecord(JSON.parse(await readFile(host.settingsPath(), "utf8")));
        const port = raw?.port;
        const savedOrigins = raw?.allowedOrigins;
        settings = {
          // Remote access is never resumed on its own; the owner opts in each session.
          enabled: false,
          port: Number.isSafeInteger(port) && (port as number) >= 1024 && (port as number) <= 65_535
            ? port as number : DEFAULT_REMOTE_SETTINGS.port,
          publicEndpoint: typeof raw?.publicEndpoint === "string" ? raw.publicEndpoint.slice(0, 500) : "",
          allowedOrigins: Array.isArray(savedOrigins)
            ? savedOrigins.filter((value): value is string => typeof value === "string").slice(0, 20)
            : [],
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read remote settings", error);
      }
    },
    status() {
      return {
        enabled: running,
        host: HOST,
        port: settings.port,
        ...(settings.publicEndpoint ? { publicEndpoint: settings.publicEndpoint } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(lastConnectionAt ? { lastConnectionAt } : {}),
        ...(lastConnectionOrigin ? { lastConnectionOrigin } : {}),
        projects: host.projects().map((project) => ({ id: projectIdOf(project), name: project.name })),
        devices: authority?.devices() ?? [],
        pendingClaims: authority?.pendingClaims() ?? [],
        activeSessions: authority?.activeSessions() ?? 0,
        recentActions: [...recentActions],
      };
    },
    settings() {
      return { ...settings, allowedOrigins: [...settings.allowedOrigins] };
    },
    async saveSettings(value) {
      const raw = asRecord(value) ?? {};
      const port = raw.port;
      if (port !== undefined && (!Number.isSafeInteger(port) || (port as number) < 1024 || (port as number) > 65_535)) {
        throw new RemoteRequestError("invalid_input", "Choose a port between 1024 and 65535.");
      }
      const endpoint = raw.publicEndpoint;
      if (endpoint !== undefined) {
        if (typeof endpoint !== "string" || endpoint.length > 500) {
          throw new RemoteRequestError("invalid_input", "Enter the address phones should use.");
        }
        if (endpoint.trim() && !/^https:\/\//.test(endpoint.trim())) {
          throw new RemoteRequestError("invalid_input", "Enter an https:// address for phones.");
        }
      }
      const origins = raw.allowedOrigins;
      let parsedOrigins: string[] | undefined;
      if (origins !== undefined) {
        if (!Array.isArray(origins)) throw new RemoteRequestError("invalid_input", "List the app addresses that may connect.");
        parsedOrigins = [];
        for (const entry of origins) {
          if (typeof entry !== "string") throw new RemoteRequestError("invalid_input", "List the app addresses that may connect.");
          let parsed: URL;
          try {
            parsed = new URL(entry);
          } catch {
            throw new RemoteRequestError("invalid_input", "Enter a full app address, such as https://owner.github.io/Honeycomb/.");
          }
          if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))) {
            throw new RemoteRequestError("invalid_input", "Remote apps must be served over HTTPS.");
          }
          // The full address is kept so a subpath deployment pairs correctly.
          parsedOrigins.push(parsed.pathname.endsWith("/") ? parsed.href : `${parsed.href}/`);
        }
      }
      const portChanged = port !== undefined && port !== settings.port;
      settings = {
        ...settings,
        ...(port === undefined ? {} : { port: port as number }),
        ...(endpoint === undefined ? {} : { publicEndpoint: (endpoint as string).trim().replace(/\/+$/, "") }),
        ...(parsedOrigins === undefined ? {} : { allowedOrigins: [...new Set(parsedOrigins)] }),
      };
      await persistSettings();
      if (portChanged && running) host.log("Turn Remote access off and on again to use the new port.");
      return access.settings();
    },
    async enable() {
      if (running) return access.status();
      if (!settings.allowedOrigins.length) {
        // The bundled app already has a loopback origin; no external setup is needed.
        await requireLocalWebApp();
      }
      if (!authority) {
        authority = createRemoteDeviceAuthority({
          filename: () => host.devicesPath(),
          computerId: async () => computerId,
          knownProjects: () => host.projects().map((project) => projectIdOf(project)),
          log: (message) => host.log(message),
        });
        await authority.load();
      }
      if (!operations) {
        operations = createRemoteOperationLedger(() => host.operationsPath());
        await operations.load();
        // Anything in flight when Honeycomb closed can only be reconciled.
        await operations.markInterrupted();
      }
      let started: { host: string; port: number };
      try {
        started = await server.start(settings.port, HOST);
      } catch (error) {
        throw new RemoteRequestError("host_busy", (error as NodeJS.ErrnoException).code === "EADDRINUSE"
          ? `Port ${settings.port} is already in use on this computer. Choose another port.`
          : "Remote access could not start on this computer.", { retryable: true });
      }
      listening = started;
      settings = { ...settings, port: started.port };
      running = true;
      startedAt = new Date().toISOString();
      if (host.webAppDirectory) server.serveAssets(host.webAppDirectory);
      host.log(`Remote access is listening on ${HOST}:${started.port}.`);
      await persistSettings();
      return access.status();
    },
    async disable(reason) {
      if (!running) return access.status();
      running = false;
      server.closeAll();
      await server.stop();
      listening = undefined;
      startedAt = undefined;
      // Turning Remote off never cancels work the computer already accepted.
      host.log(reason ?? "Remote access is off. Accepted tasks keep running on this computer.");
      return access.status();
    },
    async createPairingOffer() {
      if (!authority || !running) throw new RemoteRequestError("no_access", "Turn on Remote access before pairing a phone.");
      const endpoint = settings.publicEndpoint || (listening ? `http://${listening.host}:${listening.port}` : "");
      return pairingOffer(settings.allowedOrigins[0] || endpoint, endpoint);
    },
    async createLocalPairingOffer() {
      await requireLocalWebApp();
      await access.enable();
      if (!listening) throw new RemoteRequestError("no_access", "Remote access stopped before the local test opened. Try again.");
      const endpoint = `http://${listening.host}:${listening.port}`;
      return pairingOffer(endpoint, endpoint);
    },
    async approveClaim(claimId, grants) {
      if (!authority) throw new RemoteRequestError("no_access", "Turn on Remote access first.");
      const device = await authority.approveClaim(claimId, grants);
      audit(device.id, device.name, "approved", "paired");
      return device;
    },
    async rejectClaim(claimId) {
      return authority?.rejectClaim(claimId) ?? false;
    },
    async revoke(id) {
      const removed = await authority?.revoke(id) ?? false;
      // A revoked device's live socket is closed, not merely ignored.
      if (removed && typeof id === "string") server.closeDevice(id);
      return removed;
    },
    async setGrants(id, grants) {
      if (!authority) throw new RemoteRequestError("no_access", "Turn on Remote access first.");
      const device = await authority.setGrants(id, grants);
      // Reconnect so no replayed history survives a narrowed grant.
      server.closeDevice(device.id);
      return device;
    },
    publishRun(run) {
      if (!running) return;
      const projectId = run.folder ? mapper.idForPath(run.folder.path) : undefined;
      const delta = run.events.at(-1);
      events.publish({
        resourceType: "run", resourceId: run.id, resourceRevision: run.revision,
        eventType: run.finishedAt ? "run.finished" : "run.updated",
        payload: {
          runId: run.id, status: run.status, revision: run.revision,
          // Streaming text is sent as a delta, never as a growing transcript.
          ...(delta?.type === "message" ? { delta: delta.text, sequence: delta.sequence } : {}),
          ...(projectId ? { projectId } : {}),
        },
      });
    },
    publishExecution(execution) {
      if (!running) return;
      const projectId = execution.folder ? mapper.idForPath(execution.folder.path) : undefined;
      events.publish({
        resourceType: "execution", resourceId: execution.id, resourceRevision: execution.revision,
        eventType: "execution.updated",
        payload: { executionId: execution.id, status: execution.status, revision: execution.revision, ...(projectId ? { projectId } : {}) },
      });
    },
    publishWorkflow(run) {
      if (!running) return;
      const projectId = run.folder ? mapper.idForPath(run.folder.path) : undefined;
      events.publish({
        resourceType: "workflow", resourceId: run.id, resourceRevision: run.revision,
        eventType: "workflow.updated",
        payload: { workflowId: run.id, status: run.status, revision: run.revision, ...(projectId ? { projectId } : {}) },
      });
    },
    publishWorktree(worktreeId) {
      if (!running) return;
      const project = host.worktreeProject(worktreeId);
      const projectId = project ? mapper.idForPath(project.path) : undefined;
      events.publish({
        resourceType: "worktree", resourceId: worktreeId, resourceRevision: 1,
        eventType: "worktree.updated",
        payload: { worktreeId, ...(projectId ? { projectId } : {}) },
      });
    },
    async shutdown() {
      server.closeAll();
      await server.stop();
      running = false;
      listening = undefined;
      await writes;
    },
    listening() {
      return listening;
    },
  };
  return access;
}
