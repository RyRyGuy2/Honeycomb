import { codex } from "../providers/codex.js";
import { antigravity } from "../providers/antigravity.js";
import { checkProvider, providerEnvironment, resolveExecutable } from "../providers/index.js";
import { createHash } from "node:crypto";
import type { ConnectorQuota, QuotaWindow } from "../shared/contracts.js";
import { asRecord } from "../shared/records.js";
import { quotaApplies } from "../shared/provider-usage.js";
import { runJsonRpc } from "./json-rpc.js";
import { runProcess } from "./process.js";

const MAX_AGE = 5 * 60_000;

function percentLeft(used: unknown): number | undefined {
  return typeof used === "number" && Number.isFinite(used) && used >= 0 ? Math.max(0, 100 - used) : undefined;
}

export function codexQuotaWindows(value: unknown): QuotaWindow[] {
  const response = asRecord(value);
  const buckets = asRecord(response?.rateLimitsByLimitId);
  const fallback = asRecord(response?.rateLimits);
  const entries = buckets && Object.keys(buckets).length ? Object.entries(buckets) : [["codex", fallback]] as const;
  return entries.flatMap(([id, raw]) => {
    const bucket = asRecord(raw);
    return ["primary", "secondary"].flatMap((name) => {
      const meter = asRecord(bucket?.[name]);
      const remaining = percentLeft(meter?.usedPercent);
      if (remaining === undefined) return [];
      const duration = meter?.windowDurationMins;
      const durationMinutes = typeof duration === "number" && duration > 0 ? duration : undefined;
      const resets = meter?.resetsAt;
      return [{
        id: `${id}:${name}`,
        label: typeof bucket?.limitName === "string" ? bucket.limitName : id === "codex" ? "Codex" : id,
        remaining, unit: "percent" as const, durationMinutes,
        resetsAt: typeof resets === "number" && resets > 0 ? resets * 1000 : undefined,
      }];
    });
  });
}

export function openCodeGoQuotaWindows(value: unknown): QuotaWindow[] {
  const usage = asRecord(asRecord(value)?.usage);
  return ["rolling", "weekly", "monthly"].flatMap((key) => {
    const meter = asRecord(usage?.[key]);
    const remaining = meter?.status === "rate-limited" ? 0 : percentLeft(meter?.percent);
    if (remaining === undefined) return [];
    const reset = typeof meter?.resetsAt === "string" ? Date.parse(meter.resetsAt) : NaN;
    return [{
      id: `opencode-go:${key}`, label: "OpenCode Go · shared", remaining, unit: "percent" as const,
      durationMinutes: key === "rolling" ? 300 : key === "weekly" ? 10_080 : undefined,
      resetsAt: Number.isFinite(reset) ? reset : undefined,
    }];
  });
}

/** Account-reported model groups are displayed, but cannot safely be mapped to exact model IDs. */
export function antigravityQuotaWindows(value: unknown): QuotaWindow[] {
  const response = asRecord(value);
  const command = asRecord(response?.command);
  const data = asRecord(command?.data);
  if (response?.status !== "SUCCESS" || command?.name !== "usage" || !Array.isArray(data?.groups)) {
    throw new Error("Antigravity returned an unrecognized usage response.");
  }
  const seen = new Set<string>();
  const windows = data.groups.slice(0, 100).flatMap((rawGroup): QuotaWindow[] => {
    const group = asRecord(rawGroup);
    const name = typeof group?.name === "string" ? group.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120) : "";
    if (!name || !Array.isArray(group?.buckets)) return [];
    return group.buckets.slice(0, 100).flatMap((rawBucket): QuotaWindow[] => {
      const bucket = asRecord(rawBucket);
      const fraction = bucket?.remaining_fraction;
      const key = typeof bucket?.id === "string" ? bucket.id.trim().slice(0, 120) : "";
      if (!/^[a-z\d_.:-]{1,120}$/i.test(key) || typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return [];
      const id = `antigravity:${createHash("sha256").update(JSON.stringify([name, key])).digest("hex").slice(0, 24)}`;
      if (seen.has(id)) return [];
      seen.add(id);
      const label = typeof bucket?.name === "string" ? bucket.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120) : "";
      const reset = typeof bucket?.reset_time === "string" && /(?:Z|[+-]\d\d:\d\d)$/i.test(bucket.reset_time)
        ? Date.parse(bucket.reset_time) : NaN;
      const description = typeof group?.description === "string" ? group.description.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300) : "";
      return [{ id, label: `${name} · ${label || key}`, remaining: fraction * 100, unit: "percent", source: "reported",
        ...(Number.isFinite(reset) && reset > 0 ? { resetsAt: reset } : {}),
        models: [], advisory: true, detail: [description, "Model-group mapping is not used for routing."].filter(Boolean).join(" ") }];
    });
  });
  if (data.groups.length && !windows.length) throw new Error("Antigravity returned no usable usage readings.");
  return windows;
}

export async function readAntigravity(signal: AbortSignal, dependencies?: {
  resolve?: () => ReturnType<typeof resolveExecutable>;
  run?: typeof runProcess;
}): Promise<QuotaWindow[]> {
  const executable = await (dependencies?.resolve ?? (() => resolveExecutable(antigravity)))();
  if (!executable) return [];
  const run = dependencies?.run ?? runProcess;
  const env = { ...providerEnvironment(antigravity), ...antigravity.probeEnvironment };
  // Avoid launching a background sign-in flow when there is no saved account.
  const auth = await run({ file: executable.file, args: [...executable.args, "login", "--status"],
    env, timeoutMs: 8_000, signal });
  signal.throwIfAborted();
  if (auth.stopped || auth.error) throw new Error("Antigravity sign-in status is unavailable.");
  if (auth.code === 1) return [];
  if (auth.code !== 0) throw new Error("Antigravity sign-in status is unavailable.");
  const result = await run({ file: executable.file, args: [...executable.args, "usage", "--json"],
    env, timeoutMs: 15_000,
    outputLimit: 512_000, signal });
  signal.throwIfAborted();
  if (result.code !== 0 || result.error || result.stopped) throw new Error("Antigravity usage is unavailable.");
  return antigravityQuotaWindows(JSON.parse(result.output));
}

async function readCodex(signal: AbortSignal) {
  const { executable } = await checkProvider(codex, signal);
  if (!executable) return [];
  let limits: QuotaWindow[] | undefined;
  await runJsonRpc({
    file: executable.file, args: [...executable.args, "app-server"], cwd: undefined,
    env: providerEnvironment(codex), timeoutMs: 12_000, signal,
  }, { onNotification() {} }, async (rpc) => {
    await rpc.request("initialize", { clientInfo: { name: "honeycomb", version: "0.1.0" } });
    rpc.notify("initialized");
    limits = codexQuotaWindows(await rpc.request("account/rateLimits/read", {}));
  });
  signal.throwIfAborted();
  if (!limits) throw new Error("Codex returned no quota response.");
  return limits;
}

async function readOpenCodeGo(signal: AbortSignal) {
  const key = process.env.OPENCODE_GO_API_KEY?.trim() || process.env.OPENCODE_API_KEY?.trim();
  if (!key) return [];
  const response = await fetch("https://opencode.ai/inference/go/v1/usage", {
    headers: { Authorization: `Bearer ${key}` },
    redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (response.status === 401 || response.status === 403) return [];
  if (!response.ok) throw new Error("OpenCode Go quota is temporarily unavailable.");
  return openCodeGoQuotaWindows(await response.json());
}

export function createConnectorQuotas(signal: AbortSignal) {
  const cache = new Map<ConnectorQuota["connector"], ConnectorQuota>();
  const jobs = new Map<ConnectorQuota["connector"], Promise<ConnectorQuota>>();
  const lastAttempt = new Map<ConnectorQuota["connector"], number>();

  function get(connector: ConnectorQuota["connector"], force = false): Promise<ConnectorQuota> {
    const previous = cache.get(connector);
    const now = Date.now();
    const live = jobs.get(connector);
    if (live) return live;
    if (!force && previous?.status !== "available" && previous && now - (lastAttempt.get(connector) ?? 0) < 30_000) {
      return Promise.resolve(previous);
    }
    if (!force && previous?.checkedAt !== undefined && now - previous.checkedAt < MAX_AGE &&
        !previous.windows.some((window) => window.resetsAt !== undefined && window.resetsAt <= now)) {
      return Promise.resolve(previous);
    }
    const read = connector === "codex" ? readCodex : connector === "opencode" ? readOpenCodeGo : connector === "antigravity" ? readAntigravity : undefined;
    if (!read) return Promise.resolve({ connector, status: "unavailable", windows: [] });
    lastAttempt.set(connector, now);
    const job = read(signal).then((windows): ConnectorQuota => ({
      connector, status: windows.length ? "available" : "unavailable", windows, checkedAt: Date.now(),
    })).catch((): ConnectorQuota => previous?.windows.length
      ? { ...previous, status: "stale" }
      : { connector, status: "unavailable", windows: [] })
      .then((quota) => { cache.set(connector, quota); return quota; })
      .finally(() => jobs.delete(connector));
    jobs.set(connector, job);
    return job;
  }
  return { get };
}

/** Warn while a run can still be stopped and resumed instead of after the limit is hit. */
export const QUOTA_WARNING_REMAINING = 15;

function applicableWindows(quota: ConnectorQuota, model: string, now: number) {
  return quota.windows.filter((window) => !window.incomplete && !window.advisory && window.unit === "percent" &&
    quotaApplies(window, quota.connector, model) &&
    (quota.connector !== "opencode" || model.startsWith("opencode-go/") || Boolean(window.models) || window.id.startsWith("local-")) &&
    (!window.models || window.models.includes(model)) &&
    (quota.connector !== "codex" || window.id.startsWith("codex:") || Boolean(window.models)) &&
    (window.resetsAt === undefined || window.resetsAt > now));
}

export function remainingPercent(quota: ConnectorQuota | undefined, model: string, now = Date.now()) {
  if (quota?.status !== "available") return;
  const applicable = applicableWindows(quota, model, now);
  if (applicable.length) return Math.min(...applicable.map((window) => window.remaining));
}

/** The tightest window that is nearly spent, or undefined when nothing is known or close. */
export function quotaWarning(quota: ConnectorQuota | undefined, model: string, now = Date.now()) {
  if (quota?.status !== "available") return;
  const applicable = applicableWindows(quota, model, now);
  const worst = applicable.reduce<QuotaWindow | undefined>(
    (lowest, window) => !lowest || window.remaining < lowest.remaining ? window : lowest, undefined);
  if (!worst || worst.remaining > QUOTA_WARNING_REMAINING) return;
  return { remainingPercent: Math.round(worst.remaining), label: worst.label, windowId: worst.id };
}
