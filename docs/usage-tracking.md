# Usage limits and reset tracking

What Honeycomb tracks for each connector, what it refuses to invent, and where each rule comes from. This
describes the code in `src/shared/reset-rules.ts`, `src/shared/quota-registry.ts`, `src/shared/capacity-learning.ts`,
`src/shared/usage-journal.ts`, `src/service/usage-store.ts`, `src/service/usage-collector.ts` and
`src/service/usage-insights.ts`.

## States a number can be in

| State | Meaning | Can it block or rank a connector? |
| --- | --- | --- |
| Reported | The provider returned the figure. | Yes |
| Estimated | Learned from Honeycomb's own recorded consumption. | No, advisory only |
| Manual | The user entered a reading from the provider's dashboard. | No, advisory only |
| Unknown | No denominator, telemetry or anchor exists. | No, and it is never treated as "free" |

"Unavailable" and "no hosted quota" are availability states, not 0% or 100%.

## Reset rules

Rules are explicit and each is computed by `computeReset`:

- `provider`: the reported timestamp. Once it passes, the window reads "expected reset has passed; awaiting
  confirmation" until a fresh reading confirms it.
- `calendar`: a local date boundary in an explicit IANA timezone. Calendar arithmetic is used, so a spring-forward
  day is 23 hours and a fall-back day is 25.
- `anchored`: `anchor + (floor((now - anchor) / duration) + 1) * duration`.
- `session`: starts on the first qualifying request, never when the app opens or polls.
- `rolling`: each debit is released `durationMs` after it happened. First release (`nextReleaseAt`) and full refill
  (`fullRefillAt`) are separate facts.
- `billing`: calendar months keep the renewal's local day (the 31st clamps in February) or a fixed number of days.
- `one-time`: no refill.
- `unknown`: observations are kept and the schedule stays unknown.

Every card shows all applicable windows. The headline is the tightest known window and is marked incomplete if any
window is unknown. The time a blocked model becomes usable is the latest recovery of every blocking window, and only
if all of them are known.

## Per-connector strategy

`src/shared/quota-registry.ts` declares one strategy per connector, with a confidence label and evidence links:

| Connector | Rule that can be stated without account data | Confidence |
| --- | --- | --- |
| Codex | Provider-reported five-hour and weekly windows | Provider |
| OpenCode | Zen free: midnight UTC daily (unconfirmed) and daily capacity learning; Go: weekly Monday 00:00 UTC, five-hour and monthly from the usage API | Hypothesis / Published / Account-specific |
| Claude Code | Five-hour session from first use, weekly | Account-specific |
| Google Antigravity | Live model-group quota and reset times from `agy usage --json` (CLI 1.5.22+); weekly and paid five-hour schedules remain account-specific | Provider / Account-specific |
| GitHub Copilot | Included monthly credits, first of the month at 00:00 UTC | Published |
| Freecode | Signed-in daily allowance at midnight UTC; guest trial is one-time | Published |
| Freebuff | Daily session hours at local midnight; paid monthly bonus | Published / Account-specific |
| Kilo Code | Free gateway rolling hourly request limit | Hypothesis |
| Kiro, CodeBuddy, Mistral Vibe | Monthly credits by billing cycle | Account-specific |
| Junie, Cline, Nous | Unknown until the account supplies a schedule | Unknown |
| Darce, Cursor, Devin | Anchored 24-hour or seven-day cycles | Account-specific |
| Omi | Provisional five-hour and weekly windows | Unknown |
| Alysis | 30-day renewal plus rolling five-hour and seven-day caps | Account-specific / Published |
| Clixad | Daily free credits at midnight UTC | Published |
| Hermes | One-time welcome model; other backends inherit their own rules | Published |
| Custom API profile | Backend-defined; local inference has no hosted quota | Unknown |
| Huawei CodeArts | Setup only | None |

An upstream model brand is not an account identity: DeepSeek through OpenCode, Kilo and Clixad never share an
allowance because the model names match (`resolveAccount`).

The coverage test fails when a registered connector has no strategy.

Antigravity reports shared quota by model group. Honeycomb displays each reported percentage and reset,
but does not infer which exact model IDs belong to a group or use these readings to block or rank routes.
The CLI's usage command does not support Gemini API-key sign-in; those accounts remain unavailable or manual.
Older CLIs, failed checks, and unsupported response formats do not create a balance. See Google's
[usage command documentation](https://antigravity.google/docs/cli/commands/usage/).

## Learning an unpublished daily allowance

For a pool with no reported capacity (currently OpenCode Zen free):

1. The first model used in a period becomes that period's model and survives restarts. An explicit user choice is
   recorded as an override and marks the period mixed-model.
2. Only a confirmed personal quota exhaustion can train capacity. HTTP 429, overload, timeouts, cancellation and
   exhausted shorter windows are classified separately and never train it.
3. A period is eligible only when the baseline was known before it started, the plan/model generation was stable,
   telemetry was complete and no grant, external usage or competing limit interfered. Everything else is recorded as
   a lower bound or excluded, with the reason, so the estimate stays explainable.
4. The estimate is the arithmetic mean of the most recent 14 eligible exhausted periods, no older than 60 days. One
   sample is provisional; three or more enable the ordinary percentage. The lowest observed capacity is shown
   separately as a cautious figure.
5. Exceeding the learned average without the provider stopping keeps the estimate at 0% with the label "exceeded
   learned capacity; provider still working". Nothing is blocked on an estimate.

## Storage

`usage-journal.jsonl` is an append-only journal behind the `createUsageStore` interface (a SQLite store can replace
it once a packaged Windows driver is verified). It records normalized usage events (deltas plus the provider's
cumulative reading), runs, observations, limit incidents, adjustments, daily model selections and one metadata
record. Every write is idempotent: replaying a run or re-importing a file adds nothing.

- The legacy `usage-ledger.json` is kept and copied once as legacy history that cannot become a learning sample.
- Verified copies go to `usage-backups/`; the newest seven are kept.
- Export writes a full JSON export or a CSV daily summary; import merges an export.
- Verification backups, factory reset (`usage-backups/` is removed) and "Deleting a chat does not delete usage"
  are covered by tests.
- Prompts, source files, credentials, authorization headers and full CLI logs are never stored. Only a redacted
  failure snippet is kept for classification.

## Open questions left to real accounts

Exact Codex and Go reset anchors, OpenCode free's true scope, Kilo's hour-boundary semantics, Omi's official CLI
output, Cline's promotion reset metadata and Freebuff's billed-session behaviour. Each stays in an unknown or manual
state until real evidence exists; the registry marks it rather than guessing.

## Checking it

`npm run typecheck`, then `npm test`. The relevant suites are `test/reset-rules.test.mjs` (dates, timezones,
rolling windows, coverage) and `test/usage-learning.test.mjs` (classification, learning, journal replay, migration,
export/import, manual readings, history bounds).
