/**
 * Start the in-browser backend (web build only): open the database, register every route and
 * job, seed defaults, resume interrupted jobs, then hand /api URLs to the service worker.
 */
import { db } from "./db";
import { runBootHooks } from "./hooks";
import { recoverJobs } from "./jobs";
import { registerWorker } from "./bridge";
import "./modules";

let booted: Promise<void> | null = null;

export function boot(): Promise<void> {
  booted ??= (async () => {
    await db.open();
    await runBootHooks();
    await db.flush();
    recoverJobs();
    try {
      // ask the browser not to evict the library under storage pressure (Safari: installed apps)
      await navigator.storage?.persist?.();
    } catch {
      /* ignore */
    }
    await registerWorker();
  })();
  return booted;
}
