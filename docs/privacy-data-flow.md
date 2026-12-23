# Honeycomb privacy and data flow (PERS-5)

**Date:** 2026-12-15  
**Baseline:** branch `dev`, HEAD `cd09ff7`, read statically. No live network capture was made.

**Updated:** 2026-12-15: Microsoft Copilot for Windows and Copilot Web were removed; references were updated.

## 1. Summary

Honeycomb is a local workspace. Google sign-in is optional and only chooses which local data folder opens. It has no analytics, no crash reporting and no server of its own. Prompts, replies, project files and diffs are not sent anywhere by Honeycomb except to the connector, chat connection or local service that the owner chooses for that run.

Data can leave the machine in these ways:

- A chosen provider CLI (Codex, OpenCode, Claude Code, Copilot CLI, and the other CLI adapters) sends the prompt and anything it reads to its provider, under the owner's sign-in and the provider's terms.
- An HTTP chat connection (Ollama, LM Studio, OpenRouter, Gemini, vLLM, llama.cpp, FreeLLMAPI, custom OpenAI-compatible) sends the conversation to the configured base URL. A local URL stays local; a remote URL receives the messages.
- Freebuff and Freecode are manual handoffs; the provider CLI or app the owner uses handles any upload.
- Connector refresh and setup may download installers or packages (npm, uv, GitHub release for OpenCode) and may run provider CLIs that contact their service for model lists or usage.

The rest stays in `%APPDATA%\Honeycomb`, the chosen project folder, and each connector's own storage.

## 2. Where data lives

Default app-data folder on Windows: `%APPDATA%\Honeycomb` (`app.getPath("userData")`). POSIX paths exist in code but the owner's target is Windows. The runtime data folder is `%APPDATA%\Honeycomb\runtime` (default in `src/runtime/launcher.ts`; override with `HONEYCOMB_RUNTIME_DATA_DIR`).

### 2.1 App-data files

| Path under `%APPDATA%\Honeycomb` | Content | Notes |
| --- | --- | --- |
| `workspace.json` | Projects, selected project and mode, chat runs (prompts, events, replies, tool output, diffs, continuation data), worktree records (project path, worktree path, branch, base commit). | Plaintext UTF-8. Created by `src/service/workspace.ts` from the state in `src/main/index.ts`. |
| `chat-connections.json` | Saved HTTP chat connections: name, preset, base URL, model, and `encryptedKey`. | API key is encrypted with Electron `safeStorage` and stored base64; the rest is plaintext. |
| `connector-preferences.json` | CLI connectors removed with **Remove from Honeycomb** (`hidden` IDs). | Plaintext preference only; it does not contain CLI credentials or uninstall a CLI. |
| `checkpoints.json` | Up to 40 handoff checkpoints: goal, task, completed/decision notes, changed file names, test results, blockers, worktree reference. | Plaintext. Imported values are bounded and redacted by `validateCheckpoint`. |
| `workflow-runs.json`, `smart-runs.json` | Desktop workflow and continuous job run state, including prompts, step inputs and results. | Plaintext. |
| `smart-settings.json` | Smart routing settings, route policy, strengths, usage budgets. | Policy values are validated to reject secret fields and secret-looking values in `src/shared/model-routes.ts`. |
| `commit-settings.json`, `agent-runs.json`, `kilo-free-only.json` | Commit attribution, concurrency limits, Kilo free-model preference. | Small settings files. |
| `usage-ledger.json` | Legacy usage history ledger. | Kept for migration; usage lives in the journal now. |
| `usage-journal.jsonl` | Durable usage journal: usage counters, run records, observations, incidents, adjustments, selections. | Does not contain prompts, source files, credentials or raw CLI logs. Incident snippets and manual notes pass `redactSnippet`. |
| `usage-backups/` | Up to seven verified copies of the usage journal (`usage-journal-*.jsonl`) and `corrupt-*.jsonl` quarantine copies. | Plaintext. |
| `workflows/` | Saved workflow definitions in `workflows/<id>.json`. | Imported from `<project>/.honeycomb/workflows` once; project copies stay in place. |
| `agent-graphs/` | `definitions/`, `layouts/`, `views/`, `executions/` JSON records, including agent prompts, results and events. | Plaintext; files limited to 1 MB. |
| `checkpoints.json.tmp`, `*.tmp` | Temporary copies during atomic renames. | Leftover after a crash; safe to remove when the app is closed. |
| `connectors/` | App-managed installs (npm/uv managed tools, downloaded OpenCode under `connectors/opencode/<version>/`, connector setup working directory `connectors/setup/`). | Removed by factory reset. |
| `worktrees/` | Git worktrees for desktop editing runs. | Each is a real checkout of the owner's project with a `honeycomb/edit-*` branch. Kept until keep/discard/apply; never removed automatically. |
| `runtime/` | Background runtime data. See 2.2. | Not removed by factory reset (see section 7). |
| Chromium session data | Default Electron session cache, cookies and storage; legacy Chromium profile data such as `Partitions/`, `Cache/` and `Code Cache/` may remain under app data. | The default session and the legacy Copilot Web partition (`persist:honeycomb-copilot-web`) are cleared by factory reset through `session.clearData()` and `clearAuthCache()`; other legacy profile folders are not included in backups and can be removed manually while closed. |

### 2.2 Runtime folder

| Path under `%APPDATA%\Honeycomb\runtime` | Content |
| --- | --- |
| `runtime.db` | SQLite database (WAL): runs with goal, prompt, status, reason, summary, result and ordered events; plans; assignments; attempts and lease metadata; workers; credentials stored only as SHA-256 token hashes; artifacts (kind, path string, hash, size); route health. |
| `owner-token` | Plaintext 64-hex owner credential. Keep private. |
| `config.json` | Saved runtime policy: allowed project paths, connectors and models, route orders, budgets, concurrency and lease limits. |
| `runtime.log`, `runtime-start.log` | Append-only runtime and launcher logs. `runtime.log` contains run wait reasons and failure messages; `runtime-start.log` captures early startup output. No rotation is implemented. |
| `runtime.json` | PID and endpoint of the running runtime. |
| `runtime.owner`, `start.lock` | Ownership locks. |
| `runtime-start.cmd` | Temporary launcher script with `HONEYCOMB_*` environment values; removed after a successful start, may remain after a failed start. |
| `worktrees/` | Worktrees created for runtime (MCP) editing attempts. Kept as work records. |
| `runtime.version` | Runtime data format marker. |

### 2.3 Project folder and connector data

- The chosen project folder is read by runs and by the Git worktree manager. Creating and applying an edit creates a `honeycomb/edit-<id>` branch and `.git/worktrees` metadata in the project's Git directory. Apply adds one local commit to the checked-out project branch only after approval; Honeycomb never merges, pushes or applies edits by itself.
- Legacy project workflows under `<project>/.honeycomb/workflows` are read and imported into app data; the source files are not deleted.
- Freebuff exports `freebuff-result*.md` in its worktree. Honeycomb reads it and Freebuff's own local chat history at `%USERPROFILE%\.config\manicode\projects\<worktree-folder>\chats\<timestamp>\chat-messages.json` (or `FREEBUFF_CONFIG_DIR`) to match a reply. That history belongs to Freebuff and is not copied into Honeycomb app data.
- Ordinary Claude Code chats let the CLI save its session under `~/.claude/projects` (or `CLAUDE_CONFIG_DIR`) so a follow-up can resume it. Deleting a chat offers to delete that chat’s session files too, and leaves every other Claude session alone. Factory reset offers the same for every Honeycomb chat. Removing a project does not remove them. Workflow, graph, planner, runtime and connector-test runs save no Claude session.
- Connector sign-ins and credentials (Codex/Claude/OpenCode/Kilo/Kiro/etc.) live in each CLI's own storage (`CODEX_HOME`, `GROK_HOME`, `~/.local/share/junie`, and similar). Honeycomb does not copy those credentials. Honeycomb passes a narrow allowlist of environment variables plus that connector's documented auth variable names (for example `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GH_TOKEN`) to its child CLI.
- The chat API key is never returned to the renderer. The renderer sees `hasApiKey` and the profile fields only.

## 3. What is sent to each chosen connector

For every run, Honeycomb sends the prompt and the context that the feature builds. It does not add hidden telemetry.

| Feature | Data given to the chosen connector | Where it goes |
| --- | --- | --- |
| Chat (CLI connector) | The user message; bounded conversation turns for follow-ups; model/effort choice; optional Freebuff context the user attached; tool activity occurs under the CLI's own rules. Codex and OpenCode chat modes disable tools. | The selected CLI, which sends it to its provider. |
| Code (review or edit) | Prompt with project context; project folder path; for edit runs, the worktree path. The CLI may read files and run commands under its own permissions. Codex review is `read-only`; Codex edit is `workspace-write` on the worktree with network disabled. | The selected CLI and provider. |
| Continuation / checkpoint resume | Bounded packet: original goal, previous subtask, worktree branch/path, changed file names, recorded tests, optional previous result marked as untrusted data, and the owner's brief. | The newly chosen CLI. |
| Workflows | Step prompt built from the workflow definition, upstream step inputs/results, and project access. | Each step's selected connector. |
| Agent graphs | Agent prompt, shared goal, assigned dependencies' bounded results, and the shared worktree. | Each agent's selected connector. |
| MCP / runtime | Caller-supplied prompt and goal, project path, explicit route requirements, dependency results, acceptance criteria; worker checkpoints and results return to the runtime. The runtime then uses the same native connector adapters. | Local runtime over the named pipe; the actual prompt goes to the chosen native connector. |
| HTTP chat connections | The chat messages (including follow-ups) and selected model, to `<baseUrl>/chat/completions`; model list to `<baseUrl>/models`; bearer API key in the request header. Redirects are refused. | The configured server. HTTPS is recommended unless the URL is local. |
| Freebuff / Freecode | Honeycomb copies the prompt or opens a terminal/worktree; the owner sends it in Freebuff/Freecode. Freebuff replies are read from its local history or export. | Freebuff/Freecode and their providers. |

The chosen connector CLI and its tools may read, modify or transmit project files as authorized by the owner's sign-in and the connector's own settings. Honeycomb's worktree isolates edits only for editing runs; it does not sandbox a CLI or the whole machine. Review each provider's data terms and avoid putting secrets or sensitive files in a project or prompt unless the chosen provider may receive them.

## 4. What stays local

- `workspace.json`, runtime database, checkpoints, workflow/graph records, usage journal, logs, chat connection file and worktree metadata.
- The usage journal and its backups contain counters, timestamps, model/account/pool identifiers, incident snippets and notes; they exclude prompts, source files, credentials and raw CLI logs.
- Checkpoint Markdown/JSON exports, usage JSON/CSV exports and handoff files are written only to a path the owner picks in a save dialog. Exports redact credential shapes in checkpoints and incident snippets in usage data. Treat exported files as sensitive.
- The local runtime endpoint is a per-user named pipe on Windows (`\\.\pipe\honeycomb-runtime-<hash of data dir>`) or a Unix socket in the temp folder. It does not listen on TCP. Every request except `ping` needs a token. Tokens are checked against stored hashes; the owner token also exists in plaintext in `runtime/owner-token`.
- The MCP adapter is a local stdio process. Its protocol data goes to the MCP client that started it (for example Codex). Honeycomb does not upload it.
- No prompts, replies or project contents are included in usage records, backup rotation or launch probes. Files are not sent to Honeycomb or any analytics endpoint because no such endpoint exists.

## 5. Credentials and restore caveat

- Chat API keys use Electron `safeStorage` (DPAPI on Windows). They decrypt only in the same Windows user context. After restoring a backup to another Windows account or machine, the key cannot be decrypted; Honeycomb reports "Could not unlock the saved API key. Enter it again in Connectors."
- Connector CLI sign-ins are not in Honeycomb's data folder and are not backed up by Honeycomb. After a restore or machine change, sign in again in each connector CLI (`codex login`, `kiro-cli login`, `grok login`, and so on).
- The runtime `owner-token`, `config.json`, database and worktree records are restored with the folder. Anyone who can read the restored folder can use the owner token against a runtime that uses that folder. Treat every backup as sensitive.
- Worker tokens are returned once by `register_worker` and stored only as hashes in `runtime.db`. A client that keeps a worker token must protect it; there is no current UI to list or revoke workers (planned as MCP-3).

## 6. Local retention

| Data | Retention as implemented | Cleanup |
| --- | --- | --- |
| Chat history in `workspace.json` | Until the chat is deleted or the file is removed. No automatic pruning. | Delete the chat in the sidebar; or factory reset; or manual file removal while the app and runtime are stopped. |
| Runtime runs, events, prompts, results, artifacts in `runtime.db` | Kept indefinitely. No delete-run command or UI was found. | Stop the runtime and remove `runtime.db` to delete all runtime history (this also removes worker/credential rows; the owner token is re-saved on next start). Remove runtime worktrees separately. |
| Checkpoints `checkpoints.json` | Newest 40 by update time. Unfinished ones become `interrupted` at startup. No delete action was found. | Remove `checkpoints.json` while closed, or replace by factory reset when it is included. |
| Usage journal | Kept indefinitely; nothing prunes it. | Manual removal of `usage-journal.jsonl`, `usage-ledger.json` and `usage-backups/` while closed; per-store backups keep the 7 newest copies. |
| Workflows, graphs, graph executions | Until deleted in the UI or files removed. | Delete actions in the app; factory reset removes `workflows/` and `agent-graphs/`. |
| Worktrees | Kept until explicit keep, apply or discard. Never removed automatically; discarded/applied directories stay on disk but records move to terminal states. | Discard in the app (confirmation required) or manual `git worktree remove` plus `git branch -D honeycomb/edit-<id>`. |
| Runtime logs | Append-only; no rotation. | Stop the runtime, then delete `runtime/runtime.log` and `runtime/runtime-start.log`. |
| Freebuff history | Owned by Freebuff. | Manage in Freebuff or delete under `%USERPROFILE%\.config\manicode`. Honeycomb does not remove it. |
| Connector CLI sign-ins | Owned by each connector. | Sign out in the connector CLI or delete its own config. |
| Electron caches and storage | Kept in `%APPDATA%\Honeycomb`. | Factory reset clears the default session and the legacy Copilot Web partition; manual folder removal while closed also removes other legacy `Partitions/` data. |

## 7. Deletion and retention controls

In-app actions inspected:

- Delete a chat in the sidebar (removes it from `workspace.json` and, unless unchecked, removes Claude Code’s saved session for it).
- Delete a saved workflow, agent graph or graph execution.
- Discard a worktree with confirmation; replace or remove a chat connection in Connectors (removing the connection removes its stored encrypted key); remove a CLI connector in Connectors (hides it in Honeycomb, stops new runs and routing for it, and keeps the CLI, its sign-in and its saved model).
- Usage export/import and manual readings. No "delete all usage history" button was found.
- Export my data (Settings) writes everything the desktop saved to one JSON file, without API keys, including recognizable ones pasted into a chat. Background run history from `runtime.db` is included, except its credentials table.
- Daily backup (Settings) is off until the owner picks a folder and a passphrase. Files are encrypted with AES-256-GCM under a scrypt key; the key is kept with `safeStorage` and the passphrase is never saved. `runtime.db` is included as an SQLite snapshot without credentials; runs that were active are saved as interrupted, so a restore never restarts them. A restore stops the runtime first.
- The first start asks the user to confirm they are 13 or older and accept the terms. Only the accepted version is stored, in `app-settings.json`. Work sent straight to the runtime through MCP is not gated.
- The update check asks the GitHub releases API for the latest version at most once a day. It is on in installed copies, off in development builds, and can be turned off in Settings.
- Google sign-in (optional, off until a Google client file is added) uses the system browser, a one-time `127.0.0.1` listener, PKCE, `state` and `nonce`, and checks the ID token’s signature. Tokens are dropped after the name, email and account ID are read. `accounts.json` in the main data folder keeps the name, email, a SHA-256 prefix of the account ID and each account’s folder.
- Each account’s data is in its own folder: `accounts/<id>`, or the main folder for the account that took over the data already there. The folders are separate, not encrypted from one another. Signing out stops that account’s background runtime. An MCP client that was set up while the account was signed in still starts that account’s runtime until MCP setup is run again.
- `honeycomb.log` records app errors locally, with known credential formats and the home folder removed. It holds about 2 MB at most and is never sent.
- Factory reset (Settings) clears listed files and folders: `workspace.json`, `workflow-runs.json`, `smart-runs.json`, `smart-settings.json`, `commit-settings.json`, `agent-runs.json`, `usage-ledger.json`, `usage-journal.jsonl`, `chat-connections.json`, `connector-preferences.json`, per-connector model files, `agent-graphs/`, `connectors/`, `workflows/`, `usage-backups/`, default Electron browser data, and the legacy Copilot Web partition. It keeps project files and Git worktrees by design.

Factory reset also removes `checkpoints.json`, `kilo-free-only.json`, `app-settings.json`, `backup-settings.json`, the error log, `before-restore/` and everything in `runtime/` except its worktrees. It stops the runtime first, and refuses while a background run is active. It offers to delete Claude Code’s saved sessions for Honeycomb chats. `worktrees/` and `runtime/worktrees/` stay because they can hold edits that exist nowhere else; the confirmation says so. Backups and exports the owner saved elsewhere also stay.

Manual steps for a fuller erasure:

1. Close Honeycomb. The background runtime can stay alive after the window closes. Read `pid` from `%APPDATA%\Honeycomb\runtime\runtime.json` and end that process (for example `taskkill /PID <pid> /T /F` from a terminal), or call the runtime's `shutdown_runtime` through an owner client.
2. Delete the chosen items under `%APPDATA%\Honeycomb`: `runtime/` (all runtime history, credentials, logs and runtime worktrees), `checkpoints.json`, `worktrees/` (prefer discarding worktrees in the app first), `Partitions/` (legacy browser profile data, if present), `kilo-free-only.json`, `*.tmp`. Do not delete the whole folder unless you also want to remove projects settings; project folders live elsewhere and are never inside `%APPDATA%\Honeycomb`.
3. For worktrees removed outside the app, use `git -C <project> worktree remove <worktree-path>` and `git -C <project> branch -D honeycomb/edit-<id>`. Never delete a project checkout to clean up a worktree.
4. Remove project workflow files under `<project>/.honeycomb/workflows` only if the owner wants them gone; Honeycomb keeps those project files.
5. Sign out of connector CLIs separately, and clear Freebuff history in Freebuff if wanted.
6. Uninstall note: `electron-builder.yml` sets `deleteAppDataOnUninstall: false`, so uninstalling Honeycomb leaves `%APPDATA%\Honeycomb` in place. Delete it manually after uninstalling if required.

Backups: treat `%APPDATA%\Honeycomb` as sensitive. Stop the runtime before copying `runtime.db` (or take a SQLite snapshot) so the WAL and database are consistent. A restored copy on another Windows account needs chat API keys re-entered and connector CLIs signed in again. See the eventual PERS-1/PERS-2 backup and restore procedure for the supported method.

## 8. Outbound network map

| Trigger | Destination | Data |
| --- | --- | --- |
| Chat/Code/Workflow/Graph/MCP run | The chosen CLI's provider | Prompt/context as described in section 3, and whatever the CLI's tools read. |
| HTTP chat profile, model discovery, test prompt | Configured base URL only (redirects refused) | Messages, model ID, API key header. |
| Google sign-in, when the user starts it | `accounts.google.com` in the system browser; `oauth2.googleapis.com` and `www.googleapis.com` from the app | OAuth client ID, one-time code and PKCE verifier. No chats, projects or settings. |
| Freebuff / Freecode handoffs | Local terminal; the provider handled by Freebuff or Freecode | Prompt via clipboard or terminal. |
| Connector refresh, model or usage reader | The installed CLI (which may call its provider) | Version/help/model/usage queries. Managed installs fetch npm/uv packages or the pinned OpenCode GitHub release (SHA-256 verified). |
| MCP client and desktop | Local named pipe / Unix socket | Runtime requests and responses; no remote endpoint. |

Honeycomb does not contact a Honeycomb-operated service, checks GitHub for updates as described in section 7, and does not send crash reports.
