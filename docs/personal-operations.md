# Personal operations: data, backup, restore and recovery

**Date:** 15 December 2026  
**Scope:** Personal-use operations for the owner's Windows machine (finish-plan items PERS-1, PERS-2, PERS-4 and PERS-7).  
**Tools:** `scripts/personal-backup.mjs`, `scripts/personal-diagnostics.mjs` and `test/personal-ops.test.mjs`. These are manual local CLI helpers. They do not change the app UI, the runtime or existing source files.

Nothing in these tools uploads data. The diagnostics report and backup manifest are local files. Review them before sharing them.

## 1. Data inventory

Honeycomb's desktop app-data folder is Electron's `app.getPath("userData")`. On Windows that is `%APPDATA%\Honeycomb`. In Git Bash, use `"$APPDATA/Honeycomb"`. In this document, relative paths are under that folder unless marked otherwise.

The background runtime uses `%APPDATA%\Honeycomb\runtime` by default (see `defaultRuntimeDataDir` in `src/runtime/launcher.ts`). `HONEYCOMB_RUNTIME_DATA_DIR` or `--data-dir` can move it. The desktop always passes its own `runtime/` subfolder.

Source references: `src/main/index.ts` (all `app.getPath("userData")` stores), `src/service/factory-reset.ts`, `src/service/workspace.ts`, `src/service/usage-store.ts`, `src/service/usage-ledger.ts`, `src/service/chat-profiles.ts`, `src/service/connector-preferences.ts`, `src/service/workflows.ts`, `src/service/agent-graphs.ts`, `src/service/checkpoints.ts`, `src/service/worktree.ts`, `src/service/connector-setup.ts`, `src/providers/opencode-install.ts`, `src/runtime/main.ts`, `src/runtime/store.ts`.

| Location | Contents | Sensitivity | In personal backup? |
| --- | --- | --- | --- |
| `workspace.json` | Last project, project list, chat runs and events (prompts, replies, tool text, usage, worktree records), mode. | Private prompts, replies, project names and paths. | Yes |
| `checkpoints.json` | Saved run checkpoints with task text, bounded result snippets, files and quota risk. | Private task and result text. | Yes |
| `chat-connections.json` | Chat connection profiles: preset, name, base URL, model, `encryptedKey` (Electron `safeStorage`, Windows DPAPI). | API keys and private endpoints. | Yes. The key stays encrypted and may need re-entry on another Windows account or machine. |
| `connector-preferences.json` | CLI connectors removed from Honeycomb (`hidden` provider IDs). | Low; local preference only. | Yes |
| `commit-settings.json`, `agent-runs.json`, `smart-settings.json`, `kilo-free-only.json` | Commit attribution, concurrency settings, Smart route order, models, budgets, provider preferences. | Low to medium; reveals provider and project choices. | Yes |
| `usage-journal.jsonl` | Append-only JSONL usage observations and learning records. Nothing in the store prunes history. | Usage history and account/model use. | Yes |
| `usage-ledger.json` | Freebuff usage run and workflow counters. | Usage history. | Yes |
| `usage-backups/` | Verified usage journal snapshots and `corrupt-*.jsonl` quarantine files. | Usage history. | Yes (skip `*.tmp`) |
| `workflow-runs.json`, `smart-runs.json` | Workflow and Smart run records: goals, steps, feedback, replies, diffs, worktree references. | Private goals, replies and code diffs. | Yes |
| `workflows/` | Saved workflow definitions (`*.json`) and `.project-workflows-imported` marker. | Project workflow content. | Yes (skip `*.tmp`) |
| `agent-graphs/` | `definitions/`, `layouts/`, `views/`, `executions/` JSON files. | Graphs, agent prompts and execution records. | Yes |
| `<provider>-model` (one per CLI provider) | Selected model ID text file, for example `codex-model`. | Low. | Yes; absent files are listed in `missing`. |
| `worktrees/` | Git worktrees created by the desktop for edit runs and manual handoffs. Holds project code and uncommitted edits. A worktree `.git` file points back to the original repository. | Project source code and unreviewed edits. | Yes. `node_modules/` is skipped; `.git` pointer files are kept. |
| `connectors/` | App-managed installs (`managed/npm`, `managed/python`, `opencode/<version>`) and setup working folders (`setup`). | Reinstallable tools; no personal state. | No; excluded as reinstallable and often large. |
| `runtime/runtime.db` | Durable runtime SQLite database: runs, events, plans, assignments, attempts, workers, credentials (token hashes), artifacts references, route health, meta. `PRAGMA user_version = 1`. | Prompts, goals, results, project paths and run history. | Yes. Snapshot with SQLite `VACUUM INTO`, then `PRAGMA integrity_check`; the live DB file is not copied raw. |
| `runtime/config.json` | Runtime revision, allowed project paths, connectors/models, route lists, budgets and limits. | Project paths and routing policy. | Yes |
| `runtime/runtime.version` | Runtime data version marker (`1`). | Low. | Yes |
| `runtime/worktrees/` | Worktrees created by the runtime for runtime edit attempts. | Project code and edits. | Yes (`node_modules/` skipped) |
| `runtime/owner-token` | Plaintext runtime owner bearer token. | Secret credential. | No. Excluded so a backup has no plaintext token. The runtime issues a new token after restore. |
| `runtime/runtime.json`, `runtime/runtime.owner`, `runtime/runtime-start.cmd` | PID/endpoint state, owner lock and generated launch script. | Process state. | No |
| `runtime/runtime.log`, `runtime/runtime-start.log`, `*.log` | Runtime logs. May contain paths, run IDs and errors. | Local operational data. | No; logs are excluded. |
| `runtime/runtime.db-wal`, `runtime.db-shm`, `runtime.db-journal` | Live SQLite side files. | Database state. | No; the snapshot replaces them. |
| `Partitions/`, `Cache/`, `Code Cache/`, `GPUCache/`, `DawnCache/`, `ShaderCache/`, `Local Storage/`, `Session Storage/`, `Preferences`, `Local State`, `Cookies` | Electron browser profile and caches. Legacy profile data from older versions may remain; factory reset clears the retired Copilot Web partition. | Browser cookies and caches; machine-bound. | No; sign in again after restore. |
| `factory-reset.pending`, `*.tmp`, `*.pending` | Transient reset marker and incomplete writes. | None; stale partial data. | No |
| Project folders (outside app data) | Selected project folders, their Git repositories, `Documents/` and `.honeycomb/workflows` inside a project. | Owner project data. | No. Back up projects separately. |
| CLI sign-in state (outside app data) | Files and credential stores used by Codex, OpenCode, Claude Code, Copilot CLI and other CLIs. | Account credentials. | No. Sign in again where needed. |

**Factory reset scope.** The reset code in `src/service/factory-reset.ts` removes `workspace.json`, `workflow-runs.json`, `smart-runs.json`, `smart-settings.json`, `commit-settings.json`, `agent-runs.json`, `usage-ledger.json`, `usage-journal.jsonl`, `chat-connections.json`, `connector-preferences.json` and `{provider}-model` files (and their `.tmp` files), plus the folders `agent-graphs/`, `connectors/`, `workflows/` and `usage-backups/`. It also clears Electron browser data for the default session and the retired Copilot Web partition. Project files and Git worktrees stay on disk. Files such as `checkpoints.json`, `kilo-free-only.json`, `worktrees/` and `runtime/` are not in that reset list; remove them manually if you want a completely clean folder.

**Do not copy a live data folder manually while the desktop or runtime is running.** Use `personal-backup.mjs`, which snapshots SQLite consistently and lists what it excluded.

## 2. Backup, verify and restore

Requirements: Node 22.12 or newer. The scripts use only Node built-ins (`node:sqlite` prints an experimental warning on Node 22; that warning is expected).

### 2.1 Make a backup

Close the desktop and stop active runs first if you can. The SQLite snapshot is consistent even while the runtime is open, but a stopped app gives the quietest copy. The runtime stays in the background after the desktop window closes; stop active runs before stopping the runtime, and do not kill the runtime during an active provider turn.

In Git Bash (the default data folder can be omitted; it is shown for clarity):

```sh
node scripts/personal-backup.mjs backup \
  --data-dir "$APPDATA/Honeycomb" \
  --out "$HOME/honeycomb-backups/2026-12-15"
```

The output folder must be absent or empty and must be outside the app-data folder. The script creates:

- `data/` with the inventory files in the same relative layout.
- `manifest.json` with the timestamp, source path (home folder shown as `<home>`), file list, byte sizes, SHA-256 hashes, missing optional files, excluded items, sensitivity notes and SQLite snapshot details.

What the backup does:

- Copies the allowlisted app-data files, saved workflows, agent graphs, usage backups, desktop worktrees and runtime worktrees.
- Skips `*.tmp`, locks, logs, runtime tokens, connector installs, browser data and project folders.
- Creates `data/runtime/runtime.db` with `VACUUM INTO` from the live database, then checks `PRAGMA integrity_check`. It does not copy `runtime.db-wal`, `-shm` or `-journal`.
- Runs `verify` on the new backup before reporting success.
- Does not encrypt the backup. Store it on protected media or a protected location. Treat it as sensitive because it holds prompts, replies, usage history and project worktree files.

### 2.2 Verify a backup

```sh
node scripts/personal-backup.mjs verify --backup "$HOME/honeycomb-backups/2026-12-15"
```

`verify` checks every manifest path for safety, file presence, byte size and SHA-256. It also fails on extra files that the manifest does not list, on duplicate entries, and when the SQLite snapshot fails `integrity_check`. It prints a JSON result and exits with status 1 when verification fails. `database.present` is false for a backup that had no `runtime.db`.

### 2.3 Restore into an isolated folder

Restore always writes to a separate target. It refuses:

- the live app-data folder (default `%APPDATA%\Honeycomb` or `--data-dir`), any path inside it, or a parent path that contains it;
- the backup folder itself;
- a target that exists and is not empty;
- any backup that fails verification.

```sh
node scripts/personal-backup.mjs restore \
  --backup "$HOME/honeycomb-backups/2026-12-15" \
  --to "$HOME/honeycomb-restore-check/2026-12-15" \
  --data-dir "$APPDATA/Honeycomb"
```

The script copies every manifest file, rechecks each copied file's SHA-256, and runs `integrity_check` on the restored `runtime.db`. The result is a complete app-data folder in the isolated target. Use it to inspect files or to check a restore without touching current data.

### 2.4 Put a restored copy into use (manual, deliberate steps)

The script never restores over live data. To replace the live folder:

1. Close the desktop and make sure no runtime run is active. Shut the runtime down cleanly (stop runs first; the runtime accepts an explicit shutdown request and exits cleanly on termination signals). Do not kill it mid-turn.
2. Keep the current folder as a fallback. For example, in Git Bash:

   ```sh
   mv "$APPDATA/Honeycomb" "$APPDATA/Honeycomb.before-restore-2026-12-15"
   ```

3. Copy the verified isolated restore into place:

   ```sh
   cp -R "$HOME/honeycomb-restore-check/2026-12-15" "$APPDATA/Honeycomb"
   ```

4. Start Honeycomb. Open the projects, chats, workflows, graphs and usage view you care about and confirm representative records.

After a restore, expect to do these things:

- **Chat API keys:** `chat-connections.json` keeps the encrypted key. If the Windows account or machine changed, Electron cannot decrypt it. Enter the key again in Connectors. The profile and other settings stay.
- **Runtime token:** `runtime/owner-token` is not in the backup. The runtime creates a new token and stores its hash in `runtime.db`; the desktop and MCP adapter read the token file from the data folder, so they reconnect without manual token edits.
- **Connectors:** managed installs in `connectors/` are not included. Reinstall them with connector setup, or use an installed CLI on PATH. CLI sign-ins outside app data are unchanged on the same machine. Connectors removed from Honeycomb stay removed after a restore; add them again from **Add connector**.
- **Worktrees:** restored worktrees are plain file trees whose `.git` file points to the original project repository. If a project moved, move it back or repair the link in the project repository (`git worktree repair <worktree-path>` is a manual Git command). If a worktree is no longer wanted, review its diff and discard it explicitly in Honeycomb. Never delete a worktree that has unreviewed work.
- **Projects:** project folders are not in the backup. Restore them separately if they were lost or moved. Documents inside a project also need a project-level backup.
- **Usage:** the journal, ledger and backups are restored. Unknown or missing estimates stay unknown; no estimate blocks a run.

## 3. Upgrade and rollback

The app version is `0.1.0` (`package.json`). Local use does not require signing or public releases.

**Before an upgrade:**

1. Make and verify a backup with `personal-backup.mjs`.
2. Note the app version, data paths and active connectors.
3. Keep the previous app build or installer so you can go back.

**Update on this machine (development build):**

```sh
git pull
npm ci
npm run typecheck
npm test
npm start
```

For an unsigned local installer or ZIP: `npm run dist:win`. Install it over the old version or choose a new folder. The uninstaller does not delete app data (`deleteAppDataOnUninstall: false` in `electron-builder.yml`).

**Data compatibility:**

- `runtime.db` uses `PRAGMA user_version = 1` and `CREATE TABLE IF NOT EXISTS`. A newer build may add tables or columns; older builds do not know them.
- JSON state files carry version fields or validators: `workspace.json` (version 1, plus project array checks), `chat-connections.json` (version 1), `connector-preferences.json` (version 1), `usage-ledger.json` (version 1), checkpoints (`version: 1`), usage exports (`JOURNAL_VERSION`), workflows and graphs (validated before use). Unsupported or malformed files are refused or ignored by their stores rather than silently rewritten.
- Agent graph history has explicit migration support (`migrate-agent-graphs`); old workflow definitions in a project can be imported once through the workflows store marker. There is no general automatic downgrade of newer state files.

**Rollback rule:** roll back only when the restored data is compatible with the older build. If a newer version wrote data that the older version cannot read, do not downgrade in place. Restore the pre-upgrade backup instead:

1. Stop the desktop and runtime and keep the current folder aside.
2. Restore the pre-upgrade backup into an isolated folder and verify it.
3. Copy the verified restore into `%APPDATA%\Honeycomb` while the app is stopped.
4. Start the older build and check representative records; re-authenticate if the Windows account changed.

Do not mix files from two versions in one data folder.

## 4. Failure and recovery paths

| Failure | What the code does | Owner action |
| --- | --- | --- |
| Disk full | JSON stores write `*.tmp` then rename; a failed write leaves the old file. The usage journal appends and falls back to a full atomic snapshot after a write error. Runtime SQLite writes are transactional. | Free disk space and retry. Do not delete a `.tmp` file until the main file opens correctly. If a main file is corrupt, restore it from a verified backup. Diagnostics lists leftover `.tmp` files. |
| Corrupt or partial data | JSON stores log a read error; invalid workspace history is skipped, checkpoints drop invalid entries. The usage store counts corrupt lines, copies the original to `usage-backups/corrupt-<timestamp>.jsonl` and compacts valid records. `runtime.db` fails `integrity_check` instead of being trusted. | Keep the folder. Restore the corrupt file or database from a verified backup. Check the restored copy in isolation first. The usage journal normally keeps valid records while preserving the unreadable lines. |
| Missing or moved project or worktree | Git and worktree operations fail with a clear error. Worktree records stay in `workspace.json`; Honeycomb never removes a worktree automatically. | Move the project back, re-add it, or explicitly keep/discard the worktree after review. Repair a moved worktree with Git only after reading its diff. |
| Interrupted process (crash, power loss, killed runtime) | On restart the runtime marks affected runs `interrupted` and expires open leases. Interrupted edits are never replayed automatically. | Inspect the run and its worktree, then start a new run or continue where supported. Check a checkpoint or the run history for preserved context. |
| Timeout | A provider turn that exceeds its time limit is stopped; the run ends with a failure/stop status and its worktree stays. | Read the result, keep or discard the worktree, and retry with a longer limit or another connector. |
| Network loss | Cloud chat calls and CLI connectors fail in the run with an error. Local-model routes work only while their local server runs. Unknown usage stays unknown. | Reconnect and retry. No automatic replay of an interrupted edit. |
| Expired sign-in | The connector run fails; runtime route health records `auth-required` evidence for a period until the route is rechecked. Available routes are reported from discovery, not guessed. | Sign in again in the connector's terminal (`codex login`, `copilot login`, `kiro-cli login`, and so on), then choose **Refresh** in Connectors. |
| Factory reset | A pending marker is written first, then the next start clears the listed state files and folders and browser data, and removes the marker. Project files and Git worktrees stay on disk. | Only reset after a verified backup. Restore the backup if the reset was unintended. |
| Runtime stopped during active work | Accepted runs are durable; an interrupted run is marked, not replayed. | Start a new run. Do not expect a half-finished edit to continue by itself. |

For all cases: a run stopped by a crash or restart is not a failure you can "resume" by restarting. Review what was preserved, then make a new explicit request.

## 5. Diagnostics

`scripts/personal-diagnostics.mjs` builds a local status report. It does not contact the network, run CLIs or read project folders.

```sh
# JSON to the terminal (default). Home folder appears as <home>.
node scripts/personal-diagnostics.mjs --data-dir "$APPDATA/Honeycomb"

# Markdown report saved locally.
node scripts/personal-diagnostics.mjs \
  --data-dir "$APPDATA/Honeycomb" \
  --format md \
  --out "$HOME/honeycomb-diagnostics-2026-12-15.md"

# Keep full paths (only when needed).
node scripts/personal-diagnostics.mjs --show-paths
```

The report includes:

- App version from `package.json`, Name/ProductName, Node version, OS platform, release and architecture.
- The data folder path (home folder redacted as `<home>` by default) and inventory presence, file counts and sizes for the app-data inventory.
- Workspace summary from `workspace.json`: project count, chat run count and status counts, worktree record counts by state. No prompts, replies, paths or project names.
- `runtime.db`: presence, size, `integrity_check` result, schema version, count-only tables: runs, assignments and attempts by status, workers active/revoked, route health by status, artifact count and run-event count. It never selects prompt, goal, result, summary, error or artifact path columns.
- Safe connector and settings summaries: Smart routing connector IDs/models/billing, chat connection count/presets and whether encrypted keys exist (never the key or endpoint), runtime config revision/connector IDs/model counts/edit/coordinate flags and counts of allowed projects and routes (no project paths), selected-model files present, Kilo free-only flag.
- Runtime log file names, sizes, modification times and a count of error-like lines in the last 128 KB (no log text).
- Hints for: missing data folder or runtime database, failed database integrity, interrupted runs, error-like log lines, quarantined usage files, leftover temporary files, pending factory reset, `auth-required` routes and saved worktrees.
- A privacy statement: nothing uploaded, what is excluded, how redaction works.

Redaction rules (also exported for tests and reuse):

- `stripPrivateContent` removes prompt, goal, result, summary, message, content, text, output, transcript, history, error and similar keys from an object.
- `redactSecrets` masks values whose key looks like an API key, token, secret, password, authorization, cookie, session, credential or `encryptedKey`.
- `redactString` masks bearer tokens, `sk-`/`ghp_`/`github_pat_`/`AIza`/`xox-` style keys, JWTs, `key=value` secret text, 64-character hex strings (such as token hashes), long base64 blobs, and the user home folder.
- `sanitizeForSharing` combines both: private content removed, then secrets and home path redacted.

Limit: connector CLI versions and authentication are not probed offline. Use **Refresh** in the Connectors view for current detection and versions. Review a report before sharing it; it still lists local inventory sizes, connector choices and run counts.

## 6. Daily operations (manual routes)

- **Find work:** the desktop sidebar and history read `workspace.json`. Runtime runs are listed in the desktop Runtime view and through the MCP `list_runs` call. Diagnostics gives counts by status and hints about interrupted work without exposing prompts.
- **Stop or resume:** each desktop run and workflow has a Stop control. Runtime runs support `cancel_run` from MCP or the Runtime view. Checkpoints support resume or continue with another connector. Saved workflows resume through their own controls. An interrupted edit is not replayed; start again explicitly.
- **Worktrees:** review the diff, then keep, apply with approval or discard. Apply is bound to the reviewed diff; stale reviews are refused. Nothing removes a worktree automatically. Backups preserve worktree files; restoring a moved worktree needs a manual Git repair or explicit discard.
- **Logs:** open `runtime/runtime.log` or `runtime/runtime-start.log` locally when diagnostics reports error-like lines. Do not paste logs into a shared channel without checking them for paths and identifiers.
- **Disk use:** worktrees and `connectors/` are usually the largest folders. Diagnostics reports sizes (capped directory scans show `truncated`). Usage history is kept indefinitely by design; archive or export it separately if needed. Backups are full copies, so rotate old backup folders yourself.

## 7. Personal setup and maintenance (Windows)

**Observed on 15 December 2026:** Windows x64, Git Bash (MSYS), Node `v22.18.0`, npm `10.9.3`. `package.json` requires Node `>=22.12.0`; Electron `45.5.0` is a development dependency. Git is needed for worktree creation and review. `node:sqlite` is built into Node; its experimental warning is expected.

**Commands (from the repository root):**

```sh
npm ci                 # install exact dependencies
npm run typecheck      # TypeScript check without output
npm run build          # compile to dist/ and copy renderer assets
npm start              # build, then open Electron
npm test               # build, then run all node:test tests
npm run dist:win       # unsigned NSIS installer and ZIP in release/
```

**Paths:**

- App data: `%APPDATA%\Honeycomb`.
- Runtime data: `%APPDATA%\Honeycomb\runtime` by default; override with `HONEYCOMB_RUNTIME_DATA_DIR` or `--data-dir`.
- Runtime endpoint: per-user named pipe `\\.\pipe\honeycomb-runtime-<hash>` derived from the data folder path (Unix socket file on other platforms). It is local only; the runtime does not listen on TCP.
- MCP setup for Codex writes a command that starts `dist/mcp/server.js` with `ELECTRON_RUN_AS_NODE=1` and `HONEYCOMB_RUNTIME_DATA_DIR` pointing at the runtime folder. Run `npm run build` before using MCP; see [mcp-setup.md](./mcp-setup.md) and [runtime.md](./runtime.md).
- Managed connector installs: `%APPDATA%\Honeycomb\connectors\managed` and `connectors\opencode`; setup working folder: `connectors\setup`.
- Project files, `Documents/`, `.honeycomb/workflows` and Git repositories live in the project folders, not in app data.

**Connector sign-in and offline behavior:**

- Sign in through **Quick setup** or each CLI's own terminal command. Sign-in state lives outside app data and is not backed up.
- Local chat presets (Ollama, LM Studio, llama.cpp, vLLM) work without internet while their local server runs. Cloud chat presets, CLI connectors and remote model routes need network and valid sign-in.
- The desktop and runtime start without network. MCP/desktop communication is local, but delegated work still needs its chosen connector.
- Backups and diagnostics never need network access.
- Freebuff and Freecode stay manual handoffs; the Freebuff panel opens a terminal and does not automate the provider.

**Uninstall:**

- Run the Windows uninstaller or remove the app folder. `deleteAppDataOnUninstall: false` means `%APPDATA%\Honeycomb` stays on disk.
- Back up and verify first, then remove `%APPDATA%\Honeycomb` manually if you want it gone.
- Project folders and Git worktrees outside app data stay on disk and are not removed by uninstall.
- The runtime process may still be running after the desktop closes; stop active runs and shut it down before deleting its data folder.

## 8. Checks completed and what remains manual

### Automated checks (15 December 2026)

Command: `node --test test/personal-ops.test.mjs` on Node `v22.18.0`, Windows x64. Result: **8 tests passed, 0 failed**. All tests use temporary fixture folders and a temporary SQLite database; they do not touch real app data.

| Test | What it proves |
| --- | --- |
| `backup creates a verified manifest and excludes transient and sensitive content` | Manifest format, hashes, SQLite snapshot entry, included worktrees/runtime worktrees, excluded tokens/logs/tmp/connector installs/browser data, `missing` entries, refusal of nested/ non-empty output. |
| `verify detects tampering, extra files and a broken database snapshot` | SHA-256 mismatch, unexpected extra file, failed SQLite integrity, missing backup, and restore refusal for a tampered backup. |
| `restore writes a verified isolated copy and refuses live or non-empty targets` | Restored files match hashes, restored database opens and keeps run rows, refuses non-empty target, live data folder, empty live path and backup folder. |
| `diagnostics redacts secrets, excludes prompts and results, and reports counts` | Report has app version, integrity, run/worker/route counts, workspace summary, connector summary, hints, no prompts/results/keys/tokens/URLs/project paths, home redaction and `--show-paths`. |
| `redaction helpers mask secret-like text and remove private fields` | `stripPrivateContent`, `redactSecrets`, `redactString`, `sanitizeForSharing` and `redactHomePath` behavior. |
| `missing optional files and absent folders are handled` | Minimal data folder backup/verify/restore, diagnostics on absent folder, clear backup error for missing data folder. |
| `CLI backup, verify, restore and diagnostics run end to end` | CLI exit codes, JSON/Markdown output, refusal of live restore target, no secrets in output, `--out` report file. |
| `snapshot captures committed data and reports corrupt databases` | SQLite snapshot copies rows; corrupt file fails integrity check and snapshot fails clearly. |

### Still needs a manual check on the real machine

These were not run against the owner's populated app-data folder in this pass:

1. Run `backup` on the real `%APPDATA%\Honeycomb`, confirm the manifest's included/excluded/missing lists match your data (especially worktrees and runtime worktrees), and store a copy safely.
2. Run `verify` on that real backup.
3. Run `restore` into an isolated folder, open it with SQLite and text tools, and confirm representative chats, checkpoints, workflows, graphs, usage journal and `runtime.db` records.
4. Perform the live replacement steps (§2.4) on a day when you can stop the desktop and runtime, then start Honeycomb and confirm projects, history, worktrees and connector sign-ins.
5. Test an actual upgrade with populated data and the rollback/restore procedure. Confirm how a newer `runtime.db` or JSON state behaves in the older build.
6. Confirm the SQLite snapshot while the runtime is actively writing (the test used a closed fixture database). The script uses SQLite's `VACUUM INTO` and a 5-second busy timeout, but a busy database can still fail the backup with an error; retry or stop the runtime.
7. Confirm behavior on a different Windows account or machine: chat API keys may need re-entry; worktree repository links may need repair; CLI sign-ins need to be redone.
8. Exercise failure cases manually where practical: disk full, corrupt JSON, corrupt `runtime.db`, moved project, moved worktree, expired CLI sign-in, network loss during a cloud chat. Tests cover script behavior and fixture data, not every app recovery path on populated data.
9. Confirm a packaged installer build opens, backs up and restores the same data layout (the packaged runtime with `node:sqlite` is a separate finish-plan check, ENG-8).
10. Review `personal-diagnostics` output on real data before sharing; confirm the redaction and exclusions meet your privacy expectation for that machine.
