import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const source = new URL("../../src/renderer/", import.meta.url);
const destination = new URL("../renderer/", import.meta.url);

await mkdir(destination, { recursive: true });

// Google's download is called client_secret_….json, and works under that name too.
const root = new URL("../../", import.meta.url);
const googleClient = (await readdir(root)).find((name) => name === "google-client.json" || /^client_secret.*\.json$/.test(name));
const builtClient = new URL("../main/google-client.json", import.meta.url);
if (googleClient) await copyFile(new URL(encodeURIComponent(googleClient), root), builtClient);
else await rm(builtClient, { force: true });

await Promise.all([
  build({
    entryPoints: [fileURLToPath(new URL("main.tsx", source))],
    outfile: fileURLToPath(new URL("app.js", destination)),
    bundle: true, format: "esm", target: "chrome140", jsx: "automatic", minify: true,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  }),
  ...["index.html", "styles.css"].map((file) =>
    copyFile(new URL(file, source), new URL(file, destination))),
  copyFile(new URL("../../honeycomb-logo.svg", import.meta.url),
    new URL("honeycomb-logo.svg", destination)),
  copyFile(new URL("../../docs/freemilk-usage-plan.md", import.meta.url),
    new URL("usage-plan.md", destination)),
  copyFile(new URL("../../docs/privacy-policy.md", import.meta.url), new URL("privacy.md", destination)),
  copyFile(new URL("../../docs/terms-of-use.md", import.meta.url), new URL("terms.md", destination)),
  copyFile(new URL("../../src/main/honeycomb-icon.png", import.meta.url),
    new URL("../main/honeycomb-icon.png", import.meta.url)),
  copyFile(new URL("../../node_modules/markdown-it/dist/markdown-it.min.js", import.meta.url),
    new URL("markdown-it.js", destination)),
  copyFile(new URL("../../node_modules/@xterm/xterm/lib/xterm.js", import.meta.url), new URL("xterm.js", destination)),
  copyFile(new URL("../../node_modules/@xterm/xterm/css/xterm.css", import.meta.url), new URL("xterm.css", destination)),
]);
