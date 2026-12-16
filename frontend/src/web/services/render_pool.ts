/**
 * A small pool of render workers (services/render_worker.ts). Used by the align_photos job to
 * decode, warp and encode several frames at once while the main thread does the bookkeeping.
 * `create()` returns null where workers or OffscreenCanvas are missing; callers then render on
 * the main thread as before. A frame that fails in a worker is retried on the main thread.
 */
import { perfAdd } from "../perf";
import type { RenderReply, RenderRequest } from "./render_worker";

type Job = { req: RenderRequest; res: (b: Blob) => void; rej: (e: Error) => void };

export class RenderPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private inflight = new Map<number, Job>();
  private seq = 0;

  private constructor(readonly size: number) {}

  /** null when the browser can't render in a worker. */
  static create(size: number): RenderPool | null {
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return null;
    try {
      const pool = new RenderPool(size);
      for (let i = 0; i < size; i++) {
        const w = new Worker(new URL("./render_worker.ts", import.meta.url), { type: "module" });
        w.onmessage = (e: MessageEvent<RenderReply>) => pool.done(w, e.data);
        w.onerror = (e) => {
          e.preventDefault();
          pool.fail(w, e.message || "render worker crashed");
        };
        pool.workers.push(w);
        pool.idle.push(w);
      }
      return pool;
    } catch {
      return null;
    }
  }

  /** Workers that are usually worth it: leave a core for the page; phones get two (memory). */
  static defaultSize(): number {
    const cores = navigator.hardwareConcurrency || 2;
    const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
    return Math.max(1, Math.min(mobile ? 2 : 4, cores - 1));
  }

  render(req: Omit<RenderRequest, "id">): Promise<Blob> {
    return new Promise((res, rej) => {
      if (!this.workers.length) return rej(new Error("no render workers"));
      this.queue.push({ req: { ...req, id: ++this.seq }, res, rej });
      this.pump();
    });
  }

  private pump(): void {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!;
      const job = this.queue.shift()!;
      this.inflight.set(job.req.id, job);
      (w as Worker & { _job?: number })._job = job.req.id;
      w.postMessage(job.req);
    }
  }

  private done(w: Worker, r: RenderReply): void {
    const job = this.inflight.get(r.id);
    this.inflight.delete(r.id);
    this.idle.push(w);
    if (job) {
      if ("error" in r) job.rej(new Error(r.error));
      else {
        perfAdd("align.worker.decode", r.ms[0]);
        perfAdd("align.worker.warp", r.ms[1]);
        perfAdd("align.worker.encode", r.ms[2]);
        job.res(r.blob);
      }
    }
    this.pump();
  }

  private fail(w: Worker, msg: string): void {
    const id = (w as Worker & { _job?: number })._job;
    const job = id !== undefined ? this.inflight.get(id) : undefined;
    if (id !== undefined) this.inflight.delete(id);
    if (job) job.rej(new Error(msg));
    // the worker may be unusable: replace it
    const i = this.workers.indexOf(w);
    w.terminate();
    if (i >= 0) this.workers.splice(i, 1);
    const k = this.idle.indexOf(w);
    if (k >= 0) this.idle.splice(k, 1);
    try {
      const nw = new Worker(new URL("./render_worker.ts", import.meta.url), { type: "module" });
      nw.onmessage = (e: MessageEvent<RenderReply>) => this.done(nw, e.data);
      nw.onerror = (e) => {
        e.preventDefault();
        this.fail(nw, e.message || "render worker crashed");
      };
      this.workers.push(nw);
      this.idle.push(nw);
    } catch {
      /* fewer workers from now on */
    }
    this.pump();
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.idle = [];
    for (const j of this.queue) j.rej(new Error("render pool closed"));
    this.queue = [];
  }
}
