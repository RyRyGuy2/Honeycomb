import assert from "node:assert/strict";
import test from "node:test";
import { claudeModelCatalog } from "../dist/providers/claude.js";
import { namesModel, parseSmartSettings, smartCandidates, smartCoordinatorPrompt, withoutUnaskedModel } from "../dist/service/smart-routing.js";
import { plannerModels } from "../dist/service/workflow-planner.js";

const catalog = [{ connector: "claude", catalog: claudeModelCatalog("fable") }];
const settings = parseSmartSettings({ agentControl: 2 });
const state = { access: "chat", settings, freebuffDirective: "default" };
const task = (fields = {}) => ({
  action: "delegate", title: "Look", prompt: "Look", strength: "deep", mode: "chat", edit: false, model: "", effort: "", reason: "", inputs: [], ...fields,
});
const models = (choices) => choices.map(({ model }) => model);

test("Smart never picks Fable by itself, even when it is Claude's saved model", () => {
  for (const strength of ["fast", "coding", "deep"]) {
    const picked = models(smartCandidates(state, catalog, task({ strength })));
    assert.ok(picked.length);
    assert.ok(!picked.includes("fable"));
  }
  assert.deepEqual(models(smartCandidates(state, catalog, task({ connector: "claude", model: "fable" }))), ["fable"]);
});

test("only the user's request, not the coordinator or an ordinary word, brings Fable in", () => {
  const chosen = task({ connector: "claude", model: "fable" });
  assert.equal(withoutUnaskedModel(chosen, catalog, "Use Claude to write a fable about bees").model, "");
  assert.equal(withoutUnaskedModel(chosen, catalog, "Use Claude Fable to review this").model, "fable");
  assert.equal(withoutUnaskedModel(task({ connector: "claude", model: "opus" }), catalog, "Review this").model, "opus");
  assert.ok(namesModel("try the fable model", "fable"));
  const prompt = (goal) => smartCoordinatorPrompt({ goal, steps: [], definition: { steps: [] }, smart: { ...state, messages: [], attempts: 0 } }, catalog, []);
  assert.ok(!prompt("Review this").includes('"fable"'));
  assert.ok(prompt("Use Claude Fable").includes('"fable"'));
});

test("the workflow planner offers Fable only when asked or already used", () => {
  const all = new Map([["claude", claudeModelCatalog("")]]);
  const offered = (...args) => plannerModels(all, ...args).get("claude").models.map(({ id }) => id);
  assert.deepEqual(offered("Fix the parser"), ["sonnet", "opus", "haiku"]);
  assert.ok(offered("Plan it with Fable").includes("fable"));
  assert.ok(offered("Change step two", { steps: [{ kind: "agent", providerId: "claude", model: "fable" }] }).includes("fable"));
});
