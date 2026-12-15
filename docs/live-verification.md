# Live verification record

Date: 15 December 2026

This file records checks run for the personal-use plan in [finish-plan.md](./finish-plan.md).
It contains no secrets and no private prompts. A fixture or automated test is not a live
connector check. An unavailable or untested integration stays unverified.

## Environment

| Item | Value |
| --- | --- |
| OS | Windows 11, build 10.0.26300.9974 (owner's machine, Git Bash shell) |
| Repository | `C:\Users\gabri\Visual Studio Code\Honeycomb`, branch `dev` |
| Git state | `cd09ff7` (`docs: focus finish plan on personal use`) plus uncommitted work from this pass |
| Node | v22.18.0 |
| npm | 10.9.3 |
| Electron | 45.5.0 (packaged binary uses Node v24.22.3) |
| App-data location | `%APPDATA%\Honeycomb` (default Electron `userData`) |
| Runtime data folder | `%APPDATA%\Honeycomb\runtime` (default) |

## Active set

**Not recorded yet.** The owner has not selected the active projects, connectors, models, MCP
clients or features for personal use. This pass made no account assumptions and started no
signed-in connector.

## Automated checks

Run from the repository root on 15 December 2026:

| Command | Result |
| --- | --- |
| `npm run typecheck` | Passed |
| `npm run build` | Passed |
| `node --test` (full suite) | 537 tests, 537 passed, 0 failed (about 80 seconds) |
| Focused new tests (`document-store`, `document-chat`, `renderer-resources`, `route-health`, `connector-roles`, `workflow-parking`, `continuous-checkpoint`, `personal-ops`) | 42 tests, 42 passed |
| `node --test test/personal-ops.test.mjs` | 8 tests passed against temporary fixture folders |

New test files in this pass:

- `test/document-store.test.mjs`, `test/document-chat.test.mjs` (Documents tab)
- `test/connector-roles.test.mjs` (single connector role registry and matrix)
- `test/route-health.test.mjs` (route health expiry and `checkedAt`)
- `test/workflow-parking.test.mjs` (saved workflow quota parking)
- `test/continuous-checkpoint.test.mjs`, `test/continuous-adopt.test.mjs` (continuous job checkpoints)
- `test/personal-ops.test.mjs` (backup, verify, isolated restore, diagnostics redaction)
- `test/connector-preferences.test.mjs` (connector removal preference store and wiring)

## Packaged storage check (ENG-8)

The packaged Electron executable `release/win-unpacked/Honeycomb.exe` (Electron 45.5.0, built
10 December 2026) ran the current compiled `dist/runtime/store.js` with
`ELECTRON_RUN_AS_NODE=1` against a temporary database. It created a run, read it after a
reopen, and reconciled it to `interrupted`. Result: passed. `node:sqlite` printed its
experimental-feature warning on stderr; that warning is expected on this runtime.

The full packaged desktop window and the packaged runtime launch were not started in this pass.
Load beyond test sizes remains unchecked.

## Personal operations checks (PERS-1, PERS-2, PERS-4, PERS-7)

- Data inventory, backup, verify, isolated restore and diagnostics were tested only against
  temporary synthetic folders.
- No backup, restore or upgrade was run on the populated `%APPDATA%\Honeycomb` folder. The
  existing worktrees, encrypted chat credentials and real runtime database were not modified.
- Diagnostics was not run against real app data; its redaction and exclusion rules passed the
  fixture tests.
- Commands:

      node scripts/personal-backup.mjs backup --data-dir <app-data> --out <backup-folder>
      node scripts/personal-backup.mjs verify --backup <backup-folder>
      node scripts/personal-backup.mjs restore --backup <backup-folder> --to <isolated-folder>
      node scripts/personal-diagnostics.mjs --data-dir <app-data>

  See [personal-operations.md](./personal-operations.md).

## Live connector checks

No signed-in connector run, edit, diff, apply or discard was made in this pass. Every connector
role is therefore **unverified** in [connector-matrix.md](./connector-matrix.md). To verify an
active connector, record the date, app and connector versions, requested role, route, run ID,
result and any user action, with no secrets or private prompts.

## Desktop UI checks

The Electron window was opened on 15 December 2026 with an isolated temporary `--user-data-dir`
and a fixture project. The real `%APPDATA%\Honeycomb` data was not used. The window was checked
at 1224×781 and at 1000×700 and 900×650. No renderer errors were recorded in these views.

Checked surfaces:

- Documents tab: three-column layout, folder tree, document open, source/preview toggle, search
  field, chat connection select and enabled message box. A document was not sent to a provider.
- Parked saved-workflow run in Chats and in Workflows: **Continue on another route** picker,
  detected connector list, optional model field and button state. **Continue on route** was not
  clicked.
- Continuous checkpoint resume dialog: continuous-specific title and status, saved-route text,
  and no editable connector, model, thinking, instructions or context fields. **Resume
  continuous job** was not clicked.
- Standalone checkpoint resume dialog: connector, model, thinking, instructions and context
  fields remain visible and enabled. **Start in this worktree** was not clicked.

Defects found and fixed in this pass:

- `.documents-workspace` had grid columns but no `display: grid`, so the tree, editor and chat
  panels stacked vertically. Added `display: grid`.
- A long project path overflowed the Documents sidebar and added a horizontal scrollbar. Added
  `overflow-wrap: anywhere` to the project note.
- A parked workflow opened from the Chats history showed only its waiting status, with no route
  picker. The Chats workflow view now renders the same parked route controls as the Workflows
  run view.
- A long worktree path in the Latest turn facts expanded the panel and hid the fact values.
  Constrained the facts grid and its flex rows so values wrap inside the panel.
- The checkpoint heading pushed **Import checkpoint…** outside the 232 px details panel. The
  heading now wraps.
- The continuous checkpoint dialog showed connector, model, thinking, instructions and context
  fields that the main process ignores for a continuous resume. It now shows a continuous title,
  hides those fields and labels the action **Resume continuous job**.

Still not checked in a window:

- Clicking **Continue on route** with a real connector and quota-limited parked run.
- Clicking **Resume continuous job** with a real worker and worktree.
- Sending a Documents chat request, applying or discarding a proposed document change, and undo.
- Dirty/external-change banners and search results with real project files.

Notes from the implementation that the owner should check in a window:

- Document chat offers saved chat connections (`chat:*`).
- Document chat history, pending proposals and undo history are kept in memory and reset on
  restart.
- External document changes are detected on open, on window focus and on save conflict, not by
  an OS file watcher.

## Runbook: remaining live connector checks

Use this runbook for the checks that need the owner's signed-in connectors. Do not mark a
check as passed without a dated run.

### Before the checks

1. Record the active set in this file: projects, connectors, models, MCP clients and features.
2. Use a temporary Git project with one uncommitted file, not a work repository.
3. Confirm the app shows each active connector as detected and signed in.
4. Write only the date, app and connector versions, role, route, run ID, result and any user
   action. Do not write secrets, tokens or private prompts.

### Connector smoke checks

The **Test all connectors** button in the Connectors sidebar sends one short OK prompt to every
connected CLI connector and saved chat connection. Each test opens as a chat in Chats so you can
watch the prompt and live reply; the chats are temporary and are not saved after the app closes.
Connectors shows passed, failed and skipped results when the tests finish. Use it as a first check,
then run the steps below for the roles it cannot test.

1. Run one read-only chat or review task for each active connector that supports it. Confirm
   the reply arrives, usage is recorded and **Stop** works.
2. For each active editing connector, run one edit task in the temporary project. Open the
   diff, apply it as a local commit and check the worktree state. Run a second edit and
   discard it. Update only the roles you ran in [connector-matrix.md](./connector-matrix.md).

### Parked workflow continuation

1. In the temporary project, start a saved workflow with an agent step on a connector with a
   low quota or a test account.
2. Let the quota fail and wait for the workflow to park. Confirm the run shows **Continue on
   another route** in both Chats and Workflows.
3. Choose a detected connector and an optional model, then click **Continue on route**.
4. Confirm the step continues in the same worktree, completed work is not repeated, and the
   run reaches the next step or completes.

### Continuous checkpoint resume

1. Start a continuous Smart job in the temporary project and let it complete at least one
   milestone. Stop it or let it park.
2. Export the checkpoint and confirm it lists the completed milestones.
3. Open **Resume checkpoint** and check that the dialog shows the continuous title, no
   editable route fields and **Resume continuous job**. Confirm the job opens with its saved
   settings.
4. Confirm completed milestones are kept and are not replayed in the run timeline.

### Documents tab

1. Open a real project and a `.md` document. Edit it, check the Unsaved state and save it.
2. Change the file outside the app and focus the window. Check the external-change banner,
   then try **Reload from disk** and **Keep my version**.
3. Send one document chat request on a saved chat connection. Check the proposed diff, then
   use **Apply** and **Undo last apply**. Send another and use **Discard**.
4. Run a folder search and confirm it returns real file hits. Note that chat history,
   proposals and undo history reset when the app restarts.

### Record the result

For each run, add a dated line to this file with the app and connector versions, role, route
and model, run ID, result and any user action. Update the matching row in
[connector-matrix.md](./connector-matrix.md) from **unverified** to the dated result. If a
check cannot run, leave it **unverified** and write why.

## Still needs the owner

1. Record the active projects, connectors, models, MCP clients and features.
2. Run one read-only smoke check per active connector that supports it, and the edit/diff/apply/
   discard check for active editing connectors in a temporary Git project.
3. Inspect the new desktop views with real project data at normal scaling and one narrow window
   size, including the live actions listed under Desktop UI checks.
4. Run a real backup against `%APPDATA%\Honeycomb`, verify it, and restore it to an isolated
   folder without overwriting current data. Record any reauthentication or worktree repair.
5. Start the packaged or development app and confirm the runtime database opens and recovers
   as expected for the chosen workflow.
