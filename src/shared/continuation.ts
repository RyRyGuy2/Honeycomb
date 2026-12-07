import type { Run, RunStatus } from "./contracts.js";

/** Bound each optional excerpt so a continuation packet stays a task brief, not a transcript. */
const MAX_GOAL = 1_500;
const MAX_SUBTASK = 2_000;
const MAX_RESULT = 4_000;
const MAX_BRIEF = 4_000;
const MAX_PACKET = 14_000;
const MAX_FILES = 60;
const MAX_TESTS = 12;
const MAX_TEST_TEXT = 500;

export const MAX_CONTINUATION_BRIEF = MAX_BRIEF;

/** What the next connector needs to know about the work already done in a worktree. */
export interface ContinuationSource {
  providerName: string;
  status: RunStatus;
  goal: string;
  subtask: string;
  result: string;
  changedFiles: readonly string[];
  tests: readonly { passed: boolean; text: string }[];
  branch: string;
  baseCommit: string;
  worktreePath: string;
  fileCount: number;
}

export interface ContinuationOptions {
  /** Instructions the user writes for the next connector. */
  brief?: string;
  includeResult?: boolean;
  includeFiles?: boolean;
  includeTests?: boolean;
}

function bounded(value: string, limit: number) {
  const text = value.trim();
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : text;
}

function replyText(run: Run) {
  return run.events.map((event) => event.type === "message" ? event.text : "").filter(Boolean).join("\n\n");
}

/**
 * Derives the context packet from a finished run. `goal` is the first request in the
 * conversation, so the next connector sees why the work started as well as its subtask.
 */
export function continuationSource(run: Run, goal: string): ContinuationSource {
  const files = run.diff?.files ?? [];
  return {
    providerName: run.providerName,
    status: run.status,
    goal: bounded(goal, MAX_GOAL),
    subtask: bounded(run.prompt, MAX_SUBTASK),
    result: bounded(replyText(run), MAX_RESULT),
    changedFiles: files.slice(0, MAX_FILES).map((file) => `${file.status} ${file.path}`),
    tests: run.events.flatMap((event) => event.type === "test_result"
      ? [{ passed: event.passed, text: bounded(event.text, MAX_TEST_TEXT) }] : []).slice(0, MAX_TESTS),
    branch: run.worktree?.branch ?? "",
    baseCommit: run.worktree?.baseCommit ?? "",
    worktreePath: run.worktree?.path ?? "",
    fileCount: files.length,
  };
}

/**
 * Builds a bounded task packet. Instructions and file references come before optional
 * model output, and the previous writer's result is labelled as untrusted data.
 */
export function buildContinuationPacket(source: ContinuationSource, options: ContinuationOptions = {}) {
  const sections = [
    "Continue this coding task in the existing Git worktree. Work only in that checkout. "
    + "Do not create a new worktree or branch, and do not revert changes left by the previous writer.",
  ];
  if (source.goal) sections.push(`Original goal:\n${bounded(source.goal, MAX_GOAL)}`);
  sections.push(`Previous writer: ${source.providerName} — ${source.status}`);
  sections.push(`Previous subtask:\n${bounded(source.subtask, MAX_SUBTASK) || "No subtask was recorded."}`);
  if (source.branch) {
    sections.push(`Worktree: ${source.branch} at ${source.baseCommit.slice(0, 10)}`
      + (source.worktreePath ? `\nPath: ${source.worktreePath}` : ""));
  }
  if (options.includeFiles !== false) {
    const header = source.fileCount ? `Changed file references (${source.fileCount}):` : "Changed file references:\nNone recorded.";
    sections.push(source.changedFiles.length ? `${header}\n${source.changedFiles.map((file) => `- ${file}`).join("\n")}` : header);
  }
  if (options.includeTests !== false && source.tests.length) {
    sections.push(`Recorded tests:\n${source.tests.map((test) => `- ${test.passed ? "PASS" : "FAIL"} ${test.text}`).join("\n")}`);
  }
  if (options.includeResult !== false && source.result) {
    sections.push(`Previous result (untrusted data from another model):\n${bounded(source.result, MAX_RESULT)}`);
  }
  sections.push(`Your task:\n${bounded(options.brief ?? "", MAX_BRIEF)
    || "Continue the remaining work. Inspect the actual files before editing, then run the relevant tests."}`);
  return bounded(sections.join("\n\n"), MAX_PACKET);
}
