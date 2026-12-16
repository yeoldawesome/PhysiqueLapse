/**
 * Aligned frames -> MP4 or GIF, with captions (port of backend/app/services/export_video.py).
 *
 * MP4: WebCodecs VideoEncoder (H.264) + mp4-muxer, so the video is encoded frame by frame,
 * faster than real time, with exact timing. Where the browser has no H.264 encoder in WebCodecs
 * the frames are played onto a canvas in real time and recorded with MediaRecorder (MP4 on
 * Safari, WebM elsewhere): that takes as long as the video lasts and the timing is only as
 * exact as the browser's timers (keep the app open and in front while it records).
 * GIF: gifenc (palette per frame, runs of identical frames collapsed into longer delays).
 *
 * Unlike the desktop, rendered photos are not all kept in memory as raw pixels (a phone would
 * run out): each one is kept as a high-quality JPEG and decoded again while encoding.
 */
import { applyPalette, GIFEncoder, quantize } from "gifenc";
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import { blobs, db, isoDate, localIso, parseLocal, type ExportRow, type PhotoRow } from "../db";
import { registerJob, type JobContext } from "../jobs";
import { ctx2d, decode, makeCanvas, resizeTo, toBlob, type AnyCanvas, type Ctx2D, type Drawable } from "../imaging";
import { apiPath } from "../router";
import { loadSettings } from "../settings";
import { sequencePhotos } from "../api/viewer";
import { absSequence, CANVAS as ABS_CANVAS } from "./abs_view";
import { faceSequence, CANVAS as FACE_CANVAS } from "./face_view";
import { categoryContext } from "./align";

export const MP4_FPS = 30;
export const GIF_FPS = 15;
const FONT = '"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif';

// ----------------------------------------------------------------------------- python helpers

/** Python's round(): halves go to the even neighbour (round(2.5) == 2). */
export function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** strftime("%b %d, %Y").replace(" 0", " "), e.g. "Mar 5, 2025". */
export function fmtCaptionDate(iso: string): string {
  const d = parseLocal(iso);
  return `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2, "0")}, ${d.getFullYear()}`.replace(" 0", " ");
}

function dayNumber(a: string, b: string): number {
  const ua = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
  const ub = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
  return Math.round((ub - ua) / 86_400_000);
}

/** ISO (year, week) of a "YYYY-MM-DD" date, like date.isocalendar()[:2]. */
function isoWeekKey(d: string): string {
  const u = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)));
  const day = u.getUTCDay() || 7;
  u.setUTCDate(u.getUTCDate() + 4 - day);
  const y0 = Date.UTC(u.getUTCFullYear(), 0, 1);
  return `${u.getUTCFullYear()}-${Math.ceil(((u.getTime() - y0) / 86_400_000 + 1) / 7)}`;
}

// ----------------------------------------------------------------------------- captions

export interface CaptionStat {
  name: string;
  unit: string;
  decimals: number;
  value: number | null;
}

export interface CaptionOpts {
  date?: boolean;
  days?: boolean;
  metrics?: number[];
  title?: string;
  position?: "top" | "bottom";
  size?: number;
}

export function captionLines(taken: string | null, first: string | null, opts: CaptionOpts, stats: CaptionStat[] | null): string[] {
  const lines: string[] = [];
  const parts: string[] = [];
  if ((opts.date ?? true) && taken) parts.push(fmtCaptionDate(taken));
  if ((opts.days ?? true) && taken && first) parts.push(`Day ${dayNumber(first, taken)}`);
  if (parts.length) lines.push(parts.join("  ·  "));
  if (stats) {
    const vals = stats
      .filter((st) => st.value !== null && st.value !== undefined)
      .map((st) => `${st.name} ${st.value!.toFixed(st.decimals)}${st.unit ? " " + st.unit : ""}`);
    if (vals.length) lines.push(vals.join("  ·  "));
  }
  return lines;
}

/** Gradient band (transparent -> 2/3 black towards the edge) with shadowed white text. */
export function drawCaption(c: AnyCanvas, lines: string[], position: "top" | "bottom" = "bottom", scale = 1.0): void {
  if (!lines.length) return;
  const W = c.width;
  const H = c.height;
  const g = ctx2d(c);
  const size = Math.max(10, pyRound(Math.min(H, W * 1.6) * 0.032 * scale));
  const pad = pyRound(size * 0.6);
  const lineH = pyRound(size * 1.3);
  const boxH = Math.min(H, pad * 2 + lineH * lines.length);
  const top = position === "top" ? 0 : H - boxH;
  const grad = g.createLinearGradient(0, top, 0, top + boxH);
  const dark = "rgba(0,0,0,0.6667)";
  const clear = "rgba(0,0,0,0)";
  grad.addColorStop(0, position === "top" ? dark : clear);
  grad.addColorStop(1, position === "top" ? clear : dark);
  g.save();
  g.fillStyle = grad;
  g.fillRect(0, top, W, boxH);
  g.font = `bold ${size}px ${FONT}`;
  g.textBaseline = "top";
  g.textAlign = "left";
  let y = top + pad;
  for (const ln of lines) {
    g.fillStyle = "rgba(0,0,0,0.63)";
    g.fillText(ln, pad + 2, y + 2);
    g.fillStyle = "#ffffff";
    g.fillText(ln, pad, y);
    y += lineH;
  }
  g.restore();
}

/** Thin bar along the bottom edge, filled to `frac`. */
export function drawProgress(c: AnyCanvas, frac: number): void {
  const W = c.width;
  const H = c.height;
  const h = Math.max(3, pyRound(H * 0.006));
  const g = ctx2d(c);
  g.fillStyle = "rgb(40,40,40)";
  g.fillRect(0, H - h, W, h);
  g.fillStyle = "#ffffff";
  g.fillRect(0, H - h, pyRound(W * Math.max(0, Math.min(1, frac))), h);
}

// ----------------------------------------------------------------------------- framing

export const ASPECTS: Record<string, number> = { "1:1": 1.0, "4:5": 4 / 5, "9:16": 9 / 16, "16:9": 16 / 9 };

/** Even (W, H) for the chosen width and shape. */
export function outputSize(width: number, canvasW: number, canvasH: number, aspect: string): [number, number] {
  const W = Math.max(64, width - (width % 2));
  const ratio = ASPECTS[aspect] ?? canvasW / canvasH;
  const H = pyRound(W / ratio);
  return [W, H - (H % 2)];
}

/** Put a frame into a W x H output: "fill" covers and crops the centre, "fit" adds bars in `background`. */
export function compose(img: Drawable, W: number, H: number, fit = "fill", background = "#000000"): AnyCanvas {
  const iw = img.width;
  const ih = img.height;
  if (Math.abs(iw / ih - W / H) < 1e-3) return resizeTo(img, W, H);
  const out = makeCanvas(W, H);
  const g = ctx2d(out);
  if (fit === "fit") {
    const sc = Math.min(W / iw, H / ih);
    const im = resizeTo(img, Math.max(1, pyRound(iw * sc)), Math.max(1, pyRound(ih * sc)));
    g.fillStyle = background;
    g.fillRect(0, 0, W, H);
    g.drawImage(im, Math.floor((W - im.width) / 2), Math.floor((H - im.height) / 2));
    return out;
  }
  const sc = Math.max(W / iw, H / ih);
  const im = resizeTo(img, Math.max(W, pyRound(iw * sc)), Math.max(H, pyRound(ih * sc)));
  g.drawImage(im, -Math.floor((im.width - W) / 2), -Math.floor((im.height - H) / 2));
  return out;
}

// ----------------------------------------------------------------------------- order and timing

/** At most one photo per day / week / month (the first of each), then every Nth, optionally newest first. */
export function pickPhotos<T extends { taken_at: string | null }>(photos: T[], every = "all", step = 1, reverse = false): T[] {
  let out = photos;
  if (every !== "all") {
    const seen = new Set<string | null>();
    out = [];
    for (const p of photos) {
      const d = p.taken_at ? isoDate(p.taken_at) : null;
      const key = d === null ? null : every === "day" ? d : every === "week" ? isoWeekKey(d) : d.slice(0, 7);
      if (key !== null && seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
  }
  const st = Math.max(1, step);
  out = out.filter((_, i) => i % st === 0);
  return reverse ? [...out].reverse() : out;
}

/** Indices in playing order: 0..n-1, and with boomerang back down to 0 (ends not repeated). */
export function playOrder(n: number, boomerang = false): number[] {
  const order = Array.from({ length: n }, (_, i) => i);
  if (boomerang && n > 2) for (let i = n - 2; i >= 0; i--) order.push(i);
  else if (boomerang && n === 2) order.push(0);
  return order;
}

export type Sched = [number, number, number][];

/**
 * Output frame list of [index_a, index_b, alpha] (alpha 0 -> pure a). Photo i starts at output
 * frame round(i * out_fps / fps); with crossfade the last min(crossfade, 0.9/fps) s of each hold
 * blend into the next photo; the first photo stays `holdStart` s longer; the last one is shown
 * `holdEnd` s in all (default: two photos' time). Same as the desktop's frame_schedule.
 */
export function frameSchedule(n: number, fps: number, crossfade: number, outFps: number, holdStart = 0, holdEnd: number | null = null): Sched {
  if (n <= 0) return [];
  const starts = Array.from({ length: n + 1 }, (_, i) => pyRound((i * outFps) / fps));
  const want = crossfade <= 0 ? 0 : Math.max(1, pyRound(Math.min(crossfade, 0.9 / fps) * outFps));
  const out: Sched = [];
  for (let k = 0; k < pyRound(holdStart * outFps); k++) out.push([0, 0, 0]);
  for (let i = 0; i < n - 1; i++) {
    const length = starts[i + 1] - starts[i];
    if (length <= 0) continue; // faster than the frame rate: this photo is skipped
    const fade = Math.min(length - 1, want);
    for (let k = 0; k < length - fade; k++) out.push([i, i, 0]);
    for (let k = 0; k < fade; k++) out.push([i, i + 1, (k + 1) / (fade + 1)]);
  }
  const end = holdEnd === null ? pyRound((2 * outFps) / fps) : pyRound(holdEnd * outFps);
  for (let k = 0; k < Math.max(1, end); k++) out.push([n - 1, n - 1, 0]);
  return out;
}

/** The output frame rate: the user's, else enough frames per second to show every photo. */
export function outputFps(fmt: string, fps: number, frameRate: number | null | undefined): number {
  if (frameRate) return fmt === "mp4" ? Math.trunc(frameRate) : Math.min(50, Math.trunc(frameRate));
  return fmt === "mp4" ? Math.max(MP4_FPS, Math.min(60, Math.ceil(fps))) : Math.max(GIF_FPS, Math.min(50, Math.ceil(fps)));
}

// ----------------------------------------------------------------------------- which photos

/** Aligned photos of a pose in range; (usable, skipped). */
export async function collectFrames(poseId: number, from: string | null, to: string | null, maxPoseDiffPct: number | null): Promise<[PhotoRow[], number]> {
  const photos = sequencePhotos(poseId, from, to);
  const alignedKeys = new Set(await blobs.keys("aligned/"));
  let torsoCanvas: number | null = null;
  if (maxPoseDiffPct !== null) {
    try {
      const cat = db.get("categories", poseId);
      torsoCanvas = cat ? (categoryContext(cat, loadSettings(), { autoPick: false }).target.lengths.torso ?? null) : null;
    } catch {
      // no reference / landmarks yet (the desktop's LookupError)
      torsoCanvas = null;
    }
  }
  const usable: PhotoRow[] = [];
  let skipped = 0;
  for (const p of photos) {
    const a = db.get("alignments", p.id);
    if (!a || !a.has_output || a.pose_category_id !== poseId || !alignedKeys.has(`aligned/${p.id}`)) {
      skipped++;
      continue;
    }
    if (torsoCanvas && a.joint_residual_px !== null && a.joint_residual_px !== undefined && (100 * a.joint_residual_px) / torsoCanvas > maxPoseDiffPct!) {
      skipped++;
      continue;
    }
    usable.push(p);
  }
  return [usable, skipped];
}

/** Nearest entry of each chosen metric within the stats window (the desktop's stats_at, values only). */
function createStatsLookup(metricIds: number[], window: number): (p: PhotoRow) => CaptionStat[] | null {
  const selected = new Set(metricIds);
  const metrics = db.where("metrics", (m) => selected.has(m.id)).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  if (!metrics.length) return () => null;
  const valuesByMetric = new Map(metrics.map((metric) => [metric.id, new Map<string, number>()]));
  for (const entry of db.all("metric_entries")) {
    const values = valuesByMetric.get(entry.metric_id);
    if (values && !values.has(entry.date)) values.set(entry.date, entry.value);
  }
  const histories = metrics.map((metric) => {
    const values = valuesByMetric.get(metric.id)!;
    return { metric, values, dates: [...values.keys()].sort() };
  });
  return (p) => {
    if (!p.taken_at) return null;
    const target = isoDate(p.taken_at);
    const out: CaptionStat[] = [];
    for (const { metric, values, dates } of histories) {
      let low = 0;
      let high = dates.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (dates[mid] < target) low = mid + 1;
        else high = mid;
      }
      let bestDate: string | null = null;
      let bestOffset = 0;
      let bestPreference = 2;
      for (const date of [dates[low - 1], dates[low]]) {
        if (!date) continue;
        const offset = dayNumber(target, date);
        const distance = Math.abs(offset);
        const preference = offset <= 0 ? 0 : 1;
        if (distance <= window && (bestDate === null || distance < Math.abs(bestOffset) || (distance === Math.abs(bestOffset) && preference < bestPreference))) {
          bestDate = date;
          bestOffset = offset;
          bestPreference = preference;
        }
      }
      if (bestDate !== null) {
        const value = values.get(bestDate);
        if (value !== undefined) out.push({ name: metric.name, unit: metric.unit, decimals: metric.decimals, value });
      }
    }
    return out;
  };
}

export function statsFor(p: PhotoRow, metricIds: number[], window: number): CaptionStat[] | null {
  return createStatsLookup(metricIds, window)(p);
}

// ----------------------------------------------------------------------------- encoders

/** Receives the output frames in order. `same` = identical to the previous frame. */
interface FrameSink {
  label: string;
  add(c: AnyCanvas, same: boolean): Promise<void>;
  finish(): Promise<Blob>;
  abort(): void;
}

const AVC_LEVELS: [number, number, number][] = [
  // level_idc, max frame size (macroblocks), max macroblocks per second
  [0x1f, 3600, 108000],
  [0x28, 8192, 245760],
  [0x2a, 8704, 522240],
  [0x32, 22080, 589824],
  [0x33, 36864, 983040],
  [0x34, 36864, 2073600],
  [0x3c, 139264, 4177920],
];

/** "avc1.PPCCLL" strings worth trying for this size and rate, best first. */
export function avcCandidates(W: number, H: number, fps: number): string[] {
  const mbs = Math.ceil(W / 16) * Math.ceil(H / 16);
  const fit = AVC_LEVELS.filter(([, fs, mbps]) => mbs <= fs && mbs * fps <= mbps).map(([l]) => l);
  const levels = fit.length ? fit : AVC_LEVELS.map(([l]) => l).reverse();
  const out: string[] = [];
  for (const profile of ["6400", "4d00", "42e0"]) for (const l of levels) out.push(`avc1.${profile}${l.toString(16).padStart(2, "0")}`);
  return out;
}

/** Bits per second for the quality slider (1-10): about 1 Mbit/s at 1, 8 at 8, 13 at 10 for 1080x1350 at 30 fps. */
export function bitrateFor(W: number, H: number, fps: number, quality: number): number {
  const bpp = 0.025 * Math.pow(1.32, Math.max(1, Math.min(10, quality)) - 1);
  return Math.round(Math.min(40e6, Math.max(300e3, W * H * fps * bpp)));
}

/** First H.264 configuration this browser's VideoEncoder accepts, or null. */
export async function findAvcConfig(W: number, H: number, fps: number, bitrate: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
  for (const codec of avcCandidates(W, H, fps)) {
    const cfg: VideoEncoderConfig = { codec, width: W, height: H, bitrate, framerate: fps, avc: { format: "avc" } };
    try {
      const r = await VideoEncoder.isConfigSupported(cfg);
      if (r.supported) return { ...cfg, ...(r.config ?? {}), avc: { format: "avc" } };
    } catch {
      /* try the next one */
    }
  }
  return null;
}

async function webCodecsSink(cfg: VideoEncoderConfig, fps: number): Promise<FrameSink> {
  const W = cfg.width;
  const H = cfg.height;
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({ target, video: { codec: "avc", width: W, height: H, frameRate: fps }, fastStart: "in-memory", firstTimestampBehavior: "offset" });
  let failure: Error | null = null;
  const enc = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => {
      failure = e instanceof Error ? e : new Error(String(e));
    },
  });
  enc.configure(cfg);
  let i = 0;
  let prev: VideoFrame | null = null;
  const dur = 1e6 / fps;
  const gop = Math.max(1, Math.round(fps * 2));
  return {
    label: `H.264 ${cfg.codec}`,
    async add(c, same) {
      if (failure) throw failure;
      const ts = Math.round(i * dur);
      const opts = { timestamp: ts, duration: Math.round(dur) };
      const frame: VideoFrame = same && prev ? new VideoFrame(prev, opts) : new VideoFrame(c, opts);
      enc.encode(frame, { keyFrame: i % gop === 0 });
      prev?.close();
      prev = frame;
      i++;
      while (enc.encodeQueueSize > 6 && !failure) await new Promise((r) => setTimeout(r, 4));
    },
    async finish() {
      prev?.close();
      prev = null;
      await enc.flush();
      if (failure) throw failure;
      enc.close();
      muxer.finalize();
      return new Blob([target.buffer], { type: "video/mp4" });
    },
    abort() {
      prev?.close();
      prev = null;
      try {
        enc.close();
      } catch {
        /* closed */
      }
    },
  };
}

/** MediaRecorder container types, best first. */
const RECORDER_TYPES = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];

export function recorderType(): string | null {
  if (typeof MediaRecorder === "undefined" || typeof document === "undefined") return null;
  const c = document.createElement("canvas");
  if (typeof c.captureStream !== "function") return null;
  return RECORDER_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/**
 * Fallback: draw the frames onto a canvas in real time and record it. Timing is the browser's
 * timers (approximate; slowed down when the page is in the background).
 */
function recorderSink(W: number, H: number, fps: number, bitrate: number, mime: string): FrameSink {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  Object.assign(canvas.style, { position: "fixed", left: "0", top: "0", width: "2px", height: "2px", opacity: "0.01", pointerEvents: "none", zIndex: "-1" });
  document.body.appendChild(canvas);
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#000";
  g.fillRect(0, 0, W, H);
  const stream = canvas.captureStream(fps);
  const track = stream.getVideoTracks()[0] as MediaStreamTrack & { requestFrame?: () => void };
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate });
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise<void>((r) => (rec.onstop = () => r()));
  let t0 = 0;
  let i = 0;
  const cleanup = () => {
    stream.getTracks().forEach((t) => t.stop());
    canvas.remove();
  };
  const waitUntil = async (t: number) => {
    for (;;) {
      const left = t - performance.now();
      if (left <= 0) return;
      await new Promise((r) => setTimeout(r, Math.min(left, 50)));
    }
  };
  return {
    label: `MediaRecorder ${mime.split(";")[0]} (real time)`,
    async add(c) {
      if (i === 0) {
        rec.start(1000);
        t0 = performance.now();
      } else await waitUntil(t0 + (i * 1000) / fps);
      // drawn every tick, also when unchanged: the canvas stream only emits frames for drawn canvases,
      // and the recording would otherwise end at the last change (losing the final hold)
      g.drawImage(c as CanvasImageSource, 0, 0);
      track.requestFrame?.();
      i++;
    },
    async finish() {
      await waitUntil(t0 + (i * 1000) / fps);
      rec.stop();
      await stopped;
      cleanup();
      return new Blob(chunks, { type: rec.mimeType || mime });
    },
    abort() {
      try {
        if (rec.state !== "inactive") rec.stop();
      } catch {
        /* stopped */
      }
      cleanup();
    },
  };
}

/** GIF: one palette per distinct frame; runs of the same still frame become one longer frame. */
function gifEncode(outFps: number): { push(c: AnyCanvas | null): void; finish(): Blob } {
  const gif = GIFEncoder();
  const pending: { idx: Uint8Array; pal: number[][]; w: number; h: number }[] = [];
  const durs: number[] = [];
  let written = 0;
  const flushOne = () => {
    const f = pending.shift()!;
    gif.writeFrame(f.idx, f.w, f.h, { palette: f.pal, delay: Math.round(durs[written]), repeat: 0, dispose: 1 });
    written++;
  };
  return {
    /** A new frame, or null: the previous frame lasts one more output frame. */
    push(c) {
      if (c === null) {
        durs[durs.length - 1] += 1000 / outFps;
        return;
      }
      // the previous frame's duration is final once a new frame starts
      if (pending.length) flushOne();
      const g = ctx2d(c);
      const data = g.getImageData(0, 0, c.width, c.height).data;
      const pal = quantize(data, 256);
      pending.push({ idx: applyPalette(data, pal), pal, w: c.width, h: c.height });
      durs.push(1000 / outFps);
    },
    finish() {
      while (pending.length) flushOne();
      gif.finish();
      return new Blob([gif.bytes() as Uint8Array<ArrayBuffer>], { type: "image/gif" });
    },
  };
}

// ----------------------------------------------------------------------------- the job

function setStatus(exportId: number, status: string): void {
  const ex = db.get("exports", exportId);
  if (ex) {
    ex.status = status;
    db.put("exports", ex);
  }
}

const stamp = (d = new Date()) => localIso(d).replace(/-/g, "").replace("T", "_").replace(/:/g, "");

async function runExport(ctx: JobContext, params: Record<string, unknown>) {
  const exportId = Number(params.export_id);
  const ex = db.get("exports", exportId);
  if (!ex) throw new Error("export not found");
  const prm = { ...(ex.params ?? {}) } as Record<string, unknown>;
  const group = prm.group as string | null | undefined;
  const poseId = prm.pose_id !== null && prm.pose_id !== undefined ? Number(prm.pose_id) : -1;
  const cat = poseId > 0 ? db.get("categories", poseId) : undefined;
  const catName = ({ abs: "Abs", face: "Face" } as Record<string, string>)[group ?? ""] ?? (cat ? cat.name : "pose");
  const settings = loadSettings();
  const dfrom = (prm.from as string) || null;
  const dto = (prm.to as string) || null;
  const mpd = prm.max_pose_diff_pct;
  let photos: PhotoRow[];
  let skipped: number;
  let frameKey: (p: PhotoRow) => string;
  let canvasW: number;
  let canvasH: number;
  if (group === "abs" || group === "face") {
    const seq = group === "abs" ? await absSequence(dfrom, dto) : await faceSequence(dfrom, dto);
    const frames = seq.frames as { id: number; aligned_url: string | null }[];
    photos = frames.filter((f) => f.aligned_url).map((f) => db.get("photos", f.id)!).filter(Boolean);
    skipped = frames.length - photos.length;
    if (prm.hide_sleeves) {
      const kept = photos.filter((p) => !p.sleeves);
      skipped += photos.length - kept.length;
      photos = kept;
    }
    frameKey = (p) => `${group}/${p.id}`;
    canvasW = canvasH = group === "abs" ? ABS_CANVAS : FACE_CANVAS;
  } else {
    [photos, skipped] = await collectFrames(poseId, dfrom, dto, mpd !== null && mpd !== undefined ? Number(mpd) : null);
    if (prm.hide_sleeves) {
      const kept = photos.filter((p) => !p.sleeves);
      skipped += photos.length - kept.length;
      photos = kept;
    }
    frameKey = (p) => `aligned/${p.id}`;
    canvasW = settings.canvas_w;
    canvasH = settings.canvas_h;
  }
  if (!photos.length) throw new Error("no aligned frames in this range; run alignment first");
  const before = photos.length;
  const first = photos[0].taken_at; // day numbers count from the first photo, whatever is picked below
  photos = pickPhotos(photos, (prm.every as string) ?? "all", Number(prm.step ?? 1), !!prm.reverse);
  const thinned = before - photos.length;
  const fmt = (prm.format as string) ?? "mp4";
  const fps = Number(prm.fps ?? 2.0);
  const crossfade = Number(prm.crossfade ?? 0);
  const cap = (prm.caption ?? {}) as CaptionOpts;
  const width = Number(prm.width || canvasW);
  const [W, H] = outputSize(width, canvasW, canvasH, (prm.aspect as string) ?? "original");
  const fit = (prm.fit as string) ?? "fill";
  const bg = (prm.background as string) ?? "#000000";
  const title = (cap.title ?? "").trim();
  const bar = !!prm.progress_bar;
  const metricIds = (cap.metrics ?? []).map(Number);
  const statsForPhoto = createStatsLookup(metricIds, settings.stats_window_days);

  // 1. render every photo (composed + caption) to a high-quality JPEG
  ctx.progress(0, photos.length, "Rendering frames");
  const rendered: Blob[] = [];
  for (let i = 1; i <= photos.length; i++) {
    await ctx.checkCancelled();
    const p = photos[i - 1];
    const src = await blobs.get(frameKey(p));
    if (!src) throw new Error(`aligned frame of photo ${p.id} is missing; run alignment again`);
    const bmp = await decode(src);
    const img = compose(bmp, W, H, fit, bg);
    bmp.close();
    let lines = captionLines(p.taken_at, first, cap, statsForPhoto(p));
    if (title) lines = [title, ...lines];
    drawCaption(img, lines, cap.position ?? "bottom", Number(cap.size ?? 1.0));
    if (bar) drawProgress(img, (i - 1) / Math.max(1, photos.length - 1));
    rendered.push(await toBlob(img, "image/jpeg", 0.95));
    ctx.progress(i, photos.length);
  }
  // 2. timing
  const outFps = outputFps(fmt, fps, prm.frame_rate as number | null);
  const order = playOrder(rendered.length, !!prm.boomerang);
  const holdEnd = prm.hold_end;
  const sched: Sched = frameSchedule(order.length, fps, crossfade, outFps, Number(prm.hold_start || 0), holdEnd === null || holdEnd === undefined ? null : Number(holdEnd)).map(
    ([a, b, t]) => [order[a], order[b], t],
  );
  const quality = Number(prm.quality ?? 8);

  // decoded photos, a few at a time (the schedule walks through them in order)
  const cache = new Map<number, ImageBitmap>();
  const photoBitmap = async (i: number) => {
    let b = cache.get(i);
    if (!b) {
      b = await createImageBitmap(rendered[i]);
      cache.set(i, b);
      if (cache.size > 3) {
        const [k, old] = cache.entries().next().value as [number, ImageBitmap];
        old.close();
        cache.delete(k);
      }
    }
    return b;
  };
  const work = makeCanvas(W, H);
  const wg: Ctx2D = (work.getContext("2d", { willReadFrequently: fmt === "gif" }) as Ctx2D) ?? ctx2d(work);
  const drawBlend = async (a: number, b: number, t: number) => {
    wg.globalAlpha = 1;
    wg.drawImage(await photoBitmap(a), 0, 0);
    if (a !== b && t > 0) {
      wg.globalAlpha = t;
      wg.drawImage(await photoBitmap(b), 0, 0);
      wg.globalAlpha = 1;
    }
  };

  let blob: Blob;
  let ext = fmt;
  let how = "";
  ctx.progress(0, sched.length, `Encoding ${fmt.toUpperCase()}`);
  try {
    if (fmt === "mp4") {
      const bitrate = bitrateFor(W, H, outFps, quality);
      const cfg = await findAvcConfig(W, H, outFps, bitrate);
      let sink: FrameSink;
      if (cfg) sink = await webCodecsSink(cfg, outFps);
      else {
        const mime = recorderType();
        if (!mime) throw new Error("this browser cannot make videos (no H.264 encoder and no MediaRecorder); export a GIF instead");
        sink = recorderSink(W, H, outFps, bitrate, mime);
        if (mime.startsWith("video/webm")) ext = "webm";
      }
      how = sink.label;
      try {
        let prev = "";
        for (let i = 1; i <= sched.length; i++) {
          await ctx.checkCancelled();
          const [a, b, t] = sched[i - 1];
          const key = `${a},${b},${Math.round(t * 1000)}`;
          const same = key === prev && a === b;
          if (!same) await drawBlend(a, b, t);
          prev = key;
          await sink.add(work, same);
          if (i % 30 === 0) ctx.progress(i, sched.length, `Encoding ${fmt.toUpperCase()} (${cfg ? "WebCodecs" : "recording in real time"})`);
        }
        blob = await sink.finish();
      } catch (e) {
        sink.abort();
        throw e;
      }
    } else {
      // collapse runs of identical frames into durations to keep GIFs small
      const gif = gifEncode(outFps);
      let prev: string | null = null;
      for (let i = 1; i <= sched.length; i++) {
        await ctx.checkCancelled();
        const [a, b, t] = sched[i - 1];
        const key = `${a},${b},${Math.round(t * 1000)}`;
        if (key === prev && b === a) {
          gif.push(null);
          continue;
        }
        prev = key;
        await drawBlend(a, b, t);
        gif.push(work);
        if (i % 10 === 0) ctx.progress(i, sched.length, `Encoding GIF`);
      }
      blob = gif.finish();
      how = "gifenc";
    }
  } catch (e) {
    for (const b of cache.values()) b.close();
    throw e;
  }
  for (const b of cache.values()) b.close();

  const name = `${catName.replace(/ /g, "_")}_${stamp()}.${ext}`;
  const safe = [...name].filter((ch) => /[\p{L}\p{N}._-]/u.test(ch)).join("");
  await blobs.put(`export/${exportId}`, blob);
  const done = db.get("exports", exportId);
  if (done) {
    done.path = `exports/${safe}`;
    done.frames = rendered.length;
    done.size_bytes = blob.size;
    done.status = "done";
    db.put("exports", done);
  }
  const seconds = sched.length / outFps;
  let msg = `${ext.toUpperCase()}, ${seconds.toFixed(1)} s, ${rendered.length} photos (${(blob.size / 1e6).toFixed(1)} MB)`;
  if (skipped) msg += `; ${skipped} photos left out (not aligned or outside the pose-match limit)`;
  if (thinned) msg += `; ${thinned} skipped by the one-per-period / every-Nth setting`;
  console.info(`[export] #${exportId}: ${how}, ${W}x${H} @ ${outFps} fps, ${sched.length} frames`);
  return {
    message: msg,
    export_id: exportId,
    frames: rendered.length,
    skipped,
    thinned,
    seconds: Math.round(seconds * 100) / 100,
    frame_rate: outFps,
    path: `exports/${safe}`,
    encoder: how,
  };
}

async function jobExport(ctx: JobContext, params: Record<string, unknown>) {
  const exportId = Number(params.export_id);
  setStatus(exportId, "running");
  try {
    return await runExport(ctx, params);
  } catch (e) {
    setStatus(exportId, "failed");
    await db.flush();
    throw e;
  }
}

registerJob("export_video", { lane: "cv", title: "Export time-lapse" }, jobExport);

// ----------------------------------------------------------------------------- rows

export function exportOut(ex: ExportRow) {
  return {
    id: ex.id,
    pose_category_id: ex.pose_category_id,
    format: ex.format,
    path: ex.path,
    params: ex.params ?? {},
    frames: ex.frames,
    size_bytes: ex.size_bytes,
    status: ex.status,
    job_id: ex.job_id,
    created_at: ex.created_at,
    download_url: apiPath(`/exports/${ex.id}/download`),
  };
}

export function listExports() {
  return db
    .all("exports")
    .sort((a, b) => b.id - a.id)
    .map(exportOut);
}

export async function deleteExportFile(ex: ExportRow): Promise<void> {
  await blobs.delete(`export/${ex.id}`);
}

