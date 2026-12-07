import { test } from "node:test";
import assert from "node:assert/strict";
import { checkProvider } from "../dist/providers/index.js";

test("CLI capability detection reads long help text written to stderr", async () => {
  const original = process.env.HONEYCOMB_TEST_HELP_PATH;
  process.env.HONEYCOMB_TEST_HELP_PATH = process.execPath;
  const provider = {
    id: "kilo", name: "Kilo Code", override: "HONEYCOMB_TEST_HELP_PATH", npmLaunchers: [], authEnvironment: [],
    parseVersion: output => output.match(/\d+\.\d+\.\d+/)?.[0],
    helpArgs: ["-e", "process.stderr.write('--auto --format --model --agent\\n' + 'x'.repeat(5000))"],
    requiredHelpFlags: ["--auto", "--format", "--model", "--agent"], command() { throw new Error("not used"); }, decode() {},
  };
  try {
    assert.equal((await checkProvider(provider)).connector.status, "detected");
    const incompatible = { ...provider, requiredHelpFlags: [...provider.requiredHelpFlags, "--missing"] };
    assert.equal((await checkProvider(incompatible)).connector.status, "unavailable");
  } finally {
    if (original === undefined) delete process.env.HONEYCOMB_TEST_HELP_PATH;
    else process.env.HONEYCOMB_TEST_HELP_PATH = original;
  }
});
