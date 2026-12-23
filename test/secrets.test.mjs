import assert from "node:assert/strict";
import test from "node:test";
import { cleanLogText } from "../dist/service/app-log.js";
import { findKey, findKeyInPatch, redactKeys, redactSecrets } from "../dist/shared/secrets.js";

// Joined here so that no scanner mistakes these made-up values for real keys.
const body = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const samples = {
  "an Anthropic key": `sk-ant-api03-${body}`,
  "an OpenRouter key": `sk-or-v1-${body}`,
  "an API key": `sk-proj-${body}`,
  "a Stripe key": `sk_live_${body}`,
  "a GitHub token": `ghp_${body}`,
  "a GitLab token": `glpat-${body}`,
  "a Google API key": `AIza${body.slice(0, 35)}`,
  "a Google client secret": `GOCSPX-${body}`,
  "an AWS access key": `AKIA${"QWERTYUIOPASDF23"}`,
  "a Slack token": `xoxb-${body}`,
  "a Hugging Face token": `hf_${body}`,
  "a Groq key": `gsk_${body}`,
  "an xAI key": `xai-${body}`,
  "an npm token": `npm_${body}`,
  "a private key": `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----`,
};

test("recognizes common keys and removes the whole key", () => {
  for (const [label, key] of Object.entries(samples)) {
    const text = `Use ${key} for this.`;
    assert.equal(findKey(text), label);
    assert.equal(redactKeys(text), "Use [redacted] for this.");
    assert.equal(findKey(text), label, "a second look finds it again");
  }
});

test("ordinary text and documentation placeholders do not trigger a warning", () => {
  for (const text of [
    "Why is my API key rejected?", "const secret = process.env.API_KEY;", "sk-xxxxxxxxxxxxxxxxxxxxxxxx1", "AKIAIOSFODNN7EXAMPLE",
    "sk-your-key-goes-here-1234", "class sk-navigation-bar-container-wide", "commit 9f2c1a7be04d6e35c8b1f0a92d7e6c4b3a5f8e10",
  ]) assert.equal(findKey(text), undefined, text);
});

test("only added lines of a change count", () => {
  const key = samples["a GitHub token"];
  assert.equal(findKeyInPatch(`--- a/x\n+++ b/x\n+TOKEN=${key}\n`), "a GitHub token");
  assert.equal(findKeyInPatch(`--- a/x\n+++ b/x\n-TOKEN=${key}\n+TOKEN=\n ${key}\n`), undefined);
  const lines = samples["a private key"].split("\n").map((line) => `+${line}`).join("\n");
  assert.equal(findKeyInPatch(lines), "a private key");
});

test("logs and errors also lose named secrets", () => {
  assert.equal(redactSecrets("password=hunter2secret"), "password=[redacted]");
  assert.equal(redactSecrets("postgres://app:hunter2@db.example.com/x"), "postgres://app:[redacted]@db.example.com/x");
  assert.ok(!cleanLogText(`failed: Authorization: Bearer ${body}`).includes(body));
  assert.equal(redactSecrets("see https://example.com:8080/a@b"), "see https://example.com:8080/a@b");
});
