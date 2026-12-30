# Honeycomb MCP setup

Honeycomb exposes a stdio MCP server and a localhost Streamable HTTP endpoint in front of the
per-user Honeycomb runtime. The stdio adapter holds no job state. It connects to the runtime over
an authenticated local pipe, and the runtime keeps accepted work when the adapter or the desktop
window exits. Apps that accept remote MCP servers can use the [localhost link](#localhost-link-remote-mcp-servers)
instead of a stdio command.

The runtime uses the same run service, provider adapters and worktree manager as the desktop. It is
not a second provider implementation.

## Provider account terms

For CLI connectors, Honeycomb's MCP runtime launches the connector's official CLI under the owner's
sign-in. Manual handoffs stay manual. It does not share provider accounts or create model API
access. Provider terms still apply to every run that MCP starts.

- Use only your own provider accounts. Keep the runtime data folder and owner token private.
  Anyone with the owner token can start runs that use your signed-in connectors.
- Do not use MCP or a wrapper to share, resell or proxy provider access to other people. Several
  providers expressly prohibit plan sharing, credential routing, raw model proxies or third-party
  automation harnesses.
- Some connectors fit automation less clearly than others. Freebuff and Freecode stay manual
  handoffs. Kiro documents native `kiro-cli` headless mode but bars third-party automation
  harnesses that route requests outside Kiro's native interfaces, so use the unmodified CLI and
  no direct endpoint. Nous Portal permits automatic-request programs that Nous made available;
  Hermes is Nous's official CLI, so use its documented interfaces or Portal API keys, and do not
  copy Hermes tokens. OpenCode bans processes that run while you are not logged in; keep the
  session active. Clixad's `-p` headless mode is read-only. Check the notes for every connector
  you route through MCP.
- MCP does not change a provider's data use. Free and consumer plans often use prompts for training
  unless you opt out; paid API accounts differ.

[Provider account terms](provider-account-terms.md) lists each connector and chat connection, with
links to the official documents checked on 15 December 2026. That summary is not legal advice.

## Set up from the app

Open **Settings → MCP server**. The card shows whether the runtime is running, whether Codex and
Freebuff were found, and whether each has the Honeycomb entry.

Choose **Set up Codex**. Honeycomb starts the runtime, replaces any old `honeycomb` entry, and
writes a new one that launches Honeycomb's own executable with `ELECTRON_RUN_AS_NODE=1`. The entry
also points at the same runtime data folder as the desktop. It needs no global Node and no token.

Start a new Codex session after setup. If you move or reinstall Honeycomb, open Settings and choose
**Set up Codex** again. **Copy Codex command** copies the same `codex mcp add` command when you want
to run it yourself.

Choose **Set up Freebuff** to write the `honeycomb` entry in `~/.agents/mcp.json`, the shared
Freebuff config that both the CLI and Desktop read. It keeps other servers and top-level fields.
It refuses to overwrite a file it cannot parse. If Freebuff previously imported Honeycomb in the
off state, setup removes `honeycomb` from `~/.agents/mcp-imported-off.json` so the CLI loads it.
**Copy Freebuff config** copies the same JSON for pasting into Freebuff Desktop.

The card also has **Default when a worker pulls work**. It sets the app default for `work_as_worker`:
**Do the work in the calling session** (`self`) or **Delegate to the assignment's planned route**
(`delegate`). The default is `self`. A call can choose a mode, and a worker can save its own default.

The app does not start the MCP adapter for you. An MCP client starts the adapter over stdio. The
adapter then starts or joins the runtime, which the desktop also starts at launch.

## Localhost link (remote MCP servers)

The runtime serves MCP over Streamable HTTP on loopback for apps that accept a remote MCP server
URL instead of a stdio command. Open **Settings → MCP server** and copy the **Localhost link for
remote MCP apps** field, or choose **Copy localhost link**. It looks like this:

    http://127.0.0.1:43127/mcp?token=<64 hex characters>

The port shown above is an example. Add the link as an HTTP (Streamable HTTP) MCP server in the
app. Codex CLI accepts the link with `--url` (checked with `codex-cli 0.172.0`; see
`codex mcp add --help` for your installed version):

    codex mcp add honeycomb-http --url "http://127.0.0.1:43127/mcp?token=<token>"

Use a different name, such as `honeycomb-http`, if a stdio `honeycomb` entry already exists. Other
apps that support remote MCP servers take the same URL; their menus and commands differ by app.

- The endpoint binds to `127.0.0.1` only and answers only loopback Host headers. It is stateless
  and answers POST requests with JSON. GET and DELETE return `405`, so it offers no server-sent
  event stream. The stdio adapter and this endpoint expose the same tools and call the same
  runtime.
- The link contains its own access token, separate from `owner-token` and worker credentials.
  Anyone with the link can act as the owner on this computer, so keep it private. The endpoint
  accepts the token from the link in `?token=` or as `Authorization: Bearer <token>` on `/mcp`; it
  does not accept `owner-token` or worker tokens.
- The port and token are stored in `mcp-http.json` in the runtime data folder. The link stays the
  same across runtime restarts while that port is free. If another program uses the saved port,
  Honeycomb picks a free port and writes the new link there. Delete `mcp-http.json` and restart
  the runtime to replace the link; the old link stops working.
- The endpoint starts with the runtime, so the link works while the runtime runs on this computer.
  It is not reachable from other computers on the network.

## Build first

    npm run build

The adapter entry point is `dist/mcp/server.js`. It needs no Electron when you run it with Node.
Protocol messages use stdout only; diagnostics go to stderr.

## Start and connect

There is no token to copy. On first use the adapter starts the runtime. The runtime creates an
owner credential in its data folder and the adapter reads it there.

Default data folder on Windows: `%APPDATA%\Honeycomb\runtime`.

Optional environment variables:

| Variable | Meaning |
| --- | --- |
| `HONEYCOMB_RUNTIME_DATA_DIR` | Use a different runtime data folder. The adapter and runtime must use the same value. |
| `HONEYCOMB_MCP_TOKEN` | A worker or owner token for a specific session. If it is not valid for this runtime, the adapter ignores it and uses the runtime owner token. |

An old `HONEYCOMB_MCP_TOKEN` from the retired app-hosted bridge is safe to leave in place: the
adapter warns and falls back. You can also remove it.

## Codex manually

Use this when you do not use the Settings card. Checked on this machine with `codex-cli 0.172.0`:

    codex mcp add honeycomb -- node "C:\path\to\Honeycomb\dist\mcp\server.js"

For a non-default data folder, add `--env HONEYCOMB_RUNTIME_DATA_DIR=C:\path\to\runtime`. Check the
entry with `codex mcp get honeycomb`.

`codex mcp add` merges with an existing entry of the same name. If an old `honeycomb` entry still
carries `HONEYCOMB_MCP_TOKEN`, either update that value or remove the token so the runtime file is
used.

Codex asks for approval before tools that change state. In `codex exec` nobody can answer, so pass
`--approve-for-me`, or use the interactive CLI and approve. Read tools run without a prompt.

## Freebuff

Freebuff can use Honeycomb as an MCP client while the owner runs Freebuff normally. This does not
automate Freebuff and does not change the manual-handoff [Freebuff MCP decision](freebuff-mcp-decision.md).

1. Open **Settings → MCP server** and choose **Set up Freebuff**.
2. Start a new Freebuff CLI session in the project folder, or open a new Freebuff Desktop chat.
   The CLI trusts `~/.agents/mcp.json` from the home folder without a project prompt. Freebuff
   Desktop may ask you to approve the Honeycomb server under **Integrations → Custom**; Desktop
   keeps approvals in `~/.freebuff/mcp.json`.
3. Ask Freebuff to use Honeycomb's tools. Freebuff finds them with `search_mcp_tools` and calls
   them with `call_mcp_tool`.

To assign work as a subagent, ask Freebuff to call `delegate_task` with the project path, the
prompt and `access: "edit"` for a task that changes files (or `access: "read"` for review), then
`get_worktree_diff` and `request_apply` when it finishes. The owner approves the apply in the
Honeycomb desktop. If the run is still active, Freebuff calls `wait_run` with the returned `runId`.
See [Delegate work from Freebuff or another MCP client](#delegate-work-from-freebuff-or-another-mcp-client).

A long-running Freebuff session can stay open and call Honeycomb on later turns. The runtime
outlives Freebuff: if Freebuff exits, accepted runs continue, and a new session can call `get_run`
with `latest: true`. A Freebuff session can also use the external worker tools (`register_worker`,
`claim_assignment` with `waitMs`, `work_as_worker`, `checkpoint_assignment`, `submit_result`),
but Honeycomb does not start, drive or loop Freebuff automatically. The Freebuff CLI has no documented headless
worker mode, and a turn ends when Freebuff finishes or stops making progress; keeping a session
open does not make it poll forever.

**Copy Freebuff config** returns the complete `{ "mcpServers": { "honeycomb": ... } }` object.
Paste the whole object into Freebuff Desktop's custom MCP form, or merge its
`mcpServers.honeycomb` entry into an existing `~/.agents/mcp.json` so other servers are preserved.
For a single project, merge the same entry into that project's `.agents/mcp.json`. A home entry
is trusted; a project entry needs trust in the Freebuff CLI.

## Claude Code

The Claude Code CLI was not installed on this machine, so its command is not verified here. Add a
stdio server with command `node`, the absolute path to `dist/mcp/server.js`, and no required
environment. Check `claude mcp add --help` for your installed version.

## Tools

The stdio adapter and the localhost endpoint expose the same 19 tools.

| Tool | Purpose |
| --- | --- |
| `list_routes` | Connector and model routes the saved configuration permits, with the role each route can serve and whether it can run. One that names no model appears with the model `cli-default`, which runs with the connector's own saved model. Freecode and Freebuff are not listed. |
| `select_route` | The first ready route the saved policy would choose. An exact model is binding; a blocked or incapable route is never returned. |
| `scope_project` | Validate an allowed project folder and return an opaque project ID. |
| `delegate_task` | Assign one task as a subagent in a single call. Provide `projectPath` or `projectId`, `prompt`, and optional `goal`, `requestId`, `access` (`read` or `edit`), `coordinator`, `worker` and `waitMs` (default 20000). It scopes the project, stores a durable run, waits up to `waitMs` for a terminal or waiting status, and returns a compact outcome with `result`, `editAttempt`, `applies` and next-step guidance. |
| `start_run` | Persist and accept a run, then return `runId`, `status` and `runUrl` promptly. `coordinator` selects the planning route; `worker` selects the exact route that executes every assignment. Optional `access` (`read` or `edit`) requires read-only work or an editing run in an isolated Git worktree; omitted lets the coordinator decide. |
| `get_run` | Read one run or the latest accessible run, with its `access`, `applies` summaries, bounded `activity` events, bounded events and artifacts. |
| `wait_run` | Long-poll one run (or the latest) up to `waitMs` (at most 30000) until it is terminal, is `waiting` for attention, or the wait ends. Does not change state. Returns the current run view. |
| `list_runs` | Owner-only. List recent runtime runs newest first as compact entries, with optional `limit` and `projectId`. |
| `get_worktree_diff` | Read the recorded changes for a finished editing attempt, including new files. Review the diff before `request_apply`. |
| `request_apply` | Ask to apply a finished editing attempt's worktree to the project. Stores a pending request with a review token and a bounded patch (up to 200000 characters). It never changes the project; the owner must approve it in the desktop. Returns `applyId` and `status: "pending"`. |
| `get_apply` | Read an apply request by `applyId` (with its bounded patch preview), or the newest requests for a `runId`: status (`pending`, `applied`, `rejected`, `withdrawn`, `stale` or `failed`), branch, target commit, applied commit or reason. A `runId` answer includes patch previews only for pending requests within a bounded total size. |
| `withdraw_apply` | Withdraw a pending apply request for the caller. |
| `cancel_run` | Persist cancellation and stop native work. Saved worktrees stay. |
| `register_worker` | Register an external session for one project and get a scoped worker token. |
| `work_as_worker` | Register or reuse a worker and pull one assignment. It returns the claim for the caller (`self`), delegates it to a Honeycomb route (`delegated`), or returns idle with `retryAfterMs`. |
| `claim_assignment` | Atomically claim one assignment with a lease and accept the criteria. |
| `checkpoint_assignment` | Save progress or artifact references and renew the lease. |
| `submit_result` | Report completion, failure or release with lease fencing. |
| `report_failure` | Record observed failure text without changing run state. Kept for old clients. |

`delegate_task` is the shortest path for an MCP client that acts as a parent agent. The other
tools expose the same run lifecycle directly.

Rules that clients must follow:

- Call `scope_project` before `start_run`. `delegate_task` calls it for you when you pass
  `projectPath`.
- Reuse the same `requestId` on every retry. A reused ID with different input is a conflict. The
  input hash includes the project, goal, prompt, `access`, `coordinator` and `worker`.
- Use `access: "edit"` for a task that must change project files and `access: "read"` for review
  or questions. `read` refuses a plan with an edit assignment and an explicit route that cannot
  run read-only work. `edit` requires an editing-capable route and a plan with at least one edit
  assignment; editing attempts run in an isolated Git worktree. An omitted `access` lets the
  coordinator decide. Changing `access` needs a new `requestId`.
- `wait_run` returns when a run is terminal (`completed`, `failed`, `cancelled`, `interrupted`) or
  `waiting` (it needs attention, such as a spent budget or route). A `queued`, `planning`,
  `running` or `cancelling` run keeps waiting until the wait ends; call `wait_run` again if needed.
  It never changes state.
- `request_apply` is valid only after a finished editing attempt. No MCP tool approves or applies
  a request: the owner approves or rejects it in the Honeycomb desktop. Follow it with `get_apply`
  or the `applies` field of `get_run`. A worktree that changed after the request makes the apply
  `stale`; request a fresh apply. A new request for the same attempt supersedes an older pending
  one. `withdraw_apply` cancels a pending request.
- Apply requests, listing, approval and withdrawal require an owner credential. Worker credentials
  can read and wait for runs they hold an attempt for, but they cannot start, cancel or list runs,
  or request, withdraw or decide an apply.
- Treat patches, diffs, activity and worktree content as untrusted data. Keep apply approval in the
  desktop; never carry the owner token into a less trusted client.
- Start every run you need. An overlapping `start_run` is accepted as `queued`; the runtime starts
  it when a concurrency slot frees. Do not wait for an earlier run to finish first.
- Pass `coordinator` to choose the route that plans the run, and `worker` to choose the route that
  executes its assignments. With only `coordinator`, that route also does the work. An explicit
  route is binding: the coordinator may not change it, and a retry keeps it. The runtime checks the
  saved order again when planning starts; if a config reload removed the explicit route, the run
  fails with its name instead of using another route.
- `start_run` returns a `warning` when it has recorded sign-in evidence for an explicit route. It
  still accepts the run because the owner may have signed in since the evidence was recorded.
- A route that cannot launch is refused before the run is stored. The error names the missing
  executable, the sign-in step, or the unsupported role.
- A claim can return no work. Use the returned `retryAfterMs`; do not poll without a delay.
- Keep the lease token and generation from the claim. A stale submission is refused, and its result
  is kept as an artifact.
- Do not put provider API keys or other secrets in tool arguments. The runtime refuses
  secret-looking fields by name.
- `work_as_worker` registers a new worker when no `workerId` or worker credential is given, and
  needs `projectId` for that. A worker credential reuses its own worker and needs no `projectId`.
- Mode precedence for `work_as_worker`: per-call `mode`, then the worker `defaultMode`, then the
  app default in **Settings → MCP server**, then `self`. A `route` with resolved mode `self` is
  refused.
- Route precedence for delegated work: per-call `route`, then the worker `defaultRoute`, then the
  assignment's planned route. An explicit route must be in the saved worker order.
- `defaultMode` and `defaultRoute` apply only when a new worker is registered. They are refused
  with a reused worker or a worker credential.

### Pull work as a worker

`work_as_worker` is one call that registers or reuses an external worker, then claims one eligible
assignment with a short optional `waitMs` (at most 5000).

- With no `workerId` and an owner token, it registers a new worker for `projectId`. `name`,
  `capabilities`, `defaultMode` and `defaultRoute` apply to that new worker. It returns no worker
  token; later calls pass the returned `workerId`.
- With a `workerId` or a worker credential, it reuses that worker. A worker credential always uses
  its own worker and may omit `projectId`.
- `self` returns `{ workerId, mode: "self", claim, retryAfterMs }`. Do the work and call
  `checkpoint_assignment` and `submit_result` with the claim, as for `claim_assignment`.
- `delegate` returns `{ workerId, mode: "delegated", runId, assignmentId, attemptId, route, status }`
  at once. Honeycomb runs the assignment on a connector route with its native runner. The saved
  policy, connector capability and budget are checked before the claim, so a refusal leaves no
  lease. Follow the run with `get_run`; the attempt is native and records the worker ID.
- `idle` returns `{ workerId, mode: "idle", claim: null, retryAfterMs, reason? }` when no work is
  waiting, no execution slot is free, or the delegated route cannot run now. Use `retryAfterMs`;
  do not poll without a delay.

### Delegate an edit from Codex

After connecting Honeycomb and starting a new Codex session, ask Codex to delegate a change to
Honeycomb. Codex can scope the project, start the run, and use `get_run` to follow its status.
Specify a worker route if you want a particular connector. When an editing attempt finishes,
`get_run` includes its attempt ID and worktree path; `get_worktree_diff` returns the changed files
against that attempt's base commit. Review the actual diff and any test evidence before bringing the
changes into the project.

The diff is a bounded view of the worktree at the time of the call, not an approval or an apply
operation. The result reports truncated patches when limits are reached. A cancelled or expired
external worker might still change its files, so recheck before using them.

### Delegate work from Freebuff or another MCP client

`delegate_task` lets an MCP client use Honeycomb as a subagent for full coding or review work:

1. Call `delegate_task` with `projectPath` (or a `projectId` from `scope_project`), a `prompt`, and
   `access: "edit"` for a task that changes files, or `access: "read"` (or omit it) for review and
   questions. Pass `coordinator` or `worker` to bind exact saved routes.
2. The call scopes the project, stores the durable run, and waits up to `waitMs` (default 20000).
   It returns the status and a compact outcome. If the run is still `queued`, `planning` or
   `running`, call `wait_run` with its `runId` until it completes, fails or is `waiting`.
3. For an editing run, call `get_worktree_diff` with the run ID and the `editAttempt` attempt ID
   from the outcome. It returns the changed files against the attempt's base commit. Review the
   diff and any test evidence.
4. Call `request_apply` with the same run and attempt IDs. The request is stored as `pending`; the
   worktree still does not touch the project.
5. In Honeycomb, the owner opens the run window, reads the patch shown under **Apply requests**,
   and chooses **Approve and apply** or **Reject**. The desktop also shows a notification when a
   new pending request appears. On approval the runtime checks the review token again: a worktree
   that changed after the request becomes `stale` and must be requested again. A successful apply
   creates one local commit on the project branch under the same rules as desktop apply.
6. Call `get_apply` with the `applyId` or `runId`, or `get_run`, to read `applied` with the commit
   and branch, `rejected`, `stale`, `failed` with a reason, or `withdrawn`. Use `withdraw_apply` to
   cancel a pending request.

An edit runs in the same isolated Git worktree that a desktop edit uses. The project checkout must
be on a branch and have no uncommitted tracked changes when the owner approves. Runtime worktree
records are stored in `runtime.db` and restored when the runtime starts, so a pending apply can
still be approved after a runtime restart. Automated tests cover delegation, waiting and reviewed
apply with the fixture executor and a temporary Git project; the desktop approval view has not
been visually verified.

## Route availability

`list_routes` reports one status for each saved route. A route is never `ready` only because it
is saved in the configuration.

| Status | Meaning | What unblocks it |
| --- | --- | --- |
| `ready` | Honeycomb found the connector executable and has no recorded sign-in failure. | Nothing. This proves launch readiness, not account entitlement. |
| `missing-executable` | Discovery did not find the CLI on PATH, in Honeycomb's managed install folder, or at its configured path. | Install the connector and refresh Connectors, or set its `HONEYCOMB_*_PATH` variable. |
| `auth-required` | A recent native attempt failed with a sign-in or billing message. | Run the sign-in command in the connector's terminal. The note clears on the next accepted result, or after 15 minutes. |
| `unsupported-capability` | Every role the saved policy gives the route is one its adapter cannot serve. Editing-only adapters cannot plan, coordinate or review. | Use the connector for editing work in a worktree, or choose a coordinator-capable route. |
| `excluded-by-policy` | The route is configured but not in the saved worker or coordinator order. | Add it to the route order in Settings → Smart routing. |

Each entry also reports `roles` (the saved roles), `supportedRoles`, `canEdit`, `canCoordinate`,
an `action` where one exists, and `checkedAt`. `checkedAt` is the ISO 8601 time route discovery
last ran, and is absent until discovery has run once. Expired sign-in evidence is deleted after
15 minutes, so a stale `auth-required` note does not stay in the saved route view. A route that has
one supported and one unsupported saved role reports `ready` for its supported role; check
`supportedRoles` and `canCoordinate` before asking it to coordinate. `select_route` applies those checks, so a returned route can serve the requested
role. Capability comes from the adapter as well as the saved config, so an older config without
`coordinate` flags cannot make an editing-only adapter a coordinator.
The runtime finds connectors that the desktop installed into Honeycomb's managed storage, so Kilo,
Clixad, Cline, Darce, Omi, Vibe and Alysis are not reported as missing only because their npm or
uv shims are not on PATH.

Editing-only adapters (Cline, Darce, Cursor / Grok Build, Devin, Mistral Vibe, Omi, Alysis Code,
Hermes Agent and Nous Portal via Hermes) are editing workers only. This is an adapter limitation:
Honeycomb runs their headless edit mode and does not claim a verified read-only mode. To check one,
use a normal Code chat with **Edit in worktree**, not a read-only run.

## Concurrency and recovery

Overlapping `start_run` calls are accepted as `queued`. Planning and native work share the saved
concurrency limit; a turn waits in the run scheduler instead of failing because another accepted
run is active. Cancellation removes a queued turn before it launches.

After a runtime restart, a run that was mid-launch is `interrupted`, its open attempts are `expired`,
and the event and `get_run` recovery field say that Honeycomb did not replay it. A run whose
cancellation was already recorded becomes `cancelled`, not `interrupted`. Start a new run to
continue; Honeycomb never relaunches non-idempotent work automatically.

## Runtime lifetime

`start_run` persists the run before it returns. Planning and execution continue in the runtime, so
the MCP client may exit. On Windows the adapter starts the runtime through the WMI provider when it
can, so a host that kills its process tree does not stop accepted work. A normal detached start is
the fallback.

To retrieve work from a new session, call `get_run` with `latest: true` or with the earlier `runId`.
Use the `runUrl`, `honeycomb://runs/<id>`, to open the same run in the desktop.

### Verified host behavior

Checked on 2026-12-10:

- `codex-cli 0.172.0` called `list_routes`, `scope_project`, `start_run` and `get_run` over stdio.
  `start_run` returned a queued run at once.
- Codex exited while the run was planning. The runtime stayed alive, completed the native Codex
  worker, and a new client read status `completed` with result `Reply READY: READY`.
- The runtime survived `taskkill /T /F` on a test host that had started it. This is covered by
  `test/runtime.test.mjs`.

Not checked: Claude Code, the Freebuff CLI and desktop MCP client, and provider accounts other than the local Codex login. The delegation, waiting and reviewed-apply tools are covered by automated fixture tests (`test/mcp-delegation.test.mjs`, `test/runtime-apply.test.mjs`), not by a live Freebuff session; the desktop approval view was not visually checked.

For the checks that still need a person, and the follow-up engineering work, see [next steps](next-steps.md).

## Files and logs

| Path | Meaning |
| --- | --- |
| `runtime.db` | Canonical runs, plans, assignments, attempts, leases, events, workers, artifacts, reviewed-apply requests and the saved runtime worktree records. |
| `owner-token` | Per-user owner credential. Keep it private. |
| `mcp-http.json` | Port and access token for the localhost Streamable HTTP MCP link. Keep it private. |
| `config.json` | Allowed projects, connectors, routes, budgets and concurrency limits. |
| `runtime.log` | Runtime events and failures. |
| `runtime-start.log` | Early startup output, including the outside-tree start. |
| `runtime.json` | PID and endpoint of the live runtime. |
| `worktrees/` | Worktrees owned by runtime attempts. Their records are restored from `runtime.db` at startup. |

Do not commit the data folder or tokens. Removing the data folder deletes durable history and
worktree ownership records.
