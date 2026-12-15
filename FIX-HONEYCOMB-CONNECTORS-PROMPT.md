# Fix Honeycomb connector execution

Investigate and fix Honeycomb's MCP connector discovery, routing, and execution so its reported availability matches what can actually run. Implement the fixes, run relevant checks, and report remaining external setup requirements. Do not merely produce a plan.

## Scope

- Test one hosted model per connector, sequentially. Skip local Ollama models.
- Preserve existing user changes. Read repository instructions before editing.
- Use minimal, non-destructive smoke tests. Do not modify unrelated project files.
- Do not install software, initiate sign-in, enable broad edit access, or change account settings silently. Complete all code fixes that do not depend on those actions and clearly identify any remaining user action.

## Observed results

These are observations from MCP smoke tests, not diagnoses of the underlying causes. Reproduce against the current code and configuration.

| Connector | Observed result |
| --- | --- |
| Codex | Completed on requested models; some responses ignored the requested marker and performed file checks instead. A marker response succeeded on `gpt-6-luna`. |
| OpenCode | Hosted `opencode/deepseek-v4.1-flash-free` returned `HONEYCOMB_SMOKE_OK`; `opencode/big-pickle` also completed with the marker. |
| GitHub Copilot | `cli-default` completed with `HONEYCOMB_SMOKE_OK`. |
| Junie | `cli-default` completed with `HONEYCOMB_SMOKE_OK`. |
| Kilo | Planning failed: `Kilo Code was not found on PATH.` |
| Clixad | Planning failed: `Clixad was not found on PATH.` |
| Kiro | Planning failed: `Kiro is not signed in. Run kiro-cli login in a terminal to sign in, then refresh Connectors.` |
| Cline, Darce, Cursor / Grok Build, Mistral Vibe, Omi, Alysis Code, Hermes Agent, Nous Portal via Hermes | Planning rejected the read-only response test because the connector was available for editing tasks only. This does not establish that these connectors cannot execute editing tasks. |

All 55 configured routes were originally reported as `available`, including routes that later failed the checks above.

## Additional runtime and routing failures

1. Parallel `start_run` calls returned queued acknowledgements, but most runs subsequently failed planning with `Stop or finish the active run before starting another.` Determine the intended concurrency contract. Queue and serialize work safely where required, or isolate runtime state to support concurrent runs. Accepted work must not fail merely because another accepted run is active.
2. Early tests requesting non-Codex coordinator routes produced Codex worker assignments. Distinguish coordinator selection from worker selection in the API. Enforce explicit connector/model requirements end to end and expose the actual route used.
3. A test requesting `opencode/ollama/gemma3:4b` later showed a Qwen4 worker assignment. Local model execution is out of scope, but inspect the shared retry logic: exact-route requirements must survive retries, and unsupported routes must fail clearly instead of silently substituting another model.
4. Some smoke-test prompts asking only for `HONEYCOMB_SMOKE_OK` became file-reading assignments. Trace where task instructions were changed or lost and preserve the user's restrictions through planning and execution.
5. A runtime restart left a run `interrupted`, with an expired attempt. Preserve clear recovery state and avoid duplicate provider launches. Do not automatically replay non-idempotent work.

## Required work

- Trace discovery, executable resolution, authentication checks, capability validation, planning, dispatch, retries, and completion handling before choosing fixes.
- Make route availability capability-aware and actionable: distinguish ready, missing executable, authentication required, and unsupported task capability. Do not label all configured routes executable merely because they are saved.
- Check Windows executable resolution, including applicable `.cmd`/`.exe` shims and configured executable paths, before concluding a CLI is absent. Do not assume the Kilo or Clixad error requires installation.
- Determine whether each editing-only restriction reflects a real provider limitation or an adapter limitation. Implement safe read-only invocation where supported. Where editing is genuinely required, explain that accurately and provide a suitable isolated verification path without silently granting edit access to the user's project.
- Preserve explicit route constraints and task instructions across coordinator planning, worker assignment, retries, and fallback decisions.
- Keep acknowledgements prompt and make run status, failure reasons, cancellation, and execution evidence reliable.
- Add focused regression coverage for confirmed root causes. Avoid tests that merely mirror implementation details.

## Verification and deliverables

1. Run repository checks appropriate to the changes.
2. Run one minimal hosted-model smoke test per connector, one at a time. Require the marker and recorded connector/model identity; a coordinator's claim alone is insufficient evidence.
3. Use a documented bounded timeout and confirm cancellation before starting the next test. Classify timeouts as unverified, separately from explicit provider failures.
4. Verify blocked connectors report their actual prerequisites before execution. A correctly reported missing dependency is not a successful execution test.
5. Verify the chosen concurrency behavior with overlapping requests and confirm accepted runs do not fail from shared active-run state.
6. Deliver a concise change summary and a per-connector results table listing requested route, actual route, outcome, run ID, and any required user action. State any limitations honestly.
