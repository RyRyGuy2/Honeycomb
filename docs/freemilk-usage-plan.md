# FreeMilk live usage: plan for the non-Antigravity providers

**Task:** [freemilk-live-usage-prompt.md](freemilk-live-usage-prompt.md), handed off at `cd1a8f4` on `dev`.

**Outcome of this plan:** No live reader is added yet. The three priority connectors (GitHub Copilot CLI, Claude Code, Kiro CLI) have no first-party, read-only, non-interactive command that returns an account's remaining allowance. The handoff says to leave such providers unavailable or manual and explain why, so the registry keeps them that way until one passes the gate in section 2.

Related design: [usage-limit-tracking-plan.md](usage-limit-tracking-plan.md), [usage-tracking.md](usage-tracking.md), [usage-tracking-next-plan.md](usage-tracking-next-plan.md).

## 1. What was checked

Sources were the first-party pages below, read on this planning pass. No CLI was run: this environment has no shell, so installed `--help` output is not verified for any provider.

| Provider | Source read | What it says about allowance | Non-interactive account read? |
| --- | --- | --- | --- |
| GitHub Copilot CLI | [Usage-based billing for individuals](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing); [CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) | Monthly AI credits (base plus flex), reset at 00:00 UTC on the first of each month. The allowance is shown on the usage dashboard. | No. `/usage` shows session metrics and `/limits` sets a per-response cap, both as interactive slash commands. The listed `copilot` subcommands (`config`, `instruction`, `lsp`, `mcp`, `plugin`, `skill`, and others) include no account quota. |
| Claude Code | [Customize your status line](https://code.claude.com/docs/en/statusline); [How do usage and length limits work?](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work) | Five-hour session from first message, plus a weekly window at an account-assigned reset. `rate_limits.five_hour` and `rate_limits.seven_day` give `used_percentage` (0 to 100) and `resets_at` (epoch seconds), for claude.ai Pro, Max and Ultra. | Not as a command. The data reaches a user-configured `statusLine` script on stdin, only inside an interactive session and only after the first API response. Honeycomb does not run interactive Claude sessions. |
| Kiro CLI | [Billing](https://kiro.dev/docs/billing/); [CLI](https://kiro.dev/docs/cli/); [Chat](https://kiro.dev/docs/cli/chat/) | Tier credits (Free 50, Pro 1,000, Pro+ 2,000, Pro Max 5,000, Power 10,000) renew at the start of the next billing cycle. Trial credits expire 12 months after receipt. Upgrades are prorated by the second, so the cycle is account-specific. | Not found. The pages read list chat slash commands (`/context`, `/chat`) and no balance or usage command. The headless and settings pages were not read. |

## 2. Gate for any live reader

A provider gets a live reader only when all of the following hold. Otherwise it stays `manual-or-observed` with its published or account-specific schedule.

1. A first-party page names a read-only command or endpoint that returns the account's allowance, not one session's metrics.
2. It runs without a TUI, a login prompt, or a model request. Using it must not spend allowance.
3. The installed CLI's help lists it, and its version is checked the same way `parseVersion` already checks the other adapters.
4. A redacted real response, or a documented example from the vendor, is saved as a fixture. Units (percent or credits) and reset semantics (epoch seconds, ISO time, or a window duration) must be stated.
5. Missing, malformed, or signed-out output yields no window rather than a full or empty balance.

None of the three providers passes gate 1 today. Claude passes gates 2 to 5 for its documented fields only through a statusLine feed, which section 3 covers.

## 3. Per-provider decision

**GitHub Copilot CLI.** Keep the existing `github-copilot:monthly` schedule (the 1st at 00:00 UTC is published). Show the balance as manual. No reader: there is no non-interactive allowance command. Revisit if a `copilot` subcommand that prints credits is documented.

**Claude Code.** No reader now. The documented fields are a good parser target, but the only delivery path is a `statusLine` command that Honeycomb would have to write into the user's Claude settings, and that only fires in interactive sessions. That changes user configuration, which the handoff forbids without the owner's decision. Parser shape, if approved later: `five_hour` maps to `claude:session` and `seven_day` to `claude:weekly`, with `used_percentage` converted to remaining and `resets_at` multiplied by 1000 to milliseconds. Absent or null fields yield no window. The status line can be silent until the first response, so the card must show checked time and stale state.

**Kiro CLI.** No reader. The billing rules are published, but the cycle anchor is account-specific, so the next reset stays unknown without account data. Keep `kiro:monthly` as account-specific and manual.

## 4. Implementation when a provider passes the gate

Touch only these places, so the change stays small beside the Antigravity work:

- **New module** `src/service/<provider>-quota.ts`, following `codexQuotaWindows` and `openCodeGoQuotaWindows` in `src/service/connector-quota.ts`: a pure parser that returns `QuotaWindow[]`, plus a reader that uses `checkProvider` and `providerEnvironment`, a timeout, and `AbortSignal`. Signed-out or 401/403 returns `[]`.
- **`src/service/connector-quota.ts`**: one entry in the `read` selector in `createConnectorQuotas`. Caching, the 30-second retry gap, stale fallback and in-flight coalescing already apply to any connector given a reader.
- **`src/shared/quota-registry.ts`**: set the provider's `telemetry` to `account-api` and add `reportedKey` to the window that the reader supersedes, so the schedule is hidden while the reported value is present.
- **Docs**: update the row in `docs/usage-tracking.md` with the source, units and verification status.

Shared-file overlap with the Antigravity change is limited to the `read` selector and the registry's strategy entries. Rebase after its commit lands, and do not edit its files.

## 5. Tests when a reader lands

Add to `test/connector-quota.test.mjs`, using the existing pattern of importing from `dist`:

- Supported response: remaining percentage, label and window id.
- Malformed response: non-numeric, negative, missing, and null fields produce no window.
- Reset: an epoch-seconds value becomes milliseconds; an absent value stays undefined and is not guessed.
- Scope: `quotaApplies` and `remainingPercent` only apply the window to models the provider covers.
- Failure: a thrown reader with a previous good result returns `stale`; with none, `unavailable`.
- Signed out: `[]` leads to `unavailable`, never to a full balance.

The registry coverage test in `test/reset-rules.test.mjs` must keep passing.

## 6. Verification

For any code change: `npm run typecheck`, `npm run build`, and `node --test test/connector-quota.test.mjs test/reset-rules.test.mjs test/usage-learning.test.mjs`. Shared quota or registry changes also need the full Node suite. A live read is only possible with a signed-in account, run by the owner, and is not claimed by this plan.

## 7. Open items

- **Installed CLI help.** Run `copilot --help`, `kiro-cli --help` and `claude --help` on a machine with each CLI installed, and record whether any lists a read-only quota command. This plan cannot check that from here.
- **Claude statusLine bridge.** Decide whether Honeycomb may ask for a per-invocation settings file or write a `statusLine` command, given that it only fires in interactive sessions.
- **Kiro headless and settings pages.** Not read; check them before closing Kiro as having no read path.
- **Antigravity.** Out of scope here. Its `agy usage --json` work is being done separately.
