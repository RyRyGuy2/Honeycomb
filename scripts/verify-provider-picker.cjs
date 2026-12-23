// Exercise the real renderer in an isolated, hidden Electron window. No connectors are launched.
const { app, BrowserWindow, protocol } = require("electron");
const { readFile, mkdtemp, writeFile } = require("node:fs/promises");
const { join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const assert = require("node:assert/strict");
const { build } = require("esbuild");

// The app is one bundle, so this check bundles the real controls with an entry of its own.
const entry = `
  import { flushSync } from "react-dom";
  import { createRoot } from "react-dom/client";
  import { SmartControls } from "./smart/SmartControls.js";
  window.showControls = (run) => flushSync(() => createRoot(document.getElementById("root")).render(<SmartControls run={run} busy={false} />));
`;

protocol.registerSchemesAsPrivileged([{ scheme: "honeycomb", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const root = resolve(__dirname, "../dist");
const errors = [];
app.whenReady().then(async () => {
  const bundle = await build({
    stdin: { contents: entry, loader: "tsx", resolveDir: resolve(__dirname, "../src/renderer") },
    bundle: true, write: false, format: "esm", target: "chrome140", jsx: "automatic",
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  app.setPath("userData", await mkdtemp(join(tmpdir(), "honeycomb-picker-smoke-")));
  protocol.handle("honeycomb", async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/app.js") return new Response("", { headers: { "Content-Type": "text/javascript" } });
    if (path === "/picker.js") return new Response(bundle.outputFiles[0].contents, { headers: { "Content-Type": "text/javascript" } });
    const relative = path === "/" ? "renderer/index.html" : path.startsWith("/shared/") ? path.slice(1) : `renderer${path}`;
    const file = resolve(root, relative);
    if (!file.startsWith(root + require("node:path").sep)) return new Response("", { status: 403 });
    try {
      const data = await readFile(file);
      const type = file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : "text/javascript";
      return new Response(data, { headers: { "Content-Type": type,
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'" } });
    } catch { return new Response("", { status: 404 }); }
  });
  const window = new BrowserWindow({ show: false, width: 1240, height: 980, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  window.webContents.on("console-message", (event) => { if (event.level === "error") errors.push(event.message); });
  await window.loadURL("honeycomb://app/");
  const result = await window.webContents.executeJavaScript(`(async () => {
    const calls = [];
    window.honeycomb = { onFreebuffTerminal() {}, async selectSmartWorker(value) { calls.push(value); } };
    await import("honeycomb://app/picker.js");
    const quota = { connector: "codex", status: "available", windows: [{ id: "codex:primary", label: "Shared account quota", remaining: 76, unit: "percent" }] };
    const choice = (connector, model, self = false) => ({ connector, model, self, effort: "", reason: "Test", available: true, quota: connector === "codex" ? quota : undefined });
    const run = { id: "smoke", revision: 7, status: "waiting", smart: {
      proposedTask: { title: "Build Snake", prompt: "Build Snake", mode: "code", edit: true },
      pending: { kind: "question", question: "Do it myself or delegate?" },
      workerOptions: [choice("codex", "model-a", true), choice("codex", "model-b"), choice("codex", "model-c"),
        choice("opencode", "opencode/a"), choice("opencode", "opencode/b"), choice("opencode", "ollama/local")]
    }};
    window.showControls(run);
    const controls = document.querySelector(".gate-controls");
    const cards = [...controls.querySelectorAll(".smart-provider-choice")];
    const codex = cards[0];
    const models = codex.querySelector("select");
    models.value = "model-b";
    models.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((done) => setTimeout(done, 50));
    codex.querySelector("button").click();
    await Promise.resolve();
    return { cards: cards.length, codexModels: models.options.length, quotaCopies: (controls.textContent.match(/76%/g) || []).length,
      calls, button: codex.querySelector("button").textContent, content: controls.textContent,
      visibleCards: cards.filter((card) => card.getBoundingClientRect().width > 0 && card.getBoundingClientRect().height > 0).length };
  })()`);
  assert.equal(result.cards, 3, "one card per provider account");
  assert.equal(result.visibleCards, 3);
  assert.equal(result.codexModels, 3);
  assert.equal(result.quotaCopies, 1, "shared usage is rendered once");
  assert.deepEqual(result.calls, [{ runId: "smoke", connector: "codex", model: "model-b", revision: 7 }]);
  assert.equal(result.button, "Delegate to Codex");
  assert.doesNotMatch(result.content, /worker \d+/i);
  assert.deepEqual(errors, []);
  if (process.env.HONEYCOMB_PICKER_SCREENSHOT) {
    await window.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await writeFile(process.env.HONEYCOMB_PICKER_SCREENSHOT, (await window.webContents.capturePage()).toPNG());
  }
  console.log("PASS: provider cards, shared usage, model dropdown and structured selection in Electron");
  window.destroy();
  app.exit(0);
}).catch((error) => { console.error(error); app.exit(1); });
