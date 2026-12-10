import assert from "node:assert/strict";
import { test } from "node:test";
import { supportsWorktreeEditing } from "../dist/shared/editing.js";
import {
  MAX_STEP_PROMPT, MAX_WORKFLOW_STEPS, builtinWorkflows, validateWorkflow,
} from "../dist/shared/workflows.js";

const ranked = () => builtinWorkflows().find((workflow) => workflow.id === "ranked-build-review");

test("the ranked build and review template validates through the existing validator", () => {
  const template = ranked();
  assert.ok(template, "the template is offered");
  const parsed = validateWorkflow(template);
  assert.deepEqual(parsed, validateWorkflow(structuredClone(template)));
  assert.equal(parsed.id, "ranked-build-review");
  assert.ok(parsed.name.length > 0);
  assert.ok(parsed.description.length > 0);
});

test("it has exactly the two steps, in order: an editing build, then a read-only review", () => {
  const parsed = validateWorkflow(ranked());
  assert.equal(parsed.steps.length, 2);
  assert.ok(parsed.steps.length <= MAX_WORKFLOW_STEPS);
  const [build, review] = parsed.steps;
  assert.equal(build.kind, "agent");
  assert.equal(build.mode, "code");
  assert.equal(build.edit, true);
  assert.ok(supportsWorktreeEditing(build.providerId), "the build worker can edit a worktree");
  assert.equal(review.kind, "agent");
  assert.equal(review.mode, "chat");
  assert.equal(review.edit, false);
});

test("the review step takes the build step as its input", () => {
  const [build, review] = validateWorkflow(ranked()).steps;
  assert.deepEqual(review.inputs, [build.id]);
  assert.deepEqual(build.inputs, []);
});

test("the template never applies a diff and keeps its prompts inside the limit", () => {
  const template = ranked();
  assert.deepEqual(Object.keys(template).sort(), ["description", "id", "name", "steps"]);
  for (const step of template.steps) {
    for (const key of Object.keys(step)) assert.doesNotMatch(key, /apply|patch|diff/i);
    if (step.kind === "agent") assert.ok(step.prompt.length <= MAX_STEP_PROMPT);
  }
});

test("the existing templates are still present and keep their steps", () => {
  const templates = builtinWorkflows();
  assert.equal(templates.length, 3);
  const [withFreebuff, withoutFreebuff] = templates;
  assert.equal(withFreebuff.id, "build-honeycomb");
  assert.equal(withFreebuff.steps.length, 6);
  assert.equal(withoutFreebuff.id, "build-honeycomb-local");
  assert.equal(withoutFreebuff.steps.length, 5);
  assert.equal(withoutFreebuff.steps.some((step) => step.kind === "agent" && step.providerId === "freebuff"), false);
  for (const step of withFreebuff.steps) {
    if (step.kind === "agent") assert.ok(step.prompt.length <= MAX_STEP_PROMPT);
  }
});
