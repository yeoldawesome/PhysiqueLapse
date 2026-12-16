/*
 * PhysiqueLapse web: service worker.
 *
 * 1. /api/* requests (images in <img>, videos, downloads, raw fetches) are forwarded to the open
 *    app page, which answers them from its in-browser database (src/web/bridge.ts). Nothing is
 *    sent over the network: the "server" is the page itself.
 * 2. The app shell (HTML, JS, CSS, models) is cached so the app opens offline, like an installed app.
 *
 * Only used by the web build; the desktop build never registers it.
 */
const CACHE = "pl-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith("pl-shell-") && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

const scopePath = () => new URL(self.registration.scope).pathname; // e.g. "/PhysiqueLapse/"

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  const base = scopePath();
  if (url.pathname.startsWith(base + "api/")) {
    e.respondWith(forward(e));
    return;
  }
  if (e.request.method !== "GET") return;
  e.respondWith(shell(e.request, url, base));
});

/** Network first for pages, cache first for hashed assets and models; everything cached for offline. */
async function shell(req, url, base) {
  const cache = await caches.open(CACHE);
  const immutable = url.pathname.startsWith(base + "assets/") || url.pathname.startsWith(base + "models/") || url.pathname.startsWith(base + "mediapipe/") || url.pathname.startsWith(base + "ort/");
  if (immutable) {
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.status === 200) cache.put(req, res.clone());
    return res;
  }
  try {
    const res = await fetch(req);
    if (res.ok && res.status === 200) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await cache.match(req)) || (req.mode === "navigate" ? await cache.match(base) || await cache.match(base + "index.html") : null);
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
