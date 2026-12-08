import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_PROVENANCE, graphCapabilities, graphCapabilityFacts, graphCapabilityNotes } from "../dist/shared/graph-capabilities.js";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";

test("every connector has a readable label and no native capability is claimed", () => {
  assert.ok(CAPABILITY_PROVENANCE.length > 0);
  for (const id of CLI_PROVIDER_IDS) {
    const capabilities = graphCapabilities(id);
    assert.notEqual(capabilities.label, "", `${id} has a label`);
    assert.equal(capabilities.nativeResume.supported, false, `${id} has no native resume`);
    assert.equal(capabilities.liveSteering.supported, false);
    assert.equal(capabilities.childEvents.supported, false);
    assert.equal(capabilities.pause.supported, false);
    assert.equal(capabilities.contextMetrics.supported, false);
    for (const fact of [capabilities.nativeResume, capabilities.liveSteering, capabilities.childEvents,
      capabilities.directMessaging, capabilities.pause, capabilities.contextMetrics]) {
      assert.equal(typeof fact.reason, "string");
      assert.ok(fact.reason.length > 0, `${id} explains an unavailable control`);
    }
  }
});

test("a CLI connector that edits in a worktree reports Chat, Code and editing", () => {
  const codex = graphCapabilities("codex");
  assert.equal(codex.label, "Codex");
  assert.equal(codex.chat, true);
  assert.equal(codex.code, true);
  assert.equal(codex.editing, true);
  assert.equal(codex.modelChoice, true);
  assert.equal(codex.effortChoice, true);
  assert.equal(codex.cancellation, true);
  assert.deepEqual(graphCapabilityNotes({ providerId: "codex", mode: "code", edit: true }), []);
});

test("a chat connection is described as Chat only", () => {
  const profile = graphCapabilities("chat:local-ollama");
  assert.equal(profile.label, "Chat connection");
  assert.equal(profile.chat, true);
  assert.equal(profile.code, false);
  assert.equal(profile.editing, false);
  assert.equal(profile.effortChoice, false);
  const notes = graphCapabilityNotes({ providerId: "chat:local-ollama", mode: "code", edit: false });
  assert.ok(notes.includes("Chat connection supports Chat only in Honeycomb."));
});

test("a manual handoff connector keeps its limits visible", () => {
  const freebuff = graphCapabilities("freebuff");
  assert.equal(freebuff.code, true);
  assert.equal(freebuff.editing, false);
  assert.equal(freebuff.modelChoice, false);
  assert.equal(freebuff.honeycombFollowUp, false);
  assert.equal(freebuff.cancellation, false);
  const notes = graphCapabilityNotes({ providerId: "freebuff", mode: "code", edit: false });
  assert.ok(notes.some((note) => note.includes("manual handoff")));
  assert.ok(notes.some((note) => note.includes("thinking-level")));
});

test("an edit-only connector must edit in a worktree", () => {
  const notes = graphCapabilityNotes({ providerId: "cline", mode: "code", edit: true });
  assert.ok(notes.some((note) => note.includes("editing tasks only")));
  assert.equal(graphCapabilities("cline").editing, true);
});

test("an unknown connector and an empty choice stay safe", () => {
  const unknown = graphCapabilities("something-new");
  assert.equal(unknown.label, "something-new");
  assert.equal(unknown.chat, false);
  assert.equal(unknown.code, false);
  assert.deepEqual(graphCapabilityNotes({ providerId: "", mode: "chat", edit: false }),
    ["Choose a connector to see what this agent can do."]);
});

test("the capability table reports each unavailable control instead of hiding it", () => {
  const facts = graphCapabilityFacts(graphCapabilities("opencode"));
  const values = new Map(facts);
  assert.equal(values.get("Chat"), "Yes");
  assert.equal(values.get("Edits in a worktree"), "Yes");
  assert.equal(values.get("Native provider resume"), "Unavailable");
  assert.equal(values.get("Live steering"), "Unavailable");
  assert.equal(values.get("Context percentage"), "Unavailable");
  for (const [label, value] of facts) {
    assert.ok(label.length > 0);
    assert.ok(value.length > 0);
  }
});
