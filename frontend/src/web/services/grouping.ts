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
import { anchors, JOINT_FIT_WEIGHTS, npSum } from "./align";
import { loadForPhoto, pointsDict, VIS, type PointsDict } from "./landmarks";

export const JOINTS = Object.keys(JOINT_FIT_WEIGHTS);
const NJ = JOINTS.length; // 13
export const UPPER_BODY_POINTS = ["left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_wrist", "right_wrist"];
const UPPER_BODY_IDX = UPPER_BODY_POINTS.map((n) => JOINTS.indexOf(n));
const SHOULDER_IDX = ["left_shoulder", "right_shoulder"].map((n) => JOINTS.indexOf(n));
const GROUPING_WEIGHTS: Record<string, number> = { ...JOINT_FIT_WEIGHTS, left_hip: 0.2, right_hip: 0.2 };
const WEIGHTS = Float64Array.from(JOINTS.map((n) => GROUPING_WEIGHTS[n]));
export const UPPER_BODY_SCALE_FACTOR = 2.3;
export const FAR = 1.0;
export const FACE_PENALTY = 0.4;
export const FACING_WEIGHT = 0.6;
const FACE_POINTS = ["nose", "left_eye", "right_eye"];
export const UNGROUPED = "Ungrouped";
export const DEFAULT_THRESHOLD = 0.15;
export const DEFAULT_MIN_SIZE = 20;
export const DEFAULT_FRAMING_ZOOM = 0.25;

/** Photos' joints in flat typed arrays: pts[(i * NJ + k) * 2 + c], vis[i * NJ + k]. */
export interface PoseSet {
  ids: number[];
  pts: Float64Array;
  vis: Uint8Array;
  torso: Float64Array;
  face: Uint8Array;
  facing: Float64Array;
}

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

// ----------------------------------------------------------------------------- fit errors

const DEG2RAD = Math.PI / 180.0;

// scratch (no allocation per pair)
const wS = new Float64Array(NJ);
const sc0 = new Float64Array(NJ);
const sc1 = new Float64Array(NJ);
const dc0 = new Float64Array(NJ);
const dc1 = new Float64Array(NJ);
const tmp = new Float64Array(NJ);

/** numpy pairwise sum of 13 values: 8 partial sums combined as a tree, then the rest in order. */
function pw13(a: Float64Array): number {
  let res = a[0] + a[1] + (a[2] + a[3]) + (a[4] + a[5] + (a[6] + a[7]));
  res += a[8];
  res += a[9];
  res += a[10];
  res += a[11];
  res += a[12];
  return res;
}

/**
 * Upper-body-weighted fit error of photo `si` of `src` onto every photo of `dst` (in dst's
 * upper-body scale units), written to out[0..dst.n).
 */
export function fitErrorsInto(src: PoseSet, si: number, dst: PoseSet, clampDeg: number, out: Float64Array): void {
  const n = dst.ids.length;
  const sp = src.pts;
  const sv = src.vis;
  const dp = dst.pts;
  const dv = dst.vis;
  const so = si * NJ;
  const lim = clampDeg * DEG2RAD;
  for (let j = 0; j < n; j++) {
    const dO = j * NJ;
    let ub = 0;
    let sh = 0;
    for (let k = 0; k < NJ; k++) {
      const m = sv[so + k] & dv[dO + k];
      wS[k] = WEIGHTS[k] * m;
    }
    for (const k of UPPER_BODY_IDX) ub += sv[so + k] & dv[dO + k];
    for (const k of SHOULDER_IDX) sh += sv[so + k] & dv[dO + k];
    const total = pw13(wS);
    const torso = dst.torso[j];
    const ok = ub >= 3 && sh >= 1 && total > 0 && Number.isFinite(torso) && torso > 1e-6;
    const safe = total > 0 ? total : 1.0;
    // weighted means: sequential sums (numpy reduces the middle axis of (n, 13, 2) in order)
    let smx = 0, smy = 0, dmx = 0, dmy = 0;
    for (let k = 0; k < NJ; k++) {
      const w = wS[k];
      smx += w * sp[(so + k) * 2];
      smy += w * sp[(so + k) * 2 + 1];
      dmx += w * dp[(dO + k) * 2];
      dmy += w * dp[(dO + k) * 2 + 1];
    }
    smx /= safe;
    smy /= safe;
    dmx /= safe;
    dmy /= safe;
    for (let k = 0; k < NJ; k++) {
      sc0[k] = sp[(so + k) * 2] - smx;
      sc1[k] = sp[(so + k) * 2 + 1] - smy;
      dc0[k] = dp[(dO + k) * 2] - dmx;
      dc1[k] = dp[(dO + k) * 2 + 1] - dmy;
    }
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * dc0[k] + sc1[k] * dc1[k]);
    const a = pw13(tmp);
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * dc1[k] - sc1[k] * dc0[k]);
    const b = pw13(tmp);
    for (let k = 0; k < NJ; k++) tmp[k] = wS[k] * (sc0[k] * sc0[k] + sc1[k] * sc1[k]);
    const variance = pw13(tmp);
    let theta = Math.atan2(b, a);
    if (theta < -lim) theta = -lim;
    else if (theta > lim) theta = lim;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    for (let k = 0; k < NJ; k++) {
      const rx = c * sc0[k] - s * sc1[k];
      const ry = s * sc0[k] + c * sc1[k];
      tmp[k] = wS[k] * (rx * dc0[k] + ry * dc1[k]);
    }
    const scale = pw13(tmp) / (variance > 1e-9 ? variance : 1.0);
    for (let k = 0; k < NJ; k++) {
      const rx = c * sc0[k] - s * sc1[k];
      const ry = s * sc0[k] + c * sc1[k];
      const dx = scale * rx - dc0[k];
      const dy = scale * ry - dc1[k];
      tmp[k] = wS[k] * (dx * dx + dy * dy);
    }
    const err = Math.sqrt(pw13(tmp) / safe) / (ok ? torso : 1.0);
    out[j] = ok ? (err < FAR || Number.isNaN(err) ? err : FAR) : FAR;
  }
}

/** Extra distance between photo i and photo j for front/back and facing direction. */
function viewPenalty(faceI: number, facingI: number, faceJ: number, facingJ: number): number {
  const pen = faceJ !== faceI ? FACE_PENALTY : 0.0;
  const both = faceJ && faceI && Number.isFinite(facingJ) && Number.isFinite(facingI);
  return pen + (both ? FACING_WEIGHT * Math.abs(facingJ - facingI) : 0.0);
}

/**
 * Symmetric distances (n x n, row-major): the mean of fitting each photo onto the other plus
 * the view penalty, capped at FAR. `tick` is awaited after every row (yield to the UI / cancel).
 */
export async function distanceMatrix(ps: PoseSet, clampDeg: number, tick?: (row: number, n: number) => Promise<void> | void): Promise<Float64Array> {
  const n = ps.ids.length;
  const E = new Float64Array(n * n);
  const row = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    fitErrorsInto(ps, i, ps, clampDeg, row);
    E.set(row, i * n);
    if (tick) await tick(i, n);
  }
  // symmetrize in place (saves a second n x n matrix on phones)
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

/** scipy's condensed index of pair (i, j), i < j. */
const cidx = (n: number, i: number, j: number) => n * i - (i * (i + 1)) / 2 + (j - i - 1);

/**
 * Average-linkage merges by scipy's nearest-neighbour chain (same algorithm, same tie
 * handling). Returns merges [x, y, height] in the order found; x and y are the slots (lowest
 * original index of each side) as scipy records them before sorting.
 */
export function averageLinkage(D: Float64Array, n: number): [number, number, number][] {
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
  queueAbsCheck();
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
