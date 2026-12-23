# Provider account terms

**Date checked:** 15 December 2026  
**Scope:** Public account and service terms for every provider behind a Honeycomb connector or chat
connection. The focus is what the terms say about (a) Honeycomb's local runtime and MCP server
driving a signed-in account and (b) a local OpenAI-compatible endpoint that puts Codex in front of
the same provider accounts.

> This is a factual summary of public vendor documents, not legal advice. Terms change and vary by
> plan, region, organization and account age. Read the linked source before relying on it. A blank
> or "unclear" answer is not permission. Some pages are dynamic, undated or were partly unreadable;
> see [Review gaps](#review-gaps).
>
> Microsoft Copilot for Windows and Copilot Web were removed from Honeycomb on 15 December 2026
> after this review: consumer Copilot terms prohibit bots and other programs from accessing
> Copilot. This summary covers the connectors in the app.

## How to read the tables

- **Yes / documented:** the vendor's official terms or docs expressly support this use.
- **No / restricted:** the terms prohibit it, or the service provides no supported interface.
- **Unclear:** the documents do not address it or conflict.
- **N/A:** local or self-hosted software with no vendor account in the path. Model weights and
  downloaded model licenses remain separate.
- "Re-expose as model API" asks whether the terms permit offering the account's model access
  through another endpoint. It does not ask whether a personal loopback tool can call the vendor.

Two points apply to almost every row:

1. **One account, one person.** Most terms prohibit sharing logins, pooling consumer plans, creating
   extra accounts to bypass limits, or reselling access. Do not share Honeycomb runtime data folders,
   owner tokens, or a wrapper endpoint between people.
2. **Official interfaces only.** Every provider allows its own documented CLI or API. None of the
   public terms reviewed grants a general right to turn a consumer subscription into an
   OpenAI-compatible API for other tools or other people.

## Core CLI connectors

| Provider (account) | Official CLI automation | Local wrapper / MCP use | Re-expose as model API | Data use headline | Sources |
| --- | --- | --- | --- | --- | --- |
| Codex (ChatGPT sign-in or API key) | Yes: `codex exec` is documented for scripts; API key is recommended for CI/CD. | Official CLI with the owner's own sign-in. ChatGPT plan in another app is limited to Sign in with ChatGPT: requests from the user's local runtime or a remote runtime only that user controls, user-authorized, connected app only, no general-purpose API access. App-server authentication is never permitted for commercial or hosted services. | Restricted: no credential sharing, plan pooling/gifting/resale, or using one user's subscription for another's requests. | ChatGPT sign-in content may train models unless opted out. API-key content is not used for training by default and is retained up to 30 days for abuse monitoring unless ZDR applies. | [Terms of Use](https://openai.com/policies/terms-of-use/) (effective 1 Jan 2026), [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms?full=1) (effective 4 Nov 2026), [Codex non-interactive mode](https://developers.openai.com/codex/non-interactive-mode), [Codex authentication](https://developers.openai.com/codex/auth), [Codex app-server](https://developers.openai.com/codex/app-server), [API data policies](https://openai.com/policies/api-data-usage-policies) |
| OpenCode (hosted Zen/Go account or self-run OSS) | Yes: `opencode run` for scripts/CI, `opencode serve` headless HTTP server and SDK are documented. | Own internal use only, not on behalf of third parties. Local server and SDK are documented. Terms also ban processes that run while you are not logged into the Services and unreasonable load, which is unclear for unattended hosted runs. | Restricted: no resale, sublicense, or making the service, account, API key, credentials or credits available to third parties; no programmatic extraction of Output. | Unpaid account content may be used to develop and improve the services (not Connected Service content). Zen and Go model retention varies by model; third-party models follow their own policies. | [Terms of Use](https://opencode.ai/legal/terms-of-service) (effective 25 Nov 2026), [Privacy Policy](https://opencode.ai/legal/privacy-policy), [CLI commands](https://opencode.ai/docs/cli/commands), [Server docs](https://docs.opencode.ai/docs/server/), [Zen](https://opencode.ai/docs/zen), [Go](https://opencode.ai/docs/go) |
| Claude Code (Free/Pro/Max sign-in or API key) | Yes: `claude -p` headless mode. `--bare` does not use subscription login and needs API-key auth. | Unmodified Claude Code with each user's own sign-in is allowed, including hosted. MCP servers inside Claude Code are supported. Third-party developers may not offer Claude.ai login in their own apps or route Free/Pro/Max/Ultra plan credentials on behalf of users. | Restricted: OAuth is for ordinary native Anthropic app use; no sharing logins, keys or credentials, no reselling, no intermediating or paying for end users' Claude usage. | Consumer: may train unless opted out; Claude Code retains 5 years if improvement is allowed, else 30 days. API/Commercial: no training on Customer Content; standard 30-day retention, ZDR for qualified Enterprise Claude Code. | [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) (8 Oct 2025), [Commercial Terms](https://www.anthropic.com/legal/commercial-terms) (17 Jun 2025), [Legal & compliance](https://code.claude.com/docs/en/legal-and-compliance), [Headless docs](https://code.claude.com/docs/en/headless), [Data usage](https://code.claude.com/docs/en/data-usage), [Usage Policy](https://www.anthropic.com/legal/aup) |
| Google Antigravity (Google consumer account) | Yes: unmodified `agy -p` headless mode is expressly permitted. | Yes, §6 expressly permits wrapping the unmodified harness with a third-party UI (for example via ACP), calling it as a tool or subagent from another harness, headless CLI, and MCP servers/skills/hooks/plugins. | Restricted: §6 bars using Antigravity OAuth tokens or entitlements directly in third-party software outside the official runtime, repurposing the harness as a raw model proxy for an external agent loop or inference backend, and sharing, pooling or reselling individual entitlements. | Interactions are used to evaluate, develop and improve Google products and ML, and employees/contractors may review them. Users can change the preference or request deletion. Team business plans are excluded by default. Some third-party models require telemetry and have 30-day safety retention. | [Antigravity Additional Terms](https://antigravity.google/terms) §6, [Headless CLI](https://antigravity.google/docs/cli/headless), [FAQ](https://antigravity.google/docs/faq), [Plans](https://antigravity.google/docs/plans) |
| GitHub Copilot CLI (individual or organization plan) | Yes: docs expressly permit running the CLI programmatically in scripts, CI/CD pipelines and automation workflows. Uses monthly AI credits. | Official CLI, SDK headless mode and MCP servers (called by Copilot) are supported. Login is for one person and may not be shared. An external client driving the Copilot account is not expressly authorized. | Shared or hosted service: restricted. Individual terms bar sharing login or API tokens to exceed limits; the CLI license bars standalone/primary-product redistribution and modification; corporate terms bar hosting products for others. A private local wrapper is not expressly addressed. | Individual Free/Pro/Pro+/Max plans may use interactions to train and improve AI models unless opted out. Business/Enterprise do not train unless instructed. Retention varies by model provider. | [GitHub ToS](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) (effective 27 Apr 2026), [General Terms](https://github.com/customer-terms/general-terms), [Generative AI Services Terms](https://github.com/customer-terms/github-generative-ai-services-terms), [CLI license](https://github.com/github/copilot-cli/blob/main/LICENSE.md), [Run CLI programmatically](https://docs.github.com/en/copilot/how-tos/copilot-cli/automate-copilot-cli/run-cli-programmatically), [MCP](https://docs.github.com/en/copilot/concepts/customizations/mcp), [Policies](https://docs.github.com/en/copilot/how-tos/manage-your-account/manage-policies) |
| Freecode (account) | No: the CLI is interactive and needs a real terminal; piping or running it from a script is unsupported. "Ordinary agent automation through supported features" is permitted, but none exists for headless use. | No supported API or MCP interface was found. Honeycomb keeps it as a manual handoff. | No supported interface. Reselling service access without permission and evading limits or rotating accounts are prohibited. | Broad content license includes contributor-provider evaluation and training, and licensing eligible coding sessions, project baselines/revisions and usage data to approved partners for AI training and evaluation. Unknown location enables commercial contribution by default. Age 18+. | [Terms of Service](https://freecode.sh/terms) (effective 29 Oct 2026), [Privacy Policy](https://freecode.sh/privacy), [Terminal workflows](https://freecode.sh/docs/terminal-workflows) |
| Freebuff (account) | No: free access is individual, human-directed use. A human must initiate each session and remain actively present; bots, scripts, macro/headless browsers and autonomous agents are barred. | No: users may not call the underlying servers or endpoints directly or through scripts, custom clients, wrappers, integrations or third-party software. Only normal use of an official product is allowed. Manual handoff. | Restricted: the freebuff.com revision effective 26 Dec 2026 bars reselling, renting, proxying, relaying or otherwise providing access. The freebuff.ai text effective 2 Sep 2026 already bars wrappers and direct endpoint access. | Standard prompts are not used for training unless a feature says so; training-labelled features may retain/use prompts and the Dec 26 text adds a sublicensable licence to share, license or sell that content. Freebuff may use data for personalized ads. Age 18+. | [Terms (effective 2 Sep 2026)](https://freebuff.ai/terms-of-service), [Terms (effective 26 Dec 2026)](https://freebuff.com/terms-of-service), [Privacy Policy](https://freebuff.ai/privacy-policy), [Freebuff CLI docs](https://freebuff.com/docs/cli) |

## Free-tier CLI connectors

| Provider (account) | Official CLI automation | Local wrapper / MCP use | Re-expose as model API | Data use headline | Sources |
| --- | --- | --- | --- | --- | --- |
| Kilo Code (Kilo account / Gateway) | Yes: `kilo run --auto` for CI/CD, `kilo serve` and ACP are documented. | Official CLI, ACP, OAuth 2.1 and OpenAI-compatible Gateway API exist; the terms contemplate applications making the service available to users. Use your own account. | Unclear for resale: the Gateway API permits applications, but the licence is non-transferable and non-sublicensable and resale is not expressly resolved. Reverse engineering and scraping are barred. Local single-user use follows the API docs. | Customer Data may be used to provide and improve services. Free Auto models may route to providers that log prompts/outputs and use them for improvement. Free models: 200 requests/hour per IP. Age 18+, one account. | [Terms](https://kilo.ai/terms) (last updated 2 Nov 2026), [Privacy](https://kilo.ai/privacy), [CLI docs](https://kilo.ai/docs/cli), [OAuth for third-party apps](https://kilo.ai/docs/gateway/oauth), [Gateway limits](https://kilo.ai/docs/gateway/usage-and-billing), [Free models](https://kilo.ai/docs/getting-started/using-kilo-for-free) |
| Kiro CLI (Kiro Free or paid plan) | Yes: native `kiro-cli` headless mode and CI/CD automation are documented. API-key auth is paid-plan only; Free uses a stored login. | Use the unmodified native `kiro-cli`. The FAQ permits Kiro's native interfaces (IDE, CLI, Web, mobile, ACP-compatible IDEs, CI/CD) and bars "third-party automation harnesses (such as OpenClaw) that route requests outside of Kiro's native interfaces." Direct API or endpoint access outside the native interface is not allowed. Honeycomb launches the native CLI headless mode. | Restricted: no third-party harnesses outside native interfaces, no direct endpoint access. AWS credentials/private keys are for internal use only and may not be sold, transferred or sublicensed. No Kiro-specific resale clause was found. | Free Tier and individual subscriber content may be used for service improvement, including model training; opt-out is available in settings. Free Tier inputs may be stored up to 60 days for abuse detection; stored in US East (N. Virginia). | [Kiro FAQ](https://kiro.dev/faq), [Pricing](https://kiro.dev/pricing/), [Headless docs](https://kiro.dev/docs/cli/headless/), [Permissions](https://kiro.dev/docs/permissions/), [Authentication](https://kiro.dev/docs/getting-started/authentication), [Data protection](https://kiro.dev/docs/privacy-and-security/data-protection), [ACP](https://kiro.dev/docs/acp), [API key governance](https://kiro.dev/docs/enterprise/governance/api-keys/), [License](https://kiro.dev/license/), [AWS Customer Agreement](https://aws.amazon.com/agreement/), [AWS Service Terms](https://aws.amazon.com/service-terms/) |
| CodeBuddy Code (Tencent account) | Yes: headless mode, Agent SDK, IAM/auth and CI examples are documented. | Official SDK and `--serve` HTTP API exist. The current AUP bars bots/scrapers unless authorized through API terms, orchestration loops that cause excessive use, and sharing logins. Arbitrary external MCP clients are not documented. | Restricted: no resale, sublicense, reverse engineering, or unauthorized third-party interop components; automated access needs API authorization. | Current WorkBuddy documents: no training on inputs/outputs by default (explicit opt-in), with inputs/outputs kept up to 14 days on Tencent servers. Branding and terms are moving from codebuddy.ai to workbuddy.ai; confirm which agreement governs the account. Age 18+. | [Headless](https://www.codebuddy.ai/docs/cli/headless), [SDK](https://www.codebuddy.ai/docs/cli/sdk), [HTTP API](https://www.codebuddy.ai/docs/cli/http-api), [WorkBuddy Terms](https://www.workbuddy.ai/document/term), [WorkBuddy Privacy](https://www.workbuddy.ai/document/privacy-policy), [WorkBuddy AUP](https://www.workbuddy.ai/document/acceptable-use-policy), [Legacy CodeBuddy Terms](https://www.codebuddy.ai/document/term) |
| Junie CLI (JetBrains account, Junie Lite) | Yes: headless and scripted CLI runs are documented. | Integration and interoperability tools are expressly allowed by the Air Platform Terms, but no clause addresses an external client driving Junie. Tokens must stay confidential; resale/providing access to third parties is barred. | Restricted: no resell or otherwise provide JetBrains services or access to third parties without express permission; no reverse engineering. Junie binaries also fall under the Toolbox User Agreement. | JetBrains will not use inputs, data, outputs or suggestions to train language models unless you expressly agree; subcontractors may monitor/store for a limited period. Junie Lite runs on JetBrains servers and has no published quota. Age 13+. | [JetBrains Air Platform Terms v3.1](https://www.jetbrains.com/legal/docs/terms/jetbrains-ai-platform/upcoming_3.1/3.1) (effective 15 Dec 2026), [Toolbox User Agreement](https://www.jetbrains.com/legal/docs/toolbox/user), [AUP](https://www.jetbrains.com/legal/docs/terms/acceptable-use-policy), [Junie Lite](https://junie.jetbrains.com/docs/junie-lite.html) |
| Cline CLI (Cline account) | Yes: automated/headless workflows and ACP mode are documented. | Official CLI and MCP servers inside Cline are supported. An external client driving the Cline account is not clearly authorized; terms limit access to means provided or authorized by Cline. | Restricted: no credential or subscription sharing/transfer, no resale or distribution, no buying/selling API keys without consent, no reverse engineering, no limit bypassing. | Cline gets a licence to improve/develop the service; upstream providers may use user content for training unless you opt out. Telemetry is on by default. Using your own keys means Cline does not receive content. Under 18 is prohibited. | [Terms](https://cline.bot/tos) (modified 25 Sep 2025), [CLI overview](https://docs.cline.bot/usage/cli-overview), [Free models](https://docs.cline.bot/getting-started/free-models) |
| Darce (darce.dev account) | Yes: docs document `darce -p "task"` for scripts and CI; CLI source is MIT-licensed. | Headless `-p` is documented. The hosted terms cover service use: one person per account, keep API keys private, do not share keys or create additional accounts to bypass limits. BYOK OpenRouter is supported (`DARCE_API_KEY` / `DARCE_API_BASE`). No third-party-harness clause was found. | Unclear for sharing: no resale, reverse-engineering or training clause was found, but one-person accounts and private keys mean a shared endpoint is not authorized. | Prompts and file parts pass through `api.darce.dev` to OpenRouter and the chosen provider; Darce says it does not store them. It keeps account and usage/cost data; the CLI sends no telemetry; upstream provider terms apply. Not for anyone under 16. | [Terms](https://darce.dev/terms) (updated 9 Oct 2026), [Privacy](https://darce.dev/privacy) (updated 9 Oct 2026), [CLI commands](https://darce.dev/docs/commands), [Pricing](https://darce.dev/pricing), [CLI source](https://github.com/AmerSarhan/darce-cli) (MIT) |
| Cursor / Grok Build CLI (`grok` account) | Yes: official docs permit interactive, headless script/bot and ACP use. | ACP clients and MCP servers are documented. The AUP bans unauthorized automated or non-human access, so use supported routes and your own account. | Restricted: no credential sharing or making the account available; no scraping, reselling input/output, distillation or reverse engineering; Cursor terms bar renting, leasing, lending or selling the service. | Cursor does not train on content unless you explicitly agree. Privacy Mode in Cursor CLI disables code-data retention and uses ZDR providers; without it, retention depends on settings. Cursor terms require age 18+. | [Cursor Terms](https://cursor.com/terms-of-service) (3 Sep 2026), [SpaceXSI Consumer Terms](https://spacexsi.com/legal/terms-of-service) (27 Oct 2026), [AUP](https://spacexsi.com/legal/acceptable-use-policy), [Terminal UI docs](https://docs.grok.com/build/overview), [Data use](https://cursor.com/data-use), [CLI security FAQ](https://docs.x.ai/developers/faq/security) |
| Devin CLI (Cognition account) | Yes: CLI docs document `-p` for scripts and automation, and `devin acp`. | Platform ToS §2.1 limits use to internal business purposes by Authorized Users; §2.8 permits Customer Integrations; §2.3 bars third-party access, resale and reverse engineering. The AUP bars credential sharing. Use your own account and do not share credentials. | Restricted: licence is non-sublicensable and non-transferable; internal business use only; no third-party access, resale or reverse engineering. | ToS §3.3.1 says Cognition may train on Customer Data; paid tiers can opt out, and Enterprise does not train without written consent. | [Platform Terms](https://cognition.ai/legal/platform-terms-of-service) (16 Nov 2026), [AUP](https://cognition.ai/legal/acceptable-use-policy) (30 Jun 2026), [CLI docs](https://docs.devin.ai/cli), [Pricing](https://devin.ai/pricing), [CLI permissions](https://docs.devin.ai/cli/reference/permissions) |
| Mistral Vibe (Mistral account) | Yes: programmatic mode is documented for scripting, CI and non-interactive use. | MCP servers are tools configured inside Vibe. The Commercial Terms bar granting third parties access without written authorization; consumer EEA/ROW variants were not compared. | Restricted: no buying, selling or transferring keys or accounts, reverse engineering, or integrating Vibe into a product or exposing it to third parties without authorization. | Commercial Terms exclude model training from service processing; training only applies to opt-in/opt-out products, feedback, Labs or an order form. Mistral's help centre says ordinary Vibe is opted in to training by default with an opt-out; Enterprise is out by default. | [Commercial Terms](https://legal.mistral.ai/terms/commercial-terms-of-service) (effective 25 Sep 2026), [Additional Product Terms](https://legal.mistral.ai/terms/additional-terms), [Work with the CLI](https://docs.mistral.ai/vibe/code/cli/work-with-cli), [Training opt-out help](https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training) |
| Omi CLI (BuildItOmi account) | Yes: `-p`, JSON/stream-JSON and `OMI_TOKEN`; docs have a scripts and CI section that uses the account's limits. | MCP servers are tools inside Omi. Terms do not authorize a third-party client to drive the account; reselling or giving access without written permission is barred. | Restricted: no reselling or giving access without written permission; no circumventing limits. | CLI docs say code/messages go to the service only to run the model for that turn, are not stored, and are not used to train models. Privacy policy says providers use zero retention. Age 18+ or supervised with guardian acceptance. | [Terms](https://builditomi.com/legal/terms) (effective 31 Oct 2026), [Privacy](https://builditomi.com/legal/privacy) (effective 31 Oct 2026), [CLI docs](https://cli.builditomi.com/docs), [Changelog](https://cli.builditomi.com/changelog) |
| Alysis Code (Alysis account) | Yes: `alysis run` is a one-task shell mode; unattended scripts must avoid actions needing approval. | Yes, by design: ACP docs say any ACP host can start it with the computer's existing Alysis sign-in; MCP servers are also supported. One account per person. | Restricted: no resale, sublicensing, hosted access or credits, competing-service use, credential misuse, reverse engineering or limit evasion. | Hosted gateway processes prompt/response transiently and says it does not store, log or use that content; usage metadata is stored. Upstream DeepSeek processes hosted requests under its own terms. BYOK goes direct to the chosen provider. Age 15+, paid plans 18+. | [Terms](https://alysiscode.com/legal/terms) (updated 30 Oct 2026), [Privacy](https://alysiscode.com/legal/privacy) (updated 30 Nov 2026), [CLI run](https://alysiscode.com/docs/cli/run), [ACP docs](https://github.com/AlysisAi/AlysisCode/blob/main/docs/acp.md), [MCP docs](https://alysiscode.com/docs/integrations/mcp) |
| Clixad (Clixad account) | Yes for documented headless read-only mode: `clixad -p "<task>"` is documented for scripts. It refuses edits, commands and MCP tools. Non-interactive or no-ad runs cost credits or use your own key; ads are never shown non-interactively. §15 bars automating the tool to accrue impressions or grants. | Use the official CLI with your own account. User-configured MCP servers are available in interactive use, not in headless `-p`. The token must not be shared, committed or passed on (§5); one account per person (§3); §10 sets an allowance for one person and a smaller one outside the official CLI/web chat. | Restricted: the token may not be shared, committed or passed on; no account trading, multiple accounts, limit evasion or reverse engineering beyond statutory rights; credits are non-transferable. | Clixad says it does not store code, prompts or replies. On ad-supported free use, the typed message (including pasted code after secret removal) plus IP/hashes go to Gravity, which may use it to improve its ad engine and models. The privacy page names ADtention while the terms and homepage name Gravity. Credits FAQ figures can lag current docs. Age 18+. | [Terms](https://clixad.io/terms.html) (version 4, Dec 2026), [Privacy](https://clixad.io/privacy.html), [Commands](https://clixad.io/docs/commands/) (6 Dec 2026), [Credits](https://clixad.io/docs/credits/) (13 Dec 2026), [FAQ](https://clixad.io/docs/faq/), [Homepage](https://clixad.io/), [CLI source](https://github.com/clixad/cli/blob/main/src/main.ts) (Apache-2.0) |
| Hermes Agent (open-source CLI with your configured provider) | Hermes Agent is MIT-licensed open source and officially supports programmatic and external driving (`hermes -z`, ACP, TUI gateway, API server and subscription proxy). The provider you configure handles authentication and data; its terms apply (see the other rows). | MCP servers and provider configuration live inside Hermes. Honeycomb launches Hermes through its own documented CLI; do not copy `~/.hermes/auth.json` tokens into another app. | N/A for Hermes itself. Re-exposure depends on the configured provider; Nous Portal terms apply if Portal is the provider. | Depends on the configured provider. Nous Portal's data terms are in the next row. | [Hermes license](https://github.com/NousResearch/hermes-agent/blob/main/LICENSE), [Hermes docs](https://hermes-agent.nousresearch.com/docs/getting-started/installation), [Programmatic integration](https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration), [CLI commands](https://hermes-agent.nousresearch.com/docs/reference/cli-commands), [Portal integration](https://hermes-agent.nousresearch.com/docs/integrations/nous-portal) |
| Nous Portal via Hermes (Nous account) | Yes: Hermes documents programmatic and external driving (`hermes -z`, ACP, TUI gateway, API server, subscription proxy), and Portal Terms §10.2 permits automatic-request programs made available by Nous Research. Hermes is Nous's official MIT project. | Use Hermes's documented interfaces with your own account, or Portal API keys on the OpenAI-compatible inference API for external apps. Do not reuse `~/.hermes/auth.json` tokens in another app. Portal terms limit use to the intended purpose and authorized users of the account; no selling, reselling, leasing, licensing, sublicensing or granting access to third parties (except authorized users of the same Client); no reverse engineering or shared logins. | Restricted: no selling, reselling, leasing, licensing or sublicensing access; no access by third parties except authorized users of the same Client; no reverse engineering; login credentials are single-person. | Privacy Policy (10 Nov 2026) allows prompts, outputs and usage data to be shared with providers, affiliates and partners to train, fine-tune and improve services. Training is the default; Privacy Mode is a prospective opt-out from storage/use of inference payloads for Nous training and product improvement (operational metadata still collected). First-party plan sharing with ChatGPT follows that provider's terms. | [Portal Terms](https://portal.nousresearch.com/terms) (last updated 1 Nov 2024), [Portal Privacy](https://portal.nousresearch.com/privacy) (10 Nov 2026), [Hermes license](https://github.com/NousResearch/hermes-agent/blob/main/LICENSE), [Programmatic integration](https://hermes-agent.nousresearch.com/docs/developer-guide/programmatic-integration), [Hermes Portal guide](https://hermes-agent.nousresearch.com/docs/guides/run-hermes-with-nous-portal), [Subscription proxy](https://hermes-agent.nousresearch.com/docs/user-guide/features/subscription-proxy), [Portal API docs](https://portal.nousresearch.com/api-docs), [ChatGPT plan sharing](https://portal.nousresearch.com/help/chatgpt-plan-sharing) |

## Chat connections

| Provider (account) | Automation and wrappers | Re-expose as model API | Data use headline | Sources |
| --- | --- | --- | --- | --- |
| Ollama (local server; optional cloud account) | Local: N/A, local server on `127.0.0.1`. Cloud: API keys authorize programs to call `ollama.com/api`; terms bar automated access without permission and multiple accounts. | Local: N/A. Cloud: restricted to the official API and account; no credential sharing, competing products or reverse engineering. | Local stays local. Ollama Cloud FAQ: zero data retention; prompts/responses are not stored or logged and never used for training; limited usage metadata is collected. | [Ollama software license (MIT)](https://github.com/ollama/ollama/blob/main/LICENSE), [Ollama Terms](https://ollama.com/terms), [Cloud FAQ](https://docs.ollama.com/cloud/faq), [Cloud API](https://docs.ollama.com/cloud/api) |
| FreeLLMAPI (local router; optional Premium catalog key) | Local self-hosted MIT router. Its site describes a local-first single-user setup with no multi-tenant auth and says not to expose it to the internet. Premium terms cover only the optional live catalog feed. | Premium key is for your own devices/household only: no publishing, sharing beyond the household or reselling live-feed access. Every request also goes to an upstream free-tier provider under that provider's own terms. | Depends on the upstream provider selected for each request; not uniform. | [FreeLLMAPI Terms](https://freellmapi.co/terms) (effective 9 Jul 2026), [FreeLLMAPI project](https://github.com/tashfeenahmed/freellmapi), [Commercial-use note](https://freellmapi.co/free-llm-api-commercial-use) |
| LM Studio (local server; optional Hub account) | Local server and headless service are documented for personal or internal business use through published APIs/SDK. Hub terms limit cloud features to official interfaces, personal/internal business use. | Restricted for third parties or SaaS: no service-bureau, ASP or SaaS use; no redistribute, sublicense, sell, rent, lease or lend. | Local inference stays local; model weights have their own licenses. Hub cloud accounts are covered by Hub terms/privacy. | [App Terms](https://lmstudio.ai/app-terms) (version 23 Aug 2026), [Hub Terms](https://lmstudio.ai/hub-terms), [Headless/server docs](https://lmstudio.ai/docs/app/api/headless), [Free for work note](https://lmstudio.ai/blog/free-for-work) |
| OpenRouter (API account) | API automation is the intended use; interoperating third-party tools are contemplated. API keys must stay confidential; no multi-accounting to bypass limits. | Restricted: no reselling API access or developing a competing service; no selling/transferring access; no reverse engineering or site scraping. | OpenRouter says it opts out of model training where possible, but some models may still store or train on inputs. Prompts/responses are not stored unless logging is opted in or content is flagged. Age 18+; model-level country restrictions; free-model rate limits apply. | [Terms](https://openrouter.ai/terms) (last updated 31 Aug 2026), [Privacy](https://openrouter.ai/privacy) |
| Google Gemini API (AI Studio API key) | Own key and Cloud project; REST and OpenAI-compatible endpoint are documented (beta). Backend proxy is recommended; keys must remain confidential. 18+; for professional/business use, not consumer use. | Reverse engineering is barred. Paid-only for API clients made available in EEA/Switzerland/UK. Resale is not separately addressed in the Gemini Additional Terms; incorporated Google APIs Terms were not reviewed. | Unpaid quota: inputs/outputs may be used to improve Google products and ML, with human review possible; do not send sensitive data. Paid Cloud billing project: prompts/responses are not used to improve products and are logged only for a limited period for abuse prevention. EEA/CH/UK use paid-data terms even on free tier. | [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) (effective 23 Mar 2026), [OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai), [API keys](https://ai.google.dev/gemini-api/docs/api-key), [Rate limits](https://ai.google.dev/gemini-api/docs/rate-limits) |
| llama.cpp (local server) | N/A: local inference server, no vendor account, no usage terms. | N/A. Downloaded model weights keep their own licenses. | Local only; data leaves the machine only if you point the server elsewhere. | [llama.cpp license (MIT)](https://github.com/ggml-org/llama.cpp/blob/master/LICENSE) |
| vLLM (local server) | N/A: local inference server, no vendor account, no usage terms. | N/A. Downloaded model weights keep their own licenses. | Local only; data leaves the machine only if you point the server elsewhere. | [vLLM license (Apache-2.0)](https://github.com/vllm-project/vllm/blob/main/LICENSE) |
| Custom OpenAI-compatible | Whatever the configured base URL is. Honeycomb sends the conversation, model and API key there. | Depends on the upstream provider. Honeycomb cannot verify those terms. | Depends on the upstream provider. | No Honeycomb-side terms; check the configured provider. |

## Key clauses for MCP use

Honeycomb's MCP adapter and runtime are local and per-user. They launch each connector's own CLI
under the owner's sign-in; they do not share accounts or expose model APIs. The public terms that
speak most directly to that design are:

- **Google Antigravity** is the clearest. §6 permits "wrapping it with a third-party user
  interface (e.g., via agent client protocol), calling it as a tool or subagent from another
  harness, using the Antigravity CLI in headless mode" and using MCP servers. It prohibits using
  OAuth tokens directly in third-party software outside the official runtime and repurposing the
  harness as a raw model proxy. The unmodified CLI launched by Honeycomb fits the permitted side;
  an endpoint that turns Antigravity into a model API does not.
- **Anthropic Claude Code** allows an end user to sign in to the unmodified binary with their own
  Claude subscription, and documents `claude -p`. It separately forbids third-party apps from
  offering Claude.ai login or routing plan credentials on behalf of users.
- **OpenAI Codex** documents non-interactive `codex exec` and MCP clients. Its app-server docs warn
  that app-server authentication "has never been permitted for commercial or hosted services," and
  Sign in with ChatGPT bars general-purpose API access and using one user's plan for another's
  requests. Local, personal use of the official CLI is the supported reading; a shared model proxy
  is not.
- **GitHub Copilot CLI** expressly permits programmatic CLI use in scripts, CI/CD and automation,
  with billing through Copilot AI credits. The login remains single-person.
- **Kilo Code, Alysis Code, Grok Build, Mistral Vibe, Omi, CodeBuddy, Cline and Junie**
  document headless, CI or ACP modes. ACP is a supported host interface for Alysis in particular.
- **Kiro** documents native `kiro-cli` headless mode and CI/CD. Its FAQ bars third-party
  automation harnesses that route requests outside Kiro's native interfaces, so Honeycomb launches
  the unmodified native CLI and never calls endpoints directly. **Darce** documents `darce -p` for
  scripts and CI. **Clixad** documents read-only headless `clixad -p`. **Devin** documents `-p`
  and `devin acp`; its Platform Terms limit use to internal business purposes by Authorized
  Users.
- **Hermes Agent and Nous Portal:** Hermes is Nous's official MIT CLI, with documented
  programmatic and external interfaces (`hermes -z`, ACP, TUI gateway, API server, subscription
  proxy). Portal Terms §10.2 permits automatic-request programs made available by Nous Research,
  which covers Hermes. External apps should use Portal API keys rather than copying
  `~/.hermes/auth.json` tokens.
- **OpenCode** documents headless server/SDK use, but its terms also prohibit "any processes that
  run or are activated while you are not logged into the Services". Unattended runtime work that
  outlives a login session should be checked against that clause.

### Open risks to review

1. **Nous Portal via Hermes:** Portal terms bar automatic-request programs unless Nous Research
   made them available; Hermes is Nous's official CLI, so use its documented interfaces or Portal
   API keys. Do not copy Hermes OAuth tokens (`~/.hermes/auth.json`) into another app, and check
   Privacy Mode because Portal training is on by default.
2. **Devin:** Platform terms limit use to internal business purposes by Authorized Users, and the
   AUP bars credential sharing. Paid tiers can opt out of training, but Enterprise is the only tier
   that does not train without written consent. Verify your plan before sending sensitive code.
3. **Clixad:** Headless `-p` is read-only and non-interactive runs show no ads, but §15 bars
   automating the tool to accrue impressions or grants. Its privacy page names ADtention while the
   terms and homepage name Gravity; credits FAQ figures can lag current docs. Age 18+.
4. **OpenCode:** The "processes while not logged in" clause is ambiguous for a background runtime.
   Keep login sessions active and prefer official API-key paths where available.
5. **Shared runtime access:** Do not share the runtime data folder or owner token. Anyone with the
   owner token can start runs that spend the signed-in accounts' limits. Worker tokens are scoped
   to one project and cannot start runs, but they should still stay with the intended worker.
6. **Freebuff and Freecode:** Keep both as manual handoffs. Freebuff explicitly bans wrappers and
   custom clients; Freecode has no supported headless interface.

## Data use: what changes whether training applies

| Paths with default training or service-improvement use (check opt-outs) | Paths that state prompts are not used for training, or stay local (check plan, region and third-party routes) |
| --- | --- |
| ChatGPT/Codex sign-in; Claude consumer plans; GitHub Copilot individual plans; Google Antigravity consumer plans; Kiro Free/individual; Kilo Auto Free routes; Cline upstream free models; Gemini API unpaid quota; Freecode (broad training and licensing licence); Freebuff training-labelled features (standard prompts are not trained unless labelled); Nous Portal unless Privacy Mode is enabled; OpenCode unpaid accounts (may use content to develop and improve services; training is not explicit) | OpenAI API; Anthropic API/Commercial; GitHub Copilot Business/Enterprise; CodeBuddy current WorkBuddy opt-in default; Junie; Ollama Cloud; Omi hosted; Alysis hosted gateway (transient at Alysis; upstream DeepSeek terms apply); local LM Studio, llama.cpp and vLLM |

Special data flags:

- **Freecode and Freebuff** include broad training/licensing language for eligible content.
  Freecode may license coding sessions and project snapshots to partners; unknown location defaults
  commercial contribution on. Freebuff's upcoming terms allow sharing, licensing or selling content
  from training-labelled features. Do not point them at confidential repositories.
- **Mandatory third-party model terms:** OpenCode, Antigravity and OpenRouter can route to
  third-party models whose provider policies apply. Antigravity says certain advanced third-party
  models require telemetry and 30-day safety retention.
- **Gemini unpaid quota** may be reviewed by humans and used for improvement. Use a paid Cloud
  billing project for confidential work where the terms allow it.
- **Nous Privacy Mode** is a prospective opt-out for inference payload storage/training; connected
  account action records and third-party sign-in usage are not covered by it.
- **GitHub Copilot CLI** retention varies by the upstream model provider; there is no single
  CLI-wide retention period.

## What this means for an OpenAI-compatible endpoint for Codex

No provider terms reviewed grant a general right to expose subscription or CLI plan access through
an OpenAI-compatible API. Several expressly prohibit the pattern:

- **Antigravity:** bars repurposing the harness as a raw model proxy and using OAuth tokens in
  third-party software outside the official runtime.
- **OpenAI:** Sign in with ChatGPT bars general-purpose API access, pooling/reselling plan usage,
  and using one user's subscription for another's requests; app-server authentication is not
  permitted for hosted/commercial services.
- **Anthropic:** bars offering Claude.ai login in third-party apps and routing plan credentials on
  behalf of users; hosting Claude Code requires unmodified binaries with each user's own sign-in and
  no resale or intermediation.
- **Kiro:** bars third-party automation harnesses that route requests outside its native
  interfaces; only the unmodified native CLI path is documented.
- **Devin:** limits use to internal business purposes and Authorized Users; bars third-party
  access, resale and reverse engineering.
- **Freebuff:** bars wrappers, custom clients, reselling, proxying and relaying.
- **OpenCode, Omi, Mistral Vibe, Alysis and Clixad:** bar reselling, sublicensing or providing
  access to third parties without permission.
- **Nous Portal:** requires consent for access by third parties and for automatic-request programs,
  with an exception for programs Nous made available.

What fits the terms more clearly:

1. **Use an official API endpoint with your own API key.** OpenRouter, Google Gemini API (paid
   billing where required), Kilo Gateway API/OAuth, Nous inference API keys, Ollama Cloud API keys,
   and the local LM Studio/llama.cpp/vLLM servers all document programmatic API use. Each has its
   own automation, resale and data rules above.
2. **Keep any personal adapter loopback-only and single-user.** Bind `127.0.0.1`, require a token,
   keep it on the same machine and human account, and do not let other people or services call it.
   That reduces sharing and resale risk, but Sign in with ChatGPT still limits plan use to the
   connected application and bars general-purpose API access. Loopback use also does not cure
   explicit bans on wrappers or raw proxies. Do not connect Freebuff or Freecode to it.
3. **CLI-only free plans need vendor confirmation.** A local Codex chat front-end that wraps a
   free-tier agent CLI via an OpenAI-compatible server is a new use that most terms do not address.
   Silence is not permission. Ask the vendor, or keep using the provider's official CLI through
   Honeycomb instead.
4. **Any shared or multi-user endpoint needs a commercial or API agreement.** That covers using
   another person's provider account, hosting it as a service, charging for access, or reselling
   credits.

Technical note (not a terms issue): current Codex only speaks the Responses API
(`POST /v1/responses`). A server that only implements `/v1/chat/completions` does not work with it.
See [Codex advanced configuration](https://developers.openai.com/codex/config-advanced).

## Review gaps

- **Not legal advice.** No lawyer reviewed this summary. For a product or shared deployment, ask
  the vendor or counsel.
- **Undated or moving documents:** Antigravity Additional Terms and CLI docs, Hermes CLI docs,
  Clixad Privacy (undated) and Cline docs. Nous Portal Terms were last updated 1 November 2024
  and Nous Privacy on 10 November 2026; Darce Terms and Privacy on 9 October 2026. The Freebuff
  `freebuff.com` terms were not yet effective on 15 December 2026 (effective 26 December 2026);
  the older `freebuff.ai` terms were treated as operative for this date. Both were reviewed
  because the automation limits align.
- **CodeBuddy / WorkBuddy:** Terms and branding are transitioning between `codebuddy.ai` and
  `workbuddy.ai`. Both legacy and current documents were reviewed; confirm which governs a
  particular account.
- **Partial reads:** SpaceXSI consumer terms returned HTTP 403 (indexed excerpts only).
- **Not fully reviewed:** Google APIs Terms incorporated by Gemini API terms, Cursor/Grok API service
  terms, individual Mistral consumer EEA/ROW terms, and country-specific addenda.
- **No live account check:** No provider account was signed into or tested for this review. Terms
  pages, docs and pricing pages were read publicly on 15 December 2026.
- **Excluded connectors:** TRAE, Reflection Mirror and Zed are not Honeycomb connectors and were not
  reviewed.
