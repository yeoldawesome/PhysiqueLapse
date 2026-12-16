/**
 * The four per-photo AI checks (abs, sleeves, face visible, filter people) as ONE pass.
 *
 * Run separately (abs_view.jobDetectAbs, sleeves.jobDetectSleeves, face_view.jobDetectFaces,
 * people.jobScanPeople) every job decodes each photo again, builds its own crops and runs its own
 * CLIP batches. Here a photo is decoded once, every crop of every check goes through the CLIP
 * visual model in shared batches, and the face detector/recognizer runs beside CLIP (a worker,
 * see people_client.ts) when the browser has one to give.
 *
 * Results are the same numbers the four jobs write (same crops, same CLIP input, same rounding):
 * scripts/bench/checks-bench.mjs compares every field on real photos.
 *
 * One difference by design: the face close-up JPEG is stored only for photos that end up flagged
 * visible (the old job stored it for every photo with face points; the face time-lapse and
 * render_closeups only ever read the visible ones and render a missing one on demand).
 */
import { blobs, db, now, type PhotoRow } from "../db";
import { getImageData, resizeLongSide } from "../imaging";
import {
  adoptQueued,
  finishAdopted,
  isCancelRequested,
  type AdoptedJob,
  type JobContext,
} from "../jobs";
import { perfAdd, timed } from "../perf";
import { loadSettings } from "../settings";
import {
  ABS_VERSION,
  POSITIVE,
  NEGATIVE,
  renderCloseup as renderAbsCloseup,
  round4,
  torsoCrop,
} from "./abs_view";
import { saveRasterJpeg } from "./ai_common";
import { clipConfig, imageFeatures, positiveShare, textFeatures } from "./clip";
import {
  CENTER_BOX,
  CENTER_NEGATIVE,
  CENTER_POSITIVE,
  FACE_VERSION,
  MOUTH_BOX,
  MOUTH_NEGATIVE,
  MOUTH_POSITIVE,
  box,
  closeupRaster,
  facePointsOk,
  faceKey,
} from "./face_view";
import {
  loadForPhoto,
  loadRaw,
  pointsDict,
  type PointsDict,
} from "./landmarks";
import { decodePhoto } from "./pose";
import {
  ANALYSE_LONG_SIDE,
  PEOPLE_VERSION,
  faceCropKey,
  recompute,
  type Analysis,
} from "./people";
import { analyseOffMain, peopleModelsReady } from "./people_client";
import { flipH, fromImageData, resizeLongSidePIL, type Raster } from "./raster";
import { CropPool } from "./checks_crop_pool";
import {
  ARM_NEGATIVE,
  ARM_POSITIVE,
  PERSON_NEGATIVE,
  PERSON_POSITIVE,
  SLEEVES_VERSION,
  cropsFor,
} from "./sleeves";

export type CheckName = "abs" | "sleeves" | "faces" | "people";
export const CHECK_TYPES: Record<CheckName, string> = {
  abs: "detect_abs",
  sleeves: "detect_sleeves",
  faces: "detect_faces",
  people: "scan_people",
};
const TYPE_TO_CHECK: Record<string, CheckName> = Object.fromEntries(
  Object.entries(CHECK_TYPES).map(([k, v]) => [v, k as CheckName]),
);

export interface CheckSpec {
  force: boolean;
  ids: number[] | null;
}
export type CheckResult = {
  message: string;
  checked: number;
  found?: number;
} & Record<string, unknown>;

const CHUNK = 16;

// ----------------------------------------------------------------------------- what is left to do

function todoFor(check: CheckName, spec: CheckSpec): number[] {
  const { force } = spec;
  const idSet = spec.ids?.length ? new Set(spec.ids) : null;
  let rows: PhotoRow[];
  if (check === "abs")
    rows = db.where(
      "photos",
      (p) =>
        p.landmarks_status === "ok" &&
        (idSet
          ? idSet.has(p.id)
          : force || p.abs_score === null || p.abs_version !== ABS_VERSION),
    );
  else if (check === "sleeves")
    rows = db.where(
      "photos",
      (p) =>
        p.landmarks_status === "ok" &&
        (idSet
          ? idSet.has(p.id)
          : force ||
            p.sleeves_score === null ||
            p.sleeves_version !== SLEEVES_VERSION),
    );
  else if (check === "faces")
    rows = db.where(
      "photos",
      (p) =>
        p.landmarks_status === "ok" &&
        (idSet
          ? idSet.has(p.id)
          : force || p.face_score === null || p.face_version !== FACE_VERSION),
    );
  else {
    const done = new Set(
      db
        .where("person_faces", (r) => r.version === PEOPLE_VERSION)
        .map((r) => r.photo_id),
    );
    rows = db.all("photos").filter((p) => force || !done.has(p.id));
  }
  return rows.map((p) => p.id).sort((a, b) => a - b);
}

// ----------------------------------------------------------------------------- per-photo work

interface Work {
  pid: number;
  p: PhotoRow;
  pts: PointsDict | null;
  /** crops for the shared CLIP batch, tagged with what they are for */
  crops: Raster[];
  tags: ("abs" | "armc" | "person" | "center" | "mouth")[];
  absZero: boolean; // abs wanted but no torso crop (or unreadable)
  sleevesWanted: boolean;
  faceZero: boolean;
  faceWanted: boolean;
  faceCloseup: Raster | null;
  people: Promise<Analysis> | null;
}

/** Decode once, build every crop every wanted check needs. */
async function prepare(
  pid: number,
  want: Set<CheckName>,
  todo: Record<CheckName, Set<number>>,
  pool: CropPool | null = null,
): Promise<Work | null> {
  const p = db.get("photos", pid);
  if (!p) return null; // deleted while the job was running
  const data = loadForPhoto(p);
  const pts = data && data.detected ? pointsDict(data) : null;
  const w: Work = {
    pid,
    p,
    pts,
    crops: [],
    tags: [],
    absZero: false,
    sleevesWanted: false,
    faceZero: false,
    faceWanted: false,
    faceCloseup: null,
    people: null,
  };
  const doAbs = want.has("abs") && todo.abs.has(pid) && !!pts;
  const doSleeves = want.has("sleeves") && todo.sleeves.has(pid) && !!pts;
  const doFace = want.has("faces") && todo.faces.has(pid);
  w.faceZero = doFace && !(pts && facePointsOk(pts));
  w.faceWanted = doFace && !w.faceZero;
  const doPeople = want.has("people") && todo.people.has(pid);
  const needFull = doAbs || doSleeves || w.faceWanted;

  // Off the main thread when possible: a worker decodes and builds the same crops
  // (checks_crop_core, pixel-identical); any failure falls through to the page path below.
  if (pool?.alive && (needFull || doPeople)) {
    try {
      const blob =
        (await blobs.get(`original/${pid}`)) ??
        (await blobs.get(`fullres/${pid}`));
      if (blob) {
        const r = await pool.build({
          blob,
          want: {
            abs: doAbs,
            sleeves: doSleeves,
            face: w.faceWanted,
            people: doPeople,
          },
          pts,
          flip: !!p.flip_horizontal,
        });
        w.crops = r.crops;
        w.tags = r.tags;
        w.absZero = doAbs && r.absZero;
        w.sleevesWanted = r.sleevesWanted;
        w.faceCloseup = r.faceCloseup;
        if (doPeople) {
          if (r.small) {
            const raw = loadRaw(pid);
            const nose =
              raw && raw.detected
                ? (raw.points.find((q) => q.name === "nose") ?? null)
                : null;
            w.people = analyseOffMain(r.small, r.scale, nose);
          } else
            w.people = Promise.resolve({
              n_faces: 0,
              feature: [],
              det_score: null,
              face_px: null,
              aligned: null,
            });
        }
        return w;
      }
    } catch (e) {
      console.warn(
        `[checks] crop worker failed for photo ${pid}, building on the page`,
        e,
      );
    }
  }

  let full: Raster | null = null;
  let small: Raster | null = null;
  let scale = 1;
  let readable = true;
  if (needFull || doPeople) {
    try {
      const bmp = await decodePhoto(pid);
      try {
        const long = Math.max(bmp.width, bmp.height);
        await timed("checks.pixels", async () => {
          if (needFull || (doPeople && long <= ANALYSE_LONG_SIDE))
            full = fromImageData(getImageData(bmp));
          if (doPeople) {
            if (long <= ANALYSE_LONG_SIDE) small = full;
            else {
              small = fromImageData(
                getImageData(resizeLongSide(bmp, ANALYSE_LONG_SIDE)),
              );
              scale = bmp.width / small.w;
            }
          }
        });
      } finally {
        bmp.close?.();
      }
    } catch (e) {
      readable = false;
      console.warn(`[checks] photo ${pid} unreadable`, e);
    }
  }

  if (doPeople) {
    if (readable && small) {
      const raw = loadRaw(pid);
      const nose =
        raw && raw.detected
          ? (raw.points.find((q) => q.name === "nose") ?? null)
          : null;
      w.people = analyseOffMain(small, scale, nose);
    } else
      w.people = Promise.resolve({
        n_faces: 0,
        feature: [],
        det_score: null,
        face_px: null,
        aligned: null,
      });
  }

  const fullImg: Raster | null = full;
  if (doAbs) {
    let c: Raster | null = null;
    if (readable && fullImg) {
      c = timed("checks.abs.crop", () =>
        torsoCrop(p.flip_horizontal ? flipH(fullImg) : fullImg, pts!),
      );
    }
    if (c) {
      w.crops.push(resizeLongSidePIL(c, 448));
      w.tags.push("abs");
    } else w.absZero = true;
  }
  if (doSleeves) {
    w.sleevesWanted = true;
    if (readable && fullImg) {
      const [arm, person] = timed("checks.sleeves.crop", () =>
        cropsFor(fullImg, pts!),
      );
      if (arm) (w.crops.push(arm), w.tags.push("armc"));
      if (person) (w.crops.push(person), w.tags.push("person"));
    }
  }
  if (w.faceWanted) {
    if (readable && fullImg) {
      const closeup = timed("checks.face.crop", () =>
        closeupRaster(p.flip_horizontal ? flipH(fullImg) : fullImg, pts!),
      );
      w.faceCloseup = closeup;
      w.crops.push(box(closeup, CENTER_BOX), box(closeup, MOUTH_BOX));
      w.tags.push("center", "mouth");
    } else w.faceWanted = false; // unreadable: left unchecked, like the face job
  }
  return w;
}

// ----------------------------------------------------------------------------- scoring

const GROUPS = {
  abs: [POSITIVE, NEGATIVE],
  armc: [ARM_POSITIVE, ARM_NEGATIVE],
  person: [PERSON_POSITIVE, PERSON_NEGATIVE],
  center: [CENTER_POSITIVE, CENTER_NEGATIVE],
  mouth: [MOUTH_POSITIVE, MOUTH_NEGATIVE],
} as const;

/** One visual pass over every crop of the chunk; the per-group softmax afterwards is cheap. */
async function clipScores(
  works: Work[],
): Promise<Map<Work, Partial<Record<keyof typeof GROUPS, number>>>> {
  const crops: Raster[] = [];
  const owner: [Work, keyof typeof GROUPS][] = [];
  for (const w of works)
    w.crops.forEach((c, i) => {
      crops.push(c);
      owner.push([w, w.tags[i]]);
    });
  const out = new Map<Work, Partial<Record<keyof typeof GROUPS, number>>>();
  if (!crops.length) return out;
  const cfg = await clipConfig();
  const text: Partial<Record<keyof typeof GROUPS, [Float32Array[], number]>> =
    {};
  for (const [k, [pos, neg]] of Object.entries(GROUPS)) {
    const P = pos.map((s) => s.trim()).filter(Boolean);
    const N = neg.map((s) => s.trim()).filter(Boolean);
    text[k as keyof typeof GROUPS] = [
      await textFeatures([...P, ...N]),
      P.length,
    ];
  }
  const feats = await timed("clip.image", () => imageFeatures(crops));
  perfAdd("clip.images", 0, crops.length);
  feats.forEach((f, i) => {
    const [w, tag] = owner[i];
    const [t, nPos] = text[tag]!;
    const m = out.get(w) ?? {};
    m[tag] = positiveShare(f, t, nPos, cfg.logit_scale ?? 100);
    out.set(w, m);
  });
  return out;
}

// ----------------------------------------------------------------------------- the pass

export async function runChecks(
  ctx: JobContext,
  specs: Partial<Record<CheckName, CheckSpec>>,
  adopted: Partial<Record<CheckName, AdoptedJob>> = {},
) {
  const want = new Set(Object.keys(specs) as CheckName[]);
  const todoList = {} as Record<CheckName, number[]>;
  const todo = {} as Record<CheckName, Set<number>>;
  for (const c of ["abs", "sleeves", "faces", "people"] as CheckName[]) {
    todoList[c] = want.has(c) ? todoFor(c, specs[c]!) : [];
    todo[c] = new Set(todoList[c]);
  }
  const all = [...new Set(Object.values(todoList).flat())].sort(
    (a, b) => a - b,
  );
  const total = all.length;
  const found = { abs: 0, sleeves: 0, faces: 0, people: 0 };
  const counts = {
    abs: todoList.abs.length,
    sleeves: todoList.sleeves.length,
    faces: todoList.faces.length,
    people: todoList.people.length,
  };
  const result = (c: CheckName): CheckResult => {
    const n = counts[c];
    if (c === "abs")
      return n
        ? {
            message: `Checked ${n} photos: ${found.abs} show visible abs`,
            checked: n,
            found: found.abs,
          }
        : { message: "All photos already checked for abs", checked: 0 };
    if (c === "sleeves")
      return n
        ? {
            message: `Checked ${n} photos: ${found.sleeves} have sleeves covering the arms`,
            checked: n,
            found: found.sleeves,
          }
        : { message: "All photos already checked for sleeves", checked: 0 };
    if (c === "faces")
      return n
        ? {
            message: `Checked ${n} photos: ${found.faces} show the face`,
            checked: n,
            found: found.faces,
          }
        : { message: "All photos already checked for faces", checked: 0 };
    return { message: "", checked: n };
  };
  if (!total) {
    const out = {} as Record<CheckName, CheckResult>;
    for (const c of want)
      out[c] = c === "people" ? peopleResult(0, 0) : result(c);
    return out;
  }
  ctx.progress(0, total, "Loading image model");
  if (todoList.people.length) await peopleModelsReady();
  const settings = loadSettings();
  const mirror = (done: number, msg: string) => {
    for (const a of Object.values(adopted)) a.progress(done, total, msg);
  };

  let prevFinish: Promise<void> | null = null;
  const finish = async (works: Work[]) => {
    const scores = await clipScores(works);
    for (const w of works) {
      const { p } = w;
      const s = scores.get(w) ?? {};
      let touched = false;
      if (want.has("abs") && todo.abs.has(w.pid) && w.pts) {
        touched = true;
        if (w.absZero) {
          p.abs_score = 0;
          p.abs_version = ABS_VERSION;
          if (p.abs_source !== "manual") p.abs_visible = false;
        } else {
          const sc = s.abs!;
          p.abs_score = round4(sc);
          p.abs_version = ABS_VERSION;
          if (p.abs_source !== "manual") {
            p.abs_visible = sc >= settings.abs_threshold;
            p.abs_source = "auto";
          }
          if (p.abs_visible) {
            found.abs++;
            try {
              await renderAbsCloseup(p, w.pts);
            } catch (e) {
              console.warn(`abs close-up failed for ${p.id}`, e);
            }
          }
        }
      }
      if (w.sleevesWanted) {
        touched = true;
        const sc: number[] = [];
        if (s.armc !== undefined) sc.push(s.armc);
        if (s.person !== undefined) sc.push(s.person);
        const bare = sc.length ? Math.min(...sc) : 1.0; // nothing to look at: do not hide the photo
        p.sleeves_score = round4(bare);
        p.sleeves_version = SLEEVES_VERSION;
        if (p.sleeves_source !== "manual") {
          p.sleeves = bare < loadSettings().sleeves_threshold;
          p.sleeves_source = "auto";
        }
        found.sleeves += p.sleeves ? 1 : 0;
      }
      if (w.faceZero || w.faceWanted) touched = true;
      if (w.faceZero) {
        p.face_score = 0;
        p.face_version = FACE_VERSION;
        if (p.face_source !== "manual") {
          p.face_visible = false;
          p.face_source = "auto";
        }
      } else if (w.faceWanted) {
        const sc = Math.min(s.center!, s.mouth!);
        p.face_score = round4(sc);
        p.face_version = FACE_VERSION;
        if (p.face_source !== "manual") {
          p.face_visible = sc >= loadSettings().face_threshold;
          p.face_source = "auto";
        }
        found.faces += p.face_visible ? 1 : 0;
        if (p.face_visible) {
          try {
            await saveRasterJpeg(faceKey(p.id), w.faceCloseup!, 0.9);
          } catch (e) {
            console.warn(`face close-up failed for ${p.id}`, e);
          }
        }
      }
      if (w.people) {
        let r: Analysis;
        try {
          r = await timed("checks.people.wait", () => w.people!);
        } catch (e) {
          console.warn(`face scan failed for ${w.pid}`, e);
          r = {
            n_faces: 0,
            feature: [],
            det_score: null,
            face_px: null,
            aligned: null,
          };
        }
        if (r.aligned)
          await saveRasterJpeg(faceCropKey(w.pid), r.aligned, 0.95);
        db.put("person_faces", {
          photo_id: w.pid,
          n_faces: r.n_faces,
          feature: r.feature,
          det_score: r.det_score,
          face_px: r.face_px,
          version: PEOPLE_VERSION,
          computed_at: now(),
        });
        found.people += r.feature.length ? 1 : 0;
      }
      if (touched) {
        p.updated_at = now();
        db.put("photos", p);
      }
    }
  };

  const pool = total >= 4 ? CropPool.create() : null;
  try {
    const adoptedGone = new Set<CheckName>();
    for (let i = 0; i < total; i += CHUNK) {
      await ctx.checkCancelled();
      for (const [c, a] of Object.entries(adopted) as [
        CheckName,
        AdoptedJob,
      ][]) {
        if (!adoptedGone.has(c) && isCancelRequested(a.row.id)) {
          adoptedGone.add(c);
          want.delete(c);
          finishAdopted(a, "cancelled");
        }
      }
      await ctx.checkCancelled();
      const works: Work[] = [];
      if (pool?.alive) {
        // the pool builds the whole chunk in parallel while CLIP scores the previous one
        for (const w of await Promise.all(
          all.slice(i, i + CHUNK).map((pid) => prepare(pid, want, todo, pool)),
        ))
          if (w) works.push(w);
      } else
        for (const pid of all.slice(i, i + CHUNK)) {
          await ctx.checkCancelled();
          const w = await prepare(pid, want, todo);
          if (w) works.push(w);
        }
      if (prevFinish) await prevFinish;
      prevFinish = finish(works);
      const done = Math.min(total, i + CHUNK);
      const msg = `Checked ${done}/${total} · ${found.abs} abs · ${found.sleeves} sleeves · ${found.faces} faces`;
      ctx.progress(done, total, msg);
      mirror(done, msg);
    }
    if (prevFinish) await prevFinish;
  } finally {
    pool?.dispose();
  }
  const out = {} as Record<CheckName, CheckResult>;
  for (const c of want) {
    if (c === "people") continue;
    out[c] = result(c);
  }
  if (want.has("people"))
    out.people = peopleResult(counts.people, found.people);
  return out;
}

function peopleResult(scanned: number, faces: number): CheckResult {
  const s = recompute();
  let msg = scanned
    ? `Scanned ${scanned} photos (${faces} with a usable face)`
    : "All photos already scanned";
  if (s.me_examples) msg += `: ${s.not_me} not you, ${s.unsure} not sure`;
  return { message: msg, checked: scanned, scanned, faces, ...s };
}

// ----------------------------------------------------------------------------- the job handlers

/**
 * Handler for detect_abs / detect_sleeves / detect_faces / scan_people. The import flow queues all
 * four back to back: whichever runs first takes the other queued, plain ones (no force/ids/chain)
 * along into this single pass; they then finish with their own message and result.
 */
export async function fusedJob(
  type: string,
  ctx: JobContext,
  params: Record<string, unknown>,
) {
  const mine = TYPE_TO_CHECK[type];
  const specs: Partial<Record<CheckName, CheckSpec>> = {
    [mine]: {
      force: !!params.force,
      ids: (params.ids as number[] | null | undefined) ?? null,
    },
  };
  const adopted: Partial<Record<CheckName, AdoptedJob>> = {};
  for (const a of adoptQueued(
    Object.values(CHECK_TYPES).filter((t) => t !== type),
  )) {
    const c = TYPE_TO_CHECK[a.row.type];
    if (specs[c]) continue;
    adopted[c] = a;
    specs[c] = { force: false, ids: null };
  }
  let out: Record<CheckName, CheckResult>;
  try {
    out = await runChecks(ctx, specs, adopted);
  } catch (e) {
    for (const a of Object.values(adopted))
      finishAdopted(
        a,
        e instanceof Error && e.message === "cancelled"
          ? "cancelled"
          : "failed",
        undefined,
        e,
      );
    throw e;
  }
  for (const [c, a] of Object.entries(adopted) as [CheckName, AdoptedJob][])
    if (out[c]) finishAdopted(a, "done", out[c]);
  return out[mine];
}

// ----------------------------------------------------------------------------- benchmark hook

/** scripts/bench/checks-bench.mjs drives these through window.__plChecks (a prod build has no module access). */
const stub = (): JobContext => ({
  jobId: 0,
  params: {},
  progress() {},
  message() {},
  cancelled: false,
  async checkCancelled() {},
});
(globalThis as unknown as { __plChecks: unknown }).__plChecks = {
  async runLegacy(only?: string[]) {
    const { jobDetectAbs } = await import("./abs_view");
    const { jobDetectSleeves } = await import("./sleeves");
    const { jobDetectFaces } = await import("./face_view");
    const { jobScanPeople } = await import("./people");
    const jobs: [
      string,
      (c: JobContext, p: Record<string, unknown>) => Promise<unknown>,
    ][] = [
      ["abs", jobDetectAbs],
      ["sleeves", jobDetectSleeves],
      ["faces", jobDetectFaces],
      ["people", jobScanPeople],
    ];
    const ms: Record<string, number> = {};
    const t0 = performance.now();
    for (const [k, fn] of jobs) {
      if (only && !only.includes(k)) continue;
      const t = performance.now();
      await fn(stub(), { force: true });
      ms[k] = performance.now() - t;
    }
    ms.total = performance.now() - t0;
    return ms;
  },
  async runFused(only?: string[]) {
    const specs: Partial<Record<CheckName, CheckSpec>> = {};
    for (const c of ["abs", "sleeves", "faces", "people"] as CheckName[])
      if (!only || only.includes(c)) specs[c] = { force: true, ids: null };
    const t = performance.now();
    await runChecks(stub(), specs);
    return { total: performance.now() - t };
  },
  async dump() {
    const { blobs } = await import("../db");
    const { sha256Hex } = await import("../imaging");
    const photos = db.all("photos").map((p) => ({
      id: p.id,
      abs: [p.abs_score, p.abs_visible, p.abs_source, p.abs_version],
      sleeves: [
        p.sleeves_score,
        p.sleeves,
        p.sleeves_source,
        p.sleeves_version,
      ],
      face: [p.face_score, p.face_visible, p.face_source, p.face_version],
      person: [p.person_status, p.person_score],
    }));
    const pf = db
      .all("person_faces")
      .map((r) => ({
        id: r.photo_id,
        n: r.n_faces,
        f: r.feature,
        d: r.det_score,
        px: r.face_px,
        v: r.version,
      }));
    const hashes: Record<string, string> = {};
    for (const prefix of ["abs/", "face/", "person_face/"])
      for (const k of await blobs.keys(prefix)) {
        const b = await blobs.get(k);
        if (b) hashes[k] = await sha256Hex(b);
      }
    return { photos, pf, hashes };
  },
  async clear() {
    const { blobs } = await import("../db");
    for (const prefix of ["abs/", "face/", "person_face/"])
      await blobs.deleteMany(await blobs.keys(prefix));
  },
};
