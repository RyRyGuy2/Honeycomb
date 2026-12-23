import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AccountName } from "../shared/app-info.js";
import { asRecord } from "../shared/records.js";

/** Who signed in. `subject` is Google's permanent ID for the person; an email address can change. */
export interface Identity extends AccountName { subject: string }

interface AccountRecord extends AccountName {
  id: string;
  /** Where this account's data is, inside the main data folder. Empty means the main folder itself. */
  folder: string;
}
interface Saved {
  /** The signed-in account. Without one, the data is used without an account. */
  current?: string;
  /** The user chose to continue without an account. */
  skipped: boolean;
  /** The folder used without an account. */
  guest: string;
  accounts: AccountRecord[];
}

const FILE = "accounts.json";
const ID = /^[0-9a-f]{16}$/;
const FOLDER = /^(?:|accounts\/(?:guest-)?[0-9a-f]{16})$/;

function parseAccounts(value: unknown): Saved {
  const data = asRecord(value);
  if (data?.version !== 1 || typeof data.guest !== "string" || !FOLDER.test(data.guest) || !Array.isArray(data.accounts)) throw new Error("Invalid account list.");
  const accounts = data.accounts.map((entry): AccountRecord => {
    const { id, email, name, folder } = asRecord(entry) ?? {};
    if (typeof id !== "string" || !ID.test(id) || typeof email !== "string" || typeof name !== "string" ||
        typeof folder !== "string" || !FOLDER.test(folder)) throw new Error("Invalid account.");
    return { id, email, name, folder };
  });
  const folders = [data.guest, ...accounts.map(({ folder }) => folder)];
  if (new Set(folders).size !== folders.length) throw new Error("Two accounts share a data folder.");
  const current = typeof data.current === "string" ? data.current : undefined;
  if (current && !accounts.some(({ id }) => id === current)) throw new Error("The signed-in account is missing.");
  return { ...(current && { current }), skipped: data.skipped === true, guest: data.guest, accounts };
}

/**
 * Which data folder belongs to whom. It is read before anything else opens, so it is synchronous.
 * Data never moves: an account that takes over existing data is pointed at the folder it is in,
 * because worktrees and encrypted keys only work where they were made.
 */
export function openAccounts(root: string) {
  const file = join(root, FILE);
  let saved: Saved = { skipped: false, guest: "", accounts: [] };
  try {
    saved = parseAccounts(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    // Guessing here could open one person's data for another.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  function save(next: Saved) {
    mkdirSync(root, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, ...next }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    saved = next;
  }
  const current = () => saved.accounts.find(({ id }) => id === saved.current);
  const accountId = (subject: string) => createHash("sha256").update(`google:${subject}`).digest("hex").slice(0, 16);

  return {
    folder: () => join(root, current()?.folder ?? saved.guest),
    current: (): AccountName | undefined => {
      const account = current();
      return account && { email: account.email, name: account.name };
    },
    skipped: () => saved.skipped,
    isKnown: (subject: string) => saved.accounts.some(({ id }) => id === accountId(subject)),
    /** `keepData` gives a new account the data used so far without one. */
    signIn({ subject, email, name }: Identity, keepData: boolean) {
      const id = accountId(subject);
      const known = saved.accounts.find((account) => account.id === id);
      const folder = known?.folder ?? (keepData ? saved.guest : `accounts/${id}`);
      save({
        current: id, skipped: false,
        guest: !known && keepData ? `accounts/guest-${randomBytes(8).toString("hex")}` : saved.guest,
        accounts: [...saved.accounts.filter((account) => account !== known), { id, email, name, folder }],
      });
    },
    signOut() {
      const { current: _current, ...rest } = saved;
      save({ ...rest, skipped: false });
    },
    skip() {
      save({ ...saved, skipped: true });
    },
    /** Removes the signed-in account's name and email after its data was erased. */
    forget() {
      const account = current();
      if (!account) return;
      const { current: _current, ...rest } = saved;
      const reuse = account.folder === "" && !existsSync(join(root, saved.guest));
      save({ ...rest, skipped: false, guest: reuse ? "" : saved.guest, accounts: saved.accounts.filter((entry) => entry !== account) });
    },
  };
}
