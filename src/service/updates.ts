import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { UpdateStatus } from "../shared/app-info.js";
import { TERMS_VERSION } from "../shared/app-info.js";
import { asRecord } from "../shared/records.js";

const RELEASE_API = "https://api.github.com/repos/RyRyGuy2/Honeycomb/releases/latest";
export const RELEASES_URL = "https://github.com/RyRyGuy2/Honeycomb/releases/latest";
const DAY = 24 * 60 * 60 * 1000;

function parts(version: string) {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(version.trim());
  return match && match.slice(1).map(Number);
}

/** True when `version` is a later release than `than`. Anything that is not x.y.z is ignored. */
export function isNewer(version: string, than: string) {
  const left = parts(version);
  const right = parts(than);
  if (!left || !right) return false;
  const at = left.findIndex((part, index) => part !== right[index]);
  return at >= 0 && left[at]! > right[at]!;
}

/** A release whose notes contain "Minimum version: x.y.z" makes the update required for anything older. */
export function parseRelease(value: unknown, current: string): UpdateStatus["available"] {
  const release = asRecord(value);
  if (typeof release?.tag_name !== "string" || release.draft === true || release.prerelease === true || !isNewer(release.tag_name, current)) return undefined;
  const minimum = typeof release.body === "string" ? /^\W*minimum version:\W*v?(\d+\.\d+\.\d+)/im.exec(release.body)?.[1] : undefined;
  return { version: release.tag_name.trim().replace(/^v/, ""), required: Boolean(minimum && isNewer(minimum, current)) };
}

/** Small per-installation settings: update checks, the accepted terms and whether the welcome list was closed. */
export function createAppSettings(options: {
  filename: () => string; version: string; automatic: boolean; fetch?: typeof fetch; now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const load = options.fetch ?? fetch;
  let saved: { automatic?: boolean; checkedAt?: string; latest?: UpdateStatus["available"]; welcomed?: boolean; agreed?: string } = {};
  let writes = Promise.resolve();

  function save(change: typeof saved) {
    saved = { ...saved, ...change };
    const data = JSON.stringify({ version: 1, ...saved });
    const job = writes.then(async () => {
      const file = options.filename();
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, data, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    });
    writes = job.catch(() => {});
    return job;
  }

  const status = (): UpdateStatus => ({
    automatic: saved.automatic ?? options.automatic,
    ...(saved.checkedAt && { checkedAt: saved.checkedAt }),
    // The saved answer is compared again, because the app may have been updated since.
    ...(saved.latest && isNewer(saved.latest.version, options.version) && { available: saved.latest }),
  });

  return {
    status,
    welcomed: () => saved.welcomed === true,
    agreed: () => saved.agreed === TERMS_VERSION,
    /** Only the version is kept, never an age or a name. */
    setAgreed: () => save({ agreed: TERMS_VERSION }),
    setWelcomed: () => save({ welcomed: true }),
    async setAutomatic(automatic: unknown) {
      if (typeof automatic !== "boolean") throw new Error("Choose whether to check for updates.");
      await save({ automatic });
      return status();
    },
    async load() {
      try {
        const data = asRecord(JSON.parse(await readFile(options.filename(), "utf8")));
        const latest = asRecord(data?.latest);
        saved = {
          ...(typeof data?.automatic === "boolean" && { automatic: data.automatic }),
          ...(typeof data?.checkedAt === "string" && { checkedAt: data.checkedAt }),
          ...(typeof latest?.version === "string" && { latest: { version: latest.version, required: latest.required === true } }),
          ...(data?.welcomed === true && { welcomed: true }),
          ...(typeof data?.agreed === "string" && { agreed: data.agreed }),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    /** An automatic check runs at most once a day and stays quiet when it fails. */
    async check(manual: boolean) {
      if (!manual && (!status().automatic || now() - Date.parse(saved.checkedAt ?? "") < DAY)) return status();
      try {
        const response = await load(RELEASE_API, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "Honeycomb" }, redirect: "error", signal: AbortSignal.timeout(10_000),
        });
        if (response.status !== 404 && !response.ok) throw new Error(`GitHub answered with status ${response.status}.`);
        // GitHub answers 404 while nothing has been published.
        const latest = response.ok ? parseRelease(await response.json(), options.version) : undefined;
        await save({ checkedAt: new Date(now()).toISOString(), latest });
      } catch (error) {
        if (manual) throw new Error("Could not check for updates. Check your connection and try again.", { cause: error });
      }
      return status();
    },
  };
}
