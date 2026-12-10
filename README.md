# Honeycomb

Honeycomb is a local Electron workspace for project reviews and questions with Codex, OpenCode and Claude Code.

## Start the app

Install Node.js 22.12 or later and run these commands from the project directory. The first launch downloads the Electron runtime. [Electron installation guide](https://www.electronjs.org/docs/latest/tutorial/installation)

```sh
npm ci
npm start
```

On Windows, `npm.cmd ci` and `npm.cmd start` also work from PowerShell.

`npm start` builds the TypeScript app before opening Electron. Use `npm run typecheck` to check the source or `npm run build` to compile the app and copy its renderer assets into `dist/`.

1. Open **Connectors** and choose **Add connector** to browse or search the catalog. **Download OpenCode** installs a verified OpenCode 1.x CLI in Honeycomb's data directory on Windows and macOS. **Refresh** checks installation and version. You can also set `HONEYCOMB_CODEX_PATH`, `HONEYCOMB_OPENCODE_PATH` or `HONEYCOMB_CLAUDE_PATH` to an absolute executable path before launching. On Windows, use the native `.exe` for a path override. [OpenCode release assets](https://github.com/anomalyco/opencode/releases/expanded_assets/v1.19.6)
2. Run `codex login` and choose ChatGPT sign-in to use Codex in **Chat**. Honeycomb uses the existing Codex CLI session in both modes. OpenCode uses its configured provider credentials. Claude Code uses its saved CLI sign-in (`claude`, then `/login`) or `ANTHROPIC_API_KEY`. Run `claude update` if Connectors reports that the CLI is too old. [Codex CLI authentication](https://developers.openai.com/codex/noninteractive#authenticate-in-automation) · [OpenCode provider setup](https://opencode.ai/docs/providers) · [Claude Code headless mode](https://code.claude.com/docs/en/headless)
3. In **Code**, add a project folder, select the connector and model, and enter a task. Use **Chat** for questions without a project. OpenCode and Claude Code use their existing model configuration with tools disabled in Chat mode.

**Google Antigravity CLI** and **GitHub Copilot CLI** are available in **Connectors → Add connector**. Install the CLIs, then run `agy` or `copilot login` in a terminal to sign in. Select **Refresh** in Honeycomb to detect them. Both use the model configured in their CLI and support project-free **Chat** and **Code** review. Antigravity uses its plan mode and Copilot reviews with file reads and searches. Copilot also supports **Edit in worktree**, where it may write files and run focused commands in that worktree with URL access denied. For a custom installation, set `HONEYCOMB_ANTIGRAVITY_PATH` or `HONEYCOMB_GITHUB_COPILOT_PATH` to the absolute executable path before launching Honeycomb. [Antigravity CLI setup](https://antigravity.google/docs/cli/getting-started/) · [GitHub Copilot CLI setup](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli)

### Additional agent connectors

**Nous Portal via Hermes** is an editing-worker connector. Its Quick setup installs Hermes and starts `hermes setup --portal`, where you can sign in and choose the Free plan. Honeycomb selects the documented `nvidia/nemotron-3-ultra:free` route by default and uses a run configuration without Hermes user-configured fallback providers. Verify current availability and limits in Nous Portal. The account is shared with Hermes, while Honeycomb budgets for these connector entries are currently separate.

Kilo’s model picker shows verified free Gateway models by default. Turn off **Show free models only** to include the other models below the free section. Honeycomb compares your CLI’s available models with Kilo’s live pricing catalog; when that catalog is unavailable, free-only mode hides models whose price it cannot verify. This filter does not verify account entitlements or prevent pricing from changing after the catalog refresh.

On Windows, **Quick setup** can also run the official installers for Kiro CLI, Junie CLI, Cursor / Grok Build, Devin CLI, and Hermes Agent. These native installers can change user or system locations outside Honeycomb; Kiro may require administrator privileges. Complete sign-in in the setup terminal or browser. For Hermes, choose **Free, start now** when offered; its welcome allowance is limited and is not guaranteed to be available for every user. Other Hermes providers can have separate charges.

Use **Quick setup** in the connector catalog or connector details to install supported CLIs into Honeycomb-managed storage and start their sign-in flow. Follow browser or device-code prompts yourself; detection confirms the CLI is installed, not that the account has an eligible free balance. Native-only installers link to their official guides. npm installs require Node.js and npm. On Windows, Honeycomb installs uv into its managed directory when Vibe or Alysis needs it; on other platforms, install uv first. Freebuff remains a manual handoff. Huawei CodeArts has setup guidance only.

Mistral Vibe, Omi, Alysis, and Hermes Agent are available as editing workers. Hermes uses its own setup and configured provider; its free welcome model is a limited onboarding offer and other backends may share existing quotas or incur charges. Clixad supports read-only review and Chat, with its model selected in the Clixad CLI. Their free offers and signed-in behavior depend on the provider and have not been verified with live accounts.

**Connectors → Add connector** also includes Kilo Code, Kiro CLI, CodeBuddy Code, Junie CLI, Cline CLI, Darce, Cursor / Grok Build, and Devin CLI. Install the native CLI using its catalog instructions, sign in in a terminal, choose an eligible model or tier, then refresh Honeycomb. No account balance is inferred from a plan's advertised allowance. Devin's recurring free CLI entitlement is unconfirmed.

| Agent | Free offer and setup |
| --- | --- |
| Kilo Code | `npm install -g @kilocode/cli`, then `kilo`. Select Auto Free or a free model and a free background model. [Free-model pool](https://kilo.ai/docs/getting-started/using-kilo-for-free) |
| Kiro CLI | Install Kiro CLI 3.3+ and run `kiro-cli login`. Free accounts include 50 credits/month; paid API-key authentication is separate. [Plans](https://kiro.dev/pricing/) |
| CodeBuddy Code | `npm install -g @tencent-ai/codebuddy-code`, then `codebuddy`. Account credits are shared across its products; confirm CLI eligibility in your account. [Credits](https://www.codebuddy.ai/docs/ide/Account/credits) |
| Junie CLI | Install Junie, sign in with a JetBrains account, then select Junie Lite through `/model`. The currently published free offer ends December 31, 2026 and has capacity limits. [Junie Lite](https://junie.jetbrains.com/docs/junie-lite.html) |
| Cline CLI | `npm install -g cline`, then `cline auth`. In `/settings`, choose Cline and a model tagged FREE. Promotions rotate and have caps. Honeycomb supports editing workers only for Cline. [Free models](https://docs.cline.bot/getting-started/free-models) |
| Darce | `npm install -g darce-cli`, then `darce signup` or `darce login`. Free accounts receive a daily allowance after any introductory offer. Honeycomb uses `--print --mode auto`; actions that require approval are declined. [Setup](https://darce.dev/docs/getting-started) · [Plans](https://darce.dev/pricing) |
| Cursor / Grok Build | Install the current unified Grok Build CLI and run `grok login`. Existing Cursor users can explicitly migrate with `cursor-agent update --channel grok`; Honeycomb never migrates installs automatically. The Free plan offers limited usage shared across editor and CLI. This connector uses saved account login and ACP, not separately billed API credentials. [Migration](https://docs.grok.com/build/whats-new) · [ACP](https://docs.grok.com/build/cli/headless-scripting) · [Plans](https://prod.cursor.com/docs/models-and-pricing) |
| Devin CLI | Install Devin CLI, then `devin auth login`. Select an explicit model to override the CLI default. Honeycomb uses noninteractive print mode, a private prompt file and Smart permissions. The desktop's light Free quota does not establish a recurring free CLI entitlement; confirm account eligibility and model pricing. [Setup](https://cli.devin.ai/) · [Commands](https://docs.devin.ai/cli/reference/commands) · [Plans](https://devin.ai/pricing) |

Cline, Darce, Cursor / Grok Build, and Devin are editing workers only in Honeycomb; use another connector for the coordinator, Chat, and read-only review. Each edits in a Honeycomb Git worktree. Native permission rules apply; a worktree is not an OS sandbox. For custom installs, use `HONEYCOMB_DARCE_PATH`, `HONEYCOMB_CURSOR_PATH` (the current native `grok` executable), or `HONEYCOMB_DEVIN_PATH`. Windows discovery checks the standard Grok and Devin installer locations as well as PATH.

TRAE's public [Trae Agent CLI](https://github.com/bytedance/trae-agent) requires separately configured inference credentials. Its editor's free Auto allowance has no verified public headless login route, so it is not included as a free worker connector. Reflection Mirror and Zed are excluded.

These connectors use their saved CLI accounts and the selected model. Kilo's model list can be refreshed from its CLI; other agents use their saved default or an explicitly entered model ID, except Devin's private config uses its CLI default unless a model is specified. Windows npm launchers run through Node rather than a shell. Junie's native installation is discovered behind its Windows batch shim. Custom executable overrides are `HONEYCOMB_KILO_PATH`, `HONEYCOMB_KIRO_PATH`, `HONEYCOMB_CODEBUDDY_PATH`, `HONEYCOMB_JUNIE_PATH`, and `HONEYCOMB_CLINE_PATH`.

Smart can route editing tasks to these connectors and track provider budgets. Free tiers do not guarantee continuous availability: retain quota reset information and pause when all eligible accounts are exhausted. Freecode remains interactive-only, and Freebuff uses manual handoff. Open-source agents that require separately paid inference are not counted as free hosted agent plans. Offer notes were checked December 4, 2026; live authentication and balances must be checked in each account.

### Settings

**Freecode** is listed in **Connectors → Add connector** with the install command `npm install -g freecode-sh`. Run `freecode login` first. Its CLI only supports interactive terminals, so Honeycomb reports it as unavailable for automated Chat and Code runs and does not type into its session. Its terms permit ordinary agent automation only "through supported features", and Freecode offers none, so on Windows choose **Freecode** as the connector in a Code chat for a manual handoff like Freebuff's: Honeycomb opens `freecode` in a separate Git worktree (Windows Terminal required), copies your prompt, and you paste and send it. Return to Honeycomb to review the diff, then apply, keep or discard the worktree. Freecode keeps no history Honeycomb reads, so replies are not imported. For custom installations, set `HONEYCOMB_FREECODE_PATH` to an absolute executable path. [Freecode terminal setup](https://freecode.sh/docs/terminal-install)

Use **Settings → Factory reset** to clear Honeycomb’s local history, saved workflows, connections, and Copilot Web sign-in. The app restarts with its defaults. Project files and Git worktrees stay on disk.

**Commit attribution** controls how applying a reviewed worktree credits the commit. Honeycomb uses your configured Git name and email (`user.name` and `user.email`) so the commit belongs to your GitHub identity, and adds a `Co-Authored-By: Honeycomb` trailer unless you clear **Credit Honeycomb as a co-author**. If the project has no configured Git identity, Honeycomb authors the commit itself as before.

**Agent runs** sets how many turns may work at once. Chats and graph agents share that limit, and a chat still runs one turn at a time. **Settings → Agent runs → Concurrent turns across chats and agents** keeps one turn at a time by default; choose 2, 3, or 4 to let independent chats and graph agents overlap. A graph’s own **Maximum concurrent agents** can only lower that limit. Turns that have to wait stay queued in order and start when a slot frees up. A saved or Smart workflow still takes the workspace to itself. Switching chats, projects or modes never stops a run: streamed replies, tool activity and Stop stay with their own chat, and the sidebar marks chats that are running or have a new reply. Editing runs each work in their own Git worktree, Copilot connections keep one turn at a time, and a draft is kept when the limit is full.

**Usage tracker** in the navigation rail shows quota windows and reset times for supported accounts, plus hourly, daily, and weekly activity recorded by Honeycomb. Codex quota uses the signed-in CLI. To show OpenCode Go quota, set `OPENCODE_GO_API_KEY` or `OPENCODE_API_KEY` to the same Go key used by the CLI before launching Honeycomb.

### Run a Smart workflow

Smart asks whether to use the current model or delegate, with connector/model choices and reported or estimated usage. **Settings → Smart routing → Auto select best option** enables automatic routing. Connector and model IDs explicitly requested by the user constrain the route. If that route is unavailable, or a worker hits its usage limit, Smart pauses for a replacement and keeps the partial worktree. It rechecks availability before launching the chosen model.

The picker shows one card per provider account with its shared usage and a model dropdown. OpenCode backends (for example `opencode` and `ollama`) have separate cards. Choices are sent as structured connector/model IDs and recorded by name; internal worker numbers are never sent to the coordinator. Old saved workflows stuck on a worker-number question can refresh provider choices and continue their saved worktree. **Smart worker time limit** in Smart routing is configurable from 5 to 30 minutes (15 minutes by default). Hitting this runtime limit offers continuation with the same model or another provider; it does not mark provider quota as exhausted.

Open **Usage tracker** in the navigation rail to see connector limits, model catalogs, activity, and local budgets. Codex uses its reported quota windows. OpenCode Go can report shared quotas; OpenCode free-model allowances can be configured per model in tokens or credits (with a tokens-per-credit estimate). Free-model limit errors are recorded with their observed time. Reset times stay unknown unless configured, and a later successful request records when the model was working again. Copilot's daily budget is soft: Honeycomb counts local runs for pacing, rather than claiming these are Microsoft's monthly premium-request counts.

For Freebuff, configure an hours allowance, then use **Start task timer** when the task starts and **Pause task timer** when it stops. Submitting a reply or closing its embedded terminal stops the timer. Unclosed intervals are discarded on restart so app downtime is not counted. Waiting for a handoff does not start a timer. Local activity outside Honeycomb is not collected; a provider-reported account balance may include it. Estimates are labeled, and missing token/cost reports show unknown usage. Numeric activity is stored separately from chat history in `usage-journal.jsonl`; the legacy `usage-ledger.json` remains for budget compatibility. The activity view and CSV export read the journal, so deleting a chat does not remove its recorded usage. See [usage tracking](docs/usage-tracking.md) and the [implementation review and next-work plan](docs/usage-tracking-next-plan.md) for current coverage and limits.

Budgets are saved as JSON in Honeycomb's app-data `smart-settings.json`, alongside routing settings. A budget specifies `connector`, optional `provider` (the backend prefix for OpenCode), `limit`, `unit` (`requests`, `tokens`, `credits`, `usd`, or `hours`), `period` (`manual`, `day`, or `month`), `timezone` (`local` or `utc`), an existing `used` balance, and a `since` timestamp in milliseconds. Budgets share usage across all models in that provider; older exact `model` scopes are retained as labeled exceptions and can be converted in the tracker. Credit estimates also require `tokensPerCredit`. A manual period can specify `resetsAt`; after that time its balance becomes unknown until a new period is configured. No provider allowance is assumed by default.

Smart is on by default in the Chats composer. Open the model menu to choose the connector, model, and reasoning level. The composer’s **Settings** menu shows whether the next run uses **Smart** or **Solo** and its project access. Switch Smart off to use Solo; in a Solo Code chat, choose a per-chat time limit of 5, 10, 20, or 30 minutes (5 minutes by default). Workflow steps have their own time limits. Send follow-ups during a Smart run to guide its next decision.

Smart answers directly when it can, or proposes a worker and waits for **Approve agent** before launching it. Proposals explain how capable free or local workers can save paid usage. Under **Settings → Smart routing**, the **Agent control** slider offers **Agents off**, **Propose and ask** (the default), and **Automatic agents**. Save the setting to apply it to new runs. Automatic mode lets Smart launch workers as needed.

Smart uses quota information to conserve paid usage. If the orchestrator hits its limit, Smart picks another available model, keeps the completed results, and shows the switch in the workflow and a desktop notification. In **Settings → Smart routing**, you can also change the connector order, set model strengths and billing preferences, and configure when to use Freebuff. Say “no Freebuff” to exclude it for that run.

**Route order** in Smart routing is a saved policy. Pick the fallback mode (**same model**, **cross model**, or **smart** = the older automatic ranking), choose which billing you allow, and put your routes in priority order. One list drives workers and the coordinator. When a route runs out of usage, Smart moves to the next route in your order without a question, keeps the same worktree and milestone, and records both attempts. When the list has no route left, a continuous job parks once. A route that is not in the list is still available to the older ranking only when no policy is saved, so save a policy only when you want that order to decide.

When Smart reaches a Freebuff step on Windows, it sends a notification and parks the workflow. Choose **Open Freebuff** whenever you’re ready. Honeycomb copies `/model` before opening the terminal. Paste it and press Enter to open the model picker and copy the task, then select the model, paste the task, and send it. The always-on-top **Freebuff guide** shows the current step and instructions. Close it with its title-bar close button; reopen it with **Copy /model**, **Copy task**, or **Copy Freebuff prompt** on the handoff. Honeycomb also notifies you when a task or workflow prompt has been copied and when a workflow is waiting for a reply. Submit the completed reply in Honeycomb to continue. You can close the app and return to a parked handoff later.

### Plan a workflow

Project workflows appear alongside chats under their project in the Chats sidebar, including workflows launched from the library. Select a chat or workflow to show its latest-turn details. Send a follow-up to a finished Smart workflow to continue it with its earlier results and available worktree. A finished saved workflow can continue as Smart with its results and worktree; applied or discarded worktrees cannot be reused.

Freebuff workflow terminals open in a right-hand panel with separate session tabs. Switching tabs keeps the other sessions running. Honeycomb checks Freebuff's saved completed public replies for the submitted task and continues the workflow when it can match a fresh answer safely. Manual reply entry and export remain fallbacks when history is unavailable or cannot be matched. Running sessions cannot be removed from the panel; minimizing Honeycomb remains available.

Choose **Plan a workflow** in Workflows to draft and refine a plan. Saved workflows live in Honeycomb’s app data and can be saved without a project. Honeycomb imports existing workflow files from projects already in its saved project list.

In Chats, type `/workflow "Review changes" Focus on the import flow` to run a saved workflow by name. You can also use its ID. The Chats sidebar shows live step status. The conversation keeps each worker’s reply, review feedback, and revised attempts in execution order, including after you reopen it. The full timeline and reported token counts and costs are available in Workflows. Code steps use the project selected in Code. Editing steps share a Git worktree, where later Code steps can review or revise the changes. Chat steps run without project access.

Choose **Freebuff** as a subagent for a manual handoff. When the workflow reaches that step, Honeycomb copies the prompt and pauses. Paste and send the prompt in Freebuff, then paste the completed reply into the workflow timeline and choose **Submit reply and continue**.

Workflows offers three templates under **Templates**: **Build Honeycomb** plans with Codex, implements with OpenCode, adds an optional manual Freebuff contribution, reviews with Codex, revises with OpenCode up to two times, then asks you to approve the diff. **Build Honeycomb (no Freebuff)** is the same loop without the optional step. **Ranked build and review** is a two-step template: one Code worker builds, then a Chat worker reviews it. Both steps leave the model blank, so your saved route order selects them, and the template never applies a diff. A template is added to your saved workflows only when you choose it. Leave a step’s model blank to use the connector default, and pick a free OpenCode model when one is available.

### Connect an MCP client

Honeycomb runs a local MCP server over stdio. It lists routes, selects a route through the same resolver the app uses, scopes a project, starts a run, and reports a failure. The app writes its bridge token to `mcp-token` in its app-data folder. The server entry point is `dist/mcp/server.js` after `npm run build`. See [MCP setup](docs/mcp-setup.md). Freebuff stays a manual handoff; the reasons are in the [Freebuff MCP decision](docs/freebuff-mcp-decision.md).

### Chat connectors

In **Connectors → Add connector**, choose **Ollama**, **FreeLLMAPI**, **LM Studio**, **OpenRouter**, **Google Gemini**, **llama.cpp**, **vLLM**, or **Custom OpenAI-compatible**. Start the provider's server if it's local, enter its API base URL and any required key, then save the connection. **Refresh models** loads the catalog, or you can enter a manual model ID. **Test model** sends a short prompt to verify the selection. Choose **Use in Chat** to start a conversation. Each saved connection can have its own server and model. API keys are encrypted using the operating system's credential storage.

On Windows, choose **Microsoft Copilot for Windows** to use the signed-in desktop app. Honeycomb opens Copilot in the foreground, sends the prompt, and reads the reply through its accessibility controls. If those controls are unavailable, send the copied prompt in Copilot and paste the reply back into Honeycomb. Copied rich-text code blocks render as code, and **Save as code** formats a reply you copied as plain source.

Choose **Copilot Web** if you want chats to run in a hidden browser. Select **Sign in to Copilot** and complete your Microsoft sign-in in the window that opens. Honeycomb closes that window when chat is ready and uses its own browser profile for background chats. If your sign-in expires, return to Connectors to sign in again.

### Code runs

Use Code with trusted local folders. In read-only review, Codex uses its read-only sandbox. OpenCode uses agent permissions for project reads and searches. Claude Code gets only its Read, Grep and Glob tools, denies `.env` reads, loads no MCP servers, slash commands or project `.claude` settings and hooks, and keeps no session on disk. Your user-level Claude Code settings and hooks still apply. Your selected CLI can send the prompt and relevant code to its configured model. Responses stream into the transcript, and adjacent tool steps are expandable. Solo Code runs default to five minutes; choose a 5, 10, 20, or 30 minute limit for each chat in the composer’s **Settings** menu. Workflow steps use their separately configured time limits. Honeycomb saves projects and transcripts locally and shows the three newest chats per project until you expand the list.

Honeycomb gives each OpenCode review a temporary in-memory database. OpenCode loads its global model settings and saved provider credentials for the run. [OpenCode database setting](https://github.com/anomalyco/opencode/blob/v1.14.20/packages/opencode/src/storage/db.ts#L33-L38)

Open a saved chat to ask a follow-up with the same connector. Honeycomb includes recent prompts, replies, and recorded tool calls from that conversation. The composer shows how many earlier turns are included, shortened, or omitted. Expand **Activity** beneath a reply for the recorded tool calls, results, and errors. Choose **New chat** to start with an empty conversation.

In a Code chat with Codex, OpenCode, Claude Code or GitHub Copilot CLI, use the **Project access** selector to switch from **Read-only** to **Edit in worktree**, then send the request. Honeycomb creates a Git branch and worktree from the project's current commit and shows the base commit, worktree path, and per-file diff. Further edit requests in the same chat reuse the worktree until you apply or discard it. Choose **Review and apply…** to preview the changes against the project’s checked-out branch. **Apply reviewed changes** creates one local commit on that branch using your configured Git identity, with Honeycomb credited as a co-author by default. Commit or stash tracked edits in the project checkout before applying. If the worktree, target branch, or target commit changes, Honeycomb refreshes the review and asks you to approve it again. The editing worktree stays available for inspection. Use **Keep worktree** to retain the branch for review or **Discard worktree** to remove it after confirmation. Codex uses a write sandbox scoped to the worktree. OpenCode uses an edit agent with file and shell permissions in the worktree, with external paths and interactive approvals denied. Claude Code runs from the worktree with the CLI's own tool permissions. GitHub Copilot CLI runs there with its read, write and shell tools allowed, and URL access and agent memory denied.

Choose **Continue with…** on a finished run to hand the same worktree to Codex, OpenCode, Claude Code or GitHub Copilot CLI. Honeycomb sends a bounded task packet with the original goal, subtask, changed file references, recorded tests and the previous result (marked as untrusted). Edit the next instructions and choose which context to send. The previous writer must be finished, the worktree must belong to the open project, and an applied or discarded worktree is refused. Freebuff keeps its separate manual handoff.

Honeycomb saves a local checkpoint for chat and code runs. **Recoverable checkpoints** in the Chats details sidebar offers **Export handoff (.md)**, a redacted Markdown summary that works without a model reply, **Export checkpoint (.json)**, a re-importable copy of the same record, and **Import checkpoint…**, which validates a Honeycomb checkpoint file and lists it. **Resume checkpoint** verifies the worktree and its changes before starting another approved connector; it stays disabled when that worktree is not on this machine, so an imported checkpoint can be read and exported before it is resumed where the work exists. Checkpoints live in Honeycomb’s app data, not the project. Unfinished tasks are marked interrupted on the next launch; a completed apply is never replayed automatically. When a Codex or OpenCode Go quota window is down to 15% remaining, a running chat gets a notice in its transcript, a desktop notification and a checkpoint marked with the warning, so the task can be stopped and resumed before the limit is hit.

Use the **Model** dropdown in **Chats** or **Connectors**. Honeycomb saves a separate Code choice for Codex, OpenCode and Claude Code. Claude Code offers the `sonnet`, `opus` and `haiku` aliases, which resolve to the latest model in each family. The composer offers thinking levels when the selected model advertises them. OpenCode models come from the local CLI and public catalog. A public OpenCode model must appear in the local list before selection. **Test model** sends a short OpenCode prompt to verify that the selected model can answer. [OpenCode model selection](https://opencode.ai/docs/models/)

On Windows, choose **Freebuff** as the connector in a new Code chat. The first handoff opens the installed Freebuff CLI in a separate Git worktree. Follow-ups reuse the active worktree and reopen its most recent Freebuff conversation. Honeycomb copies your draft. Paste and send it in Freebuff, where you can also choose the model. When you return to Honeycomb, completed Freebuff replies appear in the chat and the diff refreshes below. Use **View chat** on a worktree card to reopen its replies. Open **Worktree options** to start a separate worktree, keep it, or discard it.

Run `npm test` to verify release selection, download integrity, model discovery, rate-limit handling, and worktree editing.

When you switch connectors after a Freebuff handoff, Honeycomb attaches the latest completed Freebuff exchange to your next message. The receiving chat keeps the prompt and reply as context for follow-ups, including model changes. Click **Use reply** on a worktree card to attach its exchange to the current draft, or **Remove Freebuff attachment** to send without it. For a full transcript, use **Copy export command** in the worktree card, run the command in Freebuff, then attach the export from Honeycomb.

## Build a Windows release

On Windows, run `npm ci` and `npm run dist:win`. The `release/` folder contains an installer (`Honeycomb-Setup-0.1.0-x64.exe`) and a ZIP of the app. To use the ZIP, extract the entire archive and open `Honeycomb.exe`. Node.js is bundled with the app; coding connectors and Git still need to be installed separately.

The GitHub **Windows release** workflow can also build these files: open **Actions → Windows release → Run workflow** and download the **Honeycomb-Windows** artifact when it completes.

To prepare a GitHub release, set `package.json` and its lockfile to the intended version, commit and push the changes, then push a matching tag (for example, `v0.1.0`). The workflow runs the tests, builds the installer and ZIP, adds SHA-256 checksums, and creates a **draft** in [GitHub Releases](https://github.com/RyRyGuy2/Honeycomb/releases). Review the draft and publish it when ready. A mismatched tag and package version stops the workflow.

These builds are unsigned. Windows may show an unknown-publisher warning. Code signing requires a signing certificate; automatic app updates are not configured.

## Project layout

| Path | Responsibility |
| --- | --- |
| `src/main` | Electron window, native folder picker, and IPC bridge |
| `src/renderer` | Chats, Workflows, and Connectors |
| `src/service` | Run lifecycle, event history, and subprocess supervision |
| `src/providers` | CLI detection and provider-specific invocation and event decoding |
| `src/shared` | Types for the desktop bridge, providers, and runs |

See the [design order](docs/design-order.md) for the milestones and how to verify each one.
