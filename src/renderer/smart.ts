import type {
  Connector, ConnectorQuota, FreebuffTerminalEvent, HoneycombApi, QuotaWindow, Run, RunUsage, SmartConnector, SmartSettings,
  SmartBilling, SmartStrength, UsageBudget, WorkflowRun,
} from "../shared/contracts.js";
import type { RouteBilling } from "../shared/model-routes.js";
import type { RoutingPolicy } from "../shared/routing-policy.js";
import { addRunUsage } from "../shared/workflows.js";
import { groupWorkerOptions, quotaApplies } from "../shared/provider-usage.js";
import { freeAgentNames, freeAgentCatalog, isFreeAgentId } from "../shared/free-agents.js";
import { continuousBudgetText } from "../shared/continuous.js";
import { createActivityView } from "./activity-view.js";

interface TerminalInstance {
  options: { fontSize?: number };
  open(container: HTMLElement): void;
  focus(): void;
  dispose(): void;
  resize(cols: number, rows: number): void;
  write(data: string): void;
  onData(callback: (data: string) => void): void;
  onKey(callback: (event: { key: string; domEvent: KeyboardEvent }) => void): void;
}

const connectorNames: Record<SmartConnector, string> = {
  opencode: "OpenCode", codex: "Codex", claude: "Claude Code", antigravity: "Google Antigravity CLI",
  "github-copilot": "GitHub Copilot CLI", freebuff: "Freebuff", freecode: "Freecode",
  ...freeAgentNames,
};
const tagLabels: Record<SmartStrength, string> = { fast: "Fast lookup", coding: "Coding", deep: "Deep reasoning" };
const billingLabels: Record<SmartBilling, string> = { free: "Free or local", included: "Included quota", metered: "Metered" };
const formatNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
const timeLabel = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text: string, click: () => void) {
  const element = node("button", text, "button");
  element.type = "button";
  element.addEventListener("click", click);
  return element;
}

function field(text: string, child: HTMLElement) {
  const label = node("label", undefined, "model-field");
  label.append(node("span", text), child);
  return label;
}

function elem<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

function usageText(usage: RunUsage) {
  return [
    usage.inputTokens === undefined ? "" : `${formatNumber.format(usage.inputTokens)} input`,
    usage.outputTokens === undefined ? "" : `${formatNumber.format(usage.outputTokens)} output`,
    usage.cachedTokens === undefined ? "" : `${formatNumber.format(usage.cachedTokens)} cached`,
    usage.costUsd === undefined ? "" : `$${formatNumber.format(usage.costUsd)} reported cost`,
  ].filter(Boolean).join(" · ");
}

function sourceLabel(source: QuotaWindow["source"], advisory?: boolean, soft?: boolean) {
  const base = source === "manual" ? " · Manual reading" : source === "estimated" ? " · Estimated from Honeycomb activity" : " · Provider reported";
  return `${base}${advisory ? " · Advisory" : ""}${soft ? " · Soft limit" : ""}`;
}

/** Local time and UTC together, so a reset is never ambiguous. */
function describeReset(at: number, now: number) {
  const minutes = Math.ceil((at - now) / 60_000);
  const countdown = minutes > 0 && minutes < 1_440 ? ` (in ${minutes >= 60 ? `${Math.floor(minutes / 60)}h ` : ""}${minutes % 60}m)` : "";
  return `${new Date(at).toLocaleString()}${countdown} · ${new Date(at).toISOString().replace(".000Z", "Z")}`;
}

const GAUGE_SIZE = 72;
const GAUGE_CENTER = GAUGE_SIZE / 2;
const GAUGE_RADIUS = 29;
const SVG_NS = "http://www.w3.org/2000/svg";

type GaugeState = "normal" | "low" | "unknown" | "partial" | "stale";

function compactAmount(value: number) {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (absolute >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return formatNumber.format(value);
}

/** A window label, reduced to the reset period that a reader needs at a glance. */
function labelKind(label: string) {
  if (/monthly|billing cycle|credit renewal/i.test(label)) return "Monthly";
  if (/weekly|seven-day/i.test(label)) return "Weekly";
  if (/daily|24-hour|per day/i.test(label)) return "Daily";
  if (/five-hour|5-hour|session/i.test(label)) return "5-hour";
  if (/hourly|per hour/i.test(label)) return "Hourly";
  return label;
}

function meterKind(meter: QuotaWindow) {
  if (meter.id.startsWith("learned:")) return "Learned daily";
  if (meter.id.includes(":monthly")) return "Monthly";
  const minutes = meter.durationMinutes;
  if (minutes === 10_080) return "Weekly";
  if (minutes === 1_440) return "Daily";
  if (minutes === 300) return "5-hour";
  if (minutes === 60) return "Hourly";
  if (minutes && minutes % 60 === 0) return `${minutes / 60}-hour`;
  if (minutes) return `${minutes} min`;
  return labelKind(meter.label);
}

function resetNoteAt(at: number | undefined, now: number) {
  if (at === undefined) return "reset unknown";
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "awaiting refresh";
  if (minutes < 60) return `resets in ${minutes}m`;
  if (minutes < 1_440) return `resets in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `resets ${dayLabel.format(new Date(at))}`;
}

/** Read-only circular gauge: the arc is what remains and the diamond is its end. */
function usageGauge(options: {
  kind: string;
  note: string;
  description: string;
  percent?: number;
  amount?: number;
  unit?: Exclude<QuotaWindow["unit"], "percent">;
  state: GaugeState;
}) {
  const figure = node("figure", undefined, "usage-gauge");
  figure.dataset.state = options.state;
  figure.setAttribute("role", "img");
  const accessible = [options.kind, options.description, options.note].filter(Boolean).join(" · ");
  figure.setAttribute("aria-label", accessible);
  figure.title = accessible;

  const visual = node("div", undefined, "usage-gauge-visual");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${GAUGE_SIZE} ${GAUGE_SIZE}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("class", "usage-gauge-track");
  track.setAttribute("cx", String(GAUGE_CENTER));
  track.setAttribute("cy", String(GAUGE_CENTER));
  track.setAttribute("r", String(GAUGE_RADIUS));
  svg.append(track);

  const drawn = options.percent !== undefined && options.state !== "unknown" && options.state !== "partial";
  if (drawn) {
    const fraction = Math.max(0, Math.min(100, options.percent!));
    const arc = document.createElementNS(SVG_NS, "circle");
    arc.setAttribute("class", "usage-gauge-arc");
    arc.setAttribute("cx", String(GAUGE_CENTER));
    arc.setAttribute("cy", String(GAUGE_CENTER));
    arc.setAttribute("r", String(GAUGE_RADIUS));
    arc.setAttribute("pathLength", "100");
    arc.setAttribute("stroke-dasharray", `${fraction} 100`);
    arc.setAttribute("transform", `rotate(-90 ${GAUGE_CENTER} ${GAUGE_CENTER})`);
    svg.append(arc);
    if (fraction > 0) {
      const angle = (-90 + fraction * 3.6) * Math.PI / 180;
      const x = GAUGE_CENTER + GAUGE_RADIUS * Math.cos(angle);
      const y = GAUGE_CENTER + GAUGE_RADIUS * Math.sin(angle);
      const knob = document.createElementNS(SVG_NS, "rect");
      knob.setAttribute("class", "usage-gauge-knob");
      knob.setAttribute("x", "-4.3");
      knob.setAttribute("y", "-4.3");
      knob.setAttribute("width", "8.6");
      knob.setAttribute("height", "8.6");
      knob.setAttribute("rx", "1.1");
      knob.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)}) rotate(45)`);
      svg.append(knob);
    }
  }

  const value = node("div", undefined, "usage-gauge-value");
  const display = options.percent !== undefined && options.amount === undefined
    ? options.percent > 0 && options.percent < 1 ? "<1%" : `${Math.round(options.percent)}%`
    : options.amount !== undefined
      ? options.unit === "usd" ? `$${compactAmount(options.amount)}` : compactAmount(options.amount)
      : "?";
  value.append(node("span", display));
  if (options.amount !== undefined && options.unit && options.unit !== "usd") {
    value.append(node("small", options.unit, "usage-gauge-unit"));
  }
  visual.append(svg, value);

  const caption = node("figcaption");
  caption.append(node("span", options.kind, "usage-gauge-kind"));
  if (options.note) caption.append(node("span", options.note, "usage-gauge-note"));
  figure.append(visual, caption);
  return figure;
}

function meterNote(meter: QuotaWindow, now: number) {
  const badges = [
    meter.incomplete ? "missing usage" : "",
    meter.source === "manual" ? "manual" : meter.source === "estimated" ? "estimated" : "",
    meter.advisory ? "advisory" : "",
    meter.soft ? "soft" : "",
  ];
  return [...badges.filter(Boolean), resetNoteAt(meter.resetsAt, now)].join(" · ");
}

function meterGauge(percent: QuotaWindow | undefined, balance: QuotaWindow | undefined, now: number) {
  const meter = percent ?? balance!;
  const incomplete = Boolean(percent?.incomplete || balance?.incomplete);
  const fraction = percent && !incomplete ? percent.remaining : undefined;
  const expired = meter.resetsAt !== undefined && meter.resetsAt <= now;
  const state: GaugeState = incomplete ? "unknown" : expired ? "stale" : fraction === undefined ? "partial" : fraction <= 20 ? "low" : "normal";
  const left = incomplete ? "remaining unknown"
    : percent && balance ? `${formatNumber.format(percent.remaining)}% left and ${formatNumber.format(balance.remaining)} ${balance.unit} left`
    : percent ? `${formatNumber.format(percent.remaining)}% left`
    : balance ? `${formatNumber.format(balance.remaining)} ${balance.unit} left`
    : "remaining unknown";
  const source = meter.source === "manual" ? "Manual reading" : meter.source === "estimated" ? "Estimated from Honeycomb activity" : "Provider reported";
  const partner = percent && balance ? balance : percent;
  const description = [left,
    meter.resetsAt === undefined ? "reset unknown" : `resets ${new Date(meter.resetsAt).toLocaleString()}`,
    source, meter.detail ?? partner?.detail ?? ""].filter(Boolean).join(" · ");
  return usageGauge({
    kind: meterKind(meter),
    note: meterNote(meter, now),
    description,
    percent: state === "unknown" ? undefined : fraction,
    amount: state === "unknown" ? undefined : balance?.remaining,
    unit: balance && balance.unit !== "percent" ? balance.unit : undefined,
    state,
  });
}

/** Windows that share a local budget are one meter: the percentage fills the ring and the balance labels it. */
function meterGrid(windows: readonly QuotaWindow[], now: number) {
  const grid = node("div", undefined, "usage-gauge-grid");
  const percents = new Map(windows.filter((window) => window.unit === "percent").map((window) => [window.id, window]));
  const balances = new Map<string, QuotaWindow>();
  for (const window of windows) {
    if (window.unit === "percent") continue;
    balances.set(window.id.replace(/^local-balance:/, "local-budget:"), window);
  }
  for (const [id, percent] of percents) grid.append(meterGauge(percent, balances.get(id), now));
  for (const [id, balance] of balances) if (!percents.has(id)) grid.append(meterGauge(undefined, balance, now));
  return grid;
}

function scheduleGauge(entry: NonNullable<ConnectorQuota["schedule"]>[number], now: number) {
  const kind = labelKind(entry.label);
  const note = entry.nextResetAt !== undefined ? resetNoteAt(entry.nextResetAt, now)
    : entry.expectedResetAt !== undefined ? "awaiting reading"
    : entry.status === "awaiting-start" ? "not started"
    : entry.status === "none" ? "no refill"
    : "reset unknown";
  const confidence = entry.confidence === "provider" ? "Provider reported reset"
    : entry.confidence === "published" ? "Published reset"
    : entry.confidence === "hypothesis" ? "Hypothesized reset"
    : entry.confidence === "account-specific" ? "Account-specific reset" : "Unconfirmed reset";
  return usageGauge({
    kind: /\bcredits?\b/i.test(entry.label) && kind === "Monthly" ? "Monthly credits" : kind,
    note,
    description: ["Balance unknown", confidence, entry.note ?? ""].filter(Boolean).join(" · "),
    state: "unknown",
  });
}

type Activity = { name: string; connector: string; model: string; at: number; usage: RunUsage; count: number };

function timeBucket(at: number, period: string) {
  const date = new Date(at);
  if (period === "hour") return new Date(Math.floor(at / 3_600_000) * 3_600_000);
  date.setHours(0, 0, 0, 0);
  if (period === "week") date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  return date;
}

/** Compact read-only summary of a continuous job, shared by the outline and the waiting controls. */
export function continuousSummary(run: WorkflowRun) {
  const job = run.smart?.continuous;
  if (!job) return undefined;
  const section = node("section", undefined, "continuous-job");
  section.append(node("h4", `Continuous job · ${job.status.replace("-", " ")}`));
  section.append(node("p", job.goal, "workflow-note"));
  section.append(node("p", `Acceptance: ${job.acceptance}`, "workflow-note"));
  const list = node("ol", undefined, "continuous-milestones");
  for (const milestone of job.milestones) {
    const item = node("li");
    item.append(node("strong", `${milestone.id} · ${milestone.title}`),
      node("span", ` — ${milestone.state} · ${milestone.attempts} ${milestone.attempts === 1 ? "attempt" : "attempts"}`, "workflow-note"));
    if (milestone.evidence) {
      const details = node("details");
      details.append(node("summary", "Evidence"), node("p", milestone.evidence, "workflow-note"));
      item.append(details);
    }
    list.append(item);
  }
  section.append(list, node("p", continuousBudgetText(job), "workflow-note"));
  const current = run.definition.steps[run.currentIndex];
  if (current) section.append(node("p", `Current step: ${current.title}`, "workflow-note"));
  if (job.waitingReason) section.append(node("p", `Waiting: ${job.waitingReason}`, "workflow-note"));
  if (job.stopReason) section.append(node("p", job.stopReason, "workflow-note"));
  return section;
}

export function createSmartUi(api: HoneycombApi, sources: {
  connectors: () => readonly Connector[];
  runs: () => Iterable<Run>;
  workflows: () => Iterable<WorkflowRun>;
}) {
  let quotas: ConnectorQuota[] = [];
  let activityHistory: Activity[] = [];
  let historyRequest = 0;
  let quotaBusy = false;
  let settings: SmartSettings | undefined;
  let settingsBusy = false;
  const drafts = new Map<string, { reply: string; model: string; error: string; notice: string }>();
  const working = new Set<string>();
  const dialog = elem("freebuff-terminal-dialog");
  const screens = elem("freebuff-terminal-screens");
  const tabs = elem("freebuff-terminal-tabs");
  const terminalStatus = elem("freebuff-terminal-status");
  const activityPanel = elem("activity-panel");
  const terminalPanelBody = elem("freebuff-terminal-panel-body");
  const activityView = createActivityView({
    container: activityPanel,
    getRun: (id) => id ? [...sources.runs()].find((run) => run.id === id) : undefined,
    listRuns: () => [...sources.runs()],
  });
  let panelMode: "activity" | "terminal" = "activity";
  type TerminalSession = { id: string; runId: string; stepId?: string; taskKey: string; model: string; view: TerminalInstance; screen: HTMLElement; status: string; stage: "model" | "task"; closed: boolean; hiddenTab: boolean; cols: number; rows: number; observer?: ResizeObserver };
  const terminals = new Map<string, TerminalSession>();
  let terminal: TerminalSession | undefined;
  let openingTerminal = false;
  let earlyEvents: FreebuffTerminalEvent[] = [];
  let fontSize = 14;
  let panelWidth = 480;

  function clampPanelWidth(width: number) {
    const style = getComputedStyle(document.body);
    const rail = parseFloat(style.getPropertyValue("--rail-width")) || 56;
    const sidebar = parseFloat(style.getPropertyValue("--sidebar-width")) || 232;
    const maximum = Math.max(180, window.innerWidth - rail - sidebar - 220);
    return Math.round(Math.max(Math.min(280, maximum), Math.min(maximum, width)));
  }

  function setPanelWidth(width: number) {
    panelWidth = clampPanelWidth(width);
    document.body.style.setProperty("--freebuff-panel-width", `${panelWidth}px`);
    const handle = elem("terminal-resize-handle");
    handle.setAttribute("aria-valuenow", String(panelWidth));
    handle.setAttribute("aria-valuetext", `${panelWidth} pixels`);
    if (panelMode === "terminal" && terminal && !dialog.hidden) requestAnimationFrame(() => resizeTerminal(terminal!));
  }

  function applyPanelMode(mode: "activity" | "terminal") {
    panelMode = mode;
    activityPanel.hidden = mode !== "activity";
    terminalPanelBody.hidden = mode !== "terminal";
    const activityTab = elem("terminal-mode-activity");
    const terminalTab = elem("terminal-mode-terminal");
    activityTab.setAttribute("aria-selected", String(mode === "activity"));
    terminalTab.setAttribute("aria-selected", String(mode === "terminal"));
    activityTab.tabIndex = mode === "activity" ? 0 : -1;
    terminalTab.tabIndex = mode === "terminal" ? 0 : -1;
    elem("freebuff-terminal-title").textContent = mode === "activity" ? "Live activity" : "Freebuff sessions";
    elem("terminal-panel-close").setAttribute("aria-label", mode === "activity" ? "Hide activity panel" : "Hide Freebuff terminal panel");
    if (mode === "terminal" && terminal && !dialog.hidden) requestAnimationFrame(() => resizeTerminal(terminal!));
  }

  function sessionPending(session: TerminalSession) {
    if (session.closed) return false;
    const run = [...sources.workflows()].find((entry) => entry.id === session.runId);
    if (!run) return true;
    if (run.status !== "waiting") return false;
    if (session.stepId) return run.steps.some((step) => step.stepId === session.stepId && step.status === "waiting");
    return run.smart?.pending?.kind === "freebuff" && run.smart.pending.stepId === session.taskKey;
  }

  function setPanelVisible(visible: boolean) {
    if (!visible && (openingTerminal || [...terminals.values()].some(sessionPending))) {
      window.alert("A Freebuff handoff is still active. Keep the panel visible while it runs; you can minimize Honeycomb.");
      return false;
    }
    dialog.hidden = !visible;
    document.body.classList.toggle("has-freebuff", visible);
    elem("toggle-freebuff-terminal").setAttribute("aria-expanded", String(visible));
    if (visible) {
      setPanelWidth(panelWidth);
      if (panelMode === "activity") activityView.refresh();
      if (panelMode === "terminal" && terminal) requestAnimationFrame(() => resizeTerminal(terminal!));
    }
    return true;
  }

  async function renderUsage() {
    const request = ++historyRequest;
    const period = elem<HTMLSelectElement>("usage-period").value;
    const now = Date.now();
    const threshold = now - (period === "hour" ? 1 : period === "week" ? 56 : 7) * 86_400_000;
    try {
      const history: Activity[] = [];
      for (let offset = 0; ; offset += 1_000) {
        const page = await api.usageHistory({ from: threshold, to: now, granularity: "hour", limit: 1_000, offset });
        if (request !== historyRequest) return;
        history.push(...page.map((row) => ({ name: connectorNames[row.connector as SmartConnector] ?? row.connector,
          connector: row.connector, model: row.model || "CLI default", at: row.bucketAt, count: row.runs,
          usage: { inputTokens: row.input, outputTokens: row.output, cachedTokens: row.cached, costUsd: row.costUsd } })));
        if (page.length < 1_000) break;
      }
      activityHistory = history;
    } catch (error) {
      if (request !== historyRequest) return;
      elem("quota-status").textContent = `Usage history could not be refreshed: ${errorText(error)}`;
    }
    const activity: Activity[] = [...activityHistory];
    const providers = new Map(sources.connectors().filter(({ status, hidden }) => status === "detected" && !hidden).map(({ id, name }) => [id as string, name]));
    for (const quota of quotas) if (quota.windows.length && !providers.has(quota.connector)) providers.set(quota.connector, quota.connector);
    for (const row of activity) if (!providers.has(row.connector)) providers.set(row.connector, row.name);
    providers.set("freebuff", "Freebuff");
    const usageList = elem("connector-usage");
    const openDetails = new Set([...usageList.querySelectorAll<HTMLDetailsElement>("details[data-usage-key]")]
      .filter((details) => details.open).map((details) => details.dataset.usageKey!));
    const focusedKey = document.activeElement instanceof HTMLElement && usageList.contains(document.activeElement)
      && document.activeElement.matches("summary")
      ? document.activeElement.closest<HTMLDetailsElement>("details[data-usage-key]")?.dataset.usageKey : undefined;
    const cards = [...providers].map(([id, name]) => {
      const card = node("article", undefined, "smart-usage-card");
      const quota = quotas.find((item) => item.connector === id);
      const cardDetails = (key: string) => {
        const details = node("details");
        details.dataset.usageKey = `${id}:${key}`;
        if (openDetails.has(details.dataset.usageKey)) details.open = true;
        return details;
      };
      card.append(node("h3", name));
      if (isFreeAgentId(id)) card.append(node("p", `Plan offer, not current balance: ${freeAgentCatalog[id].allowance}`, "connector-note"));
      const windows = quota?.windows ?? [];
      const periodActivity = activity.filter((entry) => entry.connector === id && entry.at >= Math.floor(threshold / 3_600_000) * 3_600_000);
      const modelIds = new Set<string>();
      for (const window of windows) for (const model of window.models ?? []) modelIds.add(model);
      for (const entry of periodActivity) if (entry.model && entry.model !== "CLI default") modelIds.add(entry.model);
      // Windows without a model apply to the whole connector, so they are shown once as a shared allowance
      // instead of repeating under every model heading.
      const scoped = windows.filter((window) => Boolean(window.models?.length));
      const meters = node("div", undefined, "usage-models");
      if (windows.length) {
        const groups = scoped.length
          ? [...modelIds].sort((left, right) => left.localeCompare(right)).map((model) => ({
              title: model, meters: scoped.filter((window) => quotaApplies(window, id, model)),
            }))
          : [{ title: "All models", meters: [...windows] }];
        for (const group of groups) {
          if (!group.meters.length) continue;
          const section = node("section", undefined, "usage-model");
          const heading = node("h4", group.title);
          heading.title = group.title;
          section.append(heading, meterGrid(group.meters, now));
          meters.append(section);
        }
        if (!meters.childElementCount) {
          const section = node("section", undefined, "usage-model");
          section.append(node("h4", "All models"), meterGrid(windows, now));
          meters.append(section);
        } else if (scoped.length) {
          const shared = windows.filter((window) => !scoped.includes(window));
          if (shared.length) {
            const section = node("section", undefined, "usage-model");
            section.append(node("h4", "Shared allowance"), meterGrid(shared, now));
            meters.append(section);
          }
        }
      } else if (quota?.schedule?.length) {
        const section = node("section", undefined, "usage-model");
        const grid = node("div", undefined, "usage-gauge-grid");
        for (const entry of quota.schedule.slice(0, 4)) grid.append(scheduleGauge(entry, now));
        section.append(node("h4", "All models"), grid);
        meters.append(section);
      }
      if (meters.childElementCount) card.append(meters);
      if (!windows.length) {
        card.append(node("p", id === "freebuff"
          ? "Check current allowance in Freebuff with /model. Record a reading or set a local budget to fill the ring."
          : quota?.schedule?.length ? "No balance is reported. Record a reading or set a local budget to fill the ring."
          : "Quota unavailable.", "connector-note"));
        if (quota?.schedule?.some((entry) => /\bcredits?\b/i.test(entry.label))) {
          card.append(button("Set allocated credits", () => { void openCreditBudget(id as SmartConnector); }));
        }
      } else {
        const readings = cardDetails("readings");
        readings.append(node("summary", "Window readings"));
        const list = node("ul", undefined, "quota-windows");
        for (const meter of windows) {
          const minutes = meter.durationMinutes;
          const duration = meter.id.endsWith(":monthly") ? "Monthly" : minutes === 10_080 ? "Weekly"
            : minutes === 1_440 ? "Daily" : minutes && minutes % 60 === 0 ? `${minutes / 60}h` : minutes ? `${minutes} min` : "";
          const remaining = meter.incomplete ? "Unknown (usage reports missing)" : meter.unit === "percent" ? `${formatNumber.format(meter.remaining)}%` : `${formatNumber.format(meter.remaining)} ${meter.unit}`;
          const until = meter.resetsAt === undefined ? undefined : Math.ceil((meter.resetsAt - now) / 60_000);
          const countdown = until !== undefined && until > 0 && until < 1_440
            ? `in ${until >= 60 ? `${Math.floor(until / 60)}h ` : ""}${until % 60}m` : "";
          const reset = meter.resetsAt ? (until !== undefined && until <= 0 ? " · refresh for next reset"
            : ` · resets ${countdown || new Date(meter.resetsAt).toLocaleString()}`) : "";
          const source = sourceLabel(meter.source, meter.advisory, meter.soft);
          const label = node("li", `${[meter.label, duration].filter(Boolean).join(" · ")} · ${remaining} left${reset}${source}`);
          if (meter.resetsAt) label.title = new Date(meter.resetsAt).toLocaleString();
          if (meter.detail) label.append(node("span", ` — ${meter.detail}`, "connector-note"));
          list.append(label);
        }
        readings.append(list);
        card.append(readings);
      }
      if (quota?.schedule?.length) {
        const schedule = cardDetails("reset-schedule");
        schedule.append(node("summary", "Reset schedule"));
        const list = node("ul", undefined, "quota-windows");
        for (const entry of quota.schedule) {
          const when = entry.nextResetAt ?? entry.expectedResetAt;
          const status = entry.nextResetAt !== undefined ? `${describeReset(entry.nextResetAt, now)}${entry.nextReleaseAt !== undefined ? ` · first release ${new Date(entry.nextReleaseAt).toLocaleString()}` : ""}`
            : entry.expectedResetAt !== undefined ? "Expected reset has passed; awaiting a fresh reading"
            : entry.status === "awaiting-start" ? "Starts with the next qualifying request"
            : entry.status === "none" ? "No automatic refill"
            : "Reset unknown without account data";
          const item = node("li", `${entry.label} · ${entry.confidence === "provider" ? "Reported" : entry.confidence === "published" ? "Published" : entry.confidence === "hypothesis" ? "Hypothesis" : entry.confidence === "account-specific" ? "Account-specific" : "Unconfirmed"} · ${status}`);
          if (when !== undefined) item.title = new Date(when).toISOString();
          if (entry.note) item.append(node("span", ` — ${entry.note}`, "connector-note"));
          list.append(item);
        }
        schedule.append(list);
        card.append(schedule);
      }
      for (const [index, entry] of (quota?.learning ?? []).entries()) {
        const learning = cardDetails(`learning:${index}`);
        learning.append(node("summary", entry.state === "learning" ? `${entry.model} · learning capacity` : `${entry.model} · ${entry.samples} exhausted ${entry.samples === 1 ? "day" : "days"}`));
        const facts = [
          entry.percentRemaining === null ? entry.mixedModels ? "Remaining unknown because multiple models shared this period." : "Remaining unknown until enough days are observed."
            : entry.percentRemaining === 0 && entry.exceeded ? "Usage passed the learned average while the provider kept working; this is advisory only."
            : `${formatNumber.format(entry.percentRemaining)}% estimated${entry.conservativePercent !== null && entry.conservativePercent !== undefined ? ` (cautious ${formatNumber.format(entry.conservativePercent)}%)` : ""} remaining`,
          entry.meanTokens !== undefined ? `average ${formatNumber.format(entry.meanTokens)} tokens per exhausted day` : "",
          entry.minTokens !== undefined && entry.maxTokens !== undefined ? `observed ${formatNumber.format(entry.minTokens)}-${formatNumber.format(entry.maxTokens)}` : "",
          entry.consumedTokens !== undefined ? `${formatNumber.format(entry.consumedTokens)} used this period${entry.incompleteUsage ? " (some usage unreported: at most this much remains)" : ""}` : "",
          entry.lowerBounds ? `${entry.lowerBounds} unfinished ${entry.lowerBounds === 1 ? "day" : "days"} only prove a lower bound` : "",
          entry.selectedModel ? `daily model ${entry.selectedModel}` : "",
          entry.mixedModels ? "Mixed models this period; excluded from the simple average." : "",
          ...entry.exclusions.map((exclusion) => `${exclusion.count} excluded: ${exclusion.reason}`),
        ].filter(Boolean);
        for (const fact of facts) learning.append(node("p", fact, "connector-note"));
        card.append(learning);
      }
      if (quota?.checkedAt) card.append(node("p", `${quota.status === "stale" ? "Stale · last checked" : "Last checked"} ${new Date(quota.checkedAt).toLocaleString()}`, "connector-note"));
      if (quota?.observations?.length) {
        const history = cardDetails("observed"); history.append(node("summary", "Observed limits and resets"));
        for (const observation of quota.observations) history.append(node("p", `${observation.model} · limit hit ${new Date(observation.exhaustedAt).toLocaleString()} · ${observation.resetObservedAt ? `working again by ${new Date(observation.resetObservedAt).toLocaleString()}` : "next reset unknown unless configured"}`, "connector-note"));
        card.append(history);
      }
      // History was filtered before bucketing; the first hour may begin before the exact cutoff.
      const selected = periodActivity;
      if (!selected.length) {
        card.append(node("p", "No Honeycomb activity in this period.", "connector-note"));
        return card;
      }
      const total = selected.reduce((usage, entry) => addRunUsage(usage, entry.usage), {} as RunUsage);
      const byBucket = new Map<number, Map<string, { count: number; usage: RunUsage }>>();
      for (const entry of selected) {
        const key = timeBucket(entry.at, period).getTime();
        const bucket = byBucket.get(key) ?? new Map();
        const data = bucket.get(entry.model);
        bucket.set(entry.model, { count: (data?.count ?? 0) + entry.count, usage: addRunUsage(data?.usage, entry.usage) });
        byBucket.set(key, bucket);
      }
      const details = cardDetails("activity");
      details.append(node("summary", [`${selected.reduce((count, entry) => count + entry.count, 0)} ${id === "freebuff" ? "handoffs" : "runs started"}`, usageText(total)].filter(Boolean).join(" · ")));
      for (const [key, models] of [...byBucket].sort(([left], [right]) => right - left)) {
        const date = new Date(key);
        const list = node("ul", undefined, "quota-windows");
        for (const [model, data] of models) {
          list.append(node("li", [model, `${data.count} ${data.count === 1 ? "run" : "runs"}`, usageText(data.usage)].filter(Boolean).join(" · ")));
        }
        details.append(node("p", period === "hour" ? `${dayLabel.format(date)}, ${timeLabel.format(date)}` : dayLabel.format(date), "connector-note"), list);
      }
      card.append(details);
      return card;
    });
    usageList.replaceChildren(...cards);
    if (focusedKey) usageList.querySelector<HTMLElement>(`details[data-usage-key="${CSS.escape(focusedKey)}"] > summary`)?.focus();
  }

  async function refreshQuota(force: boolean) {
    if (quotaBusy) return;
    quotaBusy = true;
    const control = elem<HTMLButtonElement>("refresh-quotas");
    const status = elem("quota-status");
    control.disabled = true;
    status.textContent = "Checking connector quota…";
    try {
      quotas = await api.connectorQuotas(force);
      status.textContent = "";
    } catch (error) {
      status.textContent = errorText(error);
    } finally {
      control.disabled = false;
      quotaBusy = false;
      renderUsage();
    }
  }

  function renderSettings() {
    const state = settings;
    if (!state) return;
    renderBudgets();
    const fields = elem("smart-settings-fields");
    const ordering = node("ol", undefined, "smart-connector-order");
    const hiddenIds = new Set(sources.connectors().filter((connector) => connector.hidden).map((connector) => connector.id as string));
    const visibleOrder = state.order.filter((id) => id === "freebuff" || !hiddenIds.has(id));
    for (const [index, id] of visibleOrder.entries()) {
      const row = node("li");
      const enabled = node("input");
      enabled.type = "checkbox";
      enabled.checked = !state.disabled.includes(id);
      enabled.addEventListener("change", () => {
        state.disabled = enabled.checked ? state.disabled.filter((entry) => entry !== id) : [...state.disabled, id];
      });
      const label = node("label");
      label.append(enabled, document.createTextNode(` ${connectorNames[id]}`));
      const move = (destination: number) => {
        const visible = new Set(visibleOrder);
        const next = visibleOrder.filter((entry) => entry !== id);
        next.splice(Math.max(0, Math.min(next.length, destination)), 0, id);
        let cursor = 0;
        state.order = state.order.map((entry) => visible.has(entry) ? next[cursor++] ?? entry : entry);
        renderSettings();
      };
      const up = button("↑", () => move(index - 1));
      up.setAttribute("aria-label", `Move ${connectorNames[id]} up`);
      up.disabled = index === 0;
      const down = button("↓", () => move(index + 1));
      down.setAttribute("aria-label", `Move ${connectorNames[id]} down`);
      down.disabled = index === visibleOrder.length - 1;
      row.append(label, up, down);
      ordering.append(row);
    }
    const policy = node("select", undefined, "connector-input");
    for (const [id, label] of [["fallback", "Fallback"], ["prefer", "Prefer when suitable"], ["explicit", "Only when requested"], ["off", "Off"]] as const) {
      const option = node("option", label);
      option.value = id;
      policy.append(option);
    }
    policy.value = state.freebuff;
    policy.addEventListener("change", () => { state.freebuff = policy.value as SmartSettings["freebuff"]; });
    const overage = node("input");
    overage.type = "checkbox";
    overage.checked = state.allowOverage;
    overage.addEventListener("change", () => { state.allowOverage = overage.checked; });
    const overageLabel = node("label");
    overageLabel.append(overage, document.createTextNode(" Allow paid overage when included quota is exhausted"));
    const strengthList = node("div");
    for (const [index, entry] of state.strengths.entries()) {
      const row = node("div", undefined, "smart-strength-entry");
      const tags = [...entry.strengths.map((tag) => tagLabels[tag]), ...(entry.billing ? [billingLabels[entry.billing]] : [])];
      row.append(node("span", [connectorNames[entry.connector], entry.model, tags.join(", ")].filter(Boolean).join(" · ")),
        button("Remove", () => { state.strengths.splice(index, 1); renderSettings(); }));
      strengthList.append(row);
    }
    const connectors = node("select", undefined, "connector-input");
    for (const id of visibleOrder) {
      const option = node("option", connectorNames[id]);
      option.value = id;
      connectors.append(option);
    }
    const model = node("input", undefined, "connector-input");
    const modelOptions = node("datalist");
    modelOptions.id = "smart-model-options";
    model.setAttribute("list", modelOptions.id);
    async function modelSuggestions() {
      const id = connectors.value;
      modelOptions.replaceChildren();
      if (id === "freebuff") return;
      const catalog = await api.listModels(id as Exclude<SmartConnector, "freebuff">).catch(() => undefined);
      if (id !== connectors.value || !catalog) return;
      modelOptions.replaceChildren(...catalog.models.filter((entry) => entry.available).map((entry) => {
        const suggestion = node("option");
        suggestion.value = entry.id;
        return suggestion;
      }));
    }
    connectors.addEventListener("change", () => void modelSuggestions());
    model.addEventListener("focus", () => void modelSuggestions(), { once: true });
    model.maxLength = 200;
    const billing = node("select", undefined, "connector-input");
    const automatic = node("option", "Automatic");
    automatic.value = "";
    billing.append(automatic);
    for (const [id, label] of Object.entries(billingLabels)) {
      const option = node("option", label);
      option.value = id;
      billing.append(option);
    }
    const checks = new Map<SmartStrength, HTMLInputElement>();
    const tags = node("div", undefined, "workflow-actions");
    for (const strength of Object.keys(tagLabels) as SmartStrength[]) {
      const input = node("input");
      input.type = "checkbox";
      const label = node("label");
      label.append(input, document.createTextNode(` ${tagLabels[strength]}`));
      tags.append(label);
      checks.set(strength, input);
    }
    const control = node("input");
    control.type = "range";
    control.min = "0";
    control.max = "2";
    control.step = "1";
    control.value = String(state.agentControl ?? 1);
    const modes = ["Agents off", "Propose and ask", "Automatic agents"] as const;
    const controlLabel = node("p", modes[state.agentControl ?? 1], "connector-note");
    control.addEventListener("input", () => {
      state.agentControl = Number(control.value) as 0 | 1 | 2;
      controlLabel.textContent = modes[state.agentControl];
      control.setAttribute("aria-valuetext", modes[state.agentControl]);
    });
    control.setAttribute("aria-valuetext", modes[state.agentControl ?? 1]);
    const auto = node("input");
    auto.type = "checkbox";
    auto.checked = state.agentControl === 2;
    const autoLabel = node("label");
    autoLabel.append(auto, document.createTextNode(" Auto select best option"));
    auto.addEventListener("change", () => { state.agentControl = auto.checked ? 2 : 1; renderSettings(); });
    const timeout = node("select", undefined, "connector-input");
    for (const minutes of [5, 10, 15, 20, 30]) {
      const option = node("option", `${minutes} minutes`); option.value = String(minutes * 60_000); timeout.append(option);
    }
    timeout.value = String(state.workerTimeoutMs ?? 15 * 60_000);
    timeout.addEventListener("change", () => { state.workerTimeoutMs = Number(timeout.value); });
    fields.replaceChildren(
      autoLabel, field("Agent control", control), controlLabel,
      field("Smart worker time limit", timeout),
      node("p", "Smart proposes capable free or local agents to save paid usage. By default, each launch waits for your approval. Save to apply this setting to new Smart runs.", "connector-note"),
      node("h3", "Connector order"), ordering, field("Freebuff preference", policy), overageLabel,
      node("h3", "Model preferences"), strengthList,
      node("p", "Add a model ID from the connector’s catalog. For Freebuff, use the model name you see in /model.", "connector-note"),
      field("Connector", connectors), field("Model ID or Freebuff model name", model), modelOptions, tags,
      field("Billing", billing),
      button("Add model preference", () => {
        const id = connectors.value as SmartConnector;
        const key = model.value.trim();
        const strengths = [...checks].filter(([, input]) => input.checked).map(([tag]) => tag);
        const status = elem("smart-settings-status");
        if (!key || (!strengths.length && !billing.value)) {
          status.textContent = "Enter a model and choose a strength or billing preference.";
          return;
        }
        state.strengths = [...state.strengths.filter((entry) => entry.connector !== id || entry.model !== key),
          { connector: id, model: key, strengths, ...(billing.value && { billing: billing.value as SmartBilling }) }];
        status.textContent = "Model preferences updated. Save Smart settings to apply them.";
        renderSettings();
      }),
    );

    // Route order: the saved policy decides the worker and the coordinator chains.
    const saved = state.routingPolicy;
    const ensurePolicy = (): RoutingPolicy => {
      if (!state.routingPolicy) {
        state.routingPolicy = {
          schemaVersion: 1, id: "default", revision: 1, name: "Default policy",
          workerRoutes: [], coordinatorRoutes: [], fallback: "same-model",
          allowedBilling: ["free", "included"], budgets: { maxRouteChanges: 8, maxTransientRetries: 2 },
        };
      }
      return state.routingPolicy;
    };
    const routeLists = () => [ensurePolicy().workerRoutes, ensurePolicy().coordinatorRoutes];
    const fallback = node("select", undefined, "connector-input");
    for (const [id, label] of [["same-model", "Same model only"], ["cross-model", "Any saved route"], ["smart", "Honeycomb ranking"]] as const) {
      const option = node("option", label);
      option.value = id;
      fallback.append(option);
    }
    fallback.value = saved?.fallback ?? "same-model";
    fallback.addEventListener("change", () => { ensurePolicy().fallback = fallback.value as RoutingPolicy["fallback"]; });
    const allowedBilling = new Set<RouteBilling>(saved?.allowedBilling ?? ["free", "included"]);
    const billingRow = node("div", undefined, "workflow-actions");
    for (const billing of ["free", "included", "metered", "unknown"] as const) {
      const input = node("input");
      input.type = "checkbox";
      input.checked = allowedBilling.has(billing);
      input.addEventListener("change", () => {
        const target = ensurePolicy();
        const chosen = new Set(target.allowedBilling);
        if (input.checked) chosen.add(billing); else chosen.delete(billing);
        target.allowedBilling = (["free", "included", "metered", "unknown"] as const).filter((entry) => chosen.has(entry));
      });
      const label = node("label");
      label.append(input, document.createTextNode(` ${billing}`));
      billingRow.append(label);
    }
    const routes = saved?.workerRoutes ?? [];
    const routeList = node("ol", undefined, "smart-connector-order");
    for (const [index, routeId] of routes.entries()) {
      const row = node("li");
      const move = (destination: number) => {
        for (const list of routeLists()) {
          const from = list.indexOf(routeId);
          if (from < 0) continue;
          list.splice(from, 1);
          list.splice(Math.max(0, Math.min(list.length, destination)), 0, routeId);
        }
        renderSettings();
      };
      const up = button("↑", () => move(index - 1));
      up.setAttribute("aria-label", `Move ${routeId} up`);
      up.disabled = index === 0;
      const down = button("↓", () => move(index + 1));
      down.setAttribute("aria-label", `Move ${routeId} down`);
      down.disabled = index === routes.length - 1;
      row.append(node("span", routeId), up, down, button("Remove", () => {
        for (const list of routeLists()) {
          const at = list.indexOf(routeId);
          if (at >= 0) list.splice(at, 1);
        }
        renderSettings();
      }));
      routeList.append(row);
    }
    const routeConnector = node("select", undefined, "connector-input");
    for (const id of visibleOrder) {
      const option = node("option", connectorNames[id]);
      option.value = id;
      routeConnector.append(option);
    }
    const routeModel = node("select", undefined, "connector-input");
    const freebuffModel = node("input", undefined, "connector-input");
    freebuffModel.placeholder = "Freebuff model name";
    freebuffModel.maxLength = 200;
    async function loadRouteModels() {
      const id = routeConnector.value as SmartConnector;
      freebuffModel.hidden = id !== "freebuff";
      routeModel.hidden = id === "freebuff";
      routeModel.replaceChildren();
      if (id === "freebuff") return;
      const catalog = await api.listModels(id as Exclude<SmartConnector, "freebuff">).catch(() => undefined);
      if (id !== routeConnector.value) return;
      routeModel.replaceChildren(...(catalog?.models.filter((entry) => entry.available) ?? []).map((entry) => {
        const option = node("option", entry.name || entry.id);
        option.value = entry.id;
        return option;
      }));
    }
    routeConnector.addEventListener("change", () => void loadRouteModels());
    void loadRouteModels();
    const addRoute = button("Add route", () => {
      const connector = routeConnector.value as SmartConnector;
      const model = (connector === "freebuff" ? freebuffModel.value : routeModel.value).trim();
      const status = elem("smart-settings-status");
      if (!model) {
        status.textContent = "Choose a model before you add a route.";
        return;
      }
      const routeId = `${connector}/${model}`;
      if (ensurePolicy().workerRoutes.includes(routeId)) {
        status.textContent = `${routeId} is already in the route order.`;
        return;
      }
      const target = ensurePolicy();
      target.workerRoutes = [...target.workerRoutes, routeId];
      target.coordinatorRoutes = [...target.coordinatorRoutes, routeId];
      status.textContent = "Route added. Save Smart settings to apply the order.";
      renderSettings();
    });
    elem("smart-route-controls").replaceChildren(
      node("p", routes.length
        ? "Saved routes run in this order. A fallback moves to the next route when a provider fails. The same order is used for workers and the coordinator."
        : "No routes are saved, so Smart keeps its automatic ranking. Add a route to use a fixed order.", "connector-note"),
      field("Fallback", fallback),
      field("Allowed billing", billingRow),
      routeList,
      field("Add route: connector", routeConnector),
      field("Add route: model", routeModel),
      freebuffModel,
      addRoute,
    );
  }

  function renderBudgets() {
    const state = settings;
    if (!state) return;
    const container = elem("usage-budget-fields");
    const rows = (state.usageBudgets ?? []).map((budget, index) => {
      const row = node("fieldset", undefined, "smart-usage-card");
      row.dataset.budgetIndex = String(index);
      row.append(node("legend", `${connectorNames[budget.connector]} · ${budget.provider || "Shared provider allowance"}${budget.model ? ` · model exception: ${budget.model}` : ""}`));
      const select = (title: string, values: readonly string[], current: string, change: (value: string) => void) => {
        const input = node("select", undefined, "connector-input");
        for (const value of values) { const option = node("option", value); option.value = value; input.append(option); }
        input.value = current;
        input.addEventListener("change", () => change(input.value));
        row.append(field(title, input));
      };
      const number = (title: string, current: number, change: (value: number) => void) => {
        const input = node("input", undefined, "connector-input"); input.type = "number"; input.min = "0"; input.step = "any"; input.value = String(current);
        input.addEventListener("input", () => change(Number(input.value))); row.append(field(title, input)); return input;
      };
      if (budget.connector === "opencode") {
        const provider = node("input", undefined, "connector-input"); provider.value = budget.provider ?? "";
        provider.placeholder = "opencode, opencode-go, ollama, anthropic… (blank shares across this connector)";
        provider.addEventListener("input", () => { budget.provider = provider.value.trim() || undefined; });
        row.append(field("Provider account", provider));
      }
      if (budget.model) row.append(button("Share this budget across the provider's models", () => {
        budget.provider ??= budget.connector === "opencode" ? budget.model.split("/")[0] : budget.connector;
        budget.model = ""; renderBudgets();
      }));
      select("Unit", ["requests", "tokens", "credits", "usd", "hours"], budget.unit, (value) => { budget.unit = value as UsageBudget["unit"]; if (value === "credits") budget.tokensPerCredit ??= 1; });
      number("Tokens per credit (required for credit estimates)", budget.tokensPerCredit ?? 1, (value) => { budget.tokensPerCredit = value; });
      number("Allowance", budget.limit, (value) => { budget.limit = value; }).dataset.usageBudgetLimit = "";
      number("Already used at tracking start", budget.used, (value) => { budget.used = value; });
      select("Reset", ["manual", "day", "month"], budget.period, (value) => { budget.period = value as UsageBudget["period"]; });
      select("Reset timezone", ["local", "utc"], budget.timezone, (value) => { budget.timezone = value as UsageBudget["timezone"]; });
      const reset = node("input", undefined, "connector-input"); reset.type = "datetime-local";
      if (budget.resetsAt) { const date = new Date(budget.resetsAt); reset.value = new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); }
      reset.addEventListener("change", () => { budget.resetsAt = reset.value ? new Date(reset.value).getTime() : undefined; });
      row.append(field("Known next reset (manual periods only; leave blank if unknown)", reset));
      row.append(button("Start tracking now / acknowledge reset", () => { budget.since = Date.now(); budget.used = 0; budget.resetsAt = undefined; renderBudgets(); }),
        button("Remove budget", () => { state.usageBudgets?.splice(index, 1); renderBudgets(); }));
      return row;
    });
    const connector = node("select", undefined, "connector-input");
    for (const [id, name] of Object.entries(connectorNames)) { const option = node("option", name); option.value = id; connector.append(option); }
    container.replaceChildren(...rows, field("Connector", connector), button("Add usage budget", () => {
      const id = connector.value as SmartConnector;
      (state.usageBudgets ??= []).push({ connector: id, provider: id, model: "", unit: id === "freebuff" ? "hours" : "requests", limit: 1,
        used: 0, since: Date.now(), period: id === "github-copilot" ? "day" : "manual", timezone: "local" });
      renderBudgets();
    }));
  }

  /** Credit-only connectors: pre-fill one monthly credit budget so the ring can show the allocation. */
  async function openCreditBudget(connector: SmartConnector) {
    const status = elem("usage-budget-status");
    settings ??= await api.smartSettings().catch((error) => {
      status.textContent = errorText(error);
      return undefined;
    });
    const state = settings;
    if (!state) return;
    const budgets = state.usageBudgets ??= [];
    let budget = budgets.find((item) => item.connector === connector && !item.model && item.unit === "credits" && item.period === "month");
    if (!budget) {
      budget = { connector, provider: connector, model: "", unit: "credits", period: "month", timezone: "local", limit: 1, used: 0, since: Date.now() };
      budgets.push(budget);
    }
    renderBudgets();
    const index = budgets.indexOf(budget);
    elem("usage-budget-title").scrollIntoView({ behavior: "smooth", block: "start" });
    const input = elem("usage-budget-fields").querySelector<HTMLInputElement>(`[data-budget-index="${index}"] [data-usage-budget-limit]`);
    input?.focus();
    input?.select();
    status.textContent = "Enter the allocated credits, then save the budgets.";
  }

  function resizeTerminal(session: TerminalSession) {
    if (session.screen.hidden || dialog.hidden || panelMode !== "terminal") return;
    const xterm = session.screen.querySelector<HTMLElement>(".xterm-screen");
    if (!xterm) return;
    const cellWidth = xterm.clientWidth / session.cols;
    const cellHeight = xterm.clientHeight / session.rows;
    if (!cellWidth || !cellHeight) return;
    const cols = Math.max(20, Math.min(240, Math.floor((session.screen.clientWidth - 16) / cellWidth)));
    const rows = Math.max(5, Math.min(100, Math.floor((session.screen.clientHeight - 16) / cellHeight)));
    if (cols === session.cols && rows === session.rows) return;
    session.cols = cols; session.rows = rows;
    session.view.resize(cols, rows);
    if (!session.closed) void api.resizeFreebuffTerminal({ id: session.id, cols, rows }).catch(() => undefined);
  }

  function renderTerminalTabs() {
    const visible = [...terminals.values()].filter((item) => !item.hiddenTab);
    const all = [...terminals.values()];
    tabs.replaceChildren(...visible.map((item) => {
      const index = all.indexOf(item) + 1;
      const wrapper = node("span", undefined, "freebuff-terminal-tab");
      wrapper.setAttribute("role", "presentation");
      const tab = button(`Session ${index}`, () => selectTerminal(item));
      tab.id = `freebuff-tab-${item.id}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(item === terminal));
      tab.setAttribute("aria-controls", item.screen.id);
      tab.tabIndex = item === terminal ? 0 : -1;
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const current = visible.indexOf(item);
        const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + visible.length) % visible.length;
        const target = visible[next];
        if (!target) return;
        selectTerminal(target, false);
        elem(`freebuff-tab-${target.id}`).focus();
      });
      const close = button("×", () => void closeTab(item));
      close.classList.add("freebuff-terminal-tab-close");
      close.setAttribute("aria-label", `Close session ${index} tab`);
      wrapper.append(tab, close);
      return wrapper;
    }));
    const reopen = elem<HTMLSelectElement>("terminal-reopen");
    const hidden = all.filter((item) => item.hiddenTab);
    reopen.replaceChildren(new Option(hidden.length ? "Reopen a session…" : "No closed tabs", ""),
      ...hidden.map((item) => new Option(`Session ${all.indexOf(item) + 1}`, item.id)));
    reopen.disabled = hidden.length === 0;
    for (const item of all) item.screen.hidden = item !== terminal || item.hiddenTab;
    const instructions = elem("freebuff-terminal-instructions");
    instructions.textContent = terminal ? `Recommended model: ${terminal.model || "Freebuff default"}.` : "No open session. Start a Freebuff handoff or reopen a closed tab.";
    terminalStatus.textContent = terminal?.status ?? "";
    for (const item of ["model", "task"] as const) elem<HTMLButtonElement>(`terminal-copy-${item}`).disabled = !terminal || terminal.closed;
    if (terminal) terminalStep(terminal.stage);
    else for (const name of ["model", "task"]) elem(`terminal-step-${name}`).removeAttribute("aria-current");
  }

  function selectTerminal(session: TerminalSession, focus = true) {
    session.hiddenTab = false;
    terminal = session;
    setPanelVisible(true);
    applyPanelMode("terminal");
    renderTerminalTabs();
    requestAnimationFrame(() => resizeTerminal(session));
    if (focus) session.view.focus();
  }

  async function closeTab(session: TerminalSession) {
    try {
      await api.closeFreebuffTerminal(session.id);
      session.closed = true;
      session.hiddenTab = true;
      if (terminal === session) terminal = [...terminals.values()].find((item) => !item.hiddenTab);
      renderTerminalTabs();
      if (terminal) requestAnimationFrame(() => resizeTerminal(terminal!));
    } catch (error) { window.alert(errorText(error)); }
  }

  function freebuffEvent(event: FreebuffTerminalEvent) {
    const session = terminals.get(event.id);
    if (!session) {
      if (openingTerminal && earlyEvents.length < 100) earlyEvents.push(event);
      return;
    }
    if (event.data) session.view.write(event.data);
    if (event.state === "copied") { session.status = "Task copied. Select the model, then paste and send the task."; session.stage = "task"; }
    if (event.state === "clipboard-error") session.status = "Could not copy automatically. Use Copy task.";
    if (event.state === "history-unavailable") session.status = "Multiple sessions share this folder. Paste the completed reply manually.";
    if (event.state === "reply") session.status = "Completed saved reply sent to the workflow.";
    if (event.state === "closed") { session.closed = true; session.status = "Freebuff exited. Use the manual reply field if needed."; }
    if (terminal === session) { terminalStatus.textContent = session.status; terminalStep(session.stage); }
  }

  function terminalStep(step: "model" | "task") {
    for (const name of ["model", "task"] as const) {
      const item = elem(`terminal-step-${name}`);
      if (name === step) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
  }

  async function openTerminal(runId: string, model: string, stepId?: string, smartStepId?: string) {
    const taskKey = stepId ?? smartStepId ?? "smart";
    const existing = [...terminals.values()].find((item) => item.runId === runId && item.taskKey === taskKey && !item.closed);
    if (existing) { selectTerminal(existing); return; }
    if (openingTerminal) throw new Error("Wait for the Freebuff session to open.");
    const Terminal = (window as Window & { Terminal?: new (options: object) => TerminalInstance }).Terminal;
    if (!Terminal) throw new Error("The Freebuff terminal could not load. Use the manual handoff.");
    const view = new Terminal({ cols: 90, rows: 24, fontSize, cursorBlink: true, allowProposedApi: false });
    openingTerminal = true;
    try {
      const id = stepId ? await api.openWorkflowFreebuff({ runId, stepId }) : await api.openSmartFreebuff(runId);
      const screen = node("div", undefined, "freebuff-terminal-screen");
      screen.id = `freebuff-screen-${id}`;
      screen.setAttribute("role", "tabpanel");
      screen.setAttribute("aria-labelledby", `freebuff-tab-${id}`);
      screens.append(screen);
      const session: TerminalSession = { id, runId, stepId, taskKey, model, view, screen, status: "/model copied.", stage: "model", closed: false, hiddenTab: false, cols: 90, rows: 24 };
      terminals.set(id, session);
      setPanelVisible(true);
      view.open(screen);
      session.observer = new ResizeObserver(() => resizeTerminal(session));
      session.observer.observe(screen);
      let enter = false;
      view.onKey(({ domEvent, key }) => { enter = domEvent.key === "Enter" && key === "\r"; });
      view.onData((data) => {
        const submitted = enter && data === "\r";
        enter = false;
        void api.freebuffTerminalInput({ id, data, enter: submitted }).catch((error) => { session.status = errorText(error); if (terminal === session) terminalStatus.textContent = session.status; });
      });
      selectTerminal(session);
      for (const event of earlyEvents) freebuffEvent(event);
    } catch (error) {
      view.dispose();
      throw error;
    } finally {
      openingTerminal = false;
      earlyEvents = [];
    }
  }

  function controls(run: WorkflowRun, rerender: () => void, busy: boolean) {
    if (!run.smart || run.status !== "waiting") return;
    const pending = run.smart.pending;
    const draft = drafts.get(run.id) ?? { reply: "", model: "", error: "", notice: "" };
    drafts.set(run.id, draft);
    const section = node("section", undefined, "gate-controls");
    const continuous = continuousSummary(run);
    if (continuous) section.append(continuous);
    const actions = node("div", undefined, "workflow-actions");
    const error = node("p", draft.error, "workflow-error");
    error.setAttribute("role", "status");
    const notice = node("p", draft.notice, "workflow-note");
    notice.setAttribute("role", "status");
    const execute = (call: () => Promise<unknown>, clear?: boolean) => {
      if (working.has(run.id)) return;
      working.add(run.id);
      draft.error = "";
      draft.notice = "";
      rerender();
      void call().then(() => {
        if (clear) drafts.delete(run.id);
      }).catch((failure) => { draft.error = errorText(failure); })
        .finally(() => { working.delete(run.id); rerender(); });
    };
    if (!pending) {
      section.append(node("p", busy ? "Ready to resume when the active run finishes." : "Ready to resume.", "workflow-note"));
      const resume = button("Resume", () => execute(() => api.resumeSmart(run.id), true));
      resume.disabled = busy;
      actions.append(resume);
    } else if (run.smart.proposedTask && pending.kind === "question") {
      const proposal = run.smart.proposedTask;
      section.append(node("p", pending.question, "workflow-note"));
      section.append(node("p", run.smart.workerOptions
        ? `${proposal.mode === "code" ? "Project task" : "Chat task"}${proposal.edit ? " · Edit in worktree" : " · Read-only"}`
        : `${proposal.connector ?? "Suggested connector"} · ${proposal.model || "default model"} · ${proposal.mode}${proposal.edit ? " · Edit in worktree" : " · Read-only"}`, "workflow-note"));
      const details = node("details");
      details.append(node("summary", "Agent task"), node("p", proposal.prompt, "workflow-note"));
      section.append(details);
      if (run.smart.workerOptions) {
        const filter = node("input", undefined, "connector-input");
        filter.type = "search";
        filter.placeholder = "Filter providers or models";
        const cards: Array<{ card: HTMLElement; search: string }> = [];
        filter.addEventListener("input", () => {
          for (const { card, search } of cards) card.hidden = !search.includes(filter.value.toLowerCase());
        });
        section.append(field("Find a provider", filter));
        for (const group of groupWorkerOptions(run.smart.workerOptions)) {
          const card = node("article", undefined, "smart-provider-choice");
          const name = `${connectorNames[group.connector]}${group.connector === "opencode" ? ` · ${group.provider}` : ""}`;
          card.append(node("h3", name));
          const quota = group.options[0]?.quota;
          const shared = quota?.windows.filter((window) => !window.models && group.options.some((choice) => quotaApplies(window, choice.connector, choice.model))) ?? [];
          const formatMeter = (window: typeof shared[number]) => {
            const reset = window.resetsAt ? `; resets ${new Date(window.resetsAt).toLocaleString()}` : "; reset unknown";
            return `${window.label} · ${window.incomplete ? "usage unknown (missing reports)" : `${formatNumber.format(window.remaining)}${window.unit === "percent" ? "%" : ` ${window.unit}`} remaining`}${window.source === "estimated" ? " (estimated)" : ""}${window.soft ? " (soft budget)" : ""}${reset}`;
          };
          const allowance = node("p", shared.length ? shared.map(formatMeter).join(" · ") : "Provider usage unknown", "connector-note");
          card.append(allowance);
          if (quota?.status === "stale") card.append(node("p", "Usage data is stale. Refresh before relying on it.", "connector-note"));
          const models = node("select", undefined, "connector-input");
          models.setAttribute("aria-label", `${name} model`);
          for (const choice of group.options) {
            const option = node("option", `${choice.model || "CLI default"}${choice.self ? " (current model)" : ""}${choice.available ? "" : " — unavailable"}`);
            option.value = choice.model;
            option.disabled = !choice.available;
            models.append(option);
          }
          const preferred = group.options.find((choice) => choice.available && choice.connector === proposal.connector && (!proposal.model || choice.model === proposal.model))
            ?? group.options.find((choice) => choice.available && choice.self) ?? group.options.find((choice) => choice.available) ?? group.options[0]!;
          models.value = preferred.model;
          models.disabled = busy || !group.options.some((choice) => choice.available);
          const detail = node("p", "", "connector-note");
          const launch = button("", () => {
            const choice = group.options.find((choice) => choice.model === models.value);
            if (!choice?.available) return;
            execute(() => api.selectSmartWorker({ runId: run.id, connector: choice.connector, model: choice.model, revision: run.revision }), true);
          });
          const update = () => {
            const choice = group.options.find((choice) => choice.model === models.value)!;
            const specific = choice.quota?.windows.filter((window) => window.models && quotaApplies(window, choice.connector, choice.model)) ?? [];
            detail.textContent = specific.map(formatMeter).join(" · ");
            detail.hidden = !specific.length;
            launch.textContent = choice.self ? "Do it myself" : `Delegate to ${connectorNames[choice.connector]}`;
            launch.disabled = busy || !choice.available;
            launch.title = choice.reason;
          };
          models.addEventListener("change", update);
          update();
          card.append(field("Model", models), detail, launch);
          cards.push({ card, search: `${name} ${group.options.map((choice) => choice.model).join(" ")}`.toLowerCase() });
          actions.append(card);
        }
        actions.append(button("Refresh provider choices", () => execute(() => api.answerSmart({ runId: run.id, answer: "Refresh worker options" }), true)));
        section.append(actions, notice, error);
        return section;
      }
      const approve = button("Approve agent", () => execute(() => api.answerSmart({ runId: run.id, answer: "Approve agent" }), true));
      approve.classList.add("button-primary");
      approve.disabled = busy;
      actions.append(approve, button("Decline", () => execute(() => api.answerSmart({ runId: run.id, answer: "Do not launch this agent. Answer directly or ask me what to do next." }), true)));
    } else {
      const reply = node("textarea", undefined, "workflow-input");
      reply.rows = 4;
      reply.value = draft.reply;
      if (pending.kind === "question") {
        section.append(node("p", pending.question, "workflow-note"), field("Your answer", reply));
        reply.maxLength = 2_000;
      } else {
        const model = run.smart.selection[pending.stepId]?.model ?? "";
        section.append(node("p", `Freebuff is ready when you are. Recommended model: ${model || "Freebuff default"}.`, "workflow-note"));
        const steps = node("ol", undefined, "handoff-steps");
        for (const text of ["Open Freebuff, paste /model and press Enter.",
          "Choose the recommended model. The task is copied when you submit /model in the embedded terminal; paste and send it after selecting the model.",
          "Wait for the saved reply to be picked up, or paste it below and submit manually."]) {
          steps.append(node("li", text));
        }
        section.append(steps);
        const actual = node("input", undefined, "workflow-input");
        actual.value = draft.model;
        actual.maxLength = 200;
        actual.addEventListener("input", () => { draft.model = actual.value; });
        section.append(field("Model used (optional)", actual), field("Freebuff reply", reply));
        reply.maxLength = 16_000;
        reply.placeholder = "Paste Freebuff’s completed answer here…";
        const copyText = (item: "model" | "task") => execute(async () => {
          await api.copySmartFreebuff({ runId: run.id, item });
          draft.notice = item === "model"
            ? "/model copied. Paste it in Freebuff, select the model, then use Copy task."
            : "Task copied. Paste and send it in Freebuff.";
        });
        actions.append(
          button("Start task timer", () => execute(() => api.freebuffUsageTimer({ runId: run.id, active: true }))),
          button("Pause task timer", () => execute(() => api.freebuffUsageTimer({ runId: run.id, active: false }))),
          button("Open Freebuff", () => execute(() => openTerminal(run.id, model, undefined, pending.stepId))),
          button("Copy /model", () => copyText("model")),
          button("Copy task", () => copyText("task")),
          button("Use another connector", () => execute(() => api.rerouteSmart(run.id), true)),
        );
      }
      const submit = button(pending.kind === "question" ? "Submit answer" : "Submit reply", () => execute(() => pending.kind === "question"
        ? api.answerSmart({ runId: run.id, answer: draft.reply })
        : api.replySmartFreebuff({ runId: run.id, reply: draft.reply, model: draft.model }), true));
      submit.classList.add("button-primary");
      submit.disabled = !draft.reply.trim();
      reply.addEventListener("input", () => { draft.reply = reply.value; submit.disabled = !reply.value.trim(); });
      actions.append(submit);
    }
    if (working.has(run.id)) for (const control of actions.querySelectorAll("button")) control.disabled = true;
    section.append(actions, notice, error);
    return section;
  }

  api.onFreebuffTerminal(freebuffEvent);
  for (const item of ["model", "task"] as const) {
    elem(`terminal-copy-${item}`).addEventListener("click", () => {
      const session = terminal;
      if (!session) return;
      const copy = session.stepId
        ? item === "task" ? api.copyWorkflowFreebuff({ runId: session.runId, stepId: session.stepId }) : api.copyFreebuffModel()
        : api.copySmartFreebuff({ runId: session.runId, item });
      void copy.then(() => {
        session.status = item === "model" ? "/model copied." : "Task copied.";
        session.stage = item;
        if (terminal === session) { terminalStatus.textContent = session.status; terminalStep(item); session.view.focus(); }
      }).catch((error) => { session.status = errorText(error); if (terminal === session) terminalStatus.textContent = session.status; });
    });
  }
  elem("toggle-freebuff-terminal").addEventListener("click", () => {
    if (!dialog.hidden) { setPanelVisible(false); return; }
    if (panelMode === "terminal" && !terminal) applyPanelMode("activity");
    setPanelVisible(true);
  });
  elem("terminal-panel-close").addEventListener("click", () => setPanelVisible(false));
  for (const [id, mode] of [["terminal-mode-activity", "activity"], ["terminal-mode-terminal", "terminal"]] as const) {
    const tab = elem(id);
    tab.addEventListener("click", () => applyPanelMode(mode));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = mode === "activity" ? "terminal" : "activity";
      applyPanelMode(next);
      elem(next === "activity" ? "terminal-mode-activity" : "terminal-mode-terminal").focus();
    });
  }
  applyPanelMode("activity");
  elem<HTMLSelectElement>("terminal-reopen").addEventListener("change", (event) => {
    const select = event.currentTarget as HTMLSelectElement;
    const session = terminals.get(select.value);
    if (session) selectTerminal(session);
  });
  const resizeHandle = elem("terminal-resize-handle");
  resizeHandle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelWidth;
    resizeHandle.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent) => setPanelWidth(startWidth + startX - moveEvent.clientX);
    const finish = () => {
      resizeHandle.removeEventListener("pointermove", move);
      resizeHandle.removeEventListener("pointerup", finish);
      resizeHandle.removeEventListener("pointercancel", finish);
      resizeHandle.removeEventListener("lostpointercapture", finish);
    };
    resizeHandle.addEventListener("pointermove", move);
    resizeHandle.addEventListener("pointerup", finish);
    resizeHandle.addEventListener("pointercancel", finish);
    resizeHandle.addEventListener("lostpointercapture", finish);
  });
  resizeHandle.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    setPanelWidth(event.key === "Home" ? 0 : event.key === "End" ? window.innerWidth
      : panelWidth + (event.key === "ArrowLeft" ? 24 : -24));
  });
  window.addEventListener("resize", () => setPanelWidth(panelWidth));
  for (const [id, delta] of [["terminal-font-smaller", -1], ["terminal-font-larger", 1]] as const) {
    elem(id).addEventListener("click", () => {
      fontSize = Math.max(10, Math.min(24, fontSize + delta));
      for (const session of terminals.values()) session.view.options.fontSize = fontSize;
      if (terminal) requestAnimationFrame(() => resizeTerminal(terminal!));
    });
  }
  setPanelWidth(panelWidth);
  renderTerminalTabs();
  elem("usage-period").addEventListener("change", renderUsage);
  elem("refresh-quotas").addEventListener("click", () => void refreshQuota(true));
  const usagePlan = elem("usage-plan");
  usagePlan.addEventListener("click", (event) => {
    const link = (event.target as Element | null)?.closest<HTMLAnchorElement>("a[href]");
    if (!link) return;
    event.preventDefault();
    if (/^https?:$/.test(link.protocol)) void api.openReplyLink(link.href).catch((error) => { elem("quota-status").textContent = errorText(error); });
  });
  void api.usagePlan().then((text) => {
    const markdown = window.markdownit({ html: false });
    markdown.disable("image");
    usagePlan.innerHTML = markdown.render(text);
  }).catch((error) => { usagePlan.textContent = errorText(error); });
  const exportStatus = elem("usage-export-status");
  elem("export-usage-json").addEventListener("click", () => {
    void api.exportUsage("json").then((saved) => { exportStatus.textContent = saved ? "Usage history exported." : ""; }).catch((error) => { exportStatus.textContent = errorText(error); });
  });
  elem("export-usage-csv").addEventListener("click", () => {
    void api.exportUsage("csv").then((saved) => { exportStatus.textContent = saved ? "CSV summary exported." : ""; }).catch((error) => { exportStatus.textContent = errorText(error); });
  });
  elem("import-usage").addEventListener("click", () => {
    void api.importUsage().then((result) => {
      if (!result) return;
      exportStatus.textContent = `Imported ${result.added} ${result.added === 1 ? "record" : "records"}${result.rejected ? `; ${result.rejected} were not valid` : ""}.`;
      void refreshQuota(false);
    }).catch((error) => { exportStatus.textContent = errorText(error); });
  });
  elem("manual-reading-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const status = elem("manual-reading-status");
    const connector = elem<HTMLInputElement>("manual-connector").value.trim();
    const label = elem<HTMLInputElement>("manual-label").value.trim();
    const percent = elem<HTMLInputElement>("manual-percent").value;
    const reset = elem<HTMLInputElement>("manual-reset").value;
    if (!connector || !label) { status.textContent = "Enter the connector and which allowance this is."; return; }
    if (!percent && !reset) { status.textContent = "Enter a remaining percentage, a reset time, or both."; return; }
    status.textContent = "Saving reading…";
    void api.recordManualUsage({
      connector, label,
      remainingPercent: percent ? Number(percent) : undefined,
      resetAt: reset ? new Date(reset).getTime() : undefined,
    }).then(async () => {
      status.textContent = "Reading recorded.";
      elem<HTMLFormElement>("manual-reading-form").reset();
      await refreshQuota(false);
    }).catch((error) => { status.textContent = errorText(error); });
  });
  for (const [id, active] of [["terminal-start-timer", true], ["terminal-pause-timer", false]] as const) {
    elem(id).addEventListener("click", () => {
      if (!terminal) return;
      void api.freebuffUsageTimer({ runId: terminal.runId, stepId: terminal.stepId, active })
        .then(() => { terminalStatus.textContent = active ? "Task timer running. Pause it when Freebuff stops working." : "Task timer paused."; })
        .catch((error) => { terminalStatus.textContent = errorText(error); });
    });
  }
  window.setInterval(() => {
    if (!elem("usage").hidden) renderUsage();
  }, 60_000);
  elem("usage-budget-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!settings || settingsBusy) return;
    settingsBusy = true;
    const status = elem("usage-budget-status");
    status.textContent = "Saving budgets…";
    void api.saveSmartSettings(settings).then(async (saved) => {
      settings = saved; renderBudgets(); await refreshQuota(false); status.textContent = "Usage budgets saved.";
    }).catch((error) => { status.textContent = errorText(error); }).finally(() => { settingsBusy = false; });
  });
  elem("smart-settings-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!settings || settingsBusy) return;
    settingsBusy = true;
    const status = elem("smart-settings-status");
    // The saved policy keeps a rising revision, and an empty order is not saved.
    if (settings.routingPolicy) {
      settings.routingPolicy = settings.routingPolicy.workerRoutes.length
        ? { ...settings.routingPolicy, revision: settings.routingPolicy.revision + 1 }
        : undefined;
    }
    void api.saveSmartSettings(settings).then((saved) => {
      settings = saved;
      status.textContent = "Smart settings saved.";
      renderSettings();
    }).catch((error) => { status.textContent = errorText(error); })
      .finally(() => { settingsBusy = false; });
  });

  return {
    controls,
    openWorkflowFreebuff(runId: string, stepId: string, model: string) { return openTerminal(runId, model, stepId); },
    followRun(runId: string | undefined) { activityView.followRun(runId); },
    refreshActivity() { activityView.refresh(); },
    renderUsage,
    openSettings() {
      renderUsage();
      void refreshQuota(false);
      if (settings || settingsBusy) return;
      settingsBusy = true;
      void api.smartSettings().then((saved) => { settings = saved; renderSettings(); })
        .catch((error) => { elem("smart-settings-status").textContent = errorText(error); })
        .finally(() => { settingsBusy = false; });
    },
  };
}
