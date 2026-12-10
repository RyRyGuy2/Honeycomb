import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { asRecord } from "../shared/records.js";
import { parseRoutingPolicy, type RoutingPolicy } from "../shared/routing-policy.js";

/**
 * Saved routing policies live in the Smart settings file as an additive `routingPolicy` key.
 * A file without the key loads unchanged, and a policy this version cannot read is never
 * overwritten, so an older build cannot destroy a newer policy.
 */
export interface StoredPolicy {
  policy?: RoutingPolicy;
  issue?: string;
}

export function parseStoredPolicy(value: unknown): StoredPolicy {
  if (value === undefined || value === null) return {};
  try {
    return { policy: parseRoutingPolicy(value) };
  } catch (error) {
    return { issue: error instanceof Error ? error.message : "The routing policy could not be read." };
  }
}

async function readSettings(file: string): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return asRecord(JSON.parse(text));
  } catch {
    throw new Error("The saved settings file is not valid JSON. It was left unchanged.");
  }
}

async function backupSettings(file: string, backupDir: string, now: () => Date): Promise<string> {
  await mkdir(backupDir, { recursive: true });
  const target = join(backupDir, `smart-settings-${now().toISOString().replace(/[:.]/g, "-")}.json`);
  await copyFile(file, target);
  return target;
}

/**
 * Refuses a policy that is older than the saved revision, and copies the settings file to a
 * timestamped backup before the first policy write. Call it before writing the settings file.
 */
export async function guardPolicyWrite(options: {
  file: string;
  backupDir: string;
  policy: RoutingPolicy | undefined;
  now: () => Date;
}): Promise<void> {
  const { file, backupDir, policy, now } = options;
  if (!policy) return;
  const existing = await readSettings(file);
  if (!existing) return;
  const storedRaw = existing.routingPolicy;
  const stored = parseStoredPolicy(storedRaw);
  if (storedRaw !== undefined && !stored.policy) {
    throw new Error(stored.issue ?? "The saved routing policy cannot be read by this version. It was left unchanged.");
  }
  if (stored.policy && stored.policy.revision > policy.revision) {
    throw new Error(`Routing policy revision ${policy.revision} is older than the saved revision ${stored.policy.revision}. Reload before saving.`);
  }
  if (storedRaw === undefined) await backupSettings(file, backupDir, now);
}

/** Saves a policy on its own, for callers that only hold the policy. A failed write keeps the old file. */
export async function savePolicyFile(options: {
  file: string;
  backupDir: string;
  policy: RoutingPolicy;
  now: () => Date;
}): Promise<RoutingPolicy> {
  const { file, backupDir, policy, now } = options;
  const existing = await readSettings(file);
  await guardPolicyWrite({ file, backupDir, policy, now });
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify({ ...(existing ?? {}), routingPolicy: policy }), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return policy;
}

/** Reads only the saved policy. A missing file, a future schema or damage is reported, never guessed. */
export async function readPolicyFile(file: string): Promise<StoredPolicy> {
  try {
    const settings = await readSettings(file);
    return parseStoredPolicy(settings?.routingPolicy);
  } catch (error) {
    return { issue: error instanceof Error ? error.message : "The saved policy could not be read." };
  }
}
