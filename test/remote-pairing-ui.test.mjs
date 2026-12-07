import assert from "node:assert/strict";
import { test } from "node:test";

// A minimal DOM for exercising the built PWA's actual pairing screen in Node.
// Provider, key and routing modules are imported normally; no app functions are replaced.
class Element {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = new Map();
    this.value = "";
    this.textContent = "";
    this.classList = { add() {}, remove() {} };
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this.onRender?.(); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  setAttribute() {}
  removeAttribute() {}
  dispatch(type) { this.listeners.get(type)?.({ preventDefault() {} }); }
}

function find(root, predicate) {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

async function browser(t, address) {
  const ids = new Map(["view", "connection", "computer-name", "offline-banner", "update-banner", "announcer"]
    .map((id) => [id, new Element("div")]));
  const view = ids.get("view");
  const globals = new Map();
  function install(name, value) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  }
  t.after(() => {
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  const location = new URL(address);
  const navigations = [];
  install("location", location);
  install("history", { replaceState(_state, _title, target) {
    navigations.push(target);
    location.href = new URL(target, location).href;
  } });
  install("document", {
    getElementById: (id) => ids.get(id),
    createElement: (tag) => new Element(tag),
    querySelectorAll: () => [],
  });
  let requestArrived;
  const request = new Promise((resolve) => { requestArrived = resolve; });
  let rejectRequest;
  install("fetch", (url, options) => {
    requestArrived({ url, body: JSON.parse(options.body) });
    return new Promise((_resolve, reject) => { rejectRequest = reject; });
  });
  const rendered = new Promise((resolve) => { view.onRender = resolve; });
  await import(`../dist/remote-web/app.js?pairing-test=${crypto.randomUUID()}`);
  await rendered;
  return {
    view, location, navigations, request,
    input: (name) => find(view, (entry) => entry.tagName === "input" && entry.name === name),
    form: () => find(view, (entry) => entry.tagName === "form"),
    async failRequest() {
      const redrawn = new Promise((resolve) => { view.onRender = resolve; });
      rejectRequest(new Error("Test connection failed"));
      await redrawn;
    },
  };
}

test("the browser prefills both pairing fields before removing the invitation from its URL", { timeout: 5000 }, async (t) => {
  const endpoint = "http://127.0.0.1:47823";
  const params = new URLSearchParams({ c: "computer-test", e: endpoint, s: "test-secret+/=&" });
  const page = await browser(t, `${endpoint}/?display=compact#/pair?${params}`);
  assert.equal(page.input("endpoint").value, endpoint);
  assert.equal(page.input("secret").value, "test-secret+/=&");
  assert.equal(page.input("deviceName").value, "My phone");
  assert.equal(page.location.hash, "");
  assert.equal(page.location.search, "?display=compact");
  assert.deepEqual(page.navigations, ["/?display=compact"]);
});

test("pairing fields survive submission redraws and an unsuccessful request", { timeout: 5000 }, async (t) => {
  const endpoint = "http://127.0.0.1:47823";
  const params = new URLSearchParams({ e: endpoint, s: "initial-secret" });
  const page = await browser(t, `${endpoint}/#/pair?${params}`);
  for (const [name, value] of [["endpoint", "http://127.0.0.1:49999"], ["secret", "edited-secret"], ["deviceName", "Local browser"]]) {
    const input = page.input(name);
    input.value = value;
    input.dispatch("input");
  }
  page.form().dispatch("submit");
  const sent = await page.request;
  assert.equal(sent.url, "http://127.0.0.1:49999/remote/v1/pair/claim");
  assert.equal(sent.body.secret, "edited-secret");
  assert.equal(sent.body.deviceName, "Local browser");
  assert.equal(page.input("secret").value, "edited-secret");
  assert.equal(page.input("secret").disabled, true);
  await page.failRequest();
  assert.equal(page.input("endpoint").value, "http://127.0.0.1:49999");
  assert.equal(page.input("secret").value, "edited-secret");
  assert.equal(page.input("deviceName").value, "Local browser");
  assert.equal(page.input("secret").disabled, false);
  assert.ok(find(page.view, (entry) => entry.textContent === "Test connection failed"));
});

test("an empty pairing secret shows validation on the visible form", { timeout: 5000 }, async (t) => {
  const endpoint = "http://127.0.0.1:47823";
  const page = await browser(t, `${endpoint}/#/pair?e=${encodeURIComponent(endpoint)}`);
  page.form().dispatch("submit");
  assert.ok(find(page.view, (entry) => entry.textContent.includes("Paste the pairing secret")));
  assert.equal(page.input("secret").disabled, false);
});
