import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDocumentStore } from "../dist/service/document-store.js";
import { createDocumentChat } from "../dist/service/document-chat.js";

async function setup(t, provider) {
  const project = await mkdtemp(join(tmpdir(), "honeycomb-document-chat-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const store = createDocumentStore(project);
  const root = join(project, "Documents");
  const requests = [];
  const chat = createDocumentChat({
    store,
    now: () => "2026-12-15T12:00:00.000Z",
    send: async (request) => {
      requests.push(request);
      return provider(request);
    },
  });
  return { project, store, root, chat, requests };
}

test("document chat sends bounded document text, ancestor overviews and ends with the edit request", async (t) => {
  let captured;
  const { store, root, chat, requests } = await setup(t, (request) => {
    captured = request;
    return "```markdown\n# Updated\n```\n";
  });
  const folder = await store.createFolder(root, "architecture");
  const created = await store.createDocument(folder.path, "system.md");
  const opened = await store.read(created.path);
  const longText = `# System\n\n${"detail ".repeat(6000)}\n`;
  await store.write(created.path, longText, opened.mtimeMs);

  await chat.send({
    documentPath: created.path,
    providerId: "chat:test",
    message: "Add a short summary in the first paragraph.",
  });

  assert.equal(requests.length, 1);
  assert.equal(captured.providerId, "chat:test");
  assert.ok(captured.signal instanceof AbortSignal);
  const packet = captured.messages.at(-1).content;
  assert.equal(captured.messages.at(-1).role, "user");
  assert.match(packet, /Document: system\.md/);
  assert.ok(packet.includes(created.path));
  assert.match(packet, /## Documents root/);
  assert.match(packet, /## architecture\//);
  assert.match(packet, /truncated: \d+ characters omitted/);
  assert.ok(packet.endsWith("Edit request:\nAdd a short summary in the first paragraph."));
  assert.ok(packet.length < 55_000, "the document context is bounded");
});

test("sessions, proposed changes, apply, undo and discard are kept per document", async (t) => {
  const { store, root, chat } = await setup(t, (request) => {
    const packet = request.messages.at(-1).content;
    if (packet.includes("Document: a.md")) return "```markdown\n# A\n\nUpdated A.\n```\n";
    return "```markdown\n# B\n\nUpdated B.\n```\n";
  });
  const a = await store.createDocument(root, "a.md");
  const b = await store.createDocument(root, "b.md");
  const originalA = "# a\n";
  const originalB = "# b\n";

  const replyA = await chat.send({ documentPath: a.path, providerId: "chat:test", message: "Update A." });
  assert.equal(replyA.text.includes("Updated A."), true);
  assert.equal(replyA.proposedChange.documentPath, a.path);
  assert.equal(replyA.proposedChange.baseValue, originalA);
  assert.equal(replyA.proposedChange.proposedValue, "# A\n\nUpdated A.\n");
  assert.match(replyA.proposedChange.diff, /--- a\/a\.md/);
  assert.match(replyA.proposedChange.diff, /\+Updated A\./);
  assert.equal(chat.pending(a.path).length, 1);
  assert.equal(chat.pending(b.path).length, 0);
  assert.equal(chat.history(a.path).length, 2);
  assert.equal(chat.history(b.path).length, 0);

  const replyB = await chat.send({ documentPath: b.path, providerId: "chat:test", message: "Update B." });
  assert.equal(replyB.proposedChange.documentPath, b.path);
  assert.equal(chat.history(b.path).length, 2);
  assert.equal(chat.history(a.path).length, 2, "chatting about B does not change A's history");
  assert.equal(chat.pending(a.path)[0].changeId, replyA.proposedChange.changeId);
  assert.equal(chat.pending(b.path)[0].changeId, replyB.proposedChange.changeId);

  const applied = await chat.apply({ documentPath: a.path, changeId: replyA.proposedChange.changeId });
  assert.equal(applied.value, "# A\n\nUpdated A.\n");
  assert.equal(await readFile(a.path, "utf8"), "# A\n\nUpdated A.\n");
  assert.equal(chat.pending(a.path).length, 0);
  assert.equal(chat.pending(b.path).length, 1, "B's proposal is untouched");

  const undone = await chat.undo({ documentPath: a.path });
  assert.equal(undone.value, originalA);
  assert.equal(await readFile(a.path, "utf8"), originalA);
  await assert.rejects(chat.undo({ documentPath: a.path }), /no applied document change/i);

  const replyAgain = await chat.send({ documentPath: a.path, providerId: "chat:test", message: "Update A again." });
  chat.discard({ documentPath: a.path, changeId: replyAgain.proposedChange.changeId });
  assert.equal(chat.pending(a.path).length, 0);
  assert.equal(await readFile(a.path, "utf8"), originalA, "discarding never writes the document");
  await assert.rejects(async () => chat.discard({ documentPath: a.path, changeId: replyAgain.proposedChange.changeId }), /no longer available/i);
});

test("a stale proposal is refused when the document changed after the proposal", async (t) => {
  const { store, root, chat } = await setup(t, () => "```markdown\n# a\n\nProposed.\n```\n");
  const doc = await store.createDocument(root, "a.md");
  const reply = await chat.send({ documentPath: doc.path, providerId: "chat:test", message: "Change the heading." });

  await writeFile(doc.path, "# a\n\nEdited outside Honeycomb.\n", "utf8");
  const later = new Date(Date.now() + 5000);
  await utimes(doc.path, later, later);

  await assert.rejects(
    chat.apply({ documentPath: doc.path, changeId: reply.proposedChange.changeId }),
    /changed since this proposed change/i,
  );
  assert.equal(await readFile(doc.path, "utf8"), "# a\n\nEdited outside Honeycomb.\n");
  assert.equal(chat.pending(doc.path).length, 1, "the stale proposal stays visible until discarded");
});

test("a reply that does not change the document creates no proposal and sessions are keyed by path", async (t) => {
  const { store, root, chat } = await setup(t, (request) => {
    const packet = request.messages.at(-1).content;
    if (packet.includes("Document: same.md")) return "```markdown\n# same\n```\n";
    return "```markdown\n# other\n```\n";
  });
  const same = await store.createDocument(root, "same.md");
  const unchanged = await chat.send({ documentPath: same.path, providerId: "chat:test", message: "Check this." });
  assert.equal(unchanged.proposedChange, undefined);
  assert.equal(chat.pending(same.path).length, 0);
  assert.equal(chat.history(same.path).length, 2);

  const other = await store.createDocument(root, "other.md");
  const second = await chat.send({ documentPath: other.path, providerId: "chat:test", message: "Say hello." });
  assert.equal(second.proposedChange, undefined);
  assert.equal(chat.history(other.path).length, 2);
  assert.equal(chat.history(same.path)[0].text, "Check this.");
  assert.equal(chat.history(other.path)[0].text, "Say hello.");
});
