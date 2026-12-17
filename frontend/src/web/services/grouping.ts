/**
 * Group photos by upper-body alignment similarity instead of named poses (port of
 * backend/app/services/grouping.py).
 *
 * Shoulders, elbows and wrists drive each pairwise fit; hips have low weight and legs are not
 * compared. Average-linkage clustering (UPGMA, scipy's nearest-neighbour chain) cut at the chosen
 * strictness makes groups, which later align onto their most central photo. Groups below a
 * minimum size, and photos without a body, go to "Ungrouped".
 *
 * The math mirrors numpy's evaluation order (pairwise sums over the 13 joints, sequential sums
 * for the means) so the distances match the desktop to the last bit or two.
 */
import { db, now, type PhotoRow, type PoseCategoryRow } from "../db";
import { registerJob, type JobContext } from "../jobs";
import { apiPath } from "../router";
import { loadSettings, saveSettings } from "../settings";
import { anchors, npSum } from "./align";
import { distanceMatrixParallel, mirrorUpper, PARALLEL_MIN } from "./group_parallel";
import { loadForPhoto, pointsDict, VIS, type PointsDict } from "./landmarks";

import { NJ, JOINTS, UPPER_BODY_POINTS, FAR, FACE_PENALTY, FACING_WEIGHT, DEG2RAD, buildFullCache, distanceRowInto, fitErrorsInto, pairErrors, pairErrorsFull, viewPenalty, type PoseSet } from "./group_kernel";
export { JOINTS, UPPER_BODY_POINTS, FAR, FACE_PENALTY, FACING_WEIGHT, fitErrorsInto, pairErrors, pairErrorsFull, buildFullCache, type PoseSet };
export const UPPER_BODY_SCALE_FACTOR = 2.3;
const FACE_POINTS = ["nose", "left_eye", "right_eye"];
export const UNGROUPED = "Ungrouped";
export const DEFAULT_THRESHOLD = 0.15;
export const DEFAULT_MIN_SIZE = 20;
export const DEFAULT_FRAMING_ZOOM = 1.0;


function faceTerms(pts: PointsDict, torso: number): [boolean, number] {
  const shown = FACE_POINTS.filter((n) => pts[n].visibility >= VIS).length >= 2;
  if (!shown || !torso || !Number.isFinite(torso)) return [shown, NaN];
  const sx = (pts.left_shoulder.x_px + pts.right_shoulder.x_px) / 2;
  return [shown, (pts.nose.x_px - sx) / torso];
}

/** Approximate torso scale from the head-to-shoulder span, independent of hip placement. */
export function upperBodyScale(pts: PointsDict): number {
  const b = anchors(pts);
  const dx = b.shoulder_mid[0] - b.head[0];
  const dy = b.shoulder_mid[1] - b.head[1];
  return Math.sqrt(dx * dx + dy * dy) * UPPER_BODY_SCALE_FACTOR;
}

/** Photos that show the user's body: a person was found, not excluded, not someone else. */
export function physiqueIds(): number[] {
  return db
    .where("photos", (p) => p.landmarks_status === "ok" && !p.excluded && (p.person_status === null || p.person_status !== "not_me"))
    .map((p) => p.id)
    .sort((a, b) => a - b);
}

/** Build a PoseSet from points dicts (flip applied). Exposed for the parity tests. */
export function poseSetFrom(entries: [number, PointsDict][]): PoseSet {
  const keep: [number, PointsDict][] = entries.filter(([, pts]) => JOINTS.every((n) => n in pts));
  const n = keep.length;
  const ps: PoseSet = {
    ids: keep.map(([id]) => id),
    pts: new Float64Array(n * NJ * 2),
    vis: new Uint8Array(n * NJ),
    torso: new Float64Array(n),
    face: new Uint8Array(n),
    facing: new Float64Array(n),
  };
  keep.forEach(([, pts], i) => {
    JOINTS.forEach((name, k) => {
      ps.pts[(i * NJ + k) * 2] = pts[name].x_px;
      ps.pts[(i * NJ + k) * 2 + 1] = pts[name].y_px;
      ps.vis[i * NJ + k] = pts[name].visibility >= VIS ? 1 : 0;
    });
    let torso: number;
    try {
      torso = upperBodyScale(pts);
    } catch {
      torso = NaN;
    }
    ps.torso[i] = torso;
    const [face, facing] = faceTerms(pts, torso);
    ps.face[i] = face ? 1 : 0;
    ps.facing[i] = facing;
  });
  return ps;
}

export function loadPoints(ids: number[]): PoseSet {
  const entries: [number, PointsDict][] = [];
  for (const pid of ids) {
    const photo = db.get("photos", pid);
    const data = photo ? loadForPhoto(photo) : null;
    if (!data || !data.detected) continue;
    entries.push([pid, pointsDict(data)]);
  }
  return poseSetFrom(entries);
}

/**
 * Symmetric distances (n x n, row-major): the mean of fitting each photo onto the other plus
 * the view penalty, capped at FAR. `tick` is awaited after every row (yield to the UI / cancel).
 */
export async function distanceMatrix(ps: PoseSet, clampDeg: number, tick?: (row: number, n: number) => Promise<void> | void): Promise<Float64Array> {
  // many photos: spread the rows over workers (same kernel, same numbers); fewer, or no workers: in this thread
  if (ps.ids.length >= PARALLEL_MIN) {
    const par = await distanceMatrixParallel(ps, clampDeg, tick);
    if (par) return par;
  }
  return distanceMatrixSingle(ps, clampDeg, tick);
}

/** The same matrix computed in this thread. */
export async function distanceMatrixSingle(ps: PoseSet, clampDeg: number, tick?: (row: number, n: number) => Promise<void> | void): Promise<Float64Array> {
  const n = ps.ids.length;
  const D = new Float64Array(n * n);
  const two = new Float64Array(2);
  const fc = buildFullCache(ps);
  const lim = clampDeg * DEG2RAD;
  for (let i = 0; i < n; i++) {
    distanceRowInto(ps, n, fc, lim, clampDeg, i, D, i * n, two);
    if (tick) await tick(i, n);
  }
  mirrorUpper(D, n);
  return D;
}

/** The straightforward version (every ordered pair through fitErrorsInto): the reference the fast one is tested against. */
export function distanceMatrixReference(ps: PoseSet, clampDeg: number): Float64Array {
  const n = ps.ids.length;
  const E = new Float64Array(n * n);
  const row = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    fitErrorsInto(ps, i, ps, clampDeg, row);
    E.set(row, i * n);
  }
  const D = E;
  for (let i = 0; i < n; i++) {
    D[i * n + i] = 0.0;
    for (let j = i + 1; j < n; j++) {
      const eij = E[i * n + j];
      const eji = E[j * n + i];
      const p = viewPenalty(ps.face[i], ps.facing[i], ps.face[j], ps.facing[j]);
      const pT = viewPenalty(ps.face[j], ps.facing[j], ps.face[i], ps.facing[i]);
      let d = (eij + eji + p + pT) / 2; // numpy: (E + E.T + P + P.T) / 2, the upper triangle
      d = d < FAR || Number.isNaN(d) ? d : FAR;
      D[i * n + j] = d;
      D[j * n + i] = d;
    }
  }
  return D;
}

// ----------------------------------------------------------------------------- cache

let cache: { key: string; ps: PoseSet; D: Float64Array } | null = null;

function cacheKey(ids: number[], clampDeg: number): string {
  const parts = [String(clampDeg)];
  for (const id of ids) {
    const p = db.get("photos", id);
    if (p) parts.push(`${p.id}:${p.flip_horizontal ? 1 : 0}:${p.updated_at}`);
  }
  return parts.join("|");
}

const yieldUi = () => new Promise<void>((r) => setTimeout(r, 0));

export async function cachedMatrix(ctx?: JobContext): Promise<{ ps: PoseSet; D: Float64Array }> {
  const clamp = loadSettings().rotation_clamp_deg;
  const ids = physiqueIds();
  const key = cacheKey(ids, clamp);
  if (cache && cache.key === key) return { ps: cache.ps, D: cache.D };
  const ps = loadPoints(ids);
  let last = performance.now();
  const D = await distanceMatrix(ps, clamp, async (i, n) => {
    if (ctx) {
      await ctx.checkCancelled();
      if (i % 20 === 0) ctx.progress(i, n, `Comparing every photo with every other: ${i}/${n}`);
    } else if (performance.now() - last > 40) {
      last = performance.now();
      await yieldUi();
    }
  });
  cache = { key, ps, D };
  return { ps, D };
}

export function clearCache(): void {
  cache = null;
}

// ----------------------------------------------------------------------------- clustering

/**
 * Average-linkage merges by scipy's nearest-neighbour chain (same algorithm, same tie
 * handling: ascending scan, strict less-than). Returns merges [x, y, height] in the order found;
 * x and y are the slots (lowest original index of each side) as scipy records them before sorting.
 *
 * Works on a full row-major copy of D so the row of the chain tip is scanned contiguously, and on
 * a sorted list of the live slots so merged-away slots cost nothing. O(n^2) total.
 */
export function averageLinkage(D: Float64Array, n: number): [number, number, number][] {
  const d = new Float64Array(D.subarray(0, n * n));
  const size = new Int32Array(n).fill(1);
  const live = new Int32Array(n);
  for (let i = 0; i < n; i++) live[i] = i;
  let m = n;
  const chain = new Int32Array(n);
  let chainLen = 0;
  const Z: [number, number, number][] = [];
  for (let k = 0; k < n - 1; k++) {
    if (chainLen === 0) {
      chainLen = 1;
      chain[0] = live[0];
    }
    let x = 0;
    let y = 0;
    let currentMin = Infinity;
    for (;;) {
      x = chain[chainLen - 1];
      const row = x * n;
      if (chainLen > 1) {
        y = chain[chainLen - 2];
        currentMin = d[row + y];
      } else currentMin = Infinity;
      for (let t = 0; t < m; t++) {
        const i = live[t];
        if (i === x) continue;
        const dist = d[row + i];
        if (dist < currentMin) {
          currentMin = dist;
          y = i;
        }
      }
      if (chainLen > 1 && y === chain[chainLen - 2]) break;
      chain[chainLen] = y;
      chainLen++;
    }
    chainLen -= 2;
    if (x > y) [x, y] = [y, x];
    const nx = size[x];
    const ny = size[y];
    Z.push([x, y, currentMin]);
    size[x] = 0;
    size[y] = nx + ny;
    // drop slot x from the live list
    let p = 0;
    while (live[p] !== x) p++;
    live.copyWithin(p, p + 1, m);
    m--;
    const xr = x * n;
    const yr = y * n;
    const tot = nx + ny;
    for (let t = 0; t < m; t++) {
      const i = live[t];
      if (i === y) continue;
      const v = (nx * d[xr + i] + ny * d[yr + i]) / tot;
      d[yr + i] = v;
      d[i * n + y] = v;
    }
  }
  return Z;
}

/** The scipy-style condensed-matrix version (the original port); kept as the reference for tests and benchmarks. */
/** scipy's condensed index of pair (i, j), i < j. */
const cidx = (n: number, i: number, j: number) => n * i - (i * (i + 1)) / 2 + (j - i - 1);

/**
 * Average-linkage merges by scipy's nearest-neighbour chain (same algorithm, same tie
 * handling). Returns merges [x, y, height] in the order found; x and y are the slots (lowest
 * original index of each side) as scipy records them before sorting.
 */
export function averageLinkageReference(D: Float64Array, n: number): [number, number, number][] {
  const d = new Float64Array((n * (n - 1)) / 2);
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) d[cidx(n, i, j)] = D[i * n + j];
  const size = new Int32Array(n).fill(1);
  const chain = new Int32Array(n);
  let chainLen = 0;
  const Z: [number, number, number][] = [];
  const at = (i: number, j: number) => (i < j ? d[cidx(n, i, j)] : d[cidx(n, j, i)]);
  for (let k = 0; k < n - 1; k++) {
    if (chainLen === 0) {
      chainLen = 1;
      for (let i = 0; i < n; i++) {
        if (size[i] > 0) {
          chain[0] = i;
          break;
        }
      }
    }
    let x = 0;
    let y = 0;
    let currentMin = Infinity;
    for (;;) {
      x = chain[chainLen - 1];
      if (chainLen > 1) {
        y = chain[chainLen - 2];
        currentMin = at(x, y);
      } else currentMin = Infinity;
      for (let i = 0; i < n; i++) {
        if (size[i] === 0 || x === i) continue;
        const dist = at(x, i);
        if (dist < currentMin) {
          currentMin = dist;
          y = i;
        }
      }
      if (chainLen > 1 && y === chain[chainLen - 2]) break;
      chain[chainLen] = y;
      chainLen++;
    }
    chainLen -= 2;
    if (x > y) [x, y] = [y, x];
    const nx = size[x];
    const ny = size[y];
    Z.push([x, y, currentMin]);
    size[x] = 0;
    size[y] = nx + ny;
    for (let i = 0; i < n; i++) {
      const ni = size[i];
      if (ni === 0 || i === y) continue;
      const v = (nx * at(i, x) + ny * at(i, y)) / (nx + ny);
      if (i < y) d[cidx(n, i, y)] = v;
      else d[cidx(n, y, i)] = v;
    }
  }
  return Z;
}


/**
 * fcluster(Z, t, criterion="distance"): flat clusters whose members merge at heights <= t.
 * Returns a label per point (0-based, in order of first appearance).
 */
export function flatClusters(Z: [number, number, number][], n: number, t: number): Int32Array {
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  // max merge height inside each current cluster (scipy's monocrit "MD"), by slot
  const md = new Float64Array(n);
  for (const [x, y, h] of Z) {
    const m = Math.max(h, md[x], md[y]);
    md[y] = m;
    if (m <= t) parent[find(x)] = find(y);
  }
  const labels = new Int32Array(n);
  const map = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!map.has(r)) map.set(r, map.size);
    labels[i] = map.get(r)!;
  }
  return labels;
}

export interface Group {
  members: number[];
  medoid: number;
  spread: number;
  name: string;
}

/** Average-linkage groups at threshold; small groups become ungrouped. */
export function cluster(ps: PoseSet, D: Float64Array, threshold: number, minSize: number): { groups: Group[]; ungrouped: number[] } {
  const n = ps.ids.length;
  if (n === 0) return { groups: [], ungrouped: [] };
  const labels = n === 1 ? new Int32Array([0]) : flatClusters(averageLinkage(D, n), n, threshold);
  const byLabel = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (!byLabel.has(l)) byLabel.set(l, []);
    byLabel.get(l)!.push(i);
  }
  const groups: Group[] = [];
  const ungrouped: number[] = [];
  for (const idx of byLabel.values()) {
    const members = idx.map((i) => ps.ids[i]);
    if (idx.length < minSize) {
      ungrouped.push(...members);
      continue;
    }
    const rowBuf = new Float64Array(idx.length);
    let best = 0;
    let bestSum = Infinity;
    idx.forEach((i, r) => {
      for (let c = 0; c < idx.length; c++) rowBuf[c] = D[i * n + idx[c]];
      const s = npSum(rowBuf);
      if (s < bestSum) {
        bestSum = s;
        best = r;
      }
    });
    const medoidIdx = idx[best];
    for (let c = 0; c < idx.length; c++) rowBuf[c] = D[medoidIdx * n + idx[c]];
    groups.push({ members, medoid: ps.ids[medoidIdx], spread: npSum(rowBuf) / idx.length, name: "" });
  }
  groups.sort((a, b) => b.members.length - a.members.length || a.medoid - b.medoid);
  return { groups, ungrouped };
}

/** Automatic groups stay unlabeled. */
export function suggestNames(groups: Group[]): void {
  groups.forEach((g, i) => (g.name = `Group ${i + 1}`));
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

export async function preview(threshold: number, minSize: number, samples = 6) {
  const { ps, D } = await cachedMatrix();
  const { groups, ungrouped } = cluster(ps, D, threshold, minSize);
  suggestNames(groups);
  const noBody = db.count("photos", (p) => p.landmarks_status !== "ok");
  const out = groups.map((g) => {
    const rest = g.members.filter((pid) => pid !== g.medoid);
    const step = Math.max(1, Math.floor(rest.length / Math.max(1, samples - 1)));
    const pick = [g.medoid, ...rest.filter((_, i) => i % step === 0).slice(0, samples - 1)];
    return {
      name: g.name,
      size: g.members.length,
      medoid_photo_id: g.medoid,
      spread: round3(g.spread),
      thumb_url: apiPath(`/photos/${g.medoid}/thumb`),
      sample_urls: pick.map((pid) => apiPath(`/photos/${pid}/thumb`)),
    };
  });
  return { threshold, min_size: minSize, photos: ps.ids.length, groups: out, ungrouped: ungrouped.length, without_body: noBody };
}

function newCategory(fields: Partial<PoseCategoryRow> & { name: string }): PoseCategoryRow {
  return db.insert("categories", {
    sort_order: 0,
    reference_photo_id: null,
    anchor_mode: "auto",
    scale_basis: "torso",
    rotation_basis: "torso",
    align_method: "joints",
    normalize_facing: false,
    framing_zoom: 1.0,
    framing_dx: 0.0,
    framing_dy: 0.0,
    rule_key: null,
    created_at: now(),
    ...fields,
  });
}

/** The catch-all category (rule_key "other"), shown as "Ungrouped". */
export function ungroupedCategory(): PoseCategoryRow {
  let c = db.first("categories", (r) => r.rule_key === "other");
  if (!c) c = newCategory({ name: UNGROUPED, rule_key: "other", sort_order: 10_000 });
  else if (c.name === "Other") c.name = UNGROUPED;
  c.sort_order = 10_000;
  c.reference_photo_id = null;
  db.put("categories", c);
  return c;
}

/**
 * Replace pose categories with discovered groups. (The desktop backs up its database file
 * first; the browser keeps no copy: use Settings → Backup beforehand to be able to go back.)
 */
export async function apply(threshold: number, minSize: number, ctx?: JobContext) {
  const { ps, D } = await cachedMatrix(ctx);
  const { groups, ungrouped } = cluster(ps, D, threshold, minSize);
  suggestNames(groups);
  const old = new Map(db.all("categories").map((c) => [c.id, c]));
  const manual = new Map<number, string>();
  for (const photo of db.where("photos", (p) => p.pose_source === "manual"))
    if (photo.pose_category_id !== null && old.has(photo.pose_category_id)) manual.set(photo.id, old.get(photo.pose_category_id)!.name);
  const other = ungroupedCategory();
  const taken = new Set([other.name]);
  const newIds = new Map<string, number>();
  for (const c of old.values()) {
    if (c.id !== other.id) {
      c.name = `__old_${c.id}__`;
      db.put("categories", c);
    }
  }
  groups.forEach((g, order) => {
    const name = !taken.has(g.name) ? g.name : `${g.name} (${order + 1})`;
    taken.add(name);
    const c = newCategory({ name, sort_order: order, reference_photo_id: g.medoid, align_method: "joints", anchor_mode: "auto", framing_zoom: DEFAULT_FRAMING_ZOOM });
    newIds.set(name, c.id);
    g.name = name;
  });
  const n = ps.ids.length;
  const index = new Map(ps.ids.map((pid, i) => [pid, i]));
  const groupOf = new Map<number, [number, number]>();
  for (const g of groups) {
    const mi = index.get(g.medoid)!;
    for (const pid of g.members) {
      const dist = D[index.get(pid)! * n + mi];
      groupOf.set(pid, [newIds.get(g.name)!, Math.max(0.0, 1.0 - dist / (2 * threshold))]);
    }
  }
  for (const photo of db.all("photos")) {
    const m = manual.get(photo.id);
    if (m !== undefined && newIds.has(m)) {
      photo.pose_category_id = newIds.get(m)!;
      photo.pose_confidence = 1.0;
    } else if (groupOf.has(photo.id)) {
      [photo.pose_category_id, photo.pose_confidence] = groupOf.get(photo.id)!;
      photo.pose_source = "group";
    } else {
      photo.pose_category_id = other.id;
      photo.pose_confidence = null;
      photo.pose_source = "group";
    }
    photo.pose_needs_review = false;
    photo.updated_at = now();
    db.put("photos", photo);
  }
  for (const c of old.values()) {
    if (c.id === other.id) continue;
    db.deleteWhere("labels", (r) => r.pose_category_id === c.id);
    db.deleteWhere("examples", (r) => r.pose_category_id === c.id);
    db.delete("categories", c.id);
  }
  for (const a of db.all("alignments")) {
    a.stale = true;
    a.method = "auto";
    db.put("alignments", a);
  }
  saveSettings({ grouping_active: true, grouping_threshold: threshold, grouping_min_size: minSize, pose_setup_done: true });
  clearCache();
  await db.flush();
  return {
    groups: groups.length,
    ungrouped: ungrouped.length,
    backup: null,
    message: `${groups.length} groups, ${ungrouped.length} photos ungrouped`,
  };
}

registerJob("group_poses", { lane: "cv", title: "Group photos by pose" }, async (ctx, params) => {
  if (!db.count("photos")) return { groups: 0, ungrouped: 0, message: "No photos to group" };
  const settings = loadSettings();
  const threshold = Number(params.threshold ?? (settings.grouping_threshold || DEFAULT_THRESHOLD));
  const minSize = Math.trunc(Number(params.min_size ?? (settings.grouping_min_size || DEFAULT_MIN_SIZE)));
  ctx.message("Comparing every photo with every other");
  const result = await apply(threshold, minSize, ctx);
  const { queueAbsCheck } = await import("./classify");
  queueAbsCheck(params);
  return { ...result };
});

/** Assign unplaced photos to the existing group they align with best. */
export async function assignNew(ids: number[] | null | undefined, ctx?: JobContext): Promise<{ grouped: number; ungrouped: number }> {
  const settings = loadSettings();
  const other = ungroupedCategory();
  const groups = db.where("categories", (c) => c.id !== other.id && !!c.reference_photo_id).sort((a, b) => a.id - b.id);
  const idSet = ids?.length ? new Set(ids) : null;
  const photos: PhotoRow[] = db
    .where("photos", (p) => {
      if (p.pose_source === "manual" || p.pose_source === "capture") return false;
      if (idSet) return idSet.has(p.id);
      return ["none", "rule", "knn"].includes(p.pose_source) || p.pose_category_id === null;
    })
    .sort((a, b) => a.id - b.id);
  if (!groups.length && photos.length) {
    await apply(settings.grouping_threshold, settings.grouping_min_size, ctx);
    return {
      grouped: photos.filter((p) => p.pose_category_id !== other.id).length,
      ungrouped: photos.filter((p) => p.pose_category_id === other.id).length,
    };
  }
  const refs = loadPoints(groups.map((c) => c.reference_photo_id!));
  const refCategory = new Map(refs.ids.map((pid) => [pid, groups.find((c) => c.reference_photo_id === pid)!.id]));
  const counts = { grouped: 0, ungrouped: 0 };
  const fwd = new Float64Array(refs.ids.length);
  const back = new Float64Array(1);
  for (const photo of photos) {
    if (ctx) await ctx.checkCancelled();
    let target = other.id;
    let confidence: number | null = null;
    if (refs.ids.length && photo.landmarks_status === "ok" && photo.person_status !== "not_me" && !photo.excluded) {
      const pose = loadPoints([photo.id]);
      if (pose.ids.length) {
        fitErrorsInto(pose, 0, refs, settings.rotation_clamp_deg, fwd);
        let bestJ = -1;
        let best = Infinity;
        for (let j = 0; j < refs.ids.length; j++) {
          fitErrorsInto(refs, j, pose, settings.rotation_clamp_deg, back);
          const d = (fwd[j] + back[0]) / 2 + viewPenalty(pose.face[0], pose.facing[0], refs.face[j], refs.facing[j]);
          if (d < best) {
            best = d;
            bestJ = j;
          }
        }
        if (bestJ >= 0 && best <= settings.grouping_threshold) {
          target = refCategory.get(refs.ids[bestJ])!;
          confidence = Math.max(0.0, 1.0 - best / (2 * settings.grouping_threshold));
        }
      }
    }
    photo.pose_category_id = target;
    photo.pose_confidence = confidence;
    photo.pose_source = "group";
    photo.pose_needs_review = false;
    photo.updated_at = now();
    db.put("photos", photo);
    counts[target !== other.id ? "grouped" : "ungrouped"]++;
  }
  return counts;
}

/** Move every photo from one group into another and delete the source group. */
export function merge(cid: number, into: number): number {
  if (cid === into) throw new RangeError("can't merge a group into itself");
  const source = db.get("categories", cid);
  const target = db.get("categories", into);
  if (!source || !target) throw new ReferenceError("group not found");
  if (source.rule_key === "other") throw new RangeError("Ungrouped can't be merged away");
  let count = 0;
  for (const photo of db.where("photos", (p) => p.pose_category_id === cid)) {
    photo.pose_category_id = into;
    photo.updated_at = now();
    db.put("photos", photo);
    const a = db.get("alignments", photo.id);
    if (a) {
      a.stale = true;
      db.put("alignments", a);
    }
    count++;
  }
  db.deleteWhere("labels", (r) => r.pose_category_id === cid);
  db.deleteWhere("examples", (r) => r.pose_category_id === cid);
  db.delete("categories", cid);
  return count;
}
