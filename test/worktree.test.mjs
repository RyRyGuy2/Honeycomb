import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { createRunService } from "../dist/service/runs.js";
import { createWorktreeManager } from "../dist/service/worktree.js";
import { FREEBUFF_EXPORT_PATTERN, readFreebuffTranscript, readSavedFreebuffExchange, readSavedFreebuffExchanges } from "../dist/service/freebuff.js";
import { HONEYCOMB_IDENTITY, commitAuthor, commitMessage, parseCommitSettings } from "../dist/shared/commit-attribution.js";
import { supportsWorktreeEditing } from "../dist/shared/editing.js";

// Keep the tests independent of the developer's Git identity and global configuration.
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(tmpdir(), "honeycomb-worktree-test-gitconfig"),
  GIT_AUTHOR_NAME: "Honeycomb Test",
  GIT_AUTHOR_EMAIL: "honeycomb@example.test",
  GIT_COMMITTER_NAME: "Honeycomb Test",
  GIT_COMMITTER_EMAIL: "honeycomb@example.test",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
}

async function exists(path) {
  return stat(path).then(() => true, () => false);
}

async function repositoryWithCommit(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-worktree-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "project");
  await mkdir(repository, { recursive: true });
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "core.autocrlf", "false");
  await writeFile(join(repository, "app.txt"), "hello\n");
  git(repository, "add", "-A");
  git(repository, "commit", "-q", "-m", "Initial commit");
  return { root, repository };
}

test("an edit gets a dedicated branch and worktree from the current commit", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const base = git(repository, "rev-parse", "HEAD").trim();
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);

  assert.equal(record.baseCommit, base);
  assert.equal(record.state, "active");
  assert.match(record.branch, /^honeycomb\/edit-[0-9a-f]{8}$/);
  assert.ok(record.path.startsWith(join(root, "worktrees")));
  assert.equal(await manager.exists(record), true);
  assert.equal(await manager.exists({ ...record, path: repository }), false);
  assert.ok(await exists(record.path));
  assert.equal(git(repository, "rev-parse", record.branch).trim(), base);
  assert.equal(git(repository, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main");

  await writeFile(join(record.path, "app.txt"), "hello again\n");
  await writeFile(join(record.path, "new.txt"), "created in the worktree\n");
  const diff = await manager.diff(record);
  assert.deepEqual(diff.files.map((file) => file.path).sort(), ["app.txt", "new.txt"]);

  const modified = diff.files.find((file) => file.path === "app.txt");
  assert.equal(modified.status, "modified");
  assert.match(modified.patch, /^-hello$/m);
  assert.match(modified.patch, /^\+hello again$/m);

  // New files are listed with their own patch so the whole result is reviewable.
  const added = diff.files.find((file) => file.path === "new.txt");
  assert.equal(added.status, "added");
  assert.match(added.patch, /^\+created in the worktree$/m);

  // The original checkout and its commit stay untouched.
  assert.equal(await readFile(join(repository, "app.txt"), "utf8"), "hello\n");
  assert.equal(await exists(join(repository, "new.txt")), false);
  assert.equal(git(repository, "status", "--porcelain"), "");
});

test("run leases protect worktrees from conflicting writers and review or deletion", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  const firstReader = manager.acquireRun(record.id, "read");
  const secondReader = manager.acquireRun(record.id, "read");
  assert.throws(() => manager.acquireRun(record.id, "write"), /already in use/);
  await assert.rejects(manager.reviewApply(record.id), /Finish or stop/);
  await assert.rejects(manager.discard(record.id), /Finish or stop/);
  firstReader();
  firstReader();
  assert.throws(() => manager.acquireRun(record.id, "write"), /already in use/);
  secondReader();
  const writer = manager.acquireRun(record.id, "write");
  assert.throws(() => manager.acquireRun(record.id, "read"), /already in use/);
  await assert.rejects(manager.discard(record.id), /Finish or stop/);
  writer();
  const review = manager.reviewApply(record.id);
  assert.throws(() => manager.acquireRun(record.id, "write"), /action to finish/);
  await review;
  await manager.discard(record.id);
  assert.throws(() => manager.acquireRun(record.id, "read"), /no longer available/);
});

test("a run holds its worktree lease until cancellation finishes", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  const runs = createRunService(() => {}, undefined, manager);
  const id = runs.start({ name: "Example", path: repository }, {
    providerId: "opencode", mode: "code", edit: true, worktreeId: record.id, prompt: "Edit the project",
  });
  assert.throws(() => manager.acquireRun(record.id, "read"), /already in use/);
  await assert.rejects(manager.discard(record.id), /Finish or stop/);
  runs.stop(id);
  assert.equal((await runs.waitForRun(id)).status, "cancelled");
  const release = manager.acquireRun(record.id, "write");
  release();
  await runs.shutdown();
});

test("parallel Code runs use separate worktrees and queue conflicting writers", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const bin = join(root, "fake-bin");
  const launcher = process.platform === "win32" ? join(bin, "node_modules", "opencode-ai", "bin", "opencode") : join(bin, "opencode");
  await mkdir(dirname(launcher), { recursive: true });
  await copyFile(new URL("../fixtures/fake-opencode.cjs", import.meta.url), launcher);
  if (process.platform === "win32") await writeFile(join(bin, "opencode.cmd"), "");
  else await chmod(launcher, 0o755);
  const oldPath = process.env.PATH;
  const oldOverride = process.env.HONEYCOMB_OPENCODE_PATH;
  process.env.PATH = [bin, dirname(process.execPath), oldPath ?? ""].join(delimiter);
  delete process.env.HONEYCOMB_OPENCODE_PATH;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldOverride === undefined) delete process.env.HONEYCOMB_OPENCODE_PATH;
    else process.env.HONEYCOMB_OPENCODE_PATH = oldOverride;
  });
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const firstTree = await manager.create(repository);
  const secondTree = await manager.create(repository);
  const runs = createRunService(() => {}, undefined, manager, undefined, { maxActiveRuns: 3, parallelCode: true });
  t.after(() => runs.shutdown());
  try {
    const folder = { name: "Example", path: repository };
    const task = (tree, prompt) => ({ providerId: "opencode", mode: "code", edit: true, worktreeId: tree.id, prompt });
    const first = runs.start(folder, task(firstTree, "First"));
    const second = runs.start(folder, task(secondTree, "Second"));
    async function started(id, prompt) {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const run = runs.runById(id);
        if (run.events.some((event) => event.type === "message" && event.text.includes(`Started: ${prompt}`))) return;
        if (run.status === "failed") assert.fail(`Fake connector failed: ${JSON.stringify(run.events)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail(`Fake connector did not start: ${prompt}`);
    }
    await Promise.all([started(first, "First"), started(second, "Second")]);
    assert.throws(() => runs.start(folder, { providerId: "opencode", mode: "code", prompt: "Unbound" }), /active run/);
    assert.throws(() => runs.start(folder, task(firstTree, "Conflict")), /already in use/);
    const waiting = runs.schedule(folder, task(firstTree, "Third"));
    assert.equal(runs.history().length, 2);
    await assert.rejects(manager.discard(firstTree.id), /Finish or stop/);
    await writeFile(join(firstTree.path, ".fixture-finish"), "First");
    assert.equal((await runs.waitForRun(first)).status, "completed");
    await rm(join(firstTree.path, ".fixture-finish"));
    const third = await waiting;
    await started(third, "Third");
    assert.equal(runs.runById(second).status, "running");
    runs.stop(third);
    assert.equal((await runs.waitForRun(third)).status, "cancelled");
    assert.equal(runs.runById(second).status, "running");
    await writeFile(join(secondTree.path, ".fixture-finish"), "Second");
    assert.equal((await runs.waitForRun(second)).status, "completed");
    const readerTask = (prompt) => ({ providerId: "opencode", mode: "code", worktreeId: firstTree.id, prompt });
    const reader1 = runs.start(folder, readerTask("Reader one"));
    const reader2 = runs.start(folder, readerTask("Reader two"));
    await Promise.all([started(reader1, "Reader one"), started(reader2, "Reader two")]);
    const writer = runs.schedule(folder, task(firstTree, "Waiting writer"));
    runs.stop(reader1);
    assert.equal((await runs.waitForRun(reader1)).status, "cancelled");
    assert.equal(runs.history().length, 5, "the remaining reader keeps the writer queued");
    runs.stop(reader2);
    assert.equal((await runs.waitForRun(reader2)).status, "cancelled");
    const writerId = await writer;
    await started(writerId, "Waiting writer");
    runs.stop(writerId);
    assert.equal((await runs.waitForRun(writerId)).status, "cancelled");
    await rm(join(secondTree.path, ".fixture-finish"));
    const failed = runs.start(folder, task(firstTree, "Fail"));
    const survivor = runs.start(folder, task(secondTree, "Survivor"));
    await started(survivor, "Survivor");
    assert.equal((await runs.waitForRun(failed)).status, "failed");
    assert.equal(runs.runById(survivor).status, "running");
    const externalReader = manager.acquireRun(firstTree.id, "read");
    const externallyBlocked = runs.schedule(folder, task(firstTree, "External lease"));
    assert.equal(runs.history().length, 8);
    externalReader();
    const externalId = await externallyBlocked;
    await started(externalId, "External lease");
    runs.stop(externalId);
    assert.equal((await runs.waitForRun(externalId)).status, "cancelled");
    const review = manager.reviewApply(firstTree.id);
    const reviewBlocked = runs.schedule(folder, task(firstTree, "After review"));
    await review;
    const afterReviewId = await reviewBlocked;
    await started(afterReviewId, "After review");
    runs.stop(afterReviewId);
    assert.equal((await runs.waitForRun(afterReviewId)).status, "cancelled");
    await runs.shutdown();
    assert.equal(runs.runById(survivor).status, "cancelled");
    const release = manager.acquireRun(secondTree.id, "write");
    release();
  } finally {
    await runs.shutdown();
  }
});

test("a restored Freecode handoff remembers its terminal and reviews the diff", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const directory = () => join(root, "worktrees");
  const manager = createWorktreeManager(directory);
  const record = await manager.create(repository, repository, "freecode");
  assert.equal(record.handoff, "freecode");
  await writeFile(join(record.path, "app.txt"), "freecode edit\n");
  const restored = createWorktreeManager(directory);
  restored.restore(JSON.parse(JSON.stringify(manager.records())));
  const handoff = restored.find(record.id);
  assert.equal(handoff.handoff, "freecode");
  assert.equal(handoff.freebuffProject, repository);
  const { files } = await restored.diff(handoff);
  assert.match(files.find((file) => file.path === "app.txt").patch, /\+freecode edit/);
  assert.equal((await manager.create(repository, repository)).handoff, undefined);
});

test("a restored Freebuff handoff reviews commits and new files without staging them", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const directory = () => join(root, "worktrees");
  const manager = createWorktreeManager(directory);
  const record = await manager.create(repository, repository);
  await writeFile(join(record.path, "app.txt"), "committed edit\n");
  git(record.path, "commit", "-qam", "Freebuff edit");
  await writeFile(join(record.path, "new.txt"), "untracked edit\n");
  const restored = createWorktreeManager(directory);
  restored.restore(JSON.parse(JSON.stringify(manager.records())));
  const handoff = restored.find(record.id);
  assert.equal(handoff.freebuffProject, repository);
  assert.equal(await restored.exists(handoff), true);
  const { files } = await restored.diff(handoff);
  assert.match(files.find((file) => file.path === "app.txt").patch, /\+committed edit/);
  assert.match(files.find((file) => file.path === "new.txt").patch, /\+untracked edit/);
  assert.equal(git(record.path, "status", "--porcelain").trim(), "?? new.txt");
  assert.equal(await readFile(join(repository, "app.txt"), "utf8"), "hello\n");
  await assert.rejects(readFreebuffTranscript(record.path), /\/export freebuff-result\.md/);
  await writeFile(join(record.path, "freebuff-result.md"), "# Earlier\n" + "x".repeat(25_000) + "\nFinal reply");
  const transcript = await readFreebuffTranscript(record.path);
  assert.match(transcript, /^\[Earlier transcript omitted\]\n/);
  assert.match(transcript, /Final reply$/);
  await writeFile(join(record.path, "freebuff-result-1795574400000.md"), "Latest reply");
  assert.equal(await readFreebuffTranscript(record.path), "Latest reply");
  const codeOnly = await restored.diff(handoff, (path, status) => status !== "added" || !FREEBUFF_EXPORT_PATTERN.test(path));
  assert.deepEqual(codeOnly.files.map((file) => file.path).sort(), ["app.txt", "new.txt"]);
  git(repository, "worktree", "remove", "--force", record.path);
  await mkdir(record.path);
  assert.equal(await restored.exists(handoff), false, "an empty leftover folder cannot be reopened as a Git worktree");
  await writeFile(join(record.path, "keep.txt"), "preserved");
  await assert.rejects(restored.discard(record.id), /contains files/);
  assert.equal(await readFile(join(record.path, "keep.txt"), "utf8"), "preserved");
  await rm(join(record.path, "keep.txt"));
  assert.equal(await restored.discard(record.id), true);
  assert.equal(await exists(record.path), false);
});

test("Freebuff chat reads each completed public reply paired with its own prompt", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-freebuff-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "repo-abc123");
  const config = join(root, "freebuff-config");
  const complete = (content) => ({ variant: "ai", isComplete: true, content });
  async function save(project, id, messages, mtime) {
    const directory = join(config, "projects", project, "chats", id);
    await mkdir(directory, { recursive: true });
    const file = join(directory, "chat-messages.json");
    await writeFile(file, JSON.stringify(messages));
    await utimes(file, mtime, mtime);
    return file;
  }
  await save("repo-abc123", "2026-11-25T16-05-26.184Z", [complete("Older chat")], 10);
  await save("another-project", "2026-11-25T16-05-28.184Z", [complete("Other worktree")], 30);
  const latest = await save("repo-abc123", "2026-11-25T16-05-29.184Z", [
    { variant: "user", content: "Earlier question" },
    complete("Earlier response"),
    { variant: "user", content: "Original question" },
    complete("Intermediate note"),
    { variant: "ai", isComplete: true, blocks: [
      { type: "text", textType: "reasoning", content: "Internal reasoning" },
      { type: "tool", output: "Tool logs" },
      { type: "text", textType: "text", content: "Final response" },
    ] },
    { variant: "user", content: "Newer question" },
    { variant: "ai", isComplete: false, content: "Still streaming" },
  ], 20);
  await mkdir(join(config, "projects", "repo-abc123", "chats", "2026-11-25T16-05-32.184Z"));
  assert.deepEqual(await readSavedFreebuffExchanges(worktree, config), [
    { prompt: "Earlier question", reply: "Earlier response" },
    { prompt: "Original question", reply: "Final response" },
  ]);
  assert.deepEqual(await readSavedFreebuffExchange(worktree, config), { prompt: "Original question", reply: "Final response" });
  assert.equal(await readSavedFreebuffExchange(join(root, "unknown"), config), undefined);
  await writeFile(latest, "[broken");
  assert.equal(await readSavedFreebuffExchange(worktree, config), undefined);
});

test("discarding removes only the worktree and branch Honeycomb created", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  git(repository, "branch", "keep-me");
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const first = await manager.create(repository);
  const second = await manager.create(repository);
  await writeFile(join(first.path, "app.txt"), "changed in the worktree\n");

  assert.equal(await manager.discard(first.id), true);
  assert.equal(await exists(first.path), false);
  assert.equal(git(repository, "branch", "--list", first.branch), "");
  assert.match(git(repository, "branch", "--list", "keep-me"), /keep-me/);
  assert.match(git(repository, "branch", "--list", second.branch), new RegExp(second.branch));

  // Another worktree, the project branch and its files are left alone.
  assert.ok(await exists(second.path));
  assert.equal(await readFile(join(repository, "app.txt"), "utf8"), "hello\n");
  assert.equal(git(repository, "status", "--porcelain"), "");
  assert.equal(manager.find(first.id).state, "discarded");
});

test("cleanup refuses a worktree Honeycomb did not create", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  manager.restore([{
    id: "worktree-foreign",
    branch: "main",
    path: repository,
    repository,
    baseCommit: git(repository, "rev-parse", "HEAD").trim(),
    createdAt: new Date().toISOString(),
    state: "active",
  }]);

  await assert.rejects(manager.discard("worktree-foreign"), /only removes worktrees it created/);
  await assert.rejects(manager.discard("worktree-missing"), /no longer recorded/);
  assert.equal(await readFile(join(repository, "app.txt"), "utf8"), "hello\n");
});

test("keeping a worktree records it for later review", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);

  assert.equal(manager.keep(record.id), true);
  assert.equal(manager.find(record.id).state, "kept");
  assert.ok(await exists(record.path));
  assert.equal(manager.records().length, 1);
});

test("applying commits exactly the reviewed contents and keeps the worktree and its index", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository, repository);
  manager.keep(record.id);
  await writeFile(join(record.path, "app.txt"), "agent commit\n");
  git(record.path, "commit", "-qam", "Agent edit");
  await writeFile(join(record.path, "résumé.txt"), "staged\n");
  git(record.path, "add", "résumé.txt");
  await writeFile(join(record.path, "résumé.txt"), "final\n");
  const binary = Buffer.from([0, 129, 254, 18]);
  await writeFile(join(record.path, "image.bin"), binary);
  await writeFile(join(record.path, "freebuff-result.md"), "private transcript");
  const before = git(record.path, "status", "--porcelain");
  const review = await manager.reviewApply(record.id);
  assert.equal(review.branch, "main");
  assert.equal(review.targetCommit, record.baseCommit);
  assert.match(review.patch, /agent commit/);
  assert.match(review.patch, /\+final/);
  assert.match(review.patch, /Binary files/);
  assert.doesNotMatch(review.patch, /freebuff-result/);
  assert.equal(git(repository, "rev-parse", "HEAD").trim(), record.baseCommit);
  const applying = manager.apply(record.id, review.token);
  await assert.rejects(manager.apply(record.id, review.token), /already in progress/);
  await assert.rejects(manager.discard(record.id), /already in progress/);
  const result = await applying;
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "rev-parse", "HEAD").trim(), result.commit);
  assert.equal(git(repository, "rev-parse", "HEAD^").trim(), record.baseCommit);
  assert.equal(git(repository, "show", "HEAD:résumé.txt"), "final\n");
  assert.deepEqual(await readFile(join(repository, "image.bin")), binary);
  assert.equal(await exists(join(repository, "freebuff-result.md")), false);
  assert.equal(git(repository, "status", "--porcelain"), "");
  assert.equal(git(record.path, "status", "--porcelain"), before);
  assert.equal(manager.find(record.id).state, "applied");
  await assert.rejects(manager.apply(record.id, review.token), /no longer available/);
});

test("a project hook cannot block or observe an applied review", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  // A hook such as a policy check or a local Git LFS install must not decide whether an apply lands.
  const hooks = join(repository, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  const pre = join(hooks, "pre-receive");
  const post = join(hooks, "post-receive");
  await writeFile(pre, "#!/bin/sh\necho refused >&2\nexit 1\n");
  await writeFile(post, "#!/bin/sh\necho ran > \"$GIT_DIR/applied-by-hook\"\n");
  await chmod(pre, 0o755);
  await chmod(post, 0o755);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "applied past the hook\n");
  const review = await manager.reviewApply(record.id);
  const result = await manager.apply(record.id, review.token);
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "show", "HEAD:app.txt"), "applied past the hook\n");
  assert.equal(await exists(join(repository, ".git", "applied-by-hook")), false);
  assert.equal(git(repository, "status", "--porcelain"), "");
});

test("a project path with a space applies the reviewed change", async (t) => {
  // Windows passes the project path to a nested Git command, so a space must survive as one argument.
  const root = await mkdtemp(join(tmpdir(), "honeycomb-worktree-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "my project folder");
  await mkdir(repository, { recursive: true });
  git(repository, "init", "-q", "-b", "main");
  git(repository, "config", "core.autocrlf", "false");
  await writeFile(join(repository, "app.txt"), "hello\n");
  git(repository, "add", "-A");
  git(repository, "commit", "-q", "-m", "Initial commit");
  const manager = createWorktreeManager(() => join(root, "work tree root"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "spaced path\n");
  await writeFile(join(record.path, "new file.txt"), "added\n");
  const review = await manager.reviewApply(record.id);
  const result = await manager.apply(record.id, review.token);
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "show", "HEAD:app.txt"), "spaced path\n");
  assert.equal(git(repository, "show", "HEAD:new file.txt"), "added\n");
  assert.equal(git(repository, "status", "--porcelain"), "");
});

test("applying credits the configured Git identity alongside Honeycomb", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  git(repository, "config", "user.name", "Ada Lovelace");
  git(repository, "config", "user.email", "ada@example.test");
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "attributed edit\n");
  const review = await manager.reviewApply(record.id);
  const result = await manager.apply(record.id, review.token);
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "log", "-1", "--format=%an <%ae>").trim(), "Ada Lovelace <ada@example.test>");
  const message = git(repository, "log", "-1", "--format=%B");
  assert.match(message, /^Apply changes from honeycomb\/edit-[0-9a-f]{8}/);
  assert.match(message, /Co-Authored-By: Honeycomb <honeycomb@localhost>/);
});

test("disabling Honeycomb credit commits as the user alone", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  git(repository, "config", "user.name", "Grace Hopper");
  git(repository, "config", "user.email", "grace@example.test");
  const manager = createWorktreeManager(() => join(root, "worktrees"), () => {}, () => ({ coAuthor: false }));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "user-only edit\n");
  const review = await manager.reviewApply(record.id);
  const result = await manager.apply(record.id, review.token);
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "log", "-1", "--format=%an <%ae>").trim(), "Grace Hopper <grace@example.test>");
  const message = git(repository, "log", "-1", "--format=%B");
  assert.match(message, /^Apply changes from honeycomb\/edit-/);
  assert.doesNotMatch(message, /Co-Authored-By/);
});

test("commit attribution falls back to Honeycomb without a configured identity", () => {
  const user = { name: "Ada Lovelace", email: "ada@example.test" };
  assert.deepEqual(parseCommitSettings(undefined), { coAuthor: true });
  assert.deepEqual(parseCommitSettings({ coAuthor: false }), { coAuthor: false });
  assert.deepEqual(parseCommitSettings({ coAuthor: "no" }), { coAuthor: true });
  assert.deepEqual(commitAuthor(user), user);
  assert.deepEqual(commitAuthor(undefined), HONEYCOMB_IDENTITY);
  assert.equal(commitMessage("Work", user, { coAuthor: true }),
    "Work\n\nCo-Authored-By: Honeycomb <honeycomb@localhost>");
  assert.equal(commitMessage("Work", user, { coAuthor: false }), "Work");
  assert.equal(commitMessage("Work", undefined, { coAuthor: true }), "Work");
});

test("changing the source, target commit or target branch requires a refreshed approval", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "first\n");
  const first = await manager.reviewApply(record.id);
  await writeFile(join(record.path, "app.txt"), "revision\n");
  const amended = await manager.apply(record.id, first.token);
  assert.equal(amended.status, "stale");
  assert.match(amended.review.patch, /\+revision/);
  git(repository, "switch", "-qc", "release");
  const switched = await manager.apply(record.id, amended.review.token);
  assert.equal(switched.status, "stale");
  assert.equal(switched.review.branch, "release");
  await writeFile(join(repository, "other.txt"), "project change\n");
  git(repository, "add", "other.txt");
  git(repository, "commit", "-qm", "Advance project");
  const moved = await manager.apply(record.id, switched.review.token);
  assert.equal(moved.status, "stale");
  assert.equal(moved.review.targetCommit, git(repository, "rev-parse", "HEAD").trim());
  assert.doesNotMatch(moved.review.patch, /other\.txt/);
  assert.equal(git(repository, "show", "HEAD:app.txt"), "hello\n");
  const result = await manager.apply(record.id, moved.review.token);
  assert.equal(result.status, "applied");
  assert.equal(git(repository, "show", "HEAD:other.txt"), "project change\n");
  assert.equal(git(repository, "show", "HEAD:app.txt"), "revision\n");
  assert.equal(git(repository, "rev-parse", "main").trim(), record.baseCommit);
});

test("a conflicting project edit survives apply and conflicting commits leave both branches intact", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "worker\n");
  const review = await manager.reviewApply(record.id);
  await writeFile(join(repository, "app.txt"), "local\n");
  await assert.rejects(manager.apply(record.id, review.token), /local changes/);
  assert.equal(await readFile(join(repository, "app.txt"), "utf8"), "local\n");
  assert.equal(git(repository, "rev-parse", "HEAD").trim(), record.baseCommit);
  git(repository, "commit", "-qam", "Local edit");
  const target = git(repository, "rev-parse", "HEAD");
  await assert.rejects(manager.apply(record.id, review.token), /conflicts/);
  assert.equal(git(repository, "rev-parse", "HEAD"), target);
  assert.equal(await readFile(join(record.path, "app.txt"), "utf8"), "worker\n");
  assert.equal(manager.find(record.id).state, "active");
  git(record.path, "restore", "app.txt");
  git(record.path, "merge", "--ff-only", "main");
  await writeFile(join(record.path, "app.txt"), "integrated edit\n");
  const resolved = await manager.apply(record.id, review.token);
  assert.equal(resolved.status, "stale");
  assert.match(resolved.review.patch, /-local\n\+integrated edit/);
});

test("an untracked or ignored file in the checkout survives a colliding reviewed addition", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "notes.txt"), "agent notes\n");
  git(record.path, "add", "notes.txt");
  await writeFile(join(repository, "notes.txt"), "local notes\n");
  const review = await manager.reviewApply(record.id);
  for (const ignored of [false, true]) {
    if (ignored) await writeFile(join(repository, ".git", "info", "exclude"), "/notes.txt\n");
    await assert.rejects(manager.apply(record.id, review.token), /local changes/);
    assert.equal(await readFile(join(repository, "notes.txt"), "utf8"), "local notes\n");
    assert.equal(git(repository, "rev-parse", "HEAD").trim(), record.baseCommit);
  }
});

test("reviewing against an older project branch applies only the worker's changes since its base", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  git(repository, "branch", "older");
  await writeFile(join(repository, "main-only.txt"), "already in the base\n");
  git(repository, "add", "main-only.txt");
  git(repository, "commit", "-qm", "Change on main");
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "worker edit\n");
  git(repository, "switch", "-q", "older");
  const review = await manager.reviewApply(record.id);
  assert.match(review.patch, /\+worker edit/);
  assert.doesNotMatch(review.patch, /main-only/);
});

test("apply preserves a pending merge even when its index matches HEAD", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  await writeFile(join(record.path, "app.txt"), "worker edit\n");
  const review = await manager.reviewApply(record.id);
  git(repository, "switch", "-qc", "topic");
  git(repository, "commit", "--allow-empty", "-qm", "Topic");
  git(repository, "switch", "-q", "main");
  git(repository, "merge", "--no-ff", "--no-commit", "topic");
  await assert.rejects(manager.apply(record.id, review.token), /Finish the Git operation/);
  assert.equal(git(repository, "rev-parse", "HEAD").trim(), record.baseCommit);
  assert.equal(git(repository, "rev-parse", "MERGE_HEAD"), git(repository, "rev-parse", "topic"));
});

test("a project without Git is reported before a worktree is created", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-worktree-nogit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manager = createWorktreeManager(() => join(root, "worktrees"));

  await assert.rejects(manager.create(root), /not a Git repository/);
  assert.deepEqual(manager.records(), []);
});

test("edit requests require Code mode and a supported connector", async () => {
  const service = createRunService(() => {});
  const project = { name: "Project", path: process.cwd() };

  assert.throws(
    () => service.start(undefined, { providerId: "claude", prompt: "Fix it", edit: true, mode: "chat" }),
    /Switch to Code/,
  );
  assert.throws(
    () => service.start(project, { providerId: "unknown", prompt: "Fix it", edit: true }),
    /Choose an available Code connector/,
  );
  for (const providerId of ["antigravity", "freecode"]) {
    assert.throws(() => service.start(project, { providerId, prompt: "Fix it", edit: true }), /supports editing in a Git worktree/);
  }
  for (const providerId of ["codex", "opencode", "claude", "github-copilot"]) {
    assert.equal(supportsWorktreeEditing(providerId), true);
  }
  const id = service.start(project, { providerId: "opencode", prompt: "Fix it", edit: true });
  assert.equal(service.conversation(id)[0].edit, true);
  await service.shutdown();
});

test("a follow-up edit continues in the chat's existing worktree", async (t) => {
  const { root, repository } = await repositoryWithCommit(t);
  const manager = createWorktreeManager(() => join(root, "worktrees"));
  const record = await manager.create(repository);
  const project = { name: "Example", path: repository };
  const review = {
    id: "review-chat",
    providerId: "claude",
    providerName: "Claude Code",
    folder: project,
    mode: "code",
    edit: true,
    worktree: { id: record.id, branch: record.branch, path: record.path, baseCommit: record.baseCommit, state: "active" },
    prompt: "Review the failing test",
    startedAt: "2026-01-01T12:00:00.000Z",
    status: "completed",
    revision: 1,
    usage: {},
    events: [{ type: "message", text: "The bug is in app.txt.", runId: "review-chat", sequence: 1, at: "2026-01-01T12:00:00.000Z" }],
  };
  const service = createRunService(() => {}, () => ({}), manager);
  service.restore([review]);

  const id = service.start(project, {
    providerId: "claude", conversationId: review.id, prompt: "Go ahead and fix that", edit: true,
  });
  const followUp = service.history().find((run) => run.id === id);
  assert.equal(followUp.edit, true);
  assert.equal(followUp.worktree.id, record.id);
  assert.equal(followUp.worktree.path, record.path);
  assert.equal(followUp.worktree.baseCommit, record.baseCommit);
  await service.shutdown();
});
