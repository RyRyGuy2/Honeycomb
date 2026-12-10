# Honeycomb usage limits and reset tracking: implementation plan

**Status:** Proposed implementation; this document does not enable tracking or change provider settings.

**Prepared:** December 4, 2026, America/Los_Angeles.

**Reset reference time:** December 4, 2026 at 9:27:05 PM PST, equivalent to `2026-12-05T05:27:05Z`.

**Scope:** All 20 CLI connectors registered in Honeycomb, manual Freebuff, Microsoft Copilot Windows/Web, and custom API profiles; Huawei CodeArts remains a setup-only catalog entry. A registered connector is not proof of an installed CLI, signed-in account, or eligible plan.

## 1. Intended result

For each connected account and eligible model, Honeycomb should show the percentage remaining, the next reset for every applicable window, how reliable those numbers are, and the model's observed capacity over time. Prefer provider-reported balances. When a provider does not expose a balance, estimate it from recorded consumption and comparable exhausted periods. Save the underlying observations permanently so the estimate improves and remains explainable.

For an unpublished daily pool such as OpenCode free, select one model for that provider's day, record what it consumes during normal work, and learn how much usage is possible before the actual allowance is exhausted. Do not manufacture extra tasks to drain an allowance. Keep daily, weekly, five-hour, monthly, request-rate, and promotional limits separate.

Every card must answer:

- What account, plan, backend, model, and shared pool does this number apply to?
- How much is left in each window: reported, estimated, manually entered, or unknown?
- When is the next reset, in the user's timezone and UTC, and what is the evidence?
- Which window currently prevents work, and when should all blocking windows recover?
- How much has this model delivered per allowance, and how many useful samples support that estimate?
- Is activity outside Honeycomb included, missing, or reconciled through a reported account balance?

## 2. What already exists and what must change

| Existing code | Current behavior | Planned change |
| --- | --- | --- |
| `src/service/connector-quota.ts` | Reads Codex account limits and OpenCode Go's usage API; caches results and returns the tightest applicable percentage. | Preserve both readers; introduce provider capability adapters, persistent observations, explicit reset rules, and account/pool identity. |
| `src/service/usage-ledger.ts` | Saves run totals and Freebuff workflow intervals in `usage-ledger.json`, separately from chat history. | Migrate to a durable event journal with indexed snapshots, window history, model learning, and verified backup/export. |
| `src/service/usage-budgets.ts` | Supports manual, calendar daily, and calendar monthly budgets; estimates from run totals and preserves certain OpenCode exhaustion observations. | Add weekly, anchored session, rolling, billing-cycle, one-time, and unknown rules; retain old budgets as manual configurations. |
| `src/shared/contracts.ts` | Usage reports contain input/output/cached tokens and cost; budgets lack a durable account/pool/window identity. | Add normalized request events, source semantics, rule versions, confidence, reset evidence, and stable scope IDs. |
| `src/shared/provider-usage.ts` | Matches provider/model scopes and groups worker options. | Resolve shared account pools across connectors and backend routes; preserve uncertainty when the sharing scope is unknown. |
| `src/shared/usage-clock.ts` | Records Freebuff active intervals and avoids counting app downtime as proven activity. | Retain activity timing, but separate it from provider-billed hour sessions and model multipliers. |
| `src/renderer/smart.ts` | Displays activity from run/workflow history while budget calculations use the ledger. | Render both totals and allowances from the same durable usage service; deleting chats must not change totals. |
| `src/main/index.ts`, `src/main/preload.cts` | Wire quota calls, run/workflow updates, persistence, and shutdown. | Persist usage updates during runs, expose bounded history queries, flush on shutdown, and restore/reset safely. |

This is an extension of the existing run and quota services, not a second execution engine. A Honeycomb run can contain many model calls: never label run count as provider request count.

## 3. Provider-by-provider tracking and next reset

These are researched defaults, not live account balances. The source links record the basis of each rule; recheck them when an adapter is implemented or provider terms change. Account-reported rules take precedence. Some providers publish a reset cadence without its account anchor, so their next timestamp is honestly unknown until an observation or user entry supplies it.

### 3.1 Reset dates that can be calculated now

These dates are a static snapshot at the reference time above. The application must recalculate them continuously; do not copy these dates into permanent configuration.

| Rule | Next reset in UTC | Next reset in America/Los_Angeles | Applicable examples |
| --- | --- | --- | --- |
| Midnight UTC every day | December 6, 2026, 00:00 UTC | December 5, 2026, 4:00 PM PST | Freecode, Clixad; provisional OpenCode free hypothesis. |
| Local midnight every day | December 5, 2026, 08:00 UTC | December 5, 2026, 12:00 AM PST | Freebuff, when the account uses this local timezone. |
| Monday midnight UTC | December 7, 2026, 00:00 UTC | December 6, 2026, 4:00 PM PST | OpenCode Go weekly pool. |
| First day of next calendar month, midnight UTC | January 1, 2027, 00:00 UTC | December 31, 2026, 4:00 PM PST | GitHub Copilot included monthly AI Credits. |
| Five-hour or seven-day account window | Unknown without account data | Unknown without account data | Codex, Claude, Omi, and relevant Antigravity plans. |
| Billing anniversary or 30-day renewal | Unknown without billing/renewal anchor | Unknown without billing/renewal anchor | OpenCode Go monthly, Alysis, Mistral Vibe, and other account-specific cycles. |

At this reference time it is already December 5 in UTC, even though it is December 4 in California. A midnight-UTC daily reset is therefore December 6 UTC, not December 5 UTC.

### 3.2 Complete connector strategy

| Connector / backend | Allowance and reset rule | Next reset and how Honeycomb should track it | Evidence |
| --- | --- | --- | --- |
| Codex (`codex`) | Account-dependent five-hour and weekly limits; current eligible plans can share usage with ChatGPT. | Read each window's used percentage, duration, and reset epoch through the existing `account/rateLimits/read` adapter; next reset is that reported epoch, currently unknown without account access. Store every limit bucket and only apply buckets relevant to the selected model. | [Reset behavior](https://help-lb.openai.com/en/articles/20001498-how-resets-work-in-codex), [shared allowance](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits). |
| OpenCode free / Zen (`opencode`) | Daily restrictions are community-observed; numeric allowance and account/model/IP scope are not established. Midnight UTC is a hypothesis, not a universal guarantee. | Select one model per hypothesized UTC day; collect tokens and actual requests, limit messages, retry timestamps, and recovery. Provisional next reset: December 6 at 00:00 UTC. Prefer an explicit provider reset over the hypothesis; learn capacity only after quota exhaustion is classified. | [UTC reset reports](https://www.reddit.com/r/opencodeCLI/comments/1wldeus/free_usage_limit_for_opencode_zen/), [DeepSeek limit and recovery reports](https://www.reddit.com/r/opencode/comments/1xcw4h2/free_usage_limited_reached_on_opencode_zen_for/). |
| OpenCode Go (`opencode`, Go backend) | Paid models share five-hour, weekly, and monthly allowances: five-hour window begins on use; weekly resets Monday 00:00 UTC; monthly renews with the paid period. | Use existing authenticated `/inference/go/v1/usage` reader for all three percentages and timestamps. Weekly schedule gives December 7 at 00:00 UTC; five-hour and monthly next resets require account data. Keep Go completely separate from Zen free and other OpenCode backends. | [Official usage API and rules](https://opencode.ai/docs/console/go/). |
| Other OpenCode backends | OpenCode is also a client for third-party APIs, subscriptions, and local models. | Resolve the actual backend/account, use that backend's windows, and avoid inventing an OpenCode-wide daily budget; local models have no hosted allowance unless explicitly configured. Next reset depends on backend. | [Provider configuration](https://opencode.ai/docs/providers). |
| Claude Code (`claude`) | Paid plans generally have five-hour sessions beginning at first use and fixed account-assigned weekly resets; some plans have exceptions or additional model windows. | Consume supported CLI/status or structured usage output when available, otherwise accept manual balance/reset observations and learn per model. Exact next resets require the account's session and weekly anchors. Do not assume a calendar daily pool. | [Official limits](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work). |
| Google Antigravity (`antigravity`) | Free/AI Plus refresh weekly; paid Pro/Ultra have five-hour and weekly entitlements with plan and model-group differences. | Read supported quota/status surfaces if available; preserve separate Gemini and partner-model pools where the account reports them. Otherwise use manual anchors plus learned consumption per group. Exact next reset is account-specific. | [Official plan rules](https://antigravity.google/docs/plans). |
| GitHub Copilot CLI (`github-copilot`) | Included monthly AI Credits reset on the first at 00:00 UTC; model and token cost affect consumption. Legacy premium-request rules must remain explicitly legacy. | Next included-credit reset: January 1, 2027 at 00:00 UTC. Prefer supported account usage reports; calculate token-priced credits only with known applicable prices/discounts and plan allowance. Otherwise show an estimate or manual reading. Keep purchased overage separate. | [Current billing and reset rules](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing). |
| Freecode (`freecode`) | Signed-in daily allowance resets at midnight UTC; guest project trial is nonrenewing and network limits are separate. | Next signed-in reset: December 6 at 00:00 UTC. Honeycomb currently has an interactive-only handoff, so record supported imported/manual readings and reset claims; token-based learning is unavailable unless token telemetry becomes available. Do not renew the guest trial automatically. | [Official usage limits](https://freecode.sh/docs/usage-limits). |
| Freebuff (`freebuff`, manual) | Model-weighted hour sessions, daily hours resetting at local midnight, plus distinct paid monthly bonuses; the account's allowance and multipliers may vary. | Next daily reset in the reference timezone: December 5 at 00:00 PST. Capture account balance, billing session start/end, model multiplier, and bonus renewal. Track active time separately as a local estimate; elapsed active time is not necessarily billed session consumption. Tokens require actual reported data. | [Official plans and session rules](https://freebuff.com/plans). |
| Kilo Code (`kilo`) | Published free gateway limit: 200 requests per hour per IP, with upstream limits possible; this is not a published daily token allowance. | Count actual free model calls across the shared IP scope as far as observable; use `Retry-After` or provider timestamps. Hour-boundary versus rolling reset mechanics need confirmation; until then show an estimated recovery interval, not a fabricated top-of-hour reset. Learn tokens per request separately. | [Official rate limits](https://kilo.ai/docs/getting-started/rate-limits-and-costs). |
| Kiro CLI (`kiro`) | Monthly plan credits, including 50 on Free, renewing at the next billing cycle; trial/add-on credits have separate expiration rules. | Obtain cycle/reset and remaining credits from supported account output or manual observation. Use a confirmed calendar-month rule only after the account's billing cycle is verified; otherwise next timestamp is unknown. Learn model credit consumption without merging plan and expiring bonus balances. | [Billing and credit reset](https://kiro.dev/docs/billing/), [plans](https://kiro.dev/pricing/). |
| CodeBuddy Code (`codebuddy`) | Free includes 100 monthly credits; base, bonus, top-up, and shared team credits have different validity and allocation rules. | Use supported balance readings or user-entered credits and expiry dates; reconcile shared product usage. Next monthly reset requires the actual issuance/billing timestamp, not an assumed UTC midnight. Learn credits per model call or token mix. | [Pricing](https://www.codebuddy.ai/pricing/), [credit rules](https://www.codebuddy.ai/docs/ide/Account/credits). |
| Junie CLI (`junie`) | Junie Lite publishes no numeric quota or scheduled refill; underlying capacity limits can stop requests. | Show next reset as unknown or use a returned retry timestamp. Record capacity incidents separately from personal quota exhaustion. Learn observed throughput and completed work, but do not manufacture a daily percentage from a transient capacity error. Published Lite availability statements also require rechecking. | [Junie Lite limits](https://junie.jetbrains.com/docs/junie-lite.html). |
| Cline CLI (`cline`) | Rotating free promotions have limited quotas; community reports indicate daily per-model limits, while the official page does not establish one universal timezone. | Prefer SDK/CLI limit cards and returned reset timestamps. Otherwise learn per-promotion/model/window with a provisional daily rule only when evidence supports it. Exact next reset remains unknown until reported or observed. | [Official free promotions](https://docs.cline.bot/getting-started/free-models), [community daily-limit evidence](https://github.com/mvalentsev/awesome-free-ai-coding/blob/main/providers/cline.md). |
| Darce (`darce`) | Free resets every 24 hours from first use; Builder/Power reset every seven days; consumption reflects model cost. | Use dashboard or supported CLI allowance and reset output. If unavailable, record first-use/renewal anchor and learn a shared cost-weighted pool. Next reset is anchor plus 24 hours or seven days, currently unknown. | [Official plans and reset FAQ](https://darce.dev/pricing). |
| Cursor / Grok Build (`cursor`) | Current paid X subscription usage has a shared weekly Grok Build pool; legacy plans and free access follow different entitlements. | Identify the account's actual product generation and plan, capture its dashboard reset, and connect shared Grok surfaces to that pool. Next timestamp is account-specific. Preserve legacy monthly rules only for verified legacy accounts. | [Current usage rules](https://grok.com/help/models-and-usage/usage-limits). |
| Devin CLI (`devin`) | Current Pro allowances refresh daily and weekly; Max refreshes weekly; Teams uses shared on-demand credits, with Free and enterprise behavior requiring separate account confirmation. | Capture supported usage reports, CLI limit logs, or manual readings, and confirm CLI eligibility. Exact next timestamps require account anchors. Record free-model restrictions and linked ChatGPT allowance separately when applicable. | [Official plan reset FAQ](https://devin.ai/pricing), [usage surfaces](https://docs.devin.ai/desktop/accounts/usage). |
| Mistral Vibe (`vibe`) | Free mode includes a monthly Vibe allowance; generic API keys and paid overage have different rules. | Record the Vibe plan's remaining allowance and renewal timestamp using supported surfaces or manual input. Next reset is unknown without the cycle anchor. Track API rate limits separately from included Vibe allowance. | [Official usage and limits](https://docs.mistral.ai/admin/billing-usage/usage-limits/). |
| Omi CLI (`omi`) | Third-party descriptions report five-hour and weekly usage windows; the official site could not be read during research. | Validate `omi usage` output and capture percentages plus reset timestamps before shipping a parser. Until validated, use manual observations and mark the cadence provisional; exact next reset is unknown. | [Product announcement](https://www.producthunt.com/products/omi-cli?launch=omi-cli), [usage description](https://www.aifly.tools/en/omi-cli), [official site to verify](https://cli.builditomi.com/). |
| Alysis Code (`alysis`) | Free gets 50 credits every 30 days; paid plans additionally document rolling five-hour and seven-day caps of 20% and 40%. | Capture remaining credits, renewal anchor, and timestamped debit events. Next renewal is the account anchor plus 30 days. Rolling recovery follows old debits leaving each lookback window; do not treat it as one universal weekly midnight reset. Free short-window behavior needs account verification. | [Official plan announcement](https://www.alysisai.com/news/alysis-code-paid-plans). |
| Clixad (`clixad`) | Budget models share 60,000 daily free credits, resetting 00:00 UTC, inside a service-wide daily pool; earned/purchased credits do not expire. | Next daily reset: December 6 at 00:00 UTC. Read supported `/wallet`/status output or manual balances; use model credit rates when available. A global shortage must not train the personal-capacity estimate. | [Official credits and free limit](https://clixad.io/docs/credits/). |
| Hermes Agent (`hermes`) | Quota belongs to its selected backend; `nous/welcome` is a one-time onboarding offer rather than a daily refill. | Resolve backend and account for every run. When routed to Nous, link to the same pool as the `nous` connector; other backends inherit their own rules. A depleted one-time welcome allowance has no scheduled reset. | [Setup and welcome model](https://hermes-agent.nousresearch.com/docs/getting-started/quickstart). |
| Nous Portal via Hermes (`nous`) | A Nous subscription covers routed model/tool usage; no universal daily reset was verified, and the repository's linked Nemotron free offer was date-limited. | Import supported portal subscription/usage information or manual balances; next reset remains unknown until the plan supplies it. Share the verified account pool with Hermes and keep tool charges distinguishable from model inference. Do not assume an old free promotion is active. | [Portal integration](https://hermes-agent.nousresearch.com/docs/integrations/nous-portal), [dated promotion](https://hermes-agent.nousresearch.com/docs/guides/run-nemotron-3-ultra-free). |
| Microsoft Copilot Windows (`windows-copilot`) | Personal/organizational account and feature limits differ; no universal reset schedule or total token allowance was verified. | Track explicit limit messages and displayed recovery times, with imported/manual usage observations when needed. Link to Copilot Web's pool only when account and quota scope are verified. Next reset is unknown until reported. | [Microsoft account/product distinctions](https://support.microsoft.com/en-us/microsoft-365-copilot/what-s-the-difference-between-microsoft-copilot-free-and-copilot-in-microsoft-365). |
| Microsoft Copilot Web (`copilot-web`) | Same account/feature-dependent situation; community reports of daily limits are not a universal documented UTC rule. | Record the displayed reset timestamp and observations; estimate per verified feature/pool where measurable. Keep a null percentage if total capacity or consumption is missing. Next reset is unknown until reported. | [Community limit reports](https://www.reddit.com/r/Copilot/comments/1y8urcf/whats_up_with_the_free_web_copilot_and_usage/), [Microsoft overview](https://support.microsoft.com/en-us/microsoft-365-copilot/what-s-the-difference-between-microsoft-copilot-free-and-copilot-in-microsoft-365). |
| Custom API profiles (`chat:*`) | Limits belong to the configured backend/account: prepaid balance, spending cap, request/token throughput, subscription, or local inference. | Let the backend adapter or user define the unit, scope, rule, and anchor; collect standard usage and rate-limit headers when available. Local inference defaults to no hosted quota, and prepaid balances default to no automatic refill. Next reset is backend-specific or not applicable. | Repository-defined profile support; use the configured backend's documentation during setup. |
| Huawei CodeArts (`huawei`, setup only) | Catalog guidance exists, but no runnable provider or telemetry integration is registered. | Show setup-only status and unknown balance/reset; add tracking only after an execution adapter and account entitlement are verified. | Repository connector registration and setup catalog. |

An upstream model brand is not an account identity: DeepSeek through OpenCode, Kilo, and Clixad must not share one allowance merely because the model name matches.

## 4. Reset engine

Represent reset rules explicitly rather than inferring them from labels:

| Rule kind | Computation | Example |
| --- | --- | --- |
| Provider timestamp | Use the reported timestamp and keep the observation time/source. | Codex limit window, Go API. |
| Calendar | Compute the next local date boundary in an explicit IANA timezone, with optional weekday/day-of-month. | UTC midnight, local midnight, Monday UTC, first of month. |
| Anchored fixed window | `anchor + (floor((now - anchor) / duration) + 1) * duration`, provided `now >= anchor`; handle future anchors separately. | Darce free daily cycle, anchored weekly cycle. |
| Session from first use | Window starts on first qualifying request; do not start it when the app opens or polls. | Applicable five-hour subscription session. |
| Rolling lookback | Sum debits whose timestamps fall in `(now - duration, now]`; release each debit at `debit.time + duration`. | Published rolling five-hour/seven-day limits. |
| Billing cycle | Use reported renewal and provider billing rules, distinguishing calendar months from fixed 30-day periods. | Monthly subscription allowance. |
| One-time / expiry | No automatic refill; track separate expiration if applicable. | Trial grant, welcome access, purchased credits. |
| Unknown | Preserve observations and a possible recovery interval without inventing a schedule. | Unpublished quota. |

Persist `nextResetAt`, `nextReleaseAt`, `fullRefillAt`, `resetSource`, `resetConfidence`, `lastConfirmedAt`, `ruleVersion`, and an optional `recoveryInterval`. A rolling pool can begin recovering before it is fully refilled; label both events correctly. If request costs vary, next release is not a guarantee that a particular task will fit.

When multiple windows apply, show all of them. The headline percentage is the minimum of known applicable percentages, accompanied by an incomplete warning if another window is unknown. The earliest reset is informative; the estimated time a blocked model becomes usable is the latest recovery among all blocking windows, provided every blocking recovery is known. Otherwise show "Recovery time unknown" and the individual known reset times.

At a boundary, close the old period, open the new period, and retain both. A predicted reset moves an exhausted estimate to "Expected reset passed; awaiting confirmation", not "Provider confirmed 100%". Confirm with a supported usage refresh or the next user-requested successful call. Record recovery between the last failed call and first successful call as an interval, not an exact observed reset instant.

Store UTC instants and the rule's timezone, and use calendar arithmetic for daylight-saving changes. A timezone display change must not alter account reset anchors. Detect clock jumps/suspend-resume, recompute countdowns, and keep elapsed task timing separate from wall-clock scheduling. Preserve provider-granted resets, purchased resets, and manual corrections as distinct events.

## 5. Percentages and source reconciliation

Use four visible percentage states: **Reported**, **Estimated**, **Manual**, and **Unknown**. "Unavailable" and "No hosted quota" are separate availability states, not automatically 0% or 100%.

```text
reported remaining % = clamp(100 - reported used %, 0, 100)
balance remaining %  = clamp(100 * remaining units / total units, 0, 100)
learned remaining %  = clamp(100 * (estimated capacity - observed usage) / estimated capacity, 0, 100)
```

Only evaluate a formula when its denominator, scope, period, and consumption are known. Missing telemetry is null, not zero. If only some usage is recorded, show "At most X% remaining from observed usage" or "Incomplete usage" rather than an exact-looking available allowance. Manual balances retain their entry time and author/source.

A fresh account balance anchors the pool and includes whatever external usage the provider counted. Apply only local debits known to be after that observation's usage cutoff. If the cutoff is uncertain or the account report is delayed, show the reported value as of its timestamp and any pending local usage separately; do not blindly subtract the same usage again. External usage inferred from reconciliation is unattributed pool usage, not model-specific work.

When several connectors observe one account pool, deduplicate by canonical account, backend, pool, request, and window identity. Retain connector-level attribution for history. Fresh structured account data wins over a learned guess, but conflicting evidence remains in the journal. Keep the existing five-minute cache as an initial policy, with request coalescing, bounded retries, backoff, stale markers, and refresh after a limit or reset. Never make model requests solely to poll a balance.

## 6. Learn capacity and model efficiency

### 6.1 One model per provider day

For daily pools without a reported capacity, persist a `DailyModelSelection` keyed by canonical account, pool, rule version, and period ID. The first selected eligible model becomes that day's model and survives restarts. For OpenCode free the initial hypothesis is the UTC day; a reported reset can revise the rule without rewriting past observations.

Route new tasks in that pool to the chosen model. A user can override the selection, but the period becomes mixed-model and is excluded from the simple per-model token-capacity average. This restriction applies to that pool, not every provider in the app. At the next confirmed or configured boundary, permit a new choice; default to keeping the current model. A consumed allowance blocks that pool until recovery, while another independently eligible provider can still be selected under existing routing settings.

### 6.2 Eligible learning samples

A complete capacity sample needs a known start baseline, a stable account/plan/model/promotion generation, complete usage telemetry, and a confirmed personal quota exhaustion before the next reset. Record the unreported final request as uncertainty if necessary. Tag days with external usage, mid-period tracking, mixed models, bonus grants, unknown input/output semantics, or a competing shorter-window limit as incomplete or censored.

Classify failures as `quota_exhausted`, `request_rate_limited`, `capacity_unavailable`, `billing_or_auth`, `task_timeout`, `cancelled`, or `unknown`. HTTP 429 alone is insufficient evidence of a daily token limit. Global shortages, overload, local timeouts, and exhausted shorter windows must not train daily capacity. An ordinary day ending without a limit is a lower-bound sample; save it, but do not average it as total capacity.

### 6.3 Initial estimator

For one model and one comparable pool generation, take the arithmetic mean of the most recent 14 eligible exhausted periods, with samples no older than 60 days. These are proposed product defaults, not provider rules. Preserve all older observations in storage. Show sample count, dates, min/max observed capacities, and token-report coverage. Start with one sample as provisional; at three or more comparable samples enable the ordinary estimated percentage. With none, show consumed usage and "Learning capacity".

```text
capacity = sum(eligible period consumption) / eligible period count
remaining units = max(0, capacity - current period consumption)
remaining % = clamp(100 * remaining units / capacity, 0, 100)
```

Use a lower observed capacity for an optional conservative planning percentage, displayed separately from the mean. Confidence depends on sample count, variability, age, completeness, and external usage; min/max is an empirical range, not a statistical confidence interval. If actual usage exceeds the average without exhausting, keep the percentage at 0% estimated and say "Exceeded learned capacity; provider still working"; never fabricate an exhaustion event or hard-block solely on that estimate.

**Illustrative example, not a measured provider limit:** DeepSeek V4.1 Flash delivers 1.8M, 2.1M, and 2.0M tokens in three comparable fully observed exhausted days, giving a mean of 1.967M; with 600K consumed today the estimate is about 69% remaining, labelled "Estimated, 3 exhausted days, observed range 1.8M-2.1M".

Track requests alongside tokens. If repeat observations support a request-count cap rather than a token cap, use requests as the capacity unit and continue showing tokens as throughput. Preserve input, output, cache read/write, and reported reasoning counts separately where available; do not add a cached subset twice or assume equal quota cost for every token class.

### 6.4 Learn what each model delivers

Store per-model input/output/cache tokens, actual requests, credits or USD where reported, completed/failed/interrupted tasks, active generation time, and period capacity. Expose average tokens and completed tasks per 1% of a pool, credits per million tokens, and ordinary tokens per task only where the necessary units are present.

Use published credit/cost weights when known. For reported percentage windows, learn empirical burn rates only from isolated model intervals with aligned before/after quota readings, no reset/top-up, adequate percentage precision, and no concurrent or external usage. Later, mixed-model cost fitting can be added with sufficient evidence; the first release excludes mixed periods from simple capacity estimates. Auto-routed models with unknown actual identity remain "Auto / model unconfirmed".

Task completion measures throughput, not code quality. Do not claim one model is better merely because it completed more small tasks. Keep model revisions, effort levels, route changes, cache behavior, promotions, and plan changes in separate learning generations when they materially alter consumption. Learn drift from backtesting predicted versus actual exhaustion, start a new generation when needed, and preserve the old estimate and its samples.

## 7. Durable data model and persistence

The main process owns ingestion, normalization, account resolution, learning, and storage. The renderer queries projections; it must not be the source of historical truth.

| Record | Required content |
| --- | --- |
| `AccountScope` | Stable local account ID, connector/profile references, backend/product, plan generation, and verified shared-pool links; no credentials. |
| `QuotaRuleVersion` | Pool ID, unit, model scope, rule kind, timezone, duration/anchor, allowance, evidence URL, checked date, and confidence. |
| `UsageEvent` | Unique event/idempotency ID, run/attempt/request identity, sequence, observed/provider timestamps, actual model/effort, metrics, cumulative-versus-delta semantics, and completeness. |
| `QuotaObservation` | Account/window ID, used or remaining units/percent, total if reported, reset timestamp, provider usage cutoff, source, and stale/error state. |
| `LimitIncident` | Failure classification, scope, retry/reset evidence, last failure, first recovery, and whether the incident can train capacity. |
| `PeriodSummary` | Start/end, debits, totals, external/unattributed usage, baseline quality, exhaustion outcome, completeness, and rule generation. |
| `ModelCapacitySample` | Period/model references, capacity unit/value or lower bound, eligibility, exclusion reason, and estimator generation. |
| `ModelEstimateSnapshot` | Mean, sample IDs/count, range, coverage/confidence, estimator version, and generation time. |
| `DailyModelSelection` | Pool/period, selected model, selection timestamp, override history, and mixed-model marker. |
| `AdjustmentEvent` | Manual correction, claimed/purchased/provider reset, plan migration, grant, expiry, or refund, with provenance. |

Use a versioned SQLite database under Electron `userData` for transactional writes and indexed history, after confirming a packaged Windows-compatible SQLite driver/runtime at implementation time. Keep a storage interface so projections and collectors do not depend on a driver. Retain source events and observations indefinitely by default; build daily/monthly summaries and indexes for fast display rather than deleting old evidence.

Apply event insertion, deduplication, and projection updates in one transaction. Persist normalized usage during a run, not just at start/end. Deduplicate replayed stream events and account for a provider's cumulative counter baseline; a thread-lifetime total cannot be treated as a per-run delta. Preserve billable usage from failed, retried, cancelled, coordinator, worker, graph, and workflow attempts exactly once. Never count both a workflow aggregate and its already-recorded child runs.

Attribute streaming deltas to their timestamps for reset-boundary calculations. If a run has only a final total and spans a boundary, retain the original total with an uncertain period allocation; do not invent a precise split. Close or mark interrupted local timers on restart and do not charge downtime as proven usage.

Migration must copy and retain `usage-ledger.json`, import with stable IDs, and be idempotent. Old records lacking account identity or detailed counters become legacy/unassigned history and may be used for display, but not promoted to complete learning samples. Compare imported totals before cutover. On corrupt/failed migration, preserve the source and disable dependent estimates rather than starting from a fictitious full allowance.

Keep rotating verified backups and a full versioned JSON/JSONL export/import containing rules, observations, raw numeric events, history, corrections, and learning generations. Add CSV summaries for analysis. Recovery must replay the same totals. Document storage growth and offer explicit retention controls/export-before-prune; no silent expiry of learning history. Deleting a chat or removing a connector does not delete its usage history. Factory reset or an explicit clear-usage action must identify this data and respect the user's chosen deletion scope.

Do not retain prompts, source files, raw credentials, authorization headers, or full CLI logs in the usage store. Redact diagnostic snippets and use opaque local account IDs. The requested Google Drive upload is this static plan only; continuous cloud sync of account usage is a separate future feature.

## 8. Interface and routing behavior

Add a concise account overview, followed by provider cards with one bar per applicable window. Each bar shows source, unit, remaining percentage, reset/recovery countdown, exact local/UTC timestamp, and last checked time. Show shared-pool membership once and model-specific exceptions below it. Sort blocked/low pools first without losing a stable user-selected order.

Expand a card for the daily model selection, consumption breakdown, sample history, average capacity, observed range, confidence, and learning exclusions. Provide date range, account, provider/backend, model, plan generation, and unit filters. Add daily/monthly trends, limit/recovery timeline, manual balance/reset correction, source links, and export. All activity and budgets read the same usage projections.

Learned capacity warnings use 20%, 10%, and estimated exhaustion as proposed defaults, with one notification per threshold per window. Provider-confirmed exhaustion can block the affected scope under existing routing policy; a learned estimate alone is advisory. Unknown or stale quotas remain visibly uncertain and cannot establish that a provider is free or eligible. Keep paid overage subject to the existing explicit setting. Do not switch models inside the daily learning pool without recording the override.

## 9. Implementation sequence

| Phase | Work | Exit condition |
| --- | --- | --- |
| 1. Reliable collection and storage | Add account/pool IDs, normalized usage events and error classifications, transactional persistence, legacy migration, bounded IPC history queries, export/restore. | Restart, retry, chat deletion, and workflow aggregation preserve exactly-once totals; raw historical evidence survives. |
| 2. Reset engine and reported quotas | Implement all rule kinds, persistent Codex/Go observations, timezone-aware countdowns, account reconciliation, and multi-window recovery. | Reported values and known schedules display accurately; unknown anchors stay unknown; reset boundaries retain old periods. |
| 3. OpenCode daily learning | Add persisted model choice, normal-work samples, eligibility rules, mean/range estimates, request-versus-token checks, and drift generations. | The illustrated learning scenario works from recorded fixtures without mislearning from rate errors, mixed days, or partial periods. |
| 4. Provider coverage | Implement and fixture-test supported CLI/status readers incrementally; otherwise ship explicit manual/observed adapters for every matrix row. | Every registered connector has a declared strategy, telemetry capability, source, and honest next-reset state. |
| 5. History and model analysis | Build card/history views, per-model efficiency, warnings, filters, conservative estimates, and backup/restore UI. | Users can explain a percentage from its observations and compare capacity over months without losing prior generations. |

## 10. Acceptance and verification

- Registry coverage includes every CLI ID, Freebuff, both Microsoft Copilot surfaces, custom profiles, and the setup-only Huawei state; newly added connectors fail a coverage check until given a strategy.
- Time fixtures reproduce every date in section 3.1 and handle UTC/local rollover, daylight-saving transitions, leap years, short months, Monday boundaries, 30-day renewals, idle session starts, clock jumps, and multi-day offline recovery.
- Codex five-hour/weekly windows and Go five-hour/weekly/monthly windows remain independent; resetting one does not refill the others.
- Rolling-limit fixtures release debits at their real expiry and distinguish first recovery from full refill; a persistent longer window can still block work.
- A missing allowance, missing token counter, unknown model identity, unknown billing anchor, or inaccessible CLI status yields an explicit unknown/incomplete state, never a default full balance.
- Learning fixtures verify single-model days, partial-day lower bounds, confirmed exhaustion, competing limits, shared IP/global limits, external usage, grants, overrides, promotions, and generation changes.
- Duplicate/cumulative stream events, provider-session baselines, retries, concurrent agents, delayed events, failed attempts, and workflow parent totals do not inflate or erase usage.
- Account reconciliation does not subtract usage already included in a reported percentage; mismatched cutoffs remain visible uncertainty.
- Learning remains auditable after chat deletion, connector removal, app restart, migration replay, backup recovery, and export/import; estimates retain the sample IDs used to calculate them.
- UI checks cover long provider lists, scrolling, keyboard access, source/confidence labels, local and UTC timestamps, history pagination, and stale/offline indicators.
- Run `npm run typecheck`, relevant Node tests for quotas/budgets/ledger/provider parsing, then the complete test suite for shared run/persistence changes; verify packaged Windows behavior for the selected database driver.

## 11. Decisions fixed by this plan and evidence still needed

Proceed with persistent shared-account pools, one-model-per-day learning for unpublished daily allowances, separate percentages for simultaneous windows, an initial 14-sample mean, indefinite historical retention, and advisory estimated exhaustion. Prefer structured account data, then complete observed estimates, then manual configuration; retain independent provenance for each.

Implementation still needs real account fixtures for exact reset anchors and supported status-output formats, confirmation of OpenCode free's scope and midnight-UTC hypothesis, Kilo's hourly boundary semantics, Omi's official CLI output, Cline's promotion reset metadata, and actual Freebuff billed-session behavior. These gaps do not prevent coverage: the adapter must expose an unknown or manual state until evidence exists, and the application must never invent a published limit to fill the gap.
