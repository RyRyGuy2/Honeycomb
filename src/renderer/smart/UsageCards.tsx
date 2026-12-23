import { memo } from "react";
import type { ConnectorQuota, QuotaWindow, RunUsage, SmartConnector } from "../../shared/contracts.js";
import { freeAgentCatalog, isFreeAgentId } from "../../shared/free-agents.js";
import { quotaApplies } from "../../shared/provider-usage.js";
import { addRunUsage } from "../../shared/workflows.js";
import { app } from "../state.js";
import { MeterGrid, ScheduleGauge, dayLabel } from "./gauges.js";
import { formatNumber, usageText } from "./labels.js";
import { openCreditBudget } from "./settings.js";
import { usage, usageSignal } from "./usage.js";
import type { Activity, UsagePeriod } from "./usage.js";

const timeLabel = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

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

function timeBucket(at: number, period: UsagePeriod) {
  const date = new Date(at);
  if (period === "hour") return new Date(Math.floor(at / 3_600_000) * 3_600_000);
  date.setHours(0, 0, 0, 0);
  if (period === "week") date.setDate(date.getDate() - (date.getDay() + 6) % 7);
  return date;
}

/**
 * Windows without a model apply to the whole connector, so they are shown once as a shared allowance
 * instead of repeating under every model heading.
 */
function meterGroups(id: string, windows: readonly QuotaWindow[], activity: readonly Activity[]) {
  const scoped = windows.filter((window) => Boolean(window.models?.length));
  if (!scoped.length) return [{ title: "All models", meters: windows }];
  const models = new Set(windows.flatMap((window) => window.models ?? []));
  for (const entry of activity) if (entry.model && entry.model !== "CLI default") models.add(entry.model);
  const groups = [...models].sort((left, right) => left.localeCompare(right))
    .map((model) => ({ title: model, meters: scoped.filter((window) => quotaApplies(window, id, model)) }))
    .filter((group) => group.meters.length);
  if (!groups.length) return [{ title: "All models", meters: windows }];
  const shared = windows.filter((window) => !scoped.includes(window));
  return shared.length ? [...groups, { title: "Shared allowance", meters: shared }] : groups;
}

function Meters({ id, quota, activity, now }: { id: string; quota?: ConnectorQuota; activity: readonly Activity[]; now: number }) {
  if (quota?.windows.length) return (
    <div className="usage-models">
      {meterGroups(id, quota.windows, activity).map((group) => (
        <section key={group.title} className="usage-model">
          <h4 title={group.title === "All models" || group.title === "Shared allowance" ? undefined : group.title}>{group.title}</h4>
          <MeterGrid windows={group.meters} now={now} />
        </section>
      ))}
    </div>
  );
  if (!quota?.schedule?.length) return null;
  return (
    <div className="usage-models">
      <section className="usage-model">
        <h4>All models</h4>
        <div className="usage-gauge-grid">
          {quota.schedule.slice(0, 4).map((entry, index) => <ScheduleGauge key={index} entry={entry} now={now} />)}
        </div>
      </section>
    </div>
  );
}

function windowText(meter: QuotaWindow, now: number) {
  const minutes = meter.durationMinutes;
  const duration = meter.id.endsWith(":monthly") ? "Monthly" : minutes === 10_080 ? "Weekly"
    : minutes === 1_440 ? "Daily" : minutes && minutes % 60 === 0 ? `${minutes / 60}h` : minutes ? `${minutes} min` : "";
  const remaining = meter.incomplete ? "Unknown (usage reports missing)"
    : meter.unit === "percent" ? `${formatNumber.format(meter.remaining)}%` : `${formatNumber.format(meter.remaining)} ${meter.unit}`;
  let reset = "";
  if (meter.resetsAt) {
    const until = Math.ceil((meter.resetsAt - now) / 60_000);
    const countdown = until > 0 && until < 1_440 ? `in ${until >= 60 ? `${Math.floor(until / 60)}h ` : ""}${until % 60}m` : "";
    reset = until <= 0 ? " · refresh for next reset" : ` · resets ${countdown || new Date(meter.resetsAt).toLocaleString()}`;
  }
  return `${[meter.label, duration].filter(Boolean).join(" · ")} · ${remaining} left${reset}${sourceLabel(meter.source, meter.advisory, meter.soft)}`;
}

function Readings({ quota, now }: { quota: ConnectorQuota; now: number }) {
  return (
    <details data-usage-key={`${quota.connector}:readings`}>
      <summary>Window readings</summary>
      <ul className="quota-windows">
        {quota.windows.map((meter, index) => (
          <li key={index} title={meter.resetsAt ? new Date(meter.resetsAt).toLocaleString() : undefined}>
            {windowText(meter, now)}
            {meter.detail && <span className="connector-note">{` — ${meter.detail}`}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

const CONFIDENCE: Record<string, string> = {
  provider: "Reported", published: "Published", hypothesis: "Hypothesis", "account-specific": "Account-specific",
};

function Schedule({ id, schedule, now }: { id: string; schedule: NonNullable<ConnectorQuota["schedule"]>; now: number }) {
  return (
    <details data-usage-key={`${id}:reset-schedule`}>
      <summary>Reset schedule</summary>
      <ul className="quota-windows">
        {schedule.map((entry, index) => {
          const when = entry.nextResetAt ?? entry.expectedResetAt;
          const status = entry.nextResetAt !== undefined
            ? `${describeReset(entry.nextResetAt, now)}${entry.nextReleaseAt !== undefined ? ` · first release ${new Date(entry.nextReleaseAt).toLocaleString()}` : ""}`
            : entry.expectedResetAt !== undefined ? "Expected reset has passed; awaiting a fresh reading"
            : entry.status === "awaiting-start" ? "Starts with the next qualifying request"
            : entry.status === "none" ? "No automatic refill"
            : "Reset unknown without account data";
          return (
            <li key={index} title={when === undefined ? undefined : new Date(when).toISOString()}>
              {`${entry.label} · ${CONFIDENCE[entry.confidence] ?? "Unconfirmed"} · ${status}`}
              {entry.note && <span className="connector-note">{` — ${entry.note}`}</span>}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function learningFacts(entry: NonNullable<ConnectorQuota["learning"]>[number]) {
  return [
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
}

function ActivityHistory({ id, activity, period }: { id: string; activity: readonly Activity[]; period: UsagePeriod }) {
  // History was filtered before bucketing; the first hour may begin before the exact cutoff.
  if (!activity.length) return <p className="connector-note">No Honeycomb activity in this period.</p>;
  const total = activity.reduce((sum, entry) => addRunUsage(sum, entry.usage), {} as RunUsage);
  const buckets = new Map<number, Map<string, { count: number; usage: RunUsage }>>();
  for (const entry of activity) {
    const key = timeBucket(entry.at, period).getTime();
    const bucket = buckets.get(key) ?? new Map<string, { count: number; usage: RunUsage }>();
    const data = bucket.get(entry.model);
    bucket.set(entry.model, { count: (data?.count ?? 0) + entry.count, usage: addRunUsage(data?.usage, entry.usage) });
    buckets.set(key, bucket);
  }
  return (
    <details data-usage-key={`${id}:activity`}>
      <summary>
        {[`${activity.reduce((count, entry) => count + entry.count, 0)} ${id === "freebuff" ? "handoffs" : "runs started"}`, usageText(total)].filter(Boolean).join(" · ")}
      </summary>
      {[...buckets].sort(([left], [right]) => right - left).flatMap(([key, models]) => {
        const date = new Date(key);
        return [
          <p key={`${key}-date`} className="connector-note">
            {period === "hour" ? `${dayLabel.format(date)}, ${timeLabel.format(date)}` : dayLabel.format(date)}
          </p>,
          <ul key={key} className="quota-windows">
            {[...models].map(([model, data]) => (
              <li key={model}>{[model, `${data.count} ${data.count === 1 ? "run" : "runs"}`, usageText(data.usage)].filter(Boolean).join(" · ")}</li>
            ))}
          </ul>,
        ];
      })}
    </details>
  );
}

function UsageCard({ id, name }: { id: string; name: string }) {
  const { period, now, threshold, activity: all } = usage.shown!;
  const quota = usage.quotas.find((item) => item.connector === id);
  const activity = all.filter((entry) => entry.connector === id && entry.at >= Math.floor(threshold / 3_600_000) * 3_600_000);
  return (
    <article className="smart-usage-card">
      <h3>{name}</h3>
      {isFreeAgentId(id) && <p className="connector-note">{`Plan offer, not current balance: ${freeAgentCatalog[id].allowance}`}</p>}
      <Meters id={id} quota={quota} activity={activity} now={now} />
      {quota?.windows.length ? <Readings quota={quota} now={now} /> : (
        <>
          <p className="connector-note">
            {id === "freebuff" ? "Check current allowance in Freebuff with /model. Record a reading or set a local budget to fill the ring."
              : quota?.schedule?.length ? "No balance is reported. Record a reading or set a local budget to fill the ring."
              : "Quota unavailable."}
          </p>
          {quota?.schedule?.some((entry) => /\bcredits?\b/i.test(entry.label)) && (
            <button type="button" className="button" onClick={() => void openCreditBudget(id as SmartConnector)}>Set allocated credits</button>
          )}
        </>
      )}
      {quota?.schedule?.length ? <Schedule id={id} schedule={quota.schedule} now={now} /> : null}
      {quota?.learning?.map((entry, index) => (
        <details key={index} data-usage-key={`${id}:learning:${index}`}>
          <summary>{entry.state === "learning" ? `${entry.model} · learning capacity` : `${entry.model} · ${entry.samples} exhausted ${entry.samples === 1 ? "day" : "days"}`}</summary>
          {learningFacts(entry).map((fact) => <p key={fact} className="connector-note">{fact}</p>)}
        </details>
      ))}
      {quota?.checkedAt && (
        <p className="connector-note">{`${quota.status === "stale" ? "Stale · last checked" : "Last checked"} ${new Date(quota.checkedAt).toLocaleString()}`}</p>
      )}
      {quota?.observations?.length ? (
        <details data-usage-key={`${id}:observed`}>
          <summary>Observed limits and resets</summary>
          {quota.observations.map((observation, index) => (
            <p key={index} className="connector-note">
              {`${observation.model} · limit hit ${new Date(observation.exhaustedAt).toLocaleString()} · ${observation.resetObservedAt ? `working again by ${new Date(observation.resetObservedAt).toLocaleString()}` : "next reset unknown unless configured"}`}
            </p>
          ))}
        </details>
      ) : null}
      <ActivityHistory id={id} activity={activity} period={period} />
    </article>
  );
}

export const UsageCards = memo(function UsageCards() {
  usageSignal.use();
  if (!usage.shown) return null;
  const providers = new Map(app.connectors.filter(({ status, hidden }) => status === "detected" && !hidden).map(({ id, name }) => [id as string, name]));
  for (const quota of usage.quotas) if (quota.windows.length && !providers.has(quota.connector)) providers.set(quota.connector, quota.connector);
  for (const row of usage.shown.activity) if (!providers.has(row.connector)) providers.set(row.connector, row.name);
  providers.set("freebuff", "Freebuff");
  return [...providers].map(([id, name]) => <UsageCard key={id} id={id} name={name} />);
});
