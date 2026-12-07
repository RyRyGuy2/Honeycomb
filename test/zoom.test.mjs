import { test } from "node:test";
import assert from "node:assert/strict";
import { zoomShortcut } from "../dist/main/zoom.js";

const input = (key, code, overrides = {}) => ({ type: "keyDown", key, code, control: true, meta: false, alt: false, isComposing: false, ...overrides });
test("zoom shortcuts support shifted plus, equals, keypad, and reset", () => {
  for (const key of [input("+", "Equal"), input("=", "Equal"), input("+", "NumpadAdd")]) assert.equal(zoomShortcut(key, "win32"), "in");
  for (const key of [input("-", "Minus"), input("-", "NumpadSubtract")]) assert.equal(zoomShortcut(key, "win32"), "out");
  assert.equal(zoomShortcut(input("0", "Digit0"), "win32"), "reset");
  assert.equal(zoomShortcut(input("+", "Equal", { control: false }), "win32"), undefined);
  assert.equal(zoomShortcut(input("+", "Equal", { alt: true }), "win32"), undefined);
  assert.equal(zoomShortcut(input("+", "Equal", { isComposing: true }), "win32"), undefined);
  assert.equal(zoomShortcut(input("+", "Equal", { control: false, meta: true }), "darwin"), "in");
});
