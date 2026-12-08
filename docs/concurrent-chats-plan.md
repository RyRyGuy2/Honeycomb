# New Chats and Concurrent Runs

## Goal

Allow users to create, open, and prepare another chat while work continues in the background. Support independent simultaneous runs where the connector and project isolation allow it. Deliver this in small, reviewable commits.

## Current restrictions

- Renderer controls share a busy state that disables New Chat, project selection, and related actions during work.
- The run service defaults to one active run and keeps normal Code runs exclusive. Existing parallel handling is primarily for graph execution.
- Enabling the New Chat button alone will not provide safe simultaneous execution.

## Commit 1: Allow navigation and new drafts during work

- Allow New Chat and switching between existing conversations while another run or workflow continues.
- Separate navigation availability from execution availability; retain restrictions on actions that modify resources currently in use.
- Preserve each conversation's draft, attachments, project, provider, model, and editing settings.
- Capture a run's configuration at launch so navigation cannot redirect its work.
- If execution capacity is full, users can still prepare a draft and see why sending is unavailable.

Validation: Start a run, create another chat, switch projects and conversations, and return without losing drafts or interrupting the run.

## Commit 2: Keep activity and controls scoped to each chat

- Route streamed messages, tool activity, errors, and completion to their originating conversation even when it is not selected.
- Show running status in the sidebar and an unread/completion indicator for background work.
- Stop affects only the selected conversation's run. Prevent overlapping turns in the same conversation.
- Keep background work visible when a new, empty chat is selected.

Validation: Switch chats during streaming and confirm messages and stop actions always target the correct run.

## Commit 3: Enable independent concurrent execution

- Reuse and extend the existing run scheduler and configured concurrency limits for ordinary chats instead of adding a second scheduler.
- Define how normal chats, graph agents, and workflows share the total limit; internal agents must not bypass it.
- Allow runs in separate conversations when total and per-connector capacity permit.
- Give each concurrent editing session its own branch and worktree. Never permit concurrent writers to the same worktree or redirect edits into the main checkout.
- Retain connector-specific serialization where a connector shares a single session or handoff state, including Copilot connections where needed.
- Explain capacity or connector restrictions clearly. Preserve drafts when a launch is blocked or fails.

Validation: Run two independent conversations, complete or stop either one, and confirm the other continues. Check shared capacity with workflow agents and verify editing isolation.

## Commit 4: Cover shared actions and finish verification

- Audit remaining global active-run checks around project selection, mode changes, resume, worktree actions, connector settings, and shutdown.
- Keep exclusive operations scoped to the resources they affect. Block merge, cleanup, or deletion of a worktree while it is in use.
- Ensure one failed launch or completed run releases only its own capacity and resources.
- Preserve conversations and history across restart; clearly mark interrupted runs rather than implying they resumed automatically.
- Add focused regression coverage for navigation during work, draft isolation, event routing, per-chat cancellation, capacity limits, connector serialization, and worktree isolation.
- Run relevant tests and typecheck, then manually verify two chats running with navigation between them.

## Completion criteria

A running agent does not prevent creating or browsing another chat. Independent conversations can run simultaneously within configured limits, each retains its own messages and controls, and editing runs use isolated worktrees.

## Implementation guidance

Inspect the current renderer, main-process handlers, run service, connector state, and worktree manager before changing behavior. Other workflow work may be in progress. Implement and verify each section in its own small commit; preserve unrelated changes. This document is a plan, not authorization to remove all busy checks indiscriminately.


## Implemented

- Navigation and drafts: New chat, project selection, mode switches and conversation switching stay available while a run or workflow continues. Each conversation keeps its draft, attachment, edit setting and time limit by key, and a full scheduler disables Send with an explanation instead of blocking the draft.
- Scoped activity: streamed messages, tool activity, errors and completion stay keyed by their own run, Stop targets the selected conversation's turn, the sidebar marks a running chat or a new reply, and a new empty chat reports how many other chats are working.
- Concurrent execution: ordinary chats, graph agents and workflow steps are admitted by the run service's limit from Settings. Editing runs each create or lease their own worktree, worktree creation is queued per repository so Git commands cannot race, and Copilot connectors stay serialized. Saved and Smart workflows still start their steps exclusively, so a chat waits for one, and Smart mode asks for the free run slots before it starts.
- Audits and coverage: mode, project, continuation, checkpoint, planning and Smart continuation no longer wait for an unrelated active run, while worktree actions, workflow starts and quitting stay exclusive. A failed launch releases only its own capacity and lease, and restore still marks interrupted runs as failed. `test/run-service.test.mjs` covers shared capacity, serialized connectors and Code runs without a leased worktree.
