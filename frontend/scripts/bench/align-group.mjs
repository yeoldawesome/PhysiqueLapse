/**
 * Micro-benchmark: grouping / classification / alignment-solve at n = 30, 1221 (real library), 3000 (resampled+jitter).
 *   node scripts/bench/align-group.mjs <dataDir> <photos.json> --url http://127.0.0.1:4286/PhysiqueLapse/ --out file.json [--ref ref.json]
 * photos.json = [[id, flip, original_path, w, h, taken_at], ...] exported read-only from the sqlite DB.
 * Needs a dev server (modules imported as src/web/...). With --ref compares groups/D/Z with an earlier output.
 */
import { chromium } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const [dataDir, photosFile] = args;
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const URL = opt("--url", "http://127.0.0.1:4286/PhysiqueLapse/manifest.webmanifest"); // static file: no vite client, so no HMR reloads from other agents edits
const out = opt("--out", "align-group-out.json");
const ref = opt("--ref", null);
const REPEAT = Number(opt("--repeat", 3));
const CLAMP = Number(opt("--clamp", 45));
const rows = JSON.parse(readFileSync(photosFile, "utf8"));
const entries = rows.map(([id, flip]) => ({
  id, flip: !!flip,
  data: JSON.parse(readFileSync(join(dataDir, "derived", "landmarks", `${id}.json`), "utf8")),
}));

const browser = await chromium.launch();
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("[page]", m.text()); });
await page.goto(URL);


const res = await page.evaluate(async ({ entries, REPEAT, CLAMP }) => {
  const base = "/PhysiqueLapse/src/web/";
  const G = await import(`${base}services/grouping.ts`);
  const A = await import(`${base}services/align.ts`);
  const L = await import(`${base}services/landmarks.ts`);
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const toPts = (e) => L.pointsDict(L.applyFlip(e.data, e.flip));
  const full = entries.filter((e) => e.data.detected).map((e) => [e.id, toPts(e)]);
  // deterministic PRNG
  let seed = 12345; const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const make = (n) => {
    if (n <= full.length) return full.slice(0, n);
    const out = [...full];
    let id = 1_000_000;
    while (out.length < n) {
      const [, src] = full[Math.floor(rnd() * full.length)];
      const p = {};
      for (const k of Object.keys(src)) p[k] = { ...src[k], x_px: src[k].x_px + gauss() * 8, y_px: src[k].y_px + gauss() * 8 };
      out.push([id++, p]);
    }
    return out;
  };
  const results = {};
  const clamp = CLAMP;
  for (const n of [30, 1221, 3000]) {
    const ents = make(n);
    const r = { n };
    let ps;
    r.poseSet = [];
    for (let k = 0; k < REPEAT; k++) { const t = performance.now(); ps = G.poseSetFrom(ents); r.poseSet.push(performance.now() - t); }
    let D;
    r.distance = [];
    for (let k = 0; k < REPEAT; k++) { const t = performance.now(); D = await G.distanceMatrix(ps, clamp); r.distance.push(performance.now() - t); }
    r.distanceSingle = [];
    let Ds;
    for (let k = 0; k < REPEAT; k++) { const t = performance.now(); Ds = await G.distanceMatrixSingle(ps, clamp); r.distanceSingle.push(performance.now() - t); }
    if (G.distanceMatrixReference) {
      r.distanceReference = [];
      let Dr;
      for (let k = 0; k < Math.min(REPEAT, 2); k++) { const t = performance.now(); Dr = G.distanceMatrixReference(ps, clamp); r.distanceReference.push(performance.now() - t); }
      const bits = (a) => new BigUint64Array(a.buffer, a.byteOffset, a.length);
      const A1 = bits(D), A2 = bits(Dr), A3 = bits(Ds);
      let bad = 0, bad2 = 0; for (let i = 0; i < A1.length; i++) { if (A1[i] !== A2[i]) bad++; if (A3[i] !== A2[i]) bad2++; }
      r.bitDiffParallelVsReference = bad; r.bitDiffSingleVsReference = bad2;
    }
    let Z;
    r.linkage = [];
    for (let k = 0; k < REPEAT; k++) { const t = performance.now(); Z = G.averageLinkage(D, ps.ids.length); r.linkage.push(performance.now() - t); }
    // floor pieces: the three transcendentals per pair alone, and a bare copy of the n^2 matrix
    r.transcendental = [];
    for (let k = 0; k < REPEAT; k++) { const pairs = (n * (n - 1)) / 2; let acc = 0; const t = performance.now(); for (let p = 0; p < pairs; p++) { const th = ((p % 1000) - 500) * 1e-4; const tt = Math.atan2(th, 0.7 + (p % 7) * 0.01); acc += tt + Math.cos(th) + Math.sin(th); } r.transcendental.push(performance.now() - t); r.acc = acc; }
    r.linkageRef = [];
    if (G.averageLinkageReference) for (let k = 0; k < REPEAT; k++) { const t = performance.now(); G.averageLinkageReference(D, ps.ids.length); r.linkageRef.push(performance.now() - t); }
    r.clusterTotal = []; // flatClusters + group assembly + medoids (includes linkage)
    let cl;
    for (let k = 0; k < REPEAT; k++) { const t = performance.now(); cl = G.cluster(ps, D, 0.162, 20); r.clusterTotal.push(performance.now() - t); }
    // classification of new photos against refs (medoids of the groups): the assignNew inner loop
    const refIdx = cl.groups.map((g) => g.medoid);
    const refs = G.poseSetFrom(ents.filter(([id]) => refIdx.includes(id)));
    const nNew = Math.min(200, ps.ids.length);
    r.classifyPerPhoto = [];
    const fwd = new Float64Array(refs.ids.length), back = new Float64Array(1);
    const assignments = [];
    for (let k = 0; k < REPEAT; k++) {
      const t = performance.now();
      assignments.length = 0;
      for (let i = 0; i < nNew; i++) {
        const pose = G.poseSetFrom([ents[i]]);
        G.fitErrorsInto(pose, 0, refs, clamp, fwd);
        let best = Infinity, bj = -1;
        for (let j = 0; j < refs.ids.length; j++) {
          G.fitErrorsInto(refs, j, pose, clamp, back);
          const d = (fwd[j] + back[0]) / 2;
          if (d < best) { best = d; bj = j; }
        }
        assignments.push(bj, +best.toFixed(9));
      }
      r.classifyPerPhoto.push((performance.now() - t) / nNew);
    }
    r.groups = cl.groups.map((g) => g.members.length);
    r.ungrouped = cl.ungrouped.length;
    // parity artefacts
    let sumD = 0; for (let i = 0; i < D.length; i++) sumD += D[i];
    r.sumD = sumD;
    r.Z = Z.map((z) => z.join(","));
    r.members = cl.groups.map((g) => g.members.join(","));
    r.medoids = cl.groups.map((g) => g.medoid);
    r.spreads = cl.groups.map((g) => g.spread);
    r.assign = assignments.slice();
    results[n] = r;
  }
  // alignment solve (Umeyama): per photo
  const cat = { align_method: "joints", rotation_basis: "torso", scale_basis: "torso", anchor_mode: "auto", framing_zoom: 0.25, framing_dx: 0, framing_dy: 0 };
  const e0 = entries[0];
  const target = A.makeTarget(toPts(e0), e0.data.image_w, e0.data.image_h, cat, 1080, 1350);
  const all = entries.map(toPts);
  const tr = [];
  const solveT = [];
  for (let k = 0; k < REPEAT; k++) {
    tr.length = 0;
    const t = performance.now();
    for (const p of all) { const [t1, f] = A.solve(p, target, cat, clamp); tr.push([t1.scale, t1.rotation_deg, t1.tx, t1.ty]); }
    solveT.push((performance.now() - t) / all.length);
  }
  results.solve = { perPhotoMs: solveT, transforms: tr.flat() };
  return results;
}, { entries, REPEAT, CLAMP });
await browser.close();

const summary = {};
for (const [k, r] of Object.entries(res)) {
  if (k === "solve") { summary.solve_ms_per_photo = med(r.perPhotoMs); continue; }
  summary[k] = { poseSet: med(r.poseSet), distance: med(r.distance), transcendentalFloor: r.transcendental ? med(r.transcendental) : undefined, distanceSingle: r.distanceSingle ? med(r.distanceSingle) : undefined, distanceReference: r.distanceReference ? med(r.distanceReference) : undefined, bitDiffVsRef: r.bitDiffParallelVsReference, bitDiffSingleVsRef: r.bitDiffSingleVsReference, linkage: med(r.linkage), linkageRef: r.linkageRef.length ? med(r.linkageRef) : undefined, clusterTotal: med(r.clusterTotal), classify_ms_per_photo: med(r.classifyPerPhoto), groups: r.groups.length, ungrouped: r.ungrouped };
}
function med(a) { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(3); }
console.log(JSON.stringify(summary, null, 1));
writeFileSync(out, JSON.stringify(res));
if (ref) {
  const R = JSON.parse(readFileSync(ref, "utf8"));
  for (const n of ["30", "1221", "3000"]) {
    const a = res[n], b = R[n];
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    let maxD = Math.abs(a.sumD - b.sumD);
    console.log(`n=${n}: Z identical=${same(a.Z, b.Z)} members identical=${same(a.members, b.members)} medoids=${same(a.medoids, b.medoids)} spreads=${same(a.spreads, b.spreads)} assign=${same(a.assign, b.assign)} |sumD diff|=${maxD}`);
  }
  let md = 0; for (let i = 0; i < res.solve.transforms.length; i++) md = Math.max(md, Math.abs(res.solve.transforms[i] - R.solve.transforms[i]));
  console.log("solve max transform diff", md);
}
