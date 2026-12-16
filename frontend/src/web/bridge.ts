/**
 * Page side of the service worker (public/sw.js): answers the /api requests the worker forwards
 * (images, videos, downloads) with the in-page router.
 */
import { BASE, handle } from "./router";

export function listenForWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (ev: MessageEvent) => {
    const m = ev.data as { type?: string; url: string; method: string; headers: [string, string][]; body: ArrayBuffer | null };
    if (m?.type !== "pl-api") return;
    const port = ev.ports[0];
    void (async () => {
      const u = new URL(m.url);
      const prefix = `${BASE}api`;
      const path = u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : u.pathname;
      const r = await handle(m.method, path + u.search, new Headers(m.headers), m.body);
      port.postMessage({ status: r.status, headers: r.headers, body: r.body });
    })();
  });
  navigator.serviceWorker.startMessages?.();
}

/**
 * The page is served before the worker exists on a first visit (and by an older worker after an
 * update), so it is not cross-origin isolated yet: reload once, now that the worker controls it
 * and will add the COOP / COEP headers (public/sw.js). Once per tab session, so a browser that
 * ignores the headers never loops.
 */
const ISOLATION_RELOAD = false; // keep in step with ISOLATE in public/sw.js (off until verified)
function reloadForIsolation(): boolean {
  if (!ISOLATION_RELOAD) return false;
  try {
    if (typeof window === "undefined" || !window.isSecureContext || typeof crossOriginIsolated === "undefined" || crossOriginIsolated) return false;
    if (sessionStorage.getItem("pl-coi-reload")) return false;
    sessionStorage.setItem("pl-coi-reload", String(Date.now()));
    location.reload();
    return true;
  } catch {
    return false;
  }
}

/**
 * Register the worker. Resolves once this page is controlled by it (on the very first visit
 * that needs a moment: the worker claims the page when it activates).
 */
export async function registerWorker(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  listenForWorker();
  try {
    await navigator.serviceWorker.register(`${BASE}sw.js`, { scope: BASE });
  } catch (e) {
    console.warn("service worker registration failed", e);
    return false;
  }
  if (!navigator.serviceWorker.controller) {
    await new Promise<void>((resolve) => {
      const done = () => resolve();
      navigator.serviceWorker.addEventListener("controllerchange", done, { once: true });
      setTimeout(done, 4000);
    });
  }
  const controlled = !!navigator.serviceWorker.controller;
  if (controlled && reloadForIsolation()) await new Promise<void>(() => {}); // the page is reloading
  return controlled;
}
