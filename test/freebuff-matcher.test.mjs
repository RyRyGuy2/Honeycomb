import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isFreshFreebuffReply, normalizeFreebuffInput } from "../dist/service/freebuff-session.js";
import { readSavedFreebuffExchange } from "../dist/service/freebuff.js";

test("fresh history requires matching task and a new message identity", () => {
  const baseline = { historyId: "chat:1" };
  assert.equal(isFreshFreebuffReply("task", baseline, { historyId: "chat:1", prompt: "task" }), false);
  assert.equal(isFreshFreebuffReply("task", baseline, { historyId: "chat:3", prompt: "other" }), false);
  assert.equal(isFreshFreebuffReply("task", baseline, { historyId: "chat:3", prompt: "task" }), true);
  assert.equal(normalizeFreebuffInput("\x1b[200~one\rtwo\r\nthree\x1b[201~"), "one\ntwo\nthree");
});

test("strict history reads complete public text and rejects oversized or streaming answers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-freebuff-matcher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config"), cwd = join(root, "session-one"), other = join(root, "session-two");
  const directory = join(config, "projects", "session-one", "chats", "2026-11-25T16-05-29.184Z");
  await mkdir(directory, { recursive: true });
  const file = join(directory, "chat-messages.json");
  const user = { variant: "user", content: "same task" };
  const answer = { variant: "ai", isComplete: true, blocks: [{ type: "text", textType: "reasoning", content: "private" }, { type: "text", textType: "text", content: "public" }] };
  await writeFile(file, JSON.stringify([user, answer]));
  const baseline = await readSavedFreebuffExchange(cwd, config, true);
  assert.equal(baseline.reply, "public");
  assert.equal(await readSavedFreebuffExchange(other, config, true), undefined);
  await writeFile(file, JSON.stringify([user, answer, user, answer]));
  const newer = await readSavedFreebuffExchange(cwd, config, true);
  assert.equal(isFreshFreebuffReply("same task", baseline, newer), true);
  await writeFile(file, JSON.stringify([user, answer, user, { variant: "ai", isComplete: false, content: "streaming" }]));
  assert.equal(isFreshFreebuffReply("same task", baseline, await readSavedFreebuffExchange(cwd, config, true)), false);
  await writeFile(file, JSON.stringify([user, { variant: "ai", isComplete: true, content: "x".repeat(16001) }]));
  assert.equal(await readSavedFreebuffExchange(cwd, config, true), undefined);
});
