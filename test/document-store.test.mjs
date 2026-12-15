import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDocumentStore } from "../dist/service/document-store.js";

async function projectFolder(t) {
  const project = await mkdtemp(join(tmpdir(), "honeycomb-documents-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  return project;
}

function findNode(nodes, predicate) {
  for (const node of nodes) {
    if (predicate(node)) return node;
    if (node.type === "folder") {
      const found = findNode(node.children, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

test("the tree lists nested folders and .md documents only and creates overviews", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");

  const folder = await store.createFolder(root, "requirements");
  assert.equal(folder.type, "folder");
  assert.equal(folder.name, "requirements");
  assert.equal(folder.path, join(root, "requirements"));
  assert.ok(findNode([folder], (node) => node.name === "overview.md"), "a new folder gets an overview");

  const functional = await store.createDocument(folder.path, "functional");
  assert.equal(functional.name, "functional.md");
  const notes = await store.createDocument(folder.path, "notes.md");
  assert.equal(notes.name, "notes.md");
  await writeFile(join(folder.path, "diagram.png"), "not markdown");
  await writeFile(join(root, "root-image.jpg"), "ignored");

  const tree = await store.listTree();
  const rootNode = tree[0];
  assert.equal(rootNode.type, "folder");
  assert.equal(rootNode.name, "Documents");
  const names = rootNode.children.map((node) => node.name);
  assert.ok(names.includes("overview.md"));
  assert.ok(names.includes("requirements"));
  assert.ok(!names.includes("root-image.jpg"), "non-Markdown files are ignored");

  const requirementNode = findNode(tree, (node) => node.name === "requirements");
  assert.deepEqual(requirementNode.children.map((node) => node.name), ["functional.md", "notes.md", "overview.md"]);

  const subOverview = await store.readOverview(folder.path);
  assert.match(subOverview.value, /\[functional\.md\]\(\.\/functional\.md\)/);
  assert.match(subOverview.value, /\[notes\.md\]\(\.\/notes\.md\)/);
  assert.doesNotMatch(subOverview.value, /diagram\.png/);
  assert.doesNotMatch(subOverview.value, /\[overview\.md\]/, "the overview does not list itself");
  const rootOverview = await store.readOverview(root);
  assert.match(rootOverview.value, /\[requirements\/\]\(\.\/requirements\/\)/);
  assert.equal(rootNode.overviewMissing, false);
  assert.equal(rootNode.overviewStale, false);
});

test("refreshing an overview preserves user descriptions and stale listings are detected", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  const guide = await store.createDocument(root, "guide.md");
  await store.createDocument(root, "extra.md");

  const overview = await store.readOverview(root);
  const edited = overview.value
    .replace(/- \[guide\.md\]\(\.\/guide\.md\) — Markdown document/, "- [guide.md](./guide.md) — Custom guide description")
    .replace(/- \[extra\.md\]\(\.\/extra\.md\) — Markdown document/, "- [extra.md](./extra.md) — Keep this description");
  await store.write(overview.path, edited, overview.mtimeMs);
  assert.equal(await store.overviewStale(root), false);

  // A file added directly on disk makes the saved listing stale without rewriting it.
  await writeFile(join(root, "raw.md"), "# Raw\n");
  assert.equal(await store.overviewStale(root), true);
  const beforeRefresh = await store.readOverview(root);
  assert.doesNotMatch(beforeRefresh.value, /raw\.md/, "listing is not rewritten until the user refreshes");

  const refreshed = await store.refreshOverview(root);
  assert.match(refreshed.value, /\[raw\.md\]\(\.\/raw\.md\)/);
  assert.match(refreshed.value, /— Custom guide description/);
  assert.match(refreshed.value, /— Keep this description/);
  assert.equal(await store.overviewStale(root), false);

  // Renaming an item keeps its user description keyed to the new name.
  await store.rename(join(root, "extra.md"), "renamed.md");
  const afterRename = await store.readOverview(root);
  assert.match(afterRename.value, /\[renamed\.md\]\(\.\/renamed\.md\) — Keep this description/);
  assert.doesNotMatch(afterRename.value, /\[extra\.md\]/);
  assert.equal(guide.name, "guide.md");
});

test("the store rejects traversal, absolute paths, escapes and reserved or unsupported names", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  await store.createDocument(root, "safe.md");
  await writeFile(join(project, "secret.md"), "# secret\n");

  await assert.rejects(store.read(join(project, "secret.md")), /outside/i);
  await assert.rejects(store.read(join(root, "..", "secret.md")), /outside/i);
  await assert.rejects(store.write(join(project, "secret.md"), "changed"), /outside/i);
  await assert.rejects(store.readOverview(project), /outside/i);
  await assert.rejects(store.createDocument(root, "../escape"), /cannot contain|outside/i);
  await assert.rejects(store.createDocument(root, "C:\\evil.md"), /cannot contain|outside/i);
  await assert.rejects(store.createFolder(root, ".."), /not allowed|cannot/i);
  await assert.rejects(store.createFolder(root, "CON"), /reserved/i);
  await assert.rejects(store.createDocument(root, "nul.md"), /reserved/i);
  await assert.rejects(store.createDocument(root, "notes.txt"), /Only \.md/i);
  await assert.rejects(store.createDocument(root, "overview.md"), /overview/i);
  await assert.rejects(store.createFolder(root, "nested/name"), /cannot contain/i);
  await assert.rejects(store.listTree().then(() => store.delete(join(project, "secret.md"))), /outside/i);

  const escape = await stat(join(project, "secret.md"));
  assert.ok(escape.isFile(), "the file outside the documents folder is untouched");
  assert.equal(await readFile(join(root, "safe.md"), "utf8"), "# safe\n");
});

test("writes are atomic and the mtime guard refuses an external change", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  const file = await store.createDocument(root, "notes.md");
  const opened = await store.read(file.path);
  assert.equal(opened.value, "# notes\n");
  assert.equal(opened.dirty, false);

  const saved = await store.write(file.path, "# notes\n\nSaved change.\n", opened.mtimeMs);
  assert.equal(saved.value, "# notes\n\nSaved change.\n");
  assert.deepEqual((await readdir(root)).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left behind");

  // Simulate another program editing the file on disk.
  const external = "# notes\n\nChanged outside Honeycomb.\n";
  await writeFile(file.path, external, "utf8");
  const later = new Date(Date.now() + 5000);
  await utimes(file.path, later, later);
  await assert.rejects(store.write(file.path, "# stale local write\n", opened.mtimeMs), /changed on disk/i);
  assert.equal(await readFile(file.path, "utf8"), external);

  const latest = await store.read(file.path);
  const overwritten = await store.write(file.path, "# local choice\n", latest.mtimeMs);
  assert.equal(overwritten.value, "# local choice\n");
});

test("search matches document names and contents across folders", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  const folder = await store.createFolder(root, "architecture");
  const named = await store.createDocument(folder.path, "alpha-plan.md");
  await store.createDocument(root, "overview-notes.md");
  const rootDoc = await store.createDocument(root, "design.md");
  const opened = await store.read(rootDoc.path);
  await store.write(rootDoc.path, "# Design\n\nThe alpha component answers requests.\n", opened.mtimeMs);

  const nameHit = await store.search("ALPHA-PLAN");
  assert.equal(nameHit.length, 1);
  assert.equal(nameHit[0].name, "alpha-plan.md");
  assert.equal(nameHit[0].path, named.path);

  const contentHits = await store.search("alpha component");
  assert.equal(contentHits.length, 1);
  assert.equal(contentHits[0].name, "design.md");
  assert.match(contentHits[0].snippet, /alpha component/);

  const both = await store.search("alpha");
  assert.equal(both.length, 2, "the name match and the content match are both found");
  assert.equal(both[0].name, "alpha-plan.md", "name matches sort first");
  assert.deepEqual(await store.search("   "), []);
  assert.deepEqual(await store.search("nothing-matches-this"), []);
});

test("rename, move, delete and overview restore keep the tree truthful", async (t) => {
  const project = await projectFolder(t);
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  const docs = await store.createFolder(root, "docs");
  const archive = await store.createFolder(root, "archive");
  const doc = await store.createDocument(docs.path, "topic.md");

  await store.move(doc.path, archive.path);
  const docsOverview = await store.readOverview(docs.path);
  const archiveOverview = await store.readOverview(archive.path);
  assert.doesNotMatch(docsOverview.value, /topic\.md/);
  assert.match(archiveOverview.value, /\[topic\.md\]\(\.\/topic\.md\)/);
  await assert.rejects(store.move(archive.path, archive.path), /cannot be moved into itself/i);
  await assert.rejects(store.move(root, docs.path), /not available for the documents root/i);

  const overviewPath = join(archive.path, "overview.md");
  await store.delete(overviewPath);
  const tree = await store.listTree();
  const archiveNode = findNode(tree, (node) => node.type === "folder" && node.name === "archive");
  assert.equal(archiveNode.overviewMissing, true);
  assert.equal(archiveNode.overviewStale, false);
  await assert.rejects(store.readOverview(archive.path), /no overview\.md/i);

  // Restoring creates the overview again; listTree alone never recreates a deleted overview.
  await store.ensureOverview(archive.path);
  const restored = await store.readOverview(archive.path);
  assert.match(restored.value, /\[topic\.md\]\(\.\/topic\.md\)/);
  const restoredTree = await store.listTree();
  assert.equal(findNode(restoredTree, (node) => node.type === "folder" && node.name === "archive").overviewMissing, false);

  await store.delete(archive.path);
  const afterDelete = await store.listTree();
  assert.equal(findNode(afterDelete, (node) => node.name === "archive"), undefined);
  const rootOverview = await store.readOverview(root);
  assert.doesNotMatch(rootOverview.value, /archive/);
});
