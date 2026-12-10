import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { providerEnvironment } from "../providers/index.js";
import { DEFAULT_COMMIT_SETTINGS, commitAuthor, commitMessage } from "../shared/commit-attribution.js";
import type { CommitIdentity, CommitSettings } from "../shared/commit-attribution.js";
import { FREEBUFF_EXPORT_PATTERN, WORKTREE_BRANCH_PREFIX } from "../shared/editing.js";
import type { DiffFile, DiffStatus, RunDiff, RunWorktree, WorktreeApplyResult, WorktreeApplyReview, WorktreeRecord } from "../shared/contracts.js";
import { runProcess } from "./process.js";

const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_LIMIT = 512 * 1024;
const MAX_FILE_PATCH = 60_000;
const MAX_DIFF_PATCH = 200_000;
const WORKTREE_STATES = ["active", "kept", "applied", "discarded"] as const;

interface GitResult {
  code: number | null;
  output: string;
  stderr: string;
  error?: string;
}

export interface RepositoryState {
  root: string;
  baseCommit: string;
}

export interface WorktreeManager {
  records(): WorktreeRecord[];
  find(id: string): WorktreeRecord | undefined;
  isChanging(id: string): boolean;
  /** Reserve a worktree for a run until its provider and cleanup have finished. */
  acquireRun(id: string, mode: "read" | "write"): () => void;
  canAcquireRun(id: string, mode: "read" | "write"): boolean;
  onAvailabilityChange(listener: () => void): () => void;
  restore(saved: readonly WorktreeRecord[]): void;
  inspect(repository: string): Promise<RepositoryState>;
  create(repository: string, freebuffProject?: string, handoff?: "freecode"): Promise<WorktreeRecord>;
  exists(worktree: RunWorktree): Promise<boolean>;
  diff(worktree: RunWorktree, include?: (path: string, status: DiffStatus) => boolean): Promise<RunDiff>;
  keep(id: string): boolean;
  reviewApply(id: string): Promise<WorktreeApplyReview>;
  apply(id: string, token: string): Promise<WorktreeApplyResult>;
  discard(id: string): Promise<boolean>;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return { ...providerEnvironment(), GIT_TERMINAL_PROMPT: "0" };
}

async function git(cwd: string, args: readonly string[], outputLimit = 64 * 1024, env = gitEnvironment()): Promise<GitResult> {
  const result = await runProcess({
    file: "git",
    args: ["-c", "core.quotepath=false", ...args],
    cwd,
    env,
    timeoutMs: GIT_TIMEOUT_MS,
    outputLimit,
  });
  if (result.error) throw new Error("Git could not start. Install Git and make it available on PATH.");
  if (result.stopped === "timeout") throw new Error("Git did not finish in time.");
  return result;
}

function detail(result: GitResult) {
  return result.stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 500);
}

function gitFailure(prefix: string, result: GitResult) {
  const message = detail(result);
  return new Error(message ? `${prefix} ${message}` : prefix);
}

async function checkedGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const result = await git(cwd, args, GIT_OUTPUT_LIMIT, env);
  if (result.code !== 0) throw gitFailure(`Git ${args[0]} failed.`, result);
  return result.output.trimEnd();
}

function validIdentity(name: string, email: string): CommitIdentity | undefined {
  if (!name || !email || /[<>\r\n]/.test(name) || /[<>\r\n]/.test(email)) return undefined;
  return { name, email };
}

/** Reads the Git identity the user configured for the project, without prompting or inventing one. */
async function configuredIdentity(cwd: string): Promise<CommitIdentity | undefined> {
  const [name, email] = await Promise.all([
    git(cwd, ["config", "--get", "user.name"]),
    git(cwd, ["config", "--get", "user.email"]),
  ]);
  return validIdentity(name.code === 0 ? name.output.trim() : "", email.code === 0 ? email.output.trim() : "");
}

async function snapshotCommit(cwd: string, tree: string, parent: string, message: string, settings: () => CommitSettings) {
  const identity = await configuredIdentity(cwd);
  const commit = settings();
  const author = commitAuthor(identity);
  return checkedGit(cwd, ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`,
    "commit-tree", tree, "-p", parent, "-m", commitMessage(message, identity, commit)]);
}

function pathPrefixes(path: string) {
  const parts = path.split("/");
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

async function checkProjectCheckout(repository: string, target: string, tree: string) {
  const gitDir = await checkedGit(repository, ["rev-parse", "--absolute-git-dir"]);
  const entries = await readdir(gitDir);
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some((name) => entries.includes(name))) {
    throw new Error("Finish the Git operation in the project checkout before applying.");
  }
  if (await checkedGit(repository, ["status", "--porcelain", "--untracked-files=no"])) {
    throw new Error("Commit or stash local changes in the project checkout before applying.");
  }
  // Git can overwrite ignored files when updating a checked-out branch. Check file/directory collisions as well.
  const additions = await git(repository, ["diff", "--no-renames", "--diff-filter=AT", "--name-only", "-z", target, tree, "--"], Infinity);
  if (additions.code !== 0) throw gitFailure("Could not check the changed paths.", additions);
  if (!additions.output) return;
  const paths = additions.output.split("\0").filter(Boolean);
  const roots = [...new Set(paths.map((path) => path.split("/", 1)[0]!))];
  const ignoreCase = (await git(repository, ["config", "--bool", "--get", "core.ignoreCase"])).output.trim() === "true";
  const canonical = (path: string) => {
    const name = process.platform === "darwin" ? path.normalize("NFC") : path;
    return ignoreCase ? name.toLowerCase() : name;
  };
  const affected = new Set(paths.map(canonical));
  const affectedPrefixes = new Set([...affected].flatMap(pathPrefixes));
  const pathspecs = roots.map((root) => `:(top,literal${ignoreCase ? ",icase" : ""})${root}`);
  const untracked = await git(repository, ["ls-files", "--others", "-z", "--",
    ...(pathspecs.join(" ").length < 12000 ? pathspecs : [])], Infinity);
  if (untracked.code !== 0) throw gitFailure("Could not check local files.", untracked);
  for (const path of untracked.output.split("\0").filter(Boolean)) {
    const name = canonical(path);
    if (affectedPrefixes.has(name) || pathPrefixes(name).some((prefix) => affected.has(prefix))) {
      throw new Error(`Move the local changes at ${path} out of the way before applying.`);
    }
  }
}

async function pathExists(path: string) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Compares project paths the same way for every worktree record check. */
export function samePath(a: string, b: string) {
  if (normalizePath(a) === normalizePath(b)) return true;
  // Git can report the same directory through a junction, an 8.3 short name or a different case.
  // Fall back to the filesystem's own answer, and only when both paths resolve.
  const left = resolvedPath(a);
  const right = resolvedPath(b);
  return left !== undefined && right !== undefined && left === right;
}

function resolvedPath(path: string) {
  try {
    return normalizePath(realpathSync.native(path));
  } catch {
    return undefined;
  }
}

function normalizePath(path: string) {
  let value = path;
  if (process.platform === "win32") {
    // Some Git builds print an msys path such as /d/project for D:\project.
    if (/^\/[a-zA-Z]\//.test(value)) value = `${value.slice(1, 2)}:${value.slice(2)}`;
    return resolve(value).toLowerCase();
  }
  return resolve(value);
}

/** True when `child` is the `parent` directory or sits below it. */
export function isInside(parent: string, child: string) {
  const base = normalizePath(parent);
  const target = normalizePath(child);
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

function diffStatus(code: string): DiffStatus {
  if (code.includes("R")) return "renamed";
  if (code.includes("D")) return "deleted";
  if (code.includes("A") || code.includes("?")) return "added";
  return "modified";
}

export function createWorktreeManager(directory: () => string, onChanged: () => void = () => {},
  commitSettings: () => CommitSettings = () => DEFAULT_COMMIT_SETTINGS): WorktreeManager {
  const list: WorktreeRecord[] = [];
  const changing = new Set<string>();
  const leases = new Map<string, { readers: number; writer: boolean }>();
  const availabilityListeners = new Set<() => void>();
  const creating = new Map<string, Promise<unknown>>();

  /** Queues worktree creation per repository, so two editing runs cannot race the same Git checkout. */
  function serialized<T>(key: string, operation: () => Promise<T>) {
    const previous = creating.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    const settled = next.catch(() => undefined);
    creating.set(key, settled);
    void settled.then(() => { if (creating.get(key) === settled) creating.delete(key); });
    return next;
  }

  function notifyAvailability() {
    for (const listener of availabilityListeners) listener();
  }

  function find(id: string) {
    return list.find((record) => record.id === id);
  }

  function repositoryKey(id: string) {
    const record = find(id);
    if (!record) throw new Error("This worktree is no longer recorded.");
    return normalizePath(record.repository);
  }

  async function change<T>(id: string, operation: () => Promise<T>) {
    const key = repositoryKey(id);
    if (changing.has(key)) throw new Error("A worktree action is already in progress.");
    const lease = leases.get(id);
    if (lease && (lease.writer || lease.readers)) throw new Error("Finish or stop the run before changing its worktree.");
    changing.add(key);
    try {
      return await operation();
    } finally {
      changing.delete(key);
      notifyAvailability();
    }
  }

  async function exists(worktree: RunWorktree) {
    const record = find(worktree.id);
    if (!record || record.state === "discarded" || normalizePath(record.path) !== normalizePath(worktree.path)) return false;
    try {
      const [root, path] = await Promise.all([realpath(directory()), realpath(record.path)]);
      if (normalizePath(root) === normalizePath(path) || !isInside(root, path)) return false;
      const dotGit = await stat(join(path, ".git"));
      if (!dotGit.isFile()) return false;
      const top = await git(path, ["rev-parse", "--show-toplevel"]);
      return top.code === 0 && normalizePath(await realpath(top.output.trim())) === normalizePath(path);
    } catch {
      return false;
    }
  }

  async function inspect(repository: string): Promise<RepositoryState> {
    if (!(await pathExists(repository))) {
      throw new Error("This project folder is no longer available. Choose the project again.");
    }
    const inside = await git(repository, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.code !== 0 || inside.output.trim() !== "true") {
      throw new Error("This project is not a Git repository. Honeycomb needs Git to create an editing worktree.");
    }
    const top = await git(repository, ["rev-parse", "--show-toplevel"]);
    const root = top.code === 0 ? top.output.trim() : "";
    if (!root) throw gitFailure("Honeycomb could not read the Git repository.", top);
    const head = await git(root, ["rev-parse", "HEAD"]);
    if (head.code !== 0) {
      throw new Error("This Git repository has no commits yet. Commit the project before requesting an edit.");
    }
    return { root, baseCommit: head.output.trim() };
  }

  async function prepareApply(id: string) {
    const record = find(id);
    if (!record || record.state === "applied" || !await exists(record)) throw new Error("This worktree is no longer available to apply.");
    const { repository, path, baseCommit } = record;
    const [sourceRef, sourceHead, sourceGit, targetGit, targetRef, targetCommit] = await Promise.all([
      checkedGit(path, ["symbolic-ref", "HEAD"]), checkedGit(path, ["rev-parse", "HEAD"]),
      checkedGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      checkedGit(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      checkedGit(repository, ["symbolic-ref", "-q", "HEAD"]).catch(() => { throw new Error("Check out a project branch before applying changes."); }),
      checkedGit(repository, ["rev-parse", "HEAD"]),
    ]);
    if (sourceRef !== `refs/heads/${record.branch}` || !record.branch.startsWith(WORKTREE_BRANCH_PREFIX) ||
        normalizePath(await realpath(sourceGit)) !== normalizePath(await realpath(targetGit)) ||
        !targetRef.startsWith("refs/heads/") || targetRef === sourceRef) {
      throw new Error("The original editing worktree and its project branch could not be verified.");
    }

    const temp = await mkdtemp(join(tmpdir(), "honeycomb-apply-"));
    try {
      // Snapshot the working files with Git's filters and modes without staging the agent's changes.
      const env = { ...gitEnvironment(), GIT_INDEX_FILE: join(temp, "index") };
      const index = await checkedGit(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      await copyFile(index, env.GIT_INDEX_FILE);
      if (await checkedGit(path, ["ls-files", "--unmerged"], env)) throw new Error("Resolve the worktree conflicts before applying.");
      await checkedGit(path, ["add", "-A", "--", "."], env);
      if (record.freebuffProject) {
        const added = await git(path, ["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "-z",
          baseCommit, "--", ":(top,glob)freebuff-result*.md"], Infinity, env);
        if (added.code !== 0) throw gitFailure("Could not identify Freebuff exports.", added);
        const exports = added.output.split("\0").filter((name) => FREEBUFF_EXPORT_PATTERN.test(name));
        for (let index = 0; index < exports.length; index += 200) {
          await checkedGit(path, ["update-index", "--force-remove", "--", ...exports.slice(index, index + 200)], env);
        }
      }
      const tree = await checkedGit(path, ["write-tree"], env);
      // A worker may have already integrated newer project commits while resolving a conflict.
      let base = baseCommit;
      if (sourceHead !== baseCommit && targetCommit !== baseCommit) {
        const common = await git(path, ["merge-base", sourceHead, targetCommit]);
        if (common.code === 0 && (await git(path, ["merge-base", "--is-ancestor", baseCommit, common.output.trim()])).code === 0) {
          base = common.output.trim();
        }
      }
      let mergedTree = tree;
      if (targetCommit !== base) {
        const snapshot = await snapshotCommit(path, tree, base, "Worktree review", commitSettings);
        const merge = await git(repository, ["merge-tree", "--write-tree", `--merge-base=${base}`, targetCommit, snapshot]);
        if (merge.code === 1) throw new Error(`The worktree conflicts with the project branch. Integrate the target branch into the worktree, resolve the conflicts there, and refresh the review.\n${merge.output.split("\n").filter((line) => line.startsWith("CONFLICT")).join("\n")}`);
        if (merge.code !== 0) throw gitFailure("Git could not preview the merge.", merge);
        mergedTree = merge.output.split("\n", 1)[0]!.trim();
      }
      const patchPath = join(temp, "review.patch");
      await checkedGit(repository, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--full-index",
        "--submodule=short", "--ignore-submodules=none", `--output=${patchPath}`, targetCommit, mergedTree, "--"]);
      const patch = await readFile(patchPath, "utf8");
      const token = createHash("sha256").update(JSON.stringify([id, baseCommit, sourceHead, tree, targetRef, targetCommit, mergedTree])).digest("hex");
      const review: WorktreeApplyReview = { token, repository, branch: targetRef.slice("refs/heads/".length), targetCommit, patch };
      return { record, targetRef, mergedTree, review };
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  return {
    records() {
      return list.map((record) => ({ ...record }));
    },
    find,
    isChanging: (id) => changing.has(repositoryKey(id)),
    canAcquireRun(id, mode) {
      const record = find(id);
      if (!record || record.state === "applied" || record.state === "discarded" || changing.has(repositoryKey(id))) return false;
      const lease = leases.get(id);
      return !lease?.writer && (mode !== "write" || !lease?.readers);
    },
    onAvailabilityChange(listener) {
      availabilityListeners.add(listener);
      return () => { availabilityListeners.delete(listener); };
    },
    acquireRun(id, mode) {
      const record = find(id);
      if (!record || record.state === "applied" || record.state === "discarded") throw new Error("The worktree is no longer available.");
      if (changing.has(repositoryKey(id))) throw new Error("Wait for the worktree action to finish.");
      const lease = leases.get(id) ?? { readers: 0, writer: false };
      if (lease.writer || (mode === "write" && lease.readers)) throw new Error("This worktree is already in use by another run.");
      if (mode === "write") lease.writer = true;
      else lease.readers++;
      leases.set(id, lease);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (mode === "write") lease.writer = false;
        else lease.readers--;
        if (!lease.writer && !lease.readers) leases.delete(id);
        notifyAvailability();
      };
    },
    restore(saved) {
      list.length = 0;
      for (const record of saved) {
        if (!record || typeof record !== "object") continue;
        if (typeof record.id !== "string" || typeof record.branch !== "string" || typeof record.path !== "string" ||
            typeof record.repository !== "string" || typeof record.baseCommit !== "string" ||
            typeof record.createdAt !== "string" || !WORKTREE_STATES.includes(record.state)) {
          continue;
        }
        list.push({ ...record });
      }
    },
    inspect,
    async create(repository, freebuffProject, handoff) {
      // Concurrent editing runs each get their own worktree, so creation is queued per repository
      // rather than letting two Git worktree commands race.
      const inspected = await inspect(repository);
      return serialized(normalizePath(inspected.root), async () => {
        const { root, baseCommit } = await inspect(repository);
        const id = randomUUID();
        const short = id.slice(0, 8);
        const branch = WORKTREE_BRANCH_PREFIX + short;
        const name = basename(root).replace(/[^a-z0-9._-]+/gi, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40) || "project";
        const path = join(directory(), `${name}-${short}`);
        await mkdir(directory(), { recursive: true });
        const added = await git(root, ["worktree", "add", "--quiet", "-b", branch, path, baseCommit], GIT_OUTPUT_LIMIT);
        if (added.code !== 0) throw gitFailure("Honeycomb could not create the editing worktree.", added);
        const record: WorktreeRecord = {
          id: `worktree-${id}`,
          branch,
          path,
          repository: root,
          baseCommit,
          createdAt: new Date().toISOString(),
          state: "active",
          ...(freebuffProject ? { freebuffProject } : {}),
          ...(freebuffProject && handoff ? { handoff } : {}),
        };
        list.push(record);
        onChanged();
        return { ...record };
      });
    },
    exists,
    reviewApply(id) {
      return change(id, async () => (await prepareApply(id)).review);
    },
    apply(id, token) {
      return change<WorktreeApplyResult>(id, async () => {
        const { record, targetRef, mergedTree, review } = await prepareApply(id);
        if (review.token !== token) return { status: "stale", review };
        if (!review.patch) throw new Error("The project branch already contains these changes.");
        await checkProjectCheckout(record.repository, review.targetCommit, mergedTree);
        const commit = await snapshotCommit(record.repository, mergedTree, review.targetCommit, `Apply changes from ${record.branch}`, commitSettings);
        // A local receive-pack checks the expected branch tip and updates its checked-out files and index.
        // Project hooks stay out of the apply: a pre-receive hook can refuse a reviewed change, and a
        // post-receive hook can run side effects that the owner never approved. An empty device path
        // disables hook lookup on Windows and on POSIX systems alike.
        const applied = await git(record.repository, ["send-pack",
          "--receive-pack=git -c core.hooksPath=/dev/null -c receive.denyCurrentBranch=updateInstead receive-pack",
          `--force-with-lease=${targetRef}:${review.targetCommit}`, ".", `${commit}:${targetRef}`]);
        if (applied.code !== 0) {
          const current = await prepareApply(id);
          if (current.review.token !== token) return { status: "stale", review: current.review };
          throw gitFailure("Git could not apply the review. Check the project checkout for local changes.", applied);
        }
        record.state = "applied";
        onChanged();
        return { status: "applied", branch: review.branch, commit };
      });
    },
    async diff(worktree, include = () => true) {
      if (!(await pathExists(worktree.path))) {
        throw new Error("The worktree for this chat is no longer available.");
      }
      const baseCommit = find(worktree.id)?.baseCommit ?? worktree.baseCommit;
      const status = await git(worktree.path, ["diff", "--name-status", "-M", "-z", baseCommit, "--"], GIT_OUTPUT_LIMIT);
      if (status.code !== 0) throw gitFailure("Honeycomb could not list the worktree changes.", status);
      const untracked = await git(worktree.path, ["ls-files", "--others", "--exclude-standard", "-z"], GIT_OUTPUT_LIMIT);
      if (untracked.code !== 0) throw gitFailure("Honeycomb could not list new files.", untracked);

      const tokens = status.output.split("\0");
      const entries: { code: string; path: string; previous?: string; untracked?: boolean }[] = [];
      for (let index = 0; index + 1 < tokens.length;) {
        const code = tokens[index++];
        const first = tokens[index++];
        if (!code || !first) continue;
        const renamed = code.startsWith("R") || code.startsWith("C");
        const path = renamed ? tokens[index++] : first;
        if (path) entries.push({ code, path, previous: renamed ? first : undefined });
      }
      for (const path of untracked.output.split("\0").filter(Boolean)) entries.push({ code: "A", path, untracked: true });
      const files: DiffFile[] = [];
      let remaining = MAX_DIFF_PATCH;
      let truncated = false;
      for (const { code, path, previous, untracked } of entries) {
        const status = diffStatus(code);
        if (!include(path, status)) continue;
        const patchResult = await git(worktree.path,
          ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3",
            ...(untracked ? ["--no-index", "--", "/dev/null", path] : [baseCommit, "--", ...(previous ? [previous] : []), path])], GIT_OUTPUT_LIMIT);
        if (patchResult.code !== 0 && !(untracked && patchResult.code === 1)) {
          throw gitFailure("Honeycomb could not read a worktree diff.", patchResult);
        }
        const patch = patchResult.output;
        const allowed = Math.min(MAX_FILE_PATCH, Math.max(0, remaining));
        const fileTruncated = patch.length > allowed;
        files.push({
          path,
          status,
          patch: patch.slice(0, allowed),
          ...(fileTruncated ? { truncated: true } : {}),
        });
        remaining -= Math.min(patch.length, allowed);
        if (remaining <= 0) truncated = true;
      }
      return { baseCommit, files, ...(truncated ? { truncated: true } : {}) };
    },
    keep(id) {
      const record = find(id);
      if (!record) throw new Error("This worktree is no longer recorded.");
      if (record.state !== "active") return true;
      record.state = "kept";
      onChanged();
      return true;
    },
    discard(id) {
      return change(id, async () => {
        const record = find(id);
        if (!record) throw new Error("This worktree is no longer recorded.");
        if (record.state === "discarded") return true;
        // Cleanup only ever touches the directory and branch Honeycomb created.
        if (!isInside(directory(), record.path)) throw new Error("Honeycomb only removes worktrees it created.");
        if (!record.branch.startsWith(WORKTREE_BRANCH_PREFIX)) throw new Error("Honeycomb only removes branches it created.");

        if (!(await pathExists(record.repository))) {
          await rm(record.path, { recursive: true, force: true });
        } else {
          if (await pathExists(record.path)) {
            const removed = await git(record.repository, ["worktree", "remove", "--force", record.path], GIT_OUTPUT_LIMIT);
            if (removed.code !== 0) {
              const registry = await git(record.repository, ["worktree", "list", "--porcelain", "-z"], GIT_OUTPUT_LIMIT);
              const registered = registry.output.split("\0").some((entry) =>
                entry.startsWith("worktree ") && normalizePath(entry.slice(9)) === normalizePath(record.path));
              if (registry.code !== 0 || registered) throw gitFailure("Honeycomb could not remove the worktree.", removed);
              // An unregistered directory may hold unrelated files. Remove it only if empty.
              await rmdir(record.path).catch(() => {
                throw new Error("The folder is no longer a Git worktree and contains files or could not be removed.");
              });
            }
          }
          const deleted = await git(record.repository, ["branch", "-D", record.branch], GIT_OUTPUT_LIMIT);
          if (deleted.code !== 0 && !/not found/i.test(deleted.stderr)) {
            throw gitFailure("Honeycomb could not delete the editing branch.", deleted);
          }
          await git(record.repository, ["worktree", "prune"]);
        }
        record.state = "discarded";
        onChanged();
        return true;
      });
    },
  };
}
