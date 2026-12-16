/*
 * PhysiqueLapse web: service worker.
 *
 * 1. /api/* requests (images in <img>, videos, downloads, raw fetches) are forwarded to the open
 *    app page, which answers them from its in-browser database (src/web/bridge.ts). Nothing is
 *    sent over the network: the "server" is the page itself.
 * 2. The app shell (HTML, JS, CSS) and the models are cached so the app opens offline, like an
 *    installed app.
 *
 * Versions: the web build (vite.config.ts, plugin "pl-web-finish") replaces __PL_BUILD__ with a
 * hash of the built app and __PL_ASSETS__ with a hash of the model / WebAssembly files. A new
 * deploy therefore changes this file, the browser installs the new worker, and it starts a new
 * shell cache. Pages are always fetched network-first, so index.html is never served stale
 * while online. The previous shell cache is kept for one more version (an open page of the old
 * version may still load one of its lazy chunks); older ones are deleted. Models live in their
 * own cache that only changes when the model files change (they are ~100 MB; no re-download per deploy).
 *
 * 3. Cross-origin isolation (COOP + COEP on every same-origin response). GitHub Pages cannot send
 *    headers, so the worker adds them (the "coi-serviceworker" technique). That makes
 *    SharedArrayBuffer available, i.e. multithreaded WebAssembly for ONNX Runtime (CLIP, faces).
 *    `require-corp` (not `credentialless`) because Safari has no credentialless; it is safe
 *    because the app loads nothing cross-origin (models, WebAssembly, fonts and icons are all
 *    self-hosted). The first visit is served before the worker exists, so the page reloads
 *    once after the worker takes control (src/web/bridge.ts).
 *
 * Only used by the web build; the desktop build never registers it.
 */
const BUILD = "__PL_BUILD__";
const ASSETS = "__PL_ASSETS__";
const SHELL = `pl-shell-${BUILD}`;
const MODELS = `pl-models-${ASSETS}`;
const META = "/__pl_cache_meta__";

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      const c = await caches.open(SHELL);
      await c.put(META, new Response(JSON.stringify({ created: Date.now() })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // models: only the current set
      for (const k of keys) if (k.startsWith("pl-models-") && k !== MODELS) await caches.delete(k);
      // shells: the current one and the newest older one
      const older = [];
      for (const k of keys) {
        if (!k.startsWith("pl-shell-") || k === SHELL) continue;
        let created = 0;
        try {
          const r = await (await caches.open(k)).match(META);
          created = r ? (await r.json()).created || 0 : 0;
        } catch {
          /* unreadable: oldest */
        }
        older.push({ k, created });
      }
      older.sort((a, b) => b.created - a.created);
      for (const { k } of older.slice(1)) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

/** The same response with COOP / COEP added (an opaque or redirect response cannot be rebuilt: returned as is). */
// OFF until verified end to end (video export, Snapchat import) under isolation; set true to enable.
const ISOLATE = false;
function isolate(res) {
  if (!ISOLATE || !res || res.status < 200 || res.status > 599 || res.type === "opaque" || res.type === "opaqueredirect") return res;
  const h = new Headers(res.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  const empty = res.status === 101 || res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(empty ? null : res.body, { status: res.status, statusText: res.statusText, headers: h });
}

const scopePath = () => new URL(self.registration.scope).pathname; // e.g. "/PhysiqueLapse/"

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const base = scopePath();
  if (url.pathname.startsWith(base + "api/")) {
    e.respondWith(forward(e).then(isolate));
    return;
  }
  if (e.request.method !== "GET" || e.request.headers.has("range")) return;
  e.respondWith(shell(e.request, url, base).then(isolate));
});

/** Network first for pages, cache first for hashed assets and models; everything cached for offline. */
async function shell(req, url, base) {
  const p = url.pathname;
  const model = p.startsWith(base + "models/") || p.startsWith(base + "mediapipe/") || p.startsWith(base + "ort/");
  const hashed = p.startsWith(base + "assets/"); // Vite's content-hashed files never change
  if (model || hashed) {
    const cache = await caches.open(model ? MODELS : SHELL);
    const hit = (await cache.match(req)) || (await caches.match(req)); // also an older shell's copy
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.status === 200) cache.put(req, res.clone());
    return res;
  }
  const cache = await caches.open(SHELL);
  try {
    // pages revalidate with the server (GitHub Pages lets browsers cache HTML for 10 minutes)
    const res = await fetch(req.mode === "navigate" ? new Request(req.url, { cache: "no-cache", credentials: "same-origin" }) : req);
    if (res.ok && res.status === 200) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(req)) || (req.mode === "navigate" ? (await cache.match(base)) || (await cache.match(base + "index.html")) : null);
    if (hit) return hit;
    throw err;
  }
}

async function pickClient(e) {
  if (e.clientId) {
    const c = await self.clients.get(e.clientId);
    if (c) return c;
  }
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return all.find((c) => c.focused) || all[0] || null;
}

async function forward(e) {
  const client = await pickClient(e);
  if (!client) return new Response(JSON.stringify({ detail: "PhysiqueLapse is not open" }), { status: 503, headers: { "content-type": "application/json" } });
  const req = e.request;
  const body = req.method === "GET" || req.method === "HEAD" ? null : await req.arrayBuffer();
  const ch = new MessageChannel();
  const reply = new Promise((resolve) => {
    ch.port1.onmessage = (m) => resolve(m.data);
  });
  client.postMessage(
    { type: "pl-api", url: req.url, method: req.method, headers: [...req.headers.entries()], body },
    body ? [ch.port2, body] : [ch.port2],
  );
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ status: 504, headers: {}, body: "timed out" }), 300000));
  const r = await Promise.race([reply, timeout]);
  return new Response(r.status === 204 || r.status === 304 ? null : r.body, { status: r.status, headers: r.headers });
}
