import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { CLI_PROVIDER_IDS } from "../dist/shared/contracts.js";
import {
  CHAT_CONNECTION_ROLE, CONNECTOR_ROLES, connectorRoleRow, connectorRoleStatus, isEditOnlyConnector,
  isManualHandoffConnector, supportsConnectorRole, supportsWorktreeEditingConnector,
} from "../dist/shared/connector-roles.js";
import { supportsWorktreeEditing } from "../dist/shared/editing.js";
import { isEditOnlyAgent } from "../dist/shared/free-agents.js";
import { graphCapabilities, graphCapabilityNotes } from "../dist/shared/graph-capabilities.js";
import { providers } from "../dist/providers/index.js";

const CHAT_PROFILE_SAMPLE = "chat:local-ollama";

test("every connector id has a role row in the single registry", () => {
  for (const id of CLI_PROVIDER_IDS) {
    assert.ok(connectorRoleRow(id), `${id} has a registry row`);
  }
  for (const id of providers.keys()) {
    assert.ok(connectorRoleRow(id), `${id} provider adapter has a registry row`);
  }
  for (const id of ["freebuff", "windows-copilot", "copilot-web", CHAT_PROFILE_SAMPLE]) {
    assert.ok(connectorRoleRow(id), `${id} has a registry row`);
  }
  assert.equal(connectorRoleRow("something-new"), undefined, "an unknown connector has no row");
  assert.deepEqual(connectorRoleStatus("something-new", "edit"), "no");
});

test("registry roles match the adapter capability matrix", () => {
  const chatReviewEdit = ["codex", "opencode", "claude", "github-copilot", "kilo", "kiro", "codebuddy", "junie"];
  const chatReview = ["antigravity", "clixad"];
  const editOnly = ["cline", "darce", "cursor", "devin", "vibe", "omi", "alysis", "hermes", "nous"];
  const chatOnly = ["windows-copilot", "copilot-web"];

  for (const id of chatReviewEdit) {
    assert.deepEqual(connectorRoleRow(id).roles, { chat: "yes", review: "yes", edit: "yes" }, id);
    assert.equal(isEditOnlyAgent(id), false, id);
    assert.equal(supportsWorktreeEditing(id), true, id);
  }
  for (const id of chatReview) {
    assert.deepEqual(connectorRoleRow(id).roles, { chat: "yes", review: "yes", edit: "no" }, id);
    assert.equal(isEditOnlyAgent(id), false, id);
    assert.equal(supportsWorktreeEditing(id), false, id);
    assert.equal(supportsConnectorRole(id, "review"), true, id);
    assert.equal(supportsConnectorRole(id, "edit"), false, id);
  }
  for (const id of editOnly) {
    assert.deepEqual(connectorRoleRow(id).roles, { chat: "no", review: "no", edit: "yes" }, id);
    assert.equal(isEditOnlyAgent(id), true, id);
    assert.equal(supportsWorktreeEditing(id), true, id);
    assert.equal(supportsConnectorRole(id, "chat"), false, id);
    assert.equal(supportsConnectorRole(id, "review"), false, id);
    assert.ok(graphCapabilityNotes({ providerId: id, mode: "code", edit: true }).some((note) => note.includes("editing tasks only")), id);
  }
  assert.deepEqual(connectorRoleRow("freecode").roles, { chat: "manual", review: "no", edit: "manual" });
  assert.equal(isManualHandoffConnector("freecode"), true);
  assert.equal(supportsWorktreeEditing("freecode"), false);
  assert.deepEqual(connectorRoleRow("freebuff").roles, { chat: "manual", review: "manual", edit: "manual" });
  assert.equal(isManualHandoffConnector("freebuff"), true);
  assert.equal(supportsWorktreeEditing("freebuff"), false);
  for (const id of chatOnly) {
    assert.deepEqual(connectorRoleRow(id).roles, { chat: "yes", review: "no", edit: "no" }, id);
    assert.equal(isEditOnlyAgent(id), false, id);
    assert.equal(supportsWorktreeEditing(id), false, id);
  }
  assert.deepEqual(connectorRoleRow(CHAT_PROFILE_SAMPLE).roles, { chat: "yes", review: "no", edit: "no" });
  assert.equal(isManualHandoffConnector(CHAT_PROFILE_SAMPLE), false);
  for (const id of [...chatReviewEdit, ...chatReview, ...editOnly, ...chatOnly, "freecode", "freebuff"]) {
    assert.equal(isManualHandoffConnector(id), id === "freecode" || id === "freebuff", id);
  }
});

test("editing, workflow and graph helpers derive every role from the registry", () => {
  const rows = [...CONNECTOR_ROLES, CHAT_CONNECTION_ROLE];
  for (const row of rows) {
    const id = row.id === "chat:*" ? CHAT_PROFILE_SAMPLE : row.id;
    const roles = row.roles;
    const capabilities = graphCapabilities(id);
    assert.equal(supportsWorktreeEditing(id), roles.edit === "yes", `${id} editing helper`);
    assert.equal(supportsWorktreeEditingConnector(id), roles.edit === "yes", `${id} registry editing helper`);
    assert.equal(isEditOnlyAgent(id), roles.edit === "yes" && roles.chat === "no" && roles.review === "no", `${id} edit-only helper`);
    assert.equal(isEditOnlyConnector(id), isEditOnlyAgent(id), `${id} edit-only agreement`);
    assert.equal(capabilities.label, row.label, `${id} label`);
    assert.equal(capabilities.chat, roles.chat === "yes", `${id} graph chat`);
    assert.equal(capabilities.editing, roles.edit === "yes", `${id} graph editing`);
    assert.equal(isManualHandoffConnector(id), roles.chat === "manual" || roles.review === "manual" || roles.edit === "manual", `${id} manual`);

    // No connector promises a role that the registry does not grant.
    if (capabilities.chat) assert.equal(roles.chat, "yes", `${id} chat promise`);
    if (capabilities.editing) assert.equal(roles.edit, "yes", `${id} edit promise`);
    if (capabilities.modelChoice) assert.equal(isManualHandoffConnector(id), false, `${id} model choice promise`);
    if (isEditOnlyAgent(id)) {
      assert.equal(roles.edit, "yes", `${id} edit-only promise`);
      assert.equal(roles.chat, "no", `${id} edit-only chat promise`);
      assert.equal(roles.review, "no", `${id} edit-only review promise`);
    }
  }
});

test("provider adapters and registry agree on editing-only status", () => {
  for (const [id, provider] of providers) {
    assert.equal(Boolean(provider.editOnly), isEditOnlyConnector(id), `${id} adapter editOnly flag`);
    assert.equal(Boolean(provider.editOnly), isEditOnlyAgent(id), `${id} edit-only helper`);
  }
});

test("docs/connector-matrix.md matches the registry and marks live checks unverified", async () => {
  const document = await readFile(new URL("../docs/connector-matrix.md", import.meta.url), "utf8");
  const rows = new Map();
  for (const line of document.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    const id = /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1];
    if (id) rows.set(id, cells);
  }
  const check = (row) => {
    const cells = rows.get(row.id);
    assert.ok(cells, `${row.id} has a matrix row`);
    const [chat, review, edit, live] = cells.slice(3);
    for (const [cell, role] of [[chat, row.roles.chat], [review, row.roles.review], [edit, row.roles.edit]]) {
      if (role === "manual") assert.match(cell, /^Manual/, `${row.id} manual role cell`);
      else assert.equal(cell, role === "yes" ? "Yes" : "No", `${row.id} role cell`);
    }
    assert.equal(live, "Unverified (no dated live result in repository)", `${row.id} live check cell`);
  };
  for (const row of CONNECTOR_ROLES) check(row);
  check(CHAT_CONNECTION_ROLE);
  assert.match(document, /docs\/live-verification\.md/, "the matrix points to the live verification record");
});
