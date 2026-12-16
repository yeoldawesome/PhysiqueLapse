/**
 * Start the in-browser backend (web build only): open the database, register every route and
 * job, seed defaults, resume interrupted jobs, then hand /api URLs to the service worker.
 */
import { db } from "./db";
import { runBootHooks } from "./hooks";
import { recoverJobs } from "./jobs";
import { registerWorker } from "./bridge";
import "./modules";
import "./perf";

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
    // benchmark hook (scripts/bench): job rows and table sizes, read-only
    Object.assign((globalThis as unknown as { __plPerf: object }).__plPerf, {
      jobs: () => db.all("jobs").map((j) => ({ id: j.id, type: j.type, status: j.status, done: j.done, total: j.total, message: j.message, error: j.error })),
      counts: () => ({
        photos: db.count("photos"),
        candidates: Object.fromEntries(
          Object.entries(
            db.all("candidates").reduce<Record<string, number>>((m, c) => ((m[c.decision] = (m[c.decision] ?? 0) + 1), m), {}),
          ),
        ),
        landmarks: db.count("landmarks"),
        alignments: db.count("alignments"),
      }),
    });
  })();
  return booted;
}
