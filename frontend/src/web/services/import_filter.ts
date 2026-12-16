/**
 * The physique filter's scoring pipeline, shared by Snapchat imports and photo uploads.
 *
 * Per photo: ONE read of the staged blob (bytes), ONE decode (full-size upright bitmap) that
 * serves CLIP (512 px raster), pose (the same 512 px canvas) and, for accepted photos, ingestFile
 * (opts.bitmap / opts.bytes / opts.sha256). Batches are pipelined: the next batch is read and
 * decoded while the current one runs through CLIP and pose, and the consumer (ingest of the
 * accepted photos, candidate bookkeeping) of batch k runs while batch k+1 is being scored.
 *
 * Exact early exit (poseDecisive): score = r4((wc*clip + wp*pose) / (wc+wp)) with pose in [0, 1]
 * is monotone in pose, so score(pose=0) <= score <= score(pose=1). When decide() gives the same
 * accept/reject answer at both ends (or the score cannot depend on pose at all) the pose model
 * is not run. Review is never skipped (its stored score must be exact, the queue sorts by it).
 * Decisions are identical to the always-run-pose filter by construction.
 */
import type { AppSettings } from "../settings";
import { DEFAULT_NEGATIVE_PROMPTS, DEFAULT_POSITIVE_PROMPTS } from "../settings";
import { getImageData, resizeLongSide, type AnyCanvas } from "../imaging";
import { decode } from "../imaging";
import { perfAdd, timed } from "../perf";
import { positiveProbability, PromptsUnavailable } from "./clip";
import * as PF from "./physique_filter";
import { detectPoses } from "./pose";
import { fromImageData, type Raster } from "./raster";
import { FilterPool } from "./filter_pool";
import { warmPose } from "./pose";
import { prepareClip } from "./clip";
import { makeCanvas, ctx2d } from "../imaging";

/**
 * Start loading/compiling the filter's models now (CLIP session + shaders, the numPoses=2 pose
 * instance), so the first scored photo does not wait for them. Fire and forget; never throws.
 */
let t0Filter = 0;
export function warmFilter(): void {
  t0Filter ||= performance.now();
  void prepareClip().catch(() => undefined);
  void warmPose({ numPoses: 2, masks: false }).catch(() => undefined);
}

export const MOBILE_PROFILE =
  typeof navigator !== "undefined" &&
  (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

/** Photos per batch: matches CLIP's internal batch of 8 on desktop; small on phones (full-size bitmaps are held). */
export const FILTER_BATCH = MOBILE_PROFILE ? 3 : 8;
export const FILTER_LONG_SIDE = 512;

let promptNote = "";
export const filterNote = () => promptNote;
export const resetFilterNote = () => {
  promptNote = "";
};

export interface Prepared {
  /** SHA-256 hex of the bytes. */
  sha256: string;
  bytes: ArrayBuffer;
  /** Full-size upright bitmap (the caller closes it via closePrepared). */
  bitmap?: ImageBitmap;
  canvas?: AnyCanvas;
  raster?: Raster;
  /** The photo was not decoded: `skip` said so, or it is unreadable (then `error` is set). */
  skipped?: boolean;
  error?: string;
}

export interface ScoreOut {
  clip: number;
  pose: number | null;
  score: number;
  decision: "auto_accept" | "auto_reject" | "review";
  /** pose model not run although clip >= gate (exact early exit). */
  poseSkipped: boolean;
}

export const closePrepared = (p: Prepared | null | undefined) => {
  try {
    p?.bitmap?.close();
  } catch {
    /* already closed */
  }
  if (p) p.bitmap = undefined;
};

type FS = Pick<AppSettings, "filter_clip_weight" | "filter_pose_weight" | "filter_accept" | "filter_reject" | "filter_pose_gate">;

/**
 * True when the decision for this clip score cannot depend on the pose score (pose in [0, 1]):
 * the pose model need not run. Returns the decision it fixes, or null when pose is needed.
 */
export function poseDecisive(clip: number, s: FS): "auto_accept" | "auto_reject" | null {
  const lo = PF.combine(clip, 0, s);
  const hi = PF.combine(clip, 1, s);
  const dl = PF.decide(lo, s);
  const dh = PF.decide(hi, s);
  if (dl === dh && dl !== "review") return dl;
  return null;
}

/**
 * Read + decode one photo. `skip(sha256)` can veto the decode (known duplicates, ledger).
 * Never throws: failures are reported in `error`.
 */
export async function preparePhoto(
  blob: Blob,
  opts: { sha256?: string; skip?: (sha256: string) => boolean; pool?: FilterPool | null } = {},
): Promise<Prepared> {
  const t0 = performance.now();
  let bytes: ArrayBuffer;
  let sha = opts.sha256;
  try {
    bytes = await blob.arrayBuffer();
    if (!sha) sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch (e) {
    return { sha256: sha ?? "", bytes: new ArrayBuffer(0), error: `unreadable: ${(e as Error).message}`.slice(0, 300) };
  }
  if (opts.skip?.(sha)) return { sha256: sha, bytes, skipped: true };
  if (opts.pool) {
    try {
      const d = await opts.pool.decode(blob, FILTER_LONG_SIDE);
      const canvas = makeCanvas(d.w, d.h);
      const raster = { w: d.w, h: d.h, data: new Uint8ClampedArray(d.pixels) };
      ctx2d(canvas).putImageData(new ImageData(raster.data as Uint8ClampedArray<ArrayBuffer>, d.w, d.h), 0, 0);
      perfAdd("filter.prepare", performance.now() - t0);
      perfAdd("filter.prepare.worker", d.ms);
      return { sha256: sha, bytes, bitmap: d.bitmap, canvas, raster };
    } catch {
      /* worker failed: decode here */
    }
  }
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await decode(blob);
    const canvas = resizeLongSide(bitmap, FILTER_LONG_SIDE);
    const raster = fromImageData(getImageData(canvas));
    perfAdd("filter.prepare", performance.now() - t0);
    return { sha256: sha, bytes, bitmap, canvas, raster };
  } catch (e) {
    bitmap?.close();
    return { sha256: sha, bytes, error: `unreadable: ${(e as Error).message}`.slice(0, 300) };
  }
}

async function clipScores(rasters: Raster[], settings: AppSettings): Promise<number[]> {
  try {
    return await positiveProbability(rasters, settings.clip_positive_prompts, settings.clip_negative_prompts);
  } catch (e) {
    if (!(e instanceof PromptsUnavailable)) throw e;
    promptNote = " (your custom filter prompts need the text model, which this site does not have: default prompts used)";
    return positiveProbability(rasters, DEFAULT_POSITIVE_PROMPTS, DEFAULT_NEGATIVE_PROMPTS);
  }
}

/** Counters for the early exit (read by benchmarks). */
export const filterStats = { photos: 0, poseRun: 0, poseSkippedDecisive: 0, belowGate: 0 };

/** CLIP then (when needed) pose for the decodable photos of a batch; results are index-aligned with `batch` (null = not scored). */
export async function scorePrepared(batch: Prepared[], settings: AppSettings): Promise<(ScoreOut | null)[]> {
  return timed("filter.scoreBatch", async () => {
    const idx = batch.map((p, i) => (p.raster ? i : -1)).filter((i) => i >= 0);
    const out: (ScoreOut | null)[] = batch.map(() => null);
    if (!idx.length) return out;
    const clips = await clipScores(
      idx.map((i) => batch[i].raster!),
      settings,
    );
    for (let j = 0; j < idx.length; j++) {
      const p = batch[idx[j]];
      const clip = clips[j];
      filterStats.photos++;
      let pose: number | null = null;
      let skipped = false;
      if (clip < settings.filter_pose_gate) filterStats.belowGate++;
      else if (poseDecisive(clip, settings)) {
        skipped = true;
        filterStats.poseSkippedDecisive++;
      } else {
        filterStats.poseRun++;
        const { poses } = await timed("filter.pose", () => detectPoses(p.canvas as OffscreenCanvas | HTMLCanvasElement, { numPoses: 2 }));
        pose = PF.poseScore(poses, p.canvas!.height);
      }
      const score = PF.combine(clip, pose, settings);
      out[idx[j]] = { clip, pose, score, decision: PF.decide(score, settings), poseSkipped: skipped };
    }
    return out;
  });
}

export interface StreamOptions<T> {
  /** Blob of an item (null/undefined: unavailable -> consume gets error "staged file is gone"). */
  load: (item: T) => Promise<Blob | null | undefined>;
  sha?: (item: T) => string | undefined;
  skip?: (item: T, sha256: string) => boolean;
  /** Called per batch, in order. Owns the prepared photos' bitmaps until it returns (they are closed after). */
  consume: (items: T[], prepared: Prepared[], scores: (ScoreOut | null)[]) => Promise<void>;
  checkCancelled?: () => Promise<void>;
  batchSize?: number;
  /** false: decode on the main thread (benchmarks, fallback). */
  pool?: boolean;
  settings: AppSettings;
}

/**
 * Pipelined filter over items. Batch k+1 is read/decoded while batch k is scored, and consume(k)
 * runs while batch k+1 is scored. Stops at the first error (all bitmaps are closed).
 */
export async function filterStream<T>(items: T[], o: StreamOptions<T>): Promise<void> {
  const t0Stream = performance.now();
  const B = Math.max(1, o.batchSize ?? FILTER_BATCH);
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += B) batches.push(items.slice(i, i + B));
  const pool = o.pool === false ? null : FilterPool.create(FilterPool.defaultSize());
  const prepare = (batch: T[]): Promise<Prepared[]> =>
    Promise.all(
      batch.map(async (it) => {
        const blob = await o.load(it);
        if (!blob) return { sha256: o.sha?.(it) ?? "", bytes: new ArrayBuffer(0), error: "staged file is gone" } as Prepared;
        return preparePhoto(blob, { sha256: o.sha?.(it), skip: o.skip ? (s) => o.skip!(it, s) : undefined, pool });
      }),
    );
  let next: Promise<Prepared[]> | null = batches.length ? prepare(batches[0]) : null;
  let tail: Promise<void> = Promise.resolve();
  let failure: unknown = null;
  const live: Prepared[][] = [];
  try {
    for (let k = 0; k < batches.length; k++) {
      await o.checkCancelled?.();
      const prepared = await next!;
      live.push(prepared);
      next = k + 1 < batches.length ? prepare(batches[k + 1]) : null;
      next?.catch(() => undefined);
      const scores = await scorePrepared(prepared, o.settings);
      if (k === 0) { perfAdd("filter.t_first_scored", performance.now() - (t0Filter || t0Stream)); t0Filter = 0; }
      await tail; // consumers run in order, one at a time
      if (failure) throw failure;
      const items_k = batches[k];
      tail = o.consume(items_k, prepared, scores).then(
        () => undefined,
        (e) => {
          failure = failure ?? e;
        },
      ).finally(() => {
        for (const p of prepared) closePrepared(p);
      });
    }
    await tail;
    if (failure) throw failure;
  } finally {
    await tail.catch(() => undefined);
    if (next) for (const p of await next.catch(() => [] as Prepared[])) closePrepared(p);
    for (const b of live) for (const p of b) closePrepared(p);
    pool?.dispose();
  }
}
