# Background runtime

The Honeycomb runtime is a per-user background process. It owns durable jobs, plans, assignments,
attempts, events, leases, workers, routing budgets and worktrees. The desktop and MCP adapter read
and change that state only through an authenticated local endpoint.

The runtime is not an Electron window. It creates no window, imports no Electron API, and keeps
working after the desktop window or MCP adapter exits.

## Processes

| Process | Role |
| --- | --- |
| Desktop | Shows canonical runtime state, sends cancel requests, handles deep links and notifications. |
| MCP adapter (`dist/mcp/server.js`) | Speaks MCP over stdio, calls the runtime, and never stores job state. |
| Localhost MCP endpoint | Serves the same MCP tools over Streamable HTTP on `127.0.0.1`, using the token in the Settings link. |
| Runtime (`dist/runtime/main.js`) | Single writer for one data folder. Plans, dispatches, executes and recovers runs. |
| Native worker | The existing provider CLI, started by the runtime through the existing connector code. |
| External worker | A client that registers, claims, checkpoints and submits over MCP. |

`ensureRuntime()` first pings the endpoint. If no runtime answers, callers take an atomic
`start.lock` folder, start the runtime, and wait for `owner-token` plus a successful ping. A
`runtime.owner` lock inside the runtime makes a second copy exit at once. Concurrent desktop and
adapter starts therefore yield one owner.

On Windows the launcher starts the runtime through the WMI provider when possible. That process is
not a child of the caller, so a host that kills its process tree on exit cannot also kill accepted
work. If WMI is unavailable, the launcher uses a normal detached spawn.

A packaged desktop starts the runtime with its own executable and `ELECTRON_RUN_AS_NODE=1`. It does
not need a global Node installation.

The runtime also opens a stateless Streamable HTTP MCP endpoint on `127.0.0.1`. It reads or
creates its port and access token in `mcp-http.json` in the data folder and reports the copyable
link through `runtime_status`. Requests need the current link token in `?token=` or
`Authorization: Bearer`. The link token is separate from `owner-token` and worker credentials;
replacing `mcp-http.json` and restarting the runtime retires the old link. The endpoint is
separate from the named-pipe IPC listener; if the HTTP listener cannot start, the runtime logs the
failure and keeps serving IPC work.

## Storage

The runtime uses SQLite through the built-in `node:sqlite` module. No new native dependency is
required. Writes use `BEGIN IMMEDIATE` transactions with WAL journaling.

| Table group | Content |
| --- | --- |
| Runs and events | Goal, access requirement, status, reason, summary, result, ordered events, bounded activity, cancellation intent. |
| Plans and assignments | Ordered assignments, capabilities, dependencies, connector/model route, acceptance criteria. |
| Attempts and leases | Generation, worker, lease token hash, deadline, checkpoints, late results. |
| Workers and credentials | Owner and worker token hashes, scoped project, capabilities, default mode and default route. |
| Artifacts | Result and progress references, including results from stale attempts. |
| Apply requests | Reviewed-apply requests: worktree, review token, bounded patch, status (`pending`, `applied`, `rejected`, `withdrawn`, `stale` or `failed`), target branch and commit, applied commit or reason. |

The database is the canonical state. The desktop does not keep a second copy of run state. Runtime
worktree records are stored in `meta` (`worktrees`) on every create, apply, keep or discard change
and restored into the worktree manager when the runtime starts. A pending or finished reviewed
apply therefore survives a runtime restart.

## Acceptance and dedupe

`start_run` writes the run, its first event and its dedupe record in one transaction before it
answers. The call then returns `runId`, status and `runUrl` promptly.

The dedupe key comes from the authenticated owner and the request ID. Reusing the same request ID
with the same input returns the same run and does not start a second one. Reusing it with different
input returns a conflict. The input hash includes the project, goal, prompt, access requirement,
coordinator route and worker route.

`wait_run` polls the durable store until the run becomes terminal (`completed`, `failed`,
`cancelled`, `interrupted`) or `waiting` for attention, or until `waitMs` (at most 30000) ends.
`waiting` returns at once with its reason; a `queued`, `planning`, `running` or `cancelling` run
keeps waiting. It never changes state. `list_runs` returns recent runs newest first with optional
`limit` and `projectId` filters; it is owner-only.

`start_run`, `claim_assignment` and `submit_result` are separate calls. A client can start work,
exit, and let an external worker claim it later.

## Planning, native work and routes

A native coordinator plans the goal. The runtime saves the plan, then dispatches eligible
assignments. Routing, provider budgets and concurrency limits come from the saved configuration
and the existing run service.

`start_run` and `delegate_task` may set `access` to `read` or `edit`. `read` refuses a plan with an
edit assignment and an explicit route that cannot run read-only work. `edit` requires an
editing-capable route and a plan with at least one edit assignment; each editing attempt runs in
its own isolated Git worktree. Without `access`, the coordinator decides from the request.
`access` is validated before a run is stored and again when planning finishes.

`start_run` distinguishes two selections. `coordinator` names the route that plans the run.
`worker` names the route that executes its assignments. With only `coordinator`, that route also
does the work. An explicit selection is binding: a plan that names another route is refused, and
a retry keeps the same route. Planning checks the saved order again, so a config reload that
removes the explicit route fails the run with its name instead of substituting another route. A
route the policy did not choose may rotate only after a failed attempt, and a route with no
explicit requirement still fails clearly rather than using a different model silently.

Capability is part of routing. An adapter that runs only with edit access cannot plan or review,
so it is not a coordinator route and a read-only assignment for it is refused with that reason.

The original request text reaches the coordinator and each worker, even when the goal is identical
to it, so exact output, format and tool restrictions are not lost in planning.

Native execution reuses `createRunService` and the existing provider adapters. Edits use the
existing worktree manager. The runtime does not add a parallel provider or orchestrator. A turn
waits in the run service's queue when another accepted turn holds its slot; it does not fail with
an active-run error.

Overlapping starts queue. The runtime never refuses a run because another run is active. Planning
and native work share the saved concurrency limit, so extra runs wait in `queued` and start when a
slot frees. When a slot frees, the runtime also advances any running run whose assignment is ready.

## Discovery and availability

Discovery runs in the runtime as well as the desktop, with the same managed install folders. The
desktop writes `managedConnectorRoot` and, when present, `managedOpenCode` into `config.json`, so
Kilo, Clixad, Cline, Darce, Omi, Vibe, Alysis and a downloaded OpenCode are found without being on
PATH. `HONEYCOMB_*_PATH` overrides accept a native `.exe`; on Windows a `.cmd` or `.bat` override
is resolved to its package entry so it runs without a shell.

`routes` reports a per-route status: `ready`, `missing-executable`, `auth-required`,
`unsupported-capability` or `excluded-by-policy`, with `roles`, `supportedRoles` and an `action`.
A saved route is never reported as available only because it exists. A sign-in failure observed in
planning or execution is stored as durable evidence and reported until a later attempt succeeds or
15 minutes pass. Expired `route_health` rows are deleted when health is read or recorded, so stale
`auth-required` rows do not collect in the database. Each route view and `list_routes` entry also
carries `checkedAt`, the time route discovery last ran, which is stored across restarts. `start_run` refuses a route with a missing executable or an unsupported role
before it stores the run, and returns a `warning` for recorded sign-in evidence instead of assuming
the account is still signed out.

## External workers

`register_worker` returns a `workerId` and a credential scoped to one project and its capabilities.
A worker credential can read and wait for runs it holds an attempt for, claim work, checkpoint and
submit. It cannot start, cancel or list runs, or request, withdraw, list or decide an apply.

A claim takes one eligible assignment and creates an attempt with a lease token and generation.
An empty claim returns `retryAfterMs`. A short `waitMs` can be used instead of tight polling.

`checkpoint_assignment` renews the lease and saves progress. `submit_result` is idempotent for the
same attempt. A stale generation or lease token is refused, and the submitted text is kept as an
artifact so useful work is not lost.

`work_as_worker` combines worker registration or reuse with one claim. It uses the same lease,
capability, project and dependency checks as `claim_assignment`. In `self` mode it returns the claim
to the caller. In `delegate` mode it claims the assignment as a native attempt on the chosen
connector route, runs it through the existing native executor and returns the run, assignment,
attempt and route at once. The attempt records the external worker ID, so a scoped worker can read
the run. Mode precedence is per-call `mode`, then the worker `defaultMode`, then the app default
(`workerDefaultMode` in `config.json`), then `self`. Route precedence is per-call `route`, then the
worker `defaultRoute`, then the assignment's planned route. Delegated claims check route policy,
capability and budget before the claim, so a refusal leaves no lease.

Reassignment creates a new attempt and a new worktree. Results from the old attempt stay readable.

## Reviewed apply requests

An owner credential can call `request_apply` for a finished editing attempt. The runtime checks
that the attempt is not leased, builds the same review token that desktop apply uses, stores the
request as `pending` with the bounded patch (up to 200,000 characters) and records an
`apply-requested` event. A new request for the same attempt marks an older pending request
`withdrawn`.

No MCP tool approves an apply. The desktop lists pending requests, shows the patch and asks the
owner to **Approve and apply** or **Reject**. On approval the service recomputes the review: a
changed worktree token marks the request `stale` and refuses it. It then runs the existing worktree
apply rules (clean project checkout on a branch, project hooks disabled, one local commit with
commit attribution), marks the request `applied` with the commit and branch, and records an
`applied` event. A refusal or Git failure marks it `failed` and stores the reason; a rejection
marks it `rejected`. `withdraw_apply` marks a pending request `withdrawn`. `list_applies`, the
`get_apply` MCP tool and the `applies` field of a run view report the results. List answers include
patch previews only for pending requests and share a 600,000-character budget so the IPC answer
stays bounded; an `applyId` query returns that one request with its stored preview.

Apply request, list, decide and withdraw methods are owner-only. Worker credentials are refused.
Patches and worktree contents are untrusted data; approval stays in the desktop.

## Cancellation and recovery

`cancel_run` persists cancellation intent before it stops native work. Saved worktrees and
artifacts remain.

On startup the runtime reconciles state:

- Runs that were active are marked interrupted with a reason and recovery instructions.
- A run whose cancellation was already recorded becomes cancelled, not interrupted. An explicit
  runtime shutdown applies the same rule.
- Expired leases are released for reassignment, and the open attempt is recorded on the event.
- A late result is kept as an artifact, never applied as the current result.
- No ambiguous provider launch is replayed automatically.

Lease expiry also runs every ten seconds while the runtime is live. One runtime owns a data folder,
so there is no competing writer.

## Desktop integration

The desktop starts or attaches to the runtime at launch and syncs its `config.json` into the
runtime data folder. It reads canonical run state through IPC, shows the latest run in a dialog, and
opens `honeycomb://runs/<id>` for a run link. The run dialog shows the run, its live activity and
its apply requests; the owner approves or rejects a pending apply there after reading the patch.
The desktop polls pending applies and shows a notification when a new one appears. Notifications
are best effort.

**Settings → MCP server** shows the runtime state and can write the Codex MCP entry with the app's
own executable, runtime folder and no token. The MCP client still starts the adapter.

Closing the desktop window quits the desktop process only. The runtime keeps accepted work.

## Credentials

The runtime creates a random owner token and stores only its SHA-256 hash. Worker credentials are
also stored as hashes and are scoped. The IPC listener accepts no owner string from the caller; the
owner comes from the credential record.

Provider secrets are never sent to MCP clients. Tool arguments with secret-looking field names are
refused. Extra owner tokens can be supplied for tests through
`HONEYCOMB_RUNTIME_OWNER_TOKENS`.

## Tests

`test/runtime.test.mjs` covers real subprocess and IPC behavior:

- Persistence before acknowledgement and restart recovery.
- Client exit and reattach, plus host process-tree kill.
- Cross-owner denial and worker scoping.
- Lease renewal, expiry, stale submissions and retained late results.
- Replacement attempts with separate worktrees.
- Budget waiting, cancellation, single ownership and deep-link parsing.

`test/route-health.test.mjs` covers expired route health cleanup, the 15-minute hold window, and
`checkedAt` before and after discovery, including the `list_routes` response.

`test/work-as-worker.test.mjs` covers worker registration and reuse, mode and route precedence,
delegated native attempts, policy and budget refusals, waiting-run resume, worktree failure and
worker-token scoping.

`test/runtime-apply.test.mjs` covers `access` enforcement, `wait_run`, apply request, approval,
rejection, withdrawal, stale review, apply failure and worktree persistence across a restart.
`test/mcp-delegation.test.mjs` covers `delegate_task`, `wait_run`, `list_runs` and the reviewed
apply flow over MCP with the fixture executor and a temporary Git project.

Deterministic runs use `HONEYCOMB_RUNTIME_EXECUTOR=fixture`. A live Codex run is not part of the
automated suite because it needs the signed-in CLI.

## Limitations

- Network access to the runtime is not offered. The endpoint is local and per user.
- Reassignment relies on the runtime being alive. If the whole process is killed by the operating
  system, accepted work is marked interrupted on the next start; it is not resumed automatically.
- Notifications are best effort and depend on the desktop process being open.
- A reviewed apply needs desktop approval. It stays pending while the desktop is closed, and the
  project checkout must be on a branch with no uncommitted tracked changes when the owner approves.
  Stored patches are bounded, so very large diffs are truncated in the approval view.
- The tool routes and budgets mirror saved desktop settings; the runtime does not add new routing
  policy of its own.
