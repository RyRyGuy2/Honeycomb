# Reliable OpenCode usage estimates: implementation plan

**Prepared:** December 6, 2026, America/Los_Angeles.

**Status:** Proposed work, not implemented by this document.

**Starting point:** Honeycomb usage-tracker review commit `e53bf7d`. Recheck the target branch before editing; do not assume a separate agent's changes have been merged.

**Related plans:** [Original usage-limit design](usage-limit-tracking-plan.md) and [implementation review and remaining work](usage-tracking-next-plan.md).

## Goal and scope

Make OpenCode's learned percentage dependable enough to guide ordinary work. Keep the existing estimator, journal, reset engine, and reported Go reader, and improve the account identity, learning evidence, consumption accounting, interface, and alerts around them.

The intended result is a card such as:

> OpenCode Zen free · DeepSeek V4.1 Flash
>
> About 65% remaining — estimated from five comparable exhausted days.
>
> Expected reset: midnight UTC, shown in your local timezone too.
>
> Today: 700K tokens recorded. Learned capacity: 2M tokens; observed range: 1.8M–2.2M.

Those figures are illustrative, not measured provider limits. Midnight UTC remains a community-derived hypothesis until an account response or recorded recovery supports it. Exact account-specific reset times cannot be populated from this document alone.

Deliver this first for eligible OpenCode free usage. Keep paid Go windows authoritative where reported, and keep other backends separate. Extend the verified design to other providers afterward; do not assume they all reset daily or consume equal quota per token.

## Current implementation to reuse

| Component | Existing responsibility | Change in this milestone |
| --- | --- | --- |
| `src/shared/quota-registry.ts` | Provider strategies, reset defaults, model-string account resolution. | Resolve durable account/backend/pool identity and free-versus-paid eligibility. |
| `src/service/usage-collector.ts` | Convert run usage into journal events, record incidents and daily selections. | Track per-pool baseline evidence and adapter-declared request/counter semantics. |
| `src/shared/usage-journal.ts` | Record definitions, history projections, learning samples. | Version new evidence fields and eligibility rules without rewriting old observations. |
| `src/shared/capacity-learning.ts` | Mean capacity, percentage, drift and threshold helpers. | Keep the estimator; strengthen confidence inputs and wire threshold behavior. |
| `src/service/usage-insights.ts` | Learned cards, manual readings, reset schedule projection. | Produce a complete explainable card for the actual account and current pool. |
| `src/service/usage-store.ts` | Append-only JSONL, import/export, backup. | Persist new facts and alert state; retain compatibility and expose storage failures. |
| `src/service/smart-routing.ts` | Candidate selection and daily model preference. | Apply the daily choice to the correct verified free pool and record explicit overrides. |
| `src/main/index.ts`, `src/main/preload.cts`, `src/shared/contracts.ts` | Main-process ownership and typed IPC. | Validate setup changes and expose account/model/reset/learning projections. |
| `src/renderer/smart.ts`, `app.ts`, `index.html`, `styles.css` | Usage cards and live history. | Add account setup, a concise daily card, evidence details, and accessible alert controls. |

Do not create a second usage database or execution service. JSONL can remain for this milestone; validate a packaged Windows storage replacement separately.

## 1. Account and pool tracking

**Problem:** Model prefixes alone cannot distinguish signed-in accounts, paid and free access, or quota pools shared across clients.

Add opaque persistent account IDs with backend route, billing mode, plan/promotion generation, and verification source. Use a learning key equivalent to:

```text
accountId + backend + poolId + windowRuleVersion + planGeneration + actualModelId
```

Keep these scopes separate:

- OpenCode Zen free access, where capacity may need learning.
- OpenCode Go, with its reported five-hour, weekly, and monthly windows.
- Other OpenCode backends, including separately billed APIs, subscriptions, and local models.
- Different accounts using the same backend and model.

Record whether the provider's limit is known to be per model, shared across models, per account, or per IP. If that scope is unverified, label it provisional and limit confidence. Choosing one model for a day makes observation simpler; it does not prove the provider's actual quota is model-specific.

Enroll only a confirmed free route or a clearly user-declared provisional free route in free-capacity learning. A zero catalog price alone does not prove account entitlement. Unknown/auto-routed model identity stays unconfirmed. A plan, promotion, account, or material model revision change starts a separate learning generation while preserving old history.

**Acceptance:** Two accounts cannot combine samples; paid Go or paid Zen use cannot consume a free estimate; unrelated OpenCode backends remain independent; changing an account never silently relabels old usage.

## 2. Reliable learning baselines and daily model selection

Replace the global journal-creation timestamp as proof of a known balance with an explicit baseline record per account, pool, and reset period.

Each baseline records its timestamp, reset/window identity, starting balance if known, source, reporting coverage, possible external consumption, and confidence. A baseline may be provider-confirmed, manually reported, inferred from a configured reset, or unknown; only the evidence actually present may be claimed.

Persist the first eligible model selected for the provider's reset day. Use the provider's day, not automatically the computer's calendar day. For an unconfirmed UTC-day hypothesis, make that assumption visible. Automatic routing should keep the selection within that pool. An explicit override is allowed and marks the affected period mixed-model; it must not erase earlier usage. A new period permits a new choice and defaults to the current model.

A capacity sample is eligible only when:

- The start baseline and the relevant reset period are known well enough to support a complete observation.
- Account, plan/promotion, actual model, and counter semantics stayed comparable.
- Usage reporting is complete for all consuming calls in the scope.
- A provider-specific personal quota exhaustion was observed for this window.
- There was no unaccounted outside consumption, mixed-model activity, bonus grant, or competing window that invalidates the sample.

Starting tracking halfway through a day or stopping before exhaustion produces a lower bound. Save it, but do not average it as total capacity. A global shortage, generic HTTP 429, timeout, or authentication failure is not a completed daily capacity sample. Distinguish a rejected call before inference from a failure that may already have consumed tokens.

When outside use cannot be ruled out, expose that limitation and reduce confidence rather than treating silence as proof of complete coverage. Do not generate artificial tasks to exhaust an allowance.

Keep the initial estimator defaults: mean of the latest 14 eligible exhausted periods, no older than 60 days; one or two samples are provisional, and three or more support an ordinary estimated percentage. Save all older observations. Show sample count, age, empirical range, and exclusion reasons. A small sample count or unstable capacity must remain visibly uncertain.

```text
learned capacity = mean(comparable exhausted-period consumption)
estimated remaining = max(0, learned capacity - observed current-period usage)
estimated remaining % = clamp(100 * estimated remaining / learned capacity, 0, 100)
```

If usage exceeds the mean while the provider still works, show 0% estimated and explain that the learned capacity was exceeded. Never fabricate a hard limit or stop work solely because an estimate reached zero. When current-period usage is incomplete, show unknown or an explicit upper bound instead of an exact-looking balance. Mixed-model periods retain history but suppress a simple per-model remaining percentage.

**Acceptance:** A partially observed day, unknown baseline, shared outside usage, competing limit, or mixed-model override cannot become a confident exhausted-day sample. Daily model selection and its override history survive restart.

## 3. Accurate request and token accounting

Add an explicit counter contract to the provider adapter: per-request delta, request total, run cumulative, or provider-session cumulative with a known baseline. The collector must not guess the contract from a counter decreasing.

Persist request identity, run/attempt identity, sequence/revision, actual model, counter source, timestamps, and counter completeness. Record real model calls separately from Honeycomb runs; one run can contain many requests.

Keep input, output, cache reads/writes, and reported reasoning tokens separate where available. Test whether each counter overlaps another before deriving a total. Cache tokens that are a subset of input must not be added twice. Equal raw token totals do not necessarily consume equal quota, so retain the input/output/cache mix alongside each capacity sample.

Deduplicate replayed streaming messages and final totals. Preserve genuine billed usage on failed, retried, and cancelled attempts. Apply the offset for resumed session-lifetime counters. A final-only total spanning a reset keeps its total and an uncertain allocation; it must not be split into precise days without evidence.

Provider-reported balances anchor the account pool. Subtract only local consumption known to occur after the provider's usage cutoff. Where reporting delay or cutoff overlap is unclear, show pending usage separately. Never subtract the same request both from an account reading and from a local estimate.

**Acceptance:** Fixtures for retries, reconnects, duplicate messages, cache overlap, final/cumulative reports, resumed sessions, parallel work, failed attempts, and reset boundaries preserve exactly-once totals. Deleting a chat or restarting the app does not change historical consumption.

## 4. A clear tracker card and reset display

The primary card shows:

| Field | Expected behavior |
| --- | --- |
| Account and route | Distinguish account, backend, free/paid mode, and shared scope. |
| Daily model | Show selected model and an explicit change action; explain when changing it invalidates a simple sample. |
| Remaining percentage | Show Reported, Estimated, Provisional, Manual, or Unknown with no default full balance. |
| Current consumption | Show recorded input/output/cache tokens and requests with reporting coverage. |
| Learned capacity | Show mean, observed range, sample count, age, and the generation being compared. |
| Next reset | Show exact local time, UTC, countdown, and source/confidence when known. |
| Explanation | Expand to see baseline, sample IDs/days, lower bounds, exclusions, and the calculation. |

For Go and other multi-window plans, show every applicable window and its own percentage and reset. Do not imply that a five-hour reset refills an exhausted weekly pool. A combined recovery time requires every blocking window's recovery to be known. Rolling limits distinguish the next partial release from full refill.

The renderer must use the journal-backed projections. Retain historical provider rules and plan generations rather than overwriting them. A manual reset timestamp survives restart. When an expected reset passes, use an awaiting-confirmation state until a supported refresh or the next ordinary user-requested success establishes recovery; do not issue wasteful model probes.

**Acceptance:** A user can explain a displayed percentage from the saved evidence, distinguish a hypothesis from a reported reset, and view the same history after chat deletion. Missing telemetry or an unknown account anchor stays visibly unknown. Check keyboard access, narrow windows, scrolling, and long model names.

## 5. Low-usage alerts

Wire the existing threshold helper into a main-process notification lifecycle at 20%, 10%, and estimated exhaustion.

Persist alert state by account, pool, window/period, and learning generation. Record thresholds already delivered so refresh, restart, or a small upward fluctuation cannot repeatedly notify. If a single update crosses several thresholds, send one notification for the most urgent newly crossed state and mark the others handled. A new confirmed period permits alerts again.

Every estimated alert names the model and says the percentage is an estimate. Unknown percentages do not trigger low-balance alerts. Keep these alerts separate from provider-reported warnings without duplicating notifications for the same incident. Let the user enable or disable them.

Alerts may suggest waiting for a reset or selecting another eligible provider. They must not enable paid overage, change accounts, override the daily model, or cancel work automatically. Persist the threshold decision and surface a storage failure rather than claiming durable deduplication when the write failed.

**Acceptance:** Each threshold notifies at most once per period across restarts, a 100%-to-0% update produces one useful alert, unknown balances stay quiet, and estimated exhaustion never becomes an execution block.

## Persistence and migration requirements

Version new journal records and validate them on ingestion/import. Preserve existing numeric history, observations, manual readings, daily choices, and learning generations. Mark legacy rows lacking account or counter evidence as legacy/incomplete; do not silently promote them to trustworthy samples.

Persist baseline facts, request events, reset observations, selections/overrides, sample eligibility, estimator snapshots with input sample IDs, and delivered-alert state. This makes past predictions auditable as well as improving future estimates. Keep full versioned JSON export/import and complete CSV summaries. Ordinary chat deletion and connector removal must not delete usage history.

Use opaque local account references and numeric evidence. Do not copy credentials, prompts, source files, or raw authorization logs into the journal. The Google Drive copy of this plan is a static document; it does not enable continuous cloud upload of account history.

## Delivery sequence and verification

| Batch | Deliverable | Required checks |
| --- | --- | --- |
| 1 | Account/pool identity, free-route eligibility, and versioned migration. | Separate-account, free/paid route, legacy-import, and generation tests. |
| 2 | Per-period baselines and normalized request/counter accounting. | Exactly-once, outside-use, incomplete-day, reset-boundary, and exhaustion-classification fixtures. |
| 3 | Daily model setup, trustworthy estimates, and evidence-backed tracker card. | Single/mixed-model periods, cold start, provisional samples, multiple windows, local/UTC dates, restart, and keyboard/scroll checks. |
| 4 | Durable threshold alerts and full prediction history. | Threshold jumps, duplicate suppression, restart, new periods, disabled alerts, storage failure, and no automatic blocking/overage. |

Before each batch, inspect the target branch and preserve unrelated work. After code changes, run `npm run typecheck`, `npm run build`, and the relevant usage/reset/routing tests. Run the full Node suite for shared persistence or routing changes; document any environment restrictions. Verify user-visible changes in a packaged Windows smoke test and validate real account fixtures before claiming live provider coverage.

Push tested changes to the agreed review branch and record the commit plus test results in the implementation notes. Do not report a batch as finished while its acceptance conditions or required checks remain unverified.

## Expansion after OpenCode

Reuse account identity, counter contracts, reset rules, sample evidence, and alert lifecycle for additional providers. Start with Codex and Go's reported windows to validate reconciliation, then add supported account readers or manual/observed adapters incrementally.

For each new provider, establish its real unit, account scope, applicable plan windows, reset anchor, and telemetry reliability first. Daily learning is appropriate only for a verified or explicitly provisional daily allowance; monthly, weekly, hourly, rolling, and one-time grants retain their own rules.
