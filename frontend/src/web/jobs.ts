/**
 * Background jobs in the page (port of backend/app/jobs.py).
 *
 * Same model as the desktop app: every job is a row in the `jobs` table that the UI polls,
 * handlers derive their work from database state (so a job can simply run again and
 * continues), two lanes ("cv" = model work, "io" = imports/files) each run one job at a time,
 * and a job may carry `chain` = [{type, params}, ...] to queue after it succeeds.
 *
 * The browser can stop a page at any time (tab closed, phone locked). Jobs left queued/running
 * are queued again once on the next start; a second interruption marks them failed (Retry in
 * the job drawer runs them again).
 *
 * While a job runs the screen is kept awake (Wake Lock API) when the browser allows it.
 */
import { db, now, type JobRow } from "./db";
import { timed } from "./perf";

export class JobCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

export interface JobContext {
  jobId: number;
  params: Record<string, unknown>;
  /** Update progress (cheap: memory now, disk at most every 0.5 s). */
  progress(done?: number | null, total?: number | null, message?: string | null): void;
  message(text: string): void;
  readonly cancelled: boolean;
  /** Throws JobCancelled when the user cancelled. Also yields to the UI now and then. */
  checkCancelled(): Promise<void>;
}

export type JobResult = Record<string, unknown> & { message?: string; chain?: ChainStep[] };
export type JobHandler = (ctx: JobContext, params: Record<string, unknown>) => Promise<JobResult | void>;
export interface ChainStep {
  type: string;
  params?: Record<string, unknown>;
}

interface HandlerInfo {
  fn: JobHandler;
  lane: string;
  title: string;
}
const REGISTRY = new Map<string, HandlerInfo>();

/** Register a handler. Same type names as the desktop app (extract_landmarks, align_photos, ...). */
export function registerJob(type: string, opts: { lane?: "cv" | "io"; title?: string }, fn: JobHandler): void {
  REGISTRY.set(type, { fn, lane: opts.lane ?? "io", title: opts.title ?? type.replace(/_/g, " ") });
}

export const jobTitle = (type: string) => REGISTRY.get(type)?.title ?? type.replace(/_/g, " ");
export const hasJob = (type: string) => REGISTRY.has(type);

const queues: Record<string, number[]> = { cv: [], io: [] };
const running: Record<string, number | null> = { cv: null, io: null };
const cancelRequests = new Set<number>();

function sameParams(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
}

/** Queue a job (or return the identical one already waiting/running when dedupe). */
export function enqueue(type: string, params: Record<string, unknown> = {}, dedupe = true): JobRow {
  const h = REGISTRY.get(type);
  if (!h) throw new Error(`unknown job type ${type}`);
  if (dedupe) {
    const existing = db.first("jobs", (j) => j.type === type && (j.status === "queued" || j.status === "running") && sameParams(j.params, params));
    if (existing) return existing;
  }
  const row = db.insert("jobs", {
    type,
    lane: h.lane,
    status: "queued",
    done: 0,
    total: 0,
    message: "Queued",
    params,
    result: {},
    error: null,
    created_at: now(),
    started_at: null,
    finished_at: null,
  });
  queues[h.lane].push(row.id);
  setTimeout(() => void pump(h.lane), 0);
  return row;
}

/** Queue steps[0] now; each following step starts when the previous one finished OK. */
export function enqueueChain(steps: [string, Record<string, unknown>][]): JobRow {
  const [[t0, p0], ...rest] = steps;
  const p = { ...p0 };
  if (rest.length) p.chain = rest.map(([type, params]) => ({ type, params }));
  return enqueue(t0, p, false);
}

export function cancel(jobId: number): JobRow | undefined {
  const row = db.get("jobs", jobId);
  if (!row) return undefined;
  if (row.status === "queued") {
    row.status = "cancelled";
    row.message = "Cancelled";
    row.finished_at = now();
    db.put("jobs", row);
    for (const q of Object.values(queues)) {
      const i = q.indexOf(jobId);
      if (i >= 0) q.splice(i, 1);
    }
  } else if (row.status === "running") {
    cancelRequests.add(jobId);
    row.message = "Cancelling...";
    db.put("jobs", row);
  }
  return row;
}

export const isCancelRequested = (jobId: number) => cancelRequests.has(jobId);

export interface AdoptedJob {
  row: JobRow;
  progress(done: number, total: number, message: string): void;
}

/**
 * Take the queued, plain jobs (no force/ids/chain) of these types out of their queue so the
 * running job can do their work in the same pass; they show as running meanwhile and are closed
 * with finishAdopted().
 */
export function adoptQueued(types: string[]): AdoptedJob[] {
  const out: AdoptedJob[] = [];
  for (const type of types) {
    const lane = REGISTRY.get(type)?.lane;
    if (!lane) continue;
    const id = queues[lane].find((jid) => {
      const j = db.get("jobs", jid);
      if (!j || j.type !== type || j.status !== "queued") return false;
      const p = (j.params ?? {}) as Record<string, unknown>;
      const ids = p.ids as unknown[] | null | undefined;
      return !p.force && !(ids && ids.length) && !(p.chain as unknown[] | undefined)?.length;
    });
    if (id === undefined) continue;
    queues[lane].splice(queues[lane].indexOf(id), 1);
    const row = db.get("jobs", id)!;
    row.status = "running";
    row.started_at = now();
    row.message = "Checking together with the other photo checks";
    db.put("jobs", row);
    let lastWrite = 0;
    out.push({
      row,
      progress(done, total, message) {
        row.done = done;
        row.total = total;
        row.message = message.slice(0, 500);
        const t = performance.now();
        if (t - lastWrite > 500 || done >= total) {
          lastWrite = t;
          db.put("jobs", row);
        }
      },
    });
  }
  return out;
}

export function finishAdopted(a: AdoptedJob, status: "done" | "failed" | "cancelled", result?: JobResult, err?: unknown): void {
  const row = a.row;
  row.status = status;
  row.result = result ?? {};
  row.error = status === "failed" ? String((err as Error)?.message ?? err) : null;
  row.finished_at = now();
  row.message = status === "done" ? String(result?.message ?? "Done") : status === "cancelled" ? "Cancelled" : `Failed: ${row.error}`.slice(0, 500);
  if (status === "done") row.done = row.total;
  cancelRequests.delete(row.id);
  db.put("jobs", row);
}

export function jobToDict(j: JobRow) {
  return { ...j, title: jobTitle(j.type) };
}

export const activeJobs = () => db.count("jobs", (j) => j.status === "queued" || j.status === "running");

// ----------------------------------------------------------------------------- worker

let wakeLock: { release(): Promise<void> } | null = null;
async function keepAwake(on: boolean): Promise<void> {
  try {
    const nav = navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } };
    if (on && !wakeLock && nav.wakeLock && document.visibilityState === "visible") wakeLock = await nav.wakeLock.request("screen");
    if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    /* not allowed: fine */
  }
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    wakeLock = null; // the browser drops it when hidden
    if (Object.values(running).some((r) => r !== null)) void keepAwake(true);
  });
}

const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

/** The abs / sleeves / face / people checks wait behind any other queued job of their lane
 *  (landmarks, grouping, alignment come first: the aligned photos are what matters most). */
const LAST_TYPES = new Set(["detect_abs", "detect_sleeves", "detect_faces", "scan_people"]);

function nextId(lane: string): number | undefined {
  const q = queues[lane];
  const i = q.findIndex((id) => !LAST_TYPES.has(db.get("jobs", id)?.type ?? ""));
  return i > 0 ? q.splice(i, 1)[0] : q.shift();
}

async function pump(lane: string): Promise<void> {
  if (running[lane] !== null) return;
  const id = nextId(lane);
  if (id === undefined) {
    if (Object.values(running).every((r) => r === null)) void keepAwake(false);
    return;
  }
  running[lane] = id;
  void keepAwake(true);
  try {
    await run(id);
  } catch (e) {
    console.error("[jobs] crashed outside handler", e);
  } finally {
    running[lane] = null;
    setTimeout(() => void pump(lane), 0);
  }
}

async function run(jobId: number): Promise<void> {
  const row = db.get("jobs", jobId);
  if (!row || row.status !== "queued") return;
  row.status = "running";
  row.started_at = now();
  row.message = "Starting";
  db.put("jobs", row);
  const h = REGISTRY.get(row.type);
  let lastWrite = 0;
  let lastYield = performance.now();
  const params = { ...(row.params ?? {}) };
  const ctx: JobContext = {
    jobId,
    params,
    progress(done, total, message) {
      if (done !== undefined && done !== null) row.done = done;
      if (total !== undefined && total !== null) row.total = total;
      if (message !== undefined && message !== null) row.message = message.slice(0, 500);
      const t = performance.now();
      if (t - lastWrite > 500 || (row.total && row.done >= row.total)) {
        lastWrite = t;
        db.put("jobs", row);
      }
    },
    message(text) {
      row.message = text.slice(0, 500);
      db.put("jobs", row);
    },
    get cancelled() {
      return cancelRequests.has(jobId);
    },
    async checkCancelled() {
      if (cancelRequests.has(jobId)) throw new JobCancelled();
      if (performance.now() - lastYield > 40) {
        lastYield = performance.now();
        await yieldToUi();
      }
    },
  };
  let status = "done";
  let result: JobResult = {};
  let error: string | null = null;
  const t0 = performance.now();
  try {
    if (!h) throw new Error(`unknown job type ${row.type}`);
    result = (await timed(`job:${row.type}`, () => h.fn(ctx, params))) || {};
  } catch (e) {
    if (e instanceof JobCancelled) status = "cancelled";
    else {
      status = "failed";
      const err = e as Error;
      error = `${err?.name ?? "Error"}: ${err?.message ?? String(e)}`;
      console.error(`[jobs] ${row.type} #${jobId} failed`, e);
    }
  } finally {
    cancelRequests.delete(jobId);
  }
  row.status = status;
  row.result = result;
  row.error = error;
  row.finished_at = now();
  row.message =
    status === "done" ? String(result.message ?? (row.message || "Done")) : status === "cancelled" ? "Cancelled" : `Failed: ${error}`.slice(0, 500);
  db.put("jobs", row);
  await db.flush();
  console.info(`[jobs] #${jobId} ${row.type} -> ${status} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  if (status === "done") continueChain(params, result);
}

function continueChain(params: Record<string, unknown>, result: JobResult): void {
  const chain = (result.chain ?? params.chain ?? []) as ChainStep[];
  if (!chain.length) return;
  const [next, ...rest] = chain;
  const p: Record<string, unknown> = { ...(next.params ?? {}) };
  if (rest.length) p.chain = rest;
  try {
    enqueue(next.type, p, false);
  } catch (e) {
    console.warn("could not queue chained job", next.type, e);
  }
}

/**
 * Run a job handler inline inside another job (like the desktop's snapchat_zip_import calling
 * job_extract_landmarks(ctx, {})). Progress goes to the outer job.
 */
export async function runInline(type: string, ctx: JobContext, params: Record<string, unknown> = {}): Promise<JobResult> {
  const h = REGISTRY.get(type);
  if (!h) throw new Error(`unknown job type ${type}`);
  return (await h.fn(ctx, params)) || {};
}

/** On startup: jobs a closed page left behind run again once; twice interrupted -> failed. */
export function recoverJobs(): void {
  for (const j of db.where("jobs", (r) => r.status === "queued" || r.status === "running")) {
    const tries = Number((j.params as Record<string, unknown>)?._resumed ?? 0);
    if (tries >= 1 || !REGISTRY.has(j.type)) {
      j.status = "failed";
      j.error = "The app was closed before this job finished. Run it again; it continues where it stopped.";
      j.message = j.error;
      j.finished_at = now();
      db.put("jobs", j);
      continue;
    }
    j.params = { ...j.params, _resumed: tries + 1 };
    j.status = "queued";
    j.message = "Resuming after the app was closed";
    db.put("jobs", j);
    queues[REGISTRY.get(j.type)!.lane].push(j.id);
  }
  for (const s of db.where("import_sessions", (r) => r.status === "running" || r.status === "queued")) {
    const job = s.job_id ? db.get("jobs", s.job_id) : undefined;
    if (!job || job.status === "failed") {
      s.status = "failed";
      db.put("import_sessions", s);
    }
  }
  for (const lane of Object.keys(queues)) setTimeout(() => void pump(lane), 0);
}
