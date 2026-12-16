/** Worker pool for the filter's decode (filter_worker.ts). create() returns null where workers/OffscreenCanvas are missing. */
import type { FilterReply, FilterRequest } from "./filter_worker";

export type Decoded = Extract<FilterReply, { bitmap: ImageBitmap }>;
type Job = { req: FilterRequest; res: (r: Decoded) => void; rej: (e: Error) => void };

export class FilterPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private inflight = new Map<number, Job>();
  private seq = 0;

  static create(size: number): FilterPool | null {
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") return null;
    try {
      const pool = new FilterPool();
      for (let i = 0; i < size; i++) pool.add();
      return pool;
    } catch {
      return null;
    }
  }

  static defaultSize(): number {
    const cores = navigator.hardwareConcurrency || 2;
    const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
    return Math.max(1, Math.min(mobile ? 2 : 3, cores - 1));
  }

  private add(): void {
    const w = new Worker(new URL("./filter_worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<FilterReply>) => this.done(w, e.data);
    w.onerror = (e) => {
      e.preventDefault();
      this.fail(w, e.message || "filter worker crashed");
    };
    this.workers.push(w);
    this.idle.push(w);
  }

  decode(blob: Blob, longSide: number): Promise<Decoded> {
    return new Promise((res, rej) => {
      if (!this.workers.length) return rej(new Error("no filter workers"));
      this.queue.push({ req: { id: ++this.seq, blob, longSide }, res, rej });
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

  private done(w: Worker, r: FilterReply): void {
    const job = this.inflight.get(r.id);
    this.inflight.delete(r.id);
    this.idle.push(w);
    if (job) {
      if ("error" in r) job.rej(new Error(r.error));
      else job.res(r);
    }
    this.pump();
  }

  private fail(w: Worker, msg: string): void {
    const id = (w as Worker & { _job?: number })._job;
    const job = id !== undefined ? this.inflight.get(id) : undefined;
    if (id !== undefined) this.inflight.delete(id);
    if (job) job.rej(new Error(msg));
    w.terminate();
    const i = this.workers.indexOf(w);
    if (i >= 0) this.workers.splice(i, 1);
    const k = this.idle.indexOf(w);
    if (k >= 0) this.idle.splice(k, 1);
    try {
      this.add();
    } catch {
      /* fewer workers from now on */
    }
    this.pump();
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.idle = [];
    for (const j of this.queue) j.rej(new Error("filter pool closed"));
    this.queue = [];
  }
}
