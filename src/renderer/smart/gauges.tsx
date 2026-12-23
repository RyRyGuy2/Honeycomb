import type { ConnectorQuota, QuotaWindow } from "../../shared/contracts.js";
import { formatNumber } from "./labels.js";

type ScheduleEntry = NonNullable<ConnectorQuota["schedule"]>[number];
type GaugeState = "normal" | "low" | "unknown" | "partial" | "stale";

const SIZE = 72;
const CENTER = SIZE / 2;
const RADIUS = 29;
export const dayLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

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
function UsageGauge({ kind, note, description, percent, amount, unit, state }: {
  kind: string;
  note: string;
  description: string;
  percent?: number;
  amount?: number;
  unit?: Exclude<QuotaWindow["unit"], "percent">;
  state: GaugeState;
}) {
  const accessible = [kind, description, note].filter(Boolean).join(" · ");
  const fraction = percent !== undefined && state !== "unknown" && state !== "partial"
    ? Math.max(0, Math.min(100, percent)) : undefined;
  const angle = (-90 + (fraction ?? 0) * 3.6) * Math.PI / 180;
  const display = percent !== undefined && amount === undefined
    ? percent > 0 && percent < 1 ? "<1%" : `${Math.round(percent)}%`
    : amount !== undefined
      ? unit === "usd" ? `$${compactAmount(amount)}` : compactAmount(amount)
      : "?";
  return (
    <figure className="usage-gauge" data-state={state} role="img" aria-label={accessible} title={accessible}>
      <div className="usage-gauge-visual">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true" focusable="false">
          <circle className="usage-gauge-track" cx={CENTER} cy={CENTER} r={RADIUS} />
          {fraction !== undefined && (
            <circle className="usage-gauge-arc" cx={CENTER} cy={CENTER} r={RADIUS} pathLength={100}
              strokeDasharray={`${fraction} 100`} transform={`rotate(-90 ${CENTER} ${CENTER})`} />
          )}
          {fraction !== undefined && fraction > 0 && (
            <rect className="usage-gauge-knob" x="-4.3" y="-4.3" width="8.6" height="8.6" rx="1.1"
              transform={`translate(${(CENTER + RADIUS * Math.cos(angle)).toFixed(2)} ${(CENTER + RADIUS * Math.sin(angle)).toFixed(2)}) rotate(45)`} />
          )}
        </svg>
        <div className="usage-gauge-value">
          <span>{display}</span>
          {amount !== undefined && unit && unit !== "usd" && <small className="usage-gauge-unit">{unit}</small>}
        </div>
      </div>
      <figcaption>
        <span className="usage-gauge-kind">{kind}</span>
        {note && <span className="usage-gauge-note">{note}</span>}
      </figcaption>
    </figure>
  );
}

function MeterGauge({ percent, balance, now }: { percent?: QuotaWindow; balance?: QuotaWindow; now: number }) {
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
  const badges = [
    meter.incomplete ? "missing usage" : "",
    meter.source === "manual" ? "manual" : meter.source === "estimated" ? "estimated" : "",
    meter.advisory ? "advisory" : "",
    meter.soft ? "soft" : "",
    resetNoteAt(meter.resetsAt, now),
  ];
  return (
    <UsageGauge kind={meterKind(meter)} note={badges.filter(Boolean).join(" · ")} state={state}
      description={[left, meter.resetsAt === undefined ? "reset unknown" : `resets ${new Date(meter.resetsAt).toLocaleString()}`,
        source, meter.detail ?? (percent && balance ? balance : percent)?.detail ?? ""].filter(Boolean).join(" · ")}
      percent={state === "unknown" ? undefined : fraction}
      amount={state === "unknown" ? undefined : balance?.remaining}
      unit={balance && balance.unit !== "percent" ? balance.unit : undefined} />
  );
}

/** Windows that share a local budget are one meter: the percentage fills the ring and the balance labels it. */
export function MeterGrid({ windows, now }: { windows: readonly QuotaWindow[]; now: number }) {
  const percents = new Map(windows.filter((window) => window.unit === "percent").map((window) => [window.id, window]));
  const balances = new Map(windows.filter((window) => window.unit !== "percent")
    .map((window) => [window.id.replace(/^local-balance:/, "local-budget:"), window]));
  return (
    <div className="usage-gauge-grid">
      {[...percents].map(([id, percent]) => <MeterGauge key={id} percent={percent} balance={balances.get(id)} now={now} />)}
      {[...balances].filter(([id]) => !percents.has(id)).map(([id, balance]) => <MeterGauge key={id} balance={balance} now={now} />)}
    </div>
  );
}

export function ScheduleGauge({ entry, now }: { entry: ScheduleEntry; now: number }) {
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
  return (
    <UsageGauge kind={/\bcredits?\b/i.test(entry.label) && kind === "Monthly" ? "Monthly credits" : kind} note={note} state="unknown"
      description={["Balance unknown", confidence, entry.note ?? ""].filter(Boolean).join(" · ")} />
  );
}
