/**
 * A small pool of crop workers (checks_crop_worker.ts) for the fused AI checks, so the crops of the
 * next photos are built while CLIP scores the current ones. `CropPool.create()` returns null where
 * workers or OffscreenCanvas are missing; a photo whose worker fails is rejected here and built on
 * the page by the caller.
 */
import { perfAdd } from "../perf";
import type { CropReply, CropRequest } from "./checks_crop_worker";
import type { CropResult } from "./checks_crop_core";

type Job = { req: CropRequest; res: (r: CropResult) => void; rej: (e: Error) => void };

export class CropPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private inflight = new Map<number, Job>();
  private busyOf = new Map<Worker, number>();
  private seq = 0;
  private spawnFailures = 0;

  private constructor(readonly size: number) {}

  static supported(): boolean {
    return typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined";
  }

  static create(size = CropPool.defaultSize()): CropPool | null {
    if (!CropPool.supported()) return null;
    try {
      const pool = new CropPool(size);
      for (let i = 0; i < size; i++) pool.spawn();
      return pool.workers.length ? pool : null;
    } catch {
      return null;
    }
  }

  /** Leave a core for the page and one for CLIP; phones get two (memory: each worker holds a decoded photo). */
  static defaultSize(): number {
    const cores = navigator.hardwareConcurrency || 2;
    const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.platform));
    return Math.max(1, Math.min(mobile ? 2 : 4, cores - 1));
  }

  private spawn(): void {
    const w = new Worker(new URL("./checks_crop_worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e: MessageEvent<CropReply>) => this.done(w, e.data);
    w.onerror = (e) => {
      e.preventDefault();
      this.fail(w, e.message || "crop worker crashed");
    };
    this.workers.push(w);
    this.idle.push(w);
  }

  get alive(): boolean {
    return this.workers.length > 0;
  }

  /** Decode `blob` and build the crops; rejects when the worker could not (caller falls back). */
  build(req: Omit<CropRequest, "id">): Promise<CropResult> {
    return new Promise((res, rej) => {
      if (!this.workers.length) return rej(new Error("no crop workers"));
      this.queue.push({ req: { ...req, id: ++this.seq }, res, rej });
      this.pump();
    });
  }

  private pump(): void {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!;
      const job = this.queue.shift()!;
      this.inflight.set(job.req.id, job);
      this.busyOf.set(w, job.req.id);
      w.postMessage(job.req);
    }
  }

  private done(w: Worker, r: CropReply): void {
    const job = this.inflight.get(r.id);
    this.inflight.delete(r.id);
    this.busyOf.delete(w);
    this.idle.push(w);
    if (job) {
      if ("err" in r) job.rej(new Error(r.err));
      else {
        perfAdd("checks.worker.decode", r.decodeMs);
        perfAdd("checks.worker.pixels", r.r.ms.pixels);
        perfAdd("checks.worker.abs", r.r.ms.abs);
        perfAdd("checks.worker.sleeves", r.r.ms.sleeves);
        perfAdd("checks.worker.face", r.r.ms.face);
        job.res(r.r);
      }
    }
    this.pump();
  }

  private fail(w: Worker, msg: string): void {
    const id = this.busyOf.get(w);
    this.busyOf.delete(w);
    const job = id !== undefined ? this.inflight.get(id) : undefined;
    if (id !== undefined) this.inflight.delete(id);
    if (job) job.rej(new Error(msg));
    w.terminate();
    const i = this.workers.indexOf(w);
    if (i >= 0) this.workers.splice(i, 1);
    const k = this.idle.indexOf(w);
    if (k >= 0) this.idle.splice(k, 1);
    if (++this.spawnFailures <= 2) {
      try {
        this.spawn();
      } catch {
        /* fewer workers from now on */
      }
    }
    if (!this.workers.length) {
      for (const j of this.queue) j.rej(new Error("no crop workers"));
      this.queue = [];
    }
    this.pump();
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers = [];
    this.idle = [];
    for (const j of this.queue) j.rej(new Error("crop pool closed"));
    this.queue = [];
    for (const j of this.inflight.values()) j.rej(new Error("crop pool closed"));
    this.inflight.clear();
  }
}
