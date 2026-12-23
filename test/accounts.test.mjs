import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openAccounts } from "../dist/service/accounts.js";

const ann = { subject: "1001", email: "ann@example.com", name: "Ann" };
const bo = { subject: "1002", email: "bo@example.com", name: "Bo" };

async function folder(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("an account takes over existing data in place, and nobody else sees it", async (t) => {
  const root = await folder(t);
  let accounts = openAccounts(root);
  assert.equal(accounts.folder(), root);
  assert.equal(existsSync(join(root, "accounts.json")), false);

  accounts.signIn(ann, true);
  assert.equal(accounts.folder(), root);
  accounts.signOut();
  const guest = accounts.folder();
  assert.notEqual(guest, root);

  accounts.signIn(bo, false);
  assert.ok(![root, guest].includes(accounts.folder()));
  const saved = readFileSync(join(root, "accounts.json"), "utf8");
  assert.ok(!saved.includes("1001") && !saved.includes("1002"));

  accounts = openAccounts(root);
  assert.deepEqual(accounts.current(), { email: "bo@example.com", name: "Bo" });
  accounts.signOut();
  assert.equal(accounts.folder(), guest);
  // The person is recognized by Google's ID, even with a new address.
  assert.equal(accounts.isKnown("1001"), true);
  accounts.signIn({ ...ann, email: "ann@new.example" }, true);
  assert.equal(accounts.folder(), root);
  assert.equal(accounts.current().email, "ann@new.example");
  accounts.signOut();
  assert.equal(accounts.folder(), guest);
});

test("starting empty leaves the existing data for use without an account", async (t) => {
  const root = await folder(t);
  const accounts = openAccounts(root);
  accounts.skip();
  assert.equal(accounts.skipped(), true);
  accounts.signIn(ann, false);
  assert.notEqual(accounts.folder(), root);
  accounts.signOut();
  assert.equal(accounts.folder(), root);
  assert.equal(accounts.skipped(), false);
});

test("forgetting an account removes its name and email", async (t) => {
  const root = await folder(t);
  const accounts = openAccounts(root);
  accounts.signIn(ann, true);
  accounts.forget();
  assert.equal(accounts.current(), undefined);
  assert.ok(!readFileSync(join(root, "accounts.json"), "utf8").includes("ann@"));
  assert.equal(accounts.folder(), root);
});

test("a damaged list stops the app instead of opening the wrong data", async (t) => {
  const root = await folder(t);
  const id = "0123456789abcdef";
  const account = { id, email: "a@example.com", name: "A", folder: `accounts/${id}` };
  for (const list of [
    "{", "{}",
    JSON.stringify({ version: 1, guest: "../elsewhere", accounts: [] }),
    JSON.stringify({ version: 1, guest: "", accounts: [{ ...account, folder: "" }] }),
    JSON.stringify({ version: 1, guest: "", current: id, accounts: [] }),
  ]) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "accounts.json"), list);
    assert.throws(() => openAccounts(root), undefined, list);
  }
});
