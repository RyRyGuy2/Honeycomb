/* Honeycomb Remote service worker: caches the public shell only. */
const VERSION = "v1";
const SHELL_CACHE = `honeycomb-shell-${VERSION}`;
const SHELL = ["./", "index.html", "styles.css", "app.js", "manifest.webmanifest", "icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL)).catch(() => undefined));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== SHELL_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Private state is never cached: API calls, transcripts, patches and pairing.
  if (url.pathname.includes("/remote/") || url.pathname.startsWith("/#")) return;
  if (url.origin !== self.location.origin) return;

  // The shell is network-first, so a new deploy is picked up on the next load.
  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response.ok && SHELL.some((entry) => url.pathname.endsWith(entry.replace("./", "")))) {
        const cache = await caches.open(SHELL_CACHE);
        void cache.put(request, response.clone());
      }
      return response;
    } catch {
      const cached = await caches.match(request);
      if (cached) return cached;
      // A deep link reloads the shell, which is hash-routed.
      if (request.mode === "navigate") {
        const shell = await caches.match("index.html");
        if (shell) return shell;
      }
      return new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain" } });
    }
  })());
});
