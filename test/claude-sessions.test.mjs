import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeSessionIds, deleteClaudeSessions, findClaudeSessions } from "../dist/service/claude-sessions.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333";

async function setup(t) {
  const config = await mkdtemp(join(tmpdir(), "honeycomb-claude-sessions-"));
  t.after(() => rm(config, { recursive: true, force: true }));
  const projects = join(config, "projects");
  await mkdir(join(projects, "chat", "memory"), { recursive: true });
  await mkdir(join(projects, "project", A), { recursive: true });
  await writeFile(join(projects, "chat", `${B}.jsonl`), "chat");
  await writeFile(join(projects, "project", `${A}.jsonl`), "ours");
  await writeFile(join(projects, "project", A, "result.txt"), "ours");
  await writeFile(join(projects, "project", `${C}.jsonl`), "theirs");
  return { config, projects };
}

test("only sessions that belong to the deleted chat alone are chosen", () => {
  const run = (id, conversationId, session) => ({ id, conversationId, session: session && { id: session, cwd: "x" } });
  const history = [run("one", undefined, A), run("two", "one", B), run("three", "one"), run("other", undefined, B), run("bad", "one", "../../secret")];
  assert.deepEqual(claudeSessionIds("one", history), [A]);
  assert.deepEqual(claudeSessionIds("three", history), []);
});

test("deleting a session leaves the user's other Claude sessions in place", async (t) => {
  const { config, projects } = await setup(t);
  await deleteClaudeSessions(await findClaudeSessions([A], config));
  assert.deepEqual((await readdir(projects)).sort(), ["chat", "project"]);
  assert.deepEqual(await readdir(join(projects, "project")), [`${C}.jsonl`]);
  assert.equal(await readFile(join(projects, "project", `${C}.jsonl`), "utf8"), "theirs");
});

test("a chat's own folder is removed once it is empty, and kept while Claude has notes in it", async (t) => {
  const { config, projects } = await setup(t);
  const sessions = await findClaudeSessions([B], config);
  await writeFile(join(projects, "chat", "memory", "note.md"), "keep");
  await deleteClaudeSessions(sessions);
  assert.deepEqual(await readdir(join(projects, "chat")), ["memory"]);
  await rm(join(projects, "chat", "memory", "note.md"));
  await deleteClaudeSessions(sessions);
  assert.deepEqual(await readdir(projects), ["project"]);
});

test("nothing is found for unknown or malformed ids, or without a Claude folder", async (t) => {
  const { config } = await setup(t);
  assert.deepEqual(await findClaudeSessions(["..", "", "project"], config), []);
  assert.deepEqual(await findClaudeSessions(["44444444-4444-4444-8444-444444444444"], config), []);
  assert.deepEqual(await findClaudeSessions([A], join(config, "missing")), []);
});

test("replies keep single line breaks and files follow standard Markdown", async (t) => {
  const { build } = createRequire(import.meta.url)("esbuild");
  const { outputFiles } = await build({ entryPoints: ["src/renderer/markdown.ts"], bundle: true, write: false, format: "esm" });
  globalThis.window = { markdownit: createRequire(import.meta.url)("markdown-it") };
  t.after(() => { delete globalThis.window; });
  const { renderMarkdown, renderReply } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
  assert.equal(renderReply("1\n2"), "<p>1<br>\n2</p>\n");
  assert.equal(renderMarkdown("1\n2"), "<p>1\n2</p>\n");
  for (const render of [renderReply, renderMarkdown]) assert.match(render("<b>x</b>"), /&lt;b&gt;/);
});
