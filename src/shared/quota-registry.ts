/**
 * Every connector's declared quota strategy. These are researched defaults (checked 2026-12-04), not live
 * account balances: an account-reported value always wins, and an unknown anchor stays unknown.
 */
import { CLI_PROVIDER_IDS } from "./contracts.js";
import { computeReset, DAY_MS, HOUR_MS, WEEK_MS } from "./reset-rules.js";
import type { ResetComputation, ResetRule } from "./reset-rules.js";

export const REGISTRY_CHECKED = "2026-12-04";

export type RuleConfidence = "provider" | "published" | "hypothesis" | "account-specific" | "unknown";
export type Telemetry = "account-api" | "manual-or-observed" | "none-hosted" | "setup-only";

export interface PoolWindow {
  id: string;
  /** Shared allowance this window belongs to. */
  pool: string;
  label: string;
  rule: ResetRule;
  confidence: RuleConfidence;
  evidence: string[];
  note?: string;
  /** Id of the provider-reported quota window that supersedes this schedule when present. */
  reportedKey?: string;
  /** Unpublished daily pool: one model per period, capacity learned from normal work. */
  dailyLearning?: boolean;
}

export interface ConnectorStrategy {
  id: string;
  name: string;
  telemetry: Telemetry;
  windows: PoolWindow[];
  note: string;
}

const utcDay: ResetRule = { kind: "calendar", timezone: "UTC", every: "day" };
const utcMonday: ResetRule = { kind: "calendar", timezone: "UTC", every: "week", weekday: 1 };
const utcMonth: ResetRule = { kind: "calendar", timezone: "UTC", every: "month", dayOfMonth: 1 };
const localDay: ResetRule = { kind: "calendar", timezone: "local", every: "day" };
const provider: ResetRule = { kind: "provider" };
const fiveHourSession: ResetRule = { kind: "session", durationMs: 5 * HOUR_MS };
const weekly: ResetRule = { kind: "anchored", durationMs: WEEK_MS };
const daily24: ResetRule = { kind: "anchored", durationMs: DAY_MS };
const monthly: ResetRule = { kind: "billing", cycle: { unit: "month" } };
const unknown: ResetRule = { kind: "unknown" };

function win(id: string, pool: string, label: string, rule: ResetRule, confidence: RuleConfidence, evidence: string[], extra: { note?: string; reportedKey?: string; dailyLearning?: boolean } = {}): PoolWindow {
  return { id, pool, label, rule, confidence, evidence, ...extra };
}

const STRATEGIES: ConnectorStrategy[] = [
  { id: "codex", name: "Codex", telemetry: "account-api", note: "Account limits are read through account/rateLimits/read.", windows: [
    win("codex:five-hour", "codex", "Five-hour window", provider, "provider", ["https://help-lb.openai.com/en/articles/20001498-how-resets-work-in-codex"], { reportedKey: "codex:primary" }),
    win("codex:weekly", "codex", "Weekly window", provider, "provider", ["https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits"], { reportedKey: "codex:secondary" }),
  ] },
  { id: "opencode", name: "OpenCode", telemetry: "account-api", note: "OpenCode Go has an authenticated usage API; Zen free limits are unpublished.", windows: [
    win("opencode:zen-daily", "opencode:zen", "Zen free daily limit (hypothesis)", utcDay, "hypothesis",
      ["https://www.reddit.com/r/opencodeCLI/comments/1wldeus/free_usage_limit_for_opencode_zen/", "https://www.reddit.com/r/opencode/comments/1xcw4h2/free_usage_limited_reached_on_opencode_zen_for/"],
      { note: "Midnight UTC is community-observed, not a published guarantee. Scope (account, model or IP) is unconfirmed.", dailyLearning: true }),
    win("opencode:go-five-hour", "opencode:go", "Go five-hour window", provider, "provider", ["https://opencode.ai/docs/console/go/"], { reportedKey: "opencode-go:rolling" }),
    win("opencode:go-weekly", "opencode:go", "Go weekly window", utcMonday, "published", ["https://opencode.ai/docs/console/go/"], { reportedKey: "opencode-go:weekly" }),
    win("opencode:go-monthly", "opencode:go", "Go monthly window", monthly, "account-specific", ["https://opencode.ai/docs/console/go/"], { reportedKey: "opencode-go:monthly" }),
  ] },
  { id: "claude", name: "Claude Code", telemetry: "manual-or-observed", note: "Plan-dependent sessions and weekly windows; anchors come from the account.", windows: [
    win("claude:session", "claude", "Five-hour session from first use", fiveHourSession, "account-specific", ["https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work"]),
    win("claude:weekly", "claude", "Weekly window", weekly, "account-specific", ["https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work"]),
  ] },
  { id: "antigravity", name: "Google Antigravity", telemetry: "manual-or-observed", note: "Free and AI Plus refresh weekly; paid plans add a five-hour entitlement.", windows: [
    win("antigravity:weekly", "antigravity", "Weekly refresh", weekly, "account-specific", ["https://antigravity.google/docs/plans"]),
    win("antigravity:session", "antigravity", "Five-hour entitlement (paid plans)", fiveHourSession, "account-specific", ["https://antigravity.google/docs/plans"]),
  ] },
  { id: "github-copilot", name: "GitHub Copilot", telemetry: "manual-or-observed", note: "Included monthly AI Credits reset on the first at 00:00 UTC; legacy premium requests are separate.", windows: [
    win("github-copilot:monthly", "github-copilot", "Included monthly AI Credits", utcMonth, "published", ["https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing"]),
  ] },
  { id: "freecode", name: "Freecode", telemetry: "manual-or-observed", note: "Interactive-only handoff: record imported or manual readings.", windows: [
    win("freecode:daily", "freecode", "Signed-in daily allowance", utcDay, "published", ["https://freecode.sh/docs/usage-limits"]),
    win("freecode:guest-trial", "freecode:guest", "Guest project trial", { kind: "one-time" }, "published", ["https://freecode.sh/docs/usage-limits"], { note: "Non-renewing." }),
  ] },
  { id: "freebuff", name: "Freebuff", telemetry: "manual-or-observed", note: "Hour sessions are model-weighted; active time is only a local estimate.", windows: [
    win("freebuff:daily", "freebuff", "Daily session hours", localDay, "published", ["https://freebuff.com/plans"], { note: "Resets at local midnight when the account uses this timezone." }),
    win("freebuff:bonus", "freebuff:bonus", "Paid monthly bonus", monthly, "account-specific", ["https://freebuff.com/plans"]),
  ] },
  { id: "kilo", name: "Kilo Code", telemetry: "manual-or-observed", note: "Free gateway: 200 requests per hour per IP; not a daily token allowance.", windows: [
    win("kilo:hourly", "kilo:gateway", "Free gateway hourly requests", { kind: "rolling", durationMs: HOUR_MS }, "hypothesis", ["https://kilo.ai/docs/getting-started/rate-limits-and-costs"],
      { note: "Hour-boundary versus rolling mechanics are unconfirmed; recovery is shown as an interval." }),
  ] },
  { id: "kiro", name: "Kiro CLI", telemetry: "manual-or-observed", note: "Plan credits renew with the billing cycle; trial and add-on credits expire separately.", windows: [
    win("kiro:monthly", "kiro", "Monthly plan credits", monthly, "account-specific", ["https://kiro.dev/docs/billing/", "https://kiro.dev/pricing/"]),
  ] },
  { id: "codebuddy", name: "CodeBuddy Code", telemetry: "manual-or-observed", note: "Base, bonus, top-up and team credits have different validity.", windows: [
    win("codebuddy:monthly", "codebuddy", "Monthly credits", monthly, "account-specific", ["https://www.codebuddy.ai/pricing/", "https://www.codebuddy.ai/docs/ide/Account/credits"]),
  ] },
  { id: "junie", name: "Junie CLI", telemetry: "manual-or-observed", note: "Junie Lite publishes no numeric quota or refill schedule.", windows: [
    win("junie:lite", "junie", "Junie Lite capacity", unknown, "unknown", ["https://junie.jetbrains.com/docs/junie-lite.html"], { note: "Capacity errors are not personal quota exhaustion." }),
  ] },
  { id: "cline", name: "Cline CLI", telemetry: "manual-or-observed", note: "Rotating free promotions; reset metadata is not published universally.", windows: [
    win("cline:promotion", "cline", "Free promotion limit", unknown, "unknown", ["https://docs.cline.bot/getting-started/free-models", "https://github.com/mvalentsev/awesome-free-ai-coding/blob/main/providers/cline.md"]),
  ] },
  { id: "darce", name: "Darce", telemetry: "manual-or-observed", note: "Free resets 24 hours after first use; paid plans reset every seven days.", windows: [
    win("darce:free", "darce", "Free 24-hour cycle", daily24, "account-specific", ["https://darce.dev/pricing"]),
    win("darce:paid", "darce", "Builder/Power seven-day cycle", weekly, "account-specific", ["https://darce.dev/pricing"]),
  ] },
  { id: "cursor", name: "Cursor / Grok Build", telemetry: "manual-or-observed", note: "Current paid usage shares a weekly Grok Build pool; legacy plans differ.", windows: [
    win("cursor:weekly", "cursor", "Weekly Grok Build pool", weekly, "account-specific", ["https://grok.com/help/models-and-usage/usage-limits"]),
  ] },
  { id: "devin", name: "Devin CLI", telemetry: "manual-or-observed", note: "Pro refreshes daily and weekly; Max weekly; Teams use shared on-demand credits.", windows: [
    win("devin:daily", "devin", "Daily allowance", daily24, "account-specific", ["https://devin.ai/pricing", "https://docs.devin.ai/desktop/accounts/usage"]),
    win("devin:weekly", "devin", "Weekly allowance", weekly, "account-specific", ["https://devin.ai/pricing", "https://docs.devin.ai/desktop/accounts/usage"]),
  ] },
  { id: "vibe", name: "Mistral Vibe", telemetry: "manual-or-observed", note: "Vibe allowance is separate from generic API rate limits.", windows: [
    win("vibe:monthly", "vibe", "Monthly Vibe allowance", monthly, "account-specific", ["https://docs.mistral.ai/admin/billing-usage/usage-limits/"]),
  ] },
  { id: "omi", name: "Omi CLI", telemetry: "manual-or-observed", note: "Windows are described by third parties; verify `omi usage` output before parsing.", windows: [
    win("omi:session", "omi", "Five-hour window (provisional)", fiveHourSession, "unknown", ["https://www.producthunt.com/products/omi-cli?launch=omi-cli", "https://www.aifly.tools/en/omi-cli", "https://cli.builditomi.com/"]),
    win("omi:weekly", "omi", "Weekly window (provisional)", weekly, "unknown", ["https://www.aifly.tools/en/omi-cli"]),
  ] },
  { id: "alysis", name: "Alysis Code", telemetry: "manual-or-observed", note: "Free: 50 credits per 30 days; paid plans add rolling five-hour and seven-day caps.", windows: [
    win("alysis:renewal", "alysis", "30-day credit renewal", { kind: "billing", cycle: { unit: "days", days: 30 } }, "account-specific", ["https://www.alysisai.com/news/alysis-code-paid-plans"]),
    win("alysis:five-hour", "alysis", "Rolling five-hour cap", { kind: "rolling", durationMs: 5 * HOUR_MS }, "published", ["https://www.alysisai.com/news/alysis-code-paid-plans"]),
    win("alysis:seven-day", "alysis", "Rolling seven-day cap", { kind: "rolling", durationMs: WEEK_MS }, "published", ["https://www.alysisai.com/news/alysis-code-paid-plans"]),
  ] },
  { id: "clixad", name: "Clixad", telemetry: "manual-or-observed", note: "Budget models share 60,000 free credits per UTC day inside a service-wide pool.", windows: [
    win("clixad:daily", "clixad", "Daily free credits", utcDay, "published", ["https://clixad.io/docs/credits/"]),
  ] },
  { id: "hermes", name: "Hermes Agent", telemetry: "manual-or-observed", note: "Quota belongs to the routed backend; the Nous welcome model is a one-time offer.", windows: [
    win("hermes:welcome", "hermes", "Nous welcome model (one-time)", { kind: "one-time" }, "published", ["https://hermes-agent.nousresearch.com/docs/getting-started/quickstart"]),
  ] },
  { id: "nous", name: "Nous Portal", telemetry: "manual-or-observed", note: "A subscription covers routed usage; no universal reset was verified.", windows: [
    win("nous:subscription", "nous", "Portal subscription", unknown, "unknown", ["https://hermes-agent.nousresearch.com/docs/integrations/nous-portal", "https://hermes-agent.nousresearch.com/docs/guides/run-nemotron-3-ultra-free"]),
  ] },
  { id: "windows-copilot", name: "Microsoft Copilot (Windows)", telemetry: "manual-or-observed", note: "Account and feature limits differ; no universal reset was verified.", windows: [
    win("windows-copilot:limit", "windows-copilot", "Displayed limit", unknown, "unknown", ["https://support.microsoft.com/en-us/microsoft-365-copilot/what-s-the-difference-between-microsoft-copilot-free-and-copilot-in-microsoft-365"]),
  ] },
  { id: "copilot-web", name: "Microsoft Copilot (Web)", telemetry: "manual-or-observed", note: "Community reports of daily limits are not a documented UTC rule.", windows: [
    win("copilot-web:limit", "copilot-web", "Displayed limit", unknown, "unknown", ["https://www.reddit.com/r/Copilot/comments/1y8urcf/whats_up_with_the_free_web_copilot_and_usage/"]),
  ] },
  { id: "chat:*", name: "Custom API profile", telemetry: "none-hosted", note: "Limits belong to the configured backend; local inference has no hosted quota.", windows: [
    win("chat:backend", "chat", "Backend-defined limit", unknown, "unknown", []),
  ] },
  { id: "huawei", name: "Huawei CodeArts", telemetry: "setup-only", note: "Setup-only catalog entry: no runnable provider or telemetry is registered.", windows: [] },
];

const byId = new Map(STRATEGIES.map((strategy) => [strategy.id, strategy]));

/** Undefined for an id with no declared strategy, which the coverage test treats as a failure. */
export function strategyFor(id: string): ConnectorStrategy | undefined {
  return byId.get(id.startsWith("chat:") ? "chat:*" : id);
}

export function allStrategies(): readonly ConnectorStrategy[] {
  return STRATEGIES;
}

/**
 * The window whose fixed periods bucket a pool's usage for learning. Windows the provider reports are never
 * learned; a pool with no calendar or anchored schedule cannot be bucketed and is not learned either.
 */
export function trainingWindow(poolId: string): PoolWindow | undefined {
  return STRATEGIES.flatMap((strategy) => strategy.windows).find((window) =>
    window.pool === poolId && !window.reportedKey && (window.rule.kind === "calendar" || window.rule.kind === "anchored"));
}

/** Every connector the app registers must have a declared strategy. */
export function connectorsWithoutStrategy(ids: readonly string[] = [...CLI_PROVIDER_IDS, "freebuff", "windows-copilot", "copilot-web", "huawei"]) {
  return ids.filter((id) => !strategyFor(id));
}

export interface AccountResolution {
  accountId: string;
  backend: string;
  poolId: string;
}

/**
 * The shared allowance a run draws from. An upstream model brand is not an account: DeepSeek through
 * OpenCode, Kilo and Clixad never share one pool merely because the model name matches.
 */
export function resolveAccount(connector: string, model: string): AccountResolution {
  const prefix = model.split("/")[0] ?? "";
  if (connector === "opencode") {
    const backend = prefix && model.includes("/") ? prefix : "opencode";
    const poolId = backend === "opencode-go" ? "opencode:go" : backend === "opencode" ? "opencode:zen" : `opencode:${backend}`;
    return { accountId: `opencode:${backend}`, backend, poolId };
  }
  if (connector === "kilo") {
    const backend = prefix && model.includes("/") ? prefix : "kilo";
    return { accountId: `kilo:${backend}`, backend, poolId: `kilo:${backend}` };
  }
  if (connector === "hermes" && /^nous/i.test(model)) return { accountId: "nous", backend: "nous", poolId: "nous" };
  return { accountId: connector, backend: connector, poolId: connector };
}

export interface ScheduleEntry {
  id: string;
  pool: string;
  label: string;
  kind: ResetRule["kind"];
  status: ResetComputation["status"];
  confidence: RuleConfidence;
  nextResetAt?: number;
  nextReleaseAt?: number;
  fullRefillAt?: number;
  expectedResetAt?: number;
  reason?: string;
  note?: string;
  evidence: string[];
}

/**
 * The reset schedule Honeycomb can state without account data. Windows the provider already reports are
 * left to the reported quota; everything else is calculated now and recalculated on every call.
 */
export function scheduleFor(connector: string, now: number, options: { reportedWindowIds?: readonly string[]; overrides?: Readonly<Record<string, ResetRule>>; localTimezone?: string } = {}): ScheduleEntry[] {
  const strategy = strategyFor(connector);
  if (!strategy) return [];
  const reported = new Set(options.reportedWindowIds ?? []);
  return strategy.windows.filter((window) => !window.reportedKey || !reported.has(window.reportedKey)).map((window) => {
    const rule = options.overrides?.[window.id] ?? window.rule;
    const result = computeReset(rule, { now, localTimezone: options.localTimezone });
    return {
      id: window.id, pool: window.pool, label: window.label, kind: rule.kind, status: result.status,
      confidence: options.overrides?.[window.id] ? "provider" : window.confidence,
      nextResetAt: result.nextResetAt, nextReleaseAt: result.nextReleaseAt, fullRefillAt: result.fullRefillAt,
      expectedResetAt: result.expectedResetAt, reason: result.reason, note: window.note, evidence: window.evidence,
    };
  });
}
