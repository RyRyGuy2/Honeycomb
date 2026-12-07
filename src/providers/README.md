**Current Connectors**
OpenCode
Codex

**Easy Connectors (sorted by difficulty)** 
GitHub Copilot CLI
Claude Code
Gemini CLI
Cursor CLI
Amp
Factory Droid
Goose
Qwen Code
Aider
Codebuff (SDK only, paid)
Cline CLI
Crush
Kilo Code

**Hard Connectors**
Freebuff (not feasible, no headless mode) (I really want this one)

**Research candidate: Huawei CodeArts Agent (码道)**

Not implemented. Its documented headless command is `codearts run "task"`, with `--model` and `--format json`. Windows is supported. CLI authentication uses Huawei Cloud access keys (`CODEARTS_CLI_AK` and `CODEARTS_CLI_SK`); browser authorization is documented for interactive TUI mode only. Never put these credentials in committed config or command arguments.

The current personal Experience plan costs ¥0/month, has zero base monthly credits, and advertises 50 daily gift credits. The detailed daily-credit offer requires manual claiming, expires credits that day, and currently ends December 31, 2026. Do not assume that this is a permanent, automatically replenishing headless allowance. Account/region eligibility and whether claimed credits apply to headless CLI remain unverified in a live account. Older references to 500 monthly credits or unlimited tokens do not describe the current personal plan.

Checked December 4, 2026: [CLI commands](https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0034.html) · [CLI authentication](https://support.huaweicloud.com/intl/zh-cn/usermanual-cli/codeartsagent_cli_0026.html) · [Current pricing](https://codearts.huaweicloud.com/pricing) · [Daily-credit offer](https://support.huaweicloud.com/offers-codeartsagent/codeartsagent_offers_0004.html).

**Hermes Agent**

Hermes supports headless editing via `hermes chat --query-file - --oneshot`, and Honeycomb limits its worker to the file and terminal toolsets. Install it from the [official guide](https://hermes-agent.nousresearch.com/docs/getting-started/installation), then run `hermes setup` from Quick setup. Its free welcome model is a limited onboarding offer; other configured providers have their own terms and may share quotas with other connectors.

**Additional free headless connectors**

Checked December 4, 2026. Honeycomb includes adapters for these four products; they have not been tested with signed-in accounts. Mistral Vibe, Omi and Alysis are editing workers; Clixad supports read-only review and chat. Published allowances are not measured balances or guarantees of continuous capacity. Each must respect its own account limits; separate CLI software does not imply a separate inference allowance.

| Candidate | Published free hosted allowance | Supported noninteractive interface and limitations |
| --- | --- | --- |
| Mistral Vibe CLI | Free mode includes a monthly Vibe allowance. Use the special key from Code → Vibe CLI; a generic Studio API key does not include free API calls. | `vibe --prompt "task"`, `--prompt-file`, or `-p` with stdin; text, JSON, or streaming output. Approval-required tools are denied unless explicitly authorized. [Free usage](https://docs.mistral.ai/admin/billing-usage/usage-limits/) · [Free-compatible automation key](https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli) · [Programmatic mode](https://github.com/mistralai/mistral-vibe/blob/main/docs/programmatic-mode.md) |
| Omi CLI / BuildItOmi | Current unified Free plan is $0/month with limited included CLI usage and no card required. CLI docs describe five-hour and weekly limits; no fixed prompt count is assumed. | `omi -p "task"`, stdin context, `--output-format json`; scoped edit/command approvals. The unified pricing and older CLI account wording differ; confirm the actual account allowance. [CLI docs](https://cli.builditomi.com/docs) · [Pricing](https://cli.builditomi.com/pricing) |
| Alysis Code | Published pricing offers 50 credits per 30 days, with 10-credit five-hour and 25-credit weekly limits; no card required. | Bounded one-shot `alysis run --mode readonly "task"` or `alysis run --mode review "task"`; review mode can propose changes and may require approvals. Validate the editing approval flow before an unattended adapter. [Pricing](https://alysiscode.com/pricing) · [Official quickstart](https://github.com/AlysisAi/AlysisCode/blob/main/docs/quickstart.md) |
| Clixad | Budget models receive a daily allowance of 60,000 credits, resetting at 00:00 UTC. Credits are provider-specific, not tokens or prompt counts. | **Read-only headless only:** `clixad -p "task"` refuses edits, shell commands, and MCP tools; `clixad ask "prompt"` has no tools. Could serve as reviewer/coordinator, not an unattended editing worker. Early beta; new accounts may be waitlisted. [Free allowance](https://clixad.io/docs/faq/) · [Headless commands](https://clixad.io/docs/commands/) · [Access status](https://github.com/clixad/cli) |

Rejected as additional free headless pools: Autohand's free plan excludes headless/CI execution ([plan comparison](https://docs.autohand.ai/getting-started/plans-and-pricing)); Warp Free includes no bundled agent inference ([FAQ](https://docs.warp.dev/support-and-community/plans-and-billing/pricing-faqs)); FreePi's documented CLI does not expose the underlying Pi headless flags ([CLI reference](https://freepi.ai/docs/commands-and-flags)). These are distinct from open-source agents run with separately supplied free API keys or local models.

