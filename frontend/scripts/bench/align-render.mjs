/**
 * Micro-benchmark of the aligned-frame render (decode -> warp -> JPEG q.92 -> IDB put).
 *   node scripts/bench/align-render.mjs <dataDir> <sel.json> --url http://127.0.0.1:4286/PhysiqueLapse/ [--out file.json]
 * sel.json = [[photo_id, flip, original_path, w, h, scale, rot_deg, tx, ty], ...] (real transforms from the desktop DB).
 * Compares services/align.ts renderAligned (current code) with an embedded copy of the ORIGINAL implementation
 * (decode full -> imaging.warpAffine -> toJpeg) for time and pixels, and measures the floor
 * (one decode at needed size + one drawImage with transform + one JPEG encode).
 */
import { chromium } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const [dataDir, selFile] = args;
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const URL = opt("--url", "http://127.0.0.1:4286/PhysiqueLapse/manifest.webmanifest"); // static file: no vite client, so no HMR reloads from other agents edits
const out = opt("--out", null);
const REPEAT = Number(opt("--repeat", 3));
const sel = JSON.parse(readFileSync(selFile, "utf8"));
const files = sel.map((r) => ({ id: r[0], flip: !!r[1], w: r[3], h: r[4], tr: r.slice(5), b64: readFileSync(join(dataDir, r[2])).toString("base64") }));

const browser = await chromium.launch();
const page = await browser.newPage();
page.on("console", (m) => { if (m.type() === "error") console.log("[page]", m.text()); });
await page.goto(URL);

const res = await page.evaluate(async ({ files, REPEAT }) => {
  const base = "/PhysiqueLapse/src/web/";
  const { db, blobs } = await import(`${base}db.ts`);
  await db.open();
  const A = await import(`${base}services/align.ts`);
  const I = await import(`${base}imaging.ts`);
  const { RenderPool } = await import(`${base}services/render_pool.ts`);
  const P = await import(`${base}services/pose.ts`);
  const W = 1080, H = 1350;
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  for (const f of files) {
    const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
    await blobs.put(`original/${f.id}`, new Blob([bytes], { type: "image/jpeg" }));
    f.size = bytes.length;
    delete f.b64;
  }
  const mat = (f) => {
    const tr = new A.Transform(f.tr[0], f.tr[1], f.tr[2], f.tr[3]);
    return { photo: { id: f.id, flip_horizontal: f.flip }, tr };
  };
  // the original implementation, verbatim except it returns the blob
  const oldRender = async (photo, tr) => {
    const bmp = await P.decodePhoto(photo.id);
    try {
      let M = tr.matrix();
      if (photo.flip_horizontal) { const [a, b, tx, c, d, ty] = M; M = [-a, b, tx + a * bmp.width, -c, d, ty + c * bmp.width]; }
      const o = I.warpAffine(bmp, M, W, H, { bg: "rgb(24,24,27)" });
      const jpg = await I.toJpeg(o, 0.92);
      o.width = 1;
      return jpg;
    } finally { bmp.close(); }
  };
  const time = async (fn) => { const t = performance.now(); await fn(); return performance.now() - t; };
  const R = { n: files.length };
  // warm up
  for (const f of files.slice(0, 3)) { const { photo, tr } = mat(f); await oldRender(photo, tr); await A.renderAligned(photo, tr, W, H); }
  // phases of the old path
  R.decode = []; R.warp = []; R.encode = []; R.put = []; R.old = []; R.cur = []; R.floorDecode = []; R.floorDraw = []; R.floorEnc = []; R.floor = [];
  const oldBlobs = new Map();
  for (let rep = 0; rep < REPEAT; rep++) {
    for (const f of files) {
      const { photo, tr } = mat(f);
      let t0 = performance.now();
      const orig = await blobs.get(`original/${f.id}`);
      const t1 = performance.now();
      const bmp = await I.decode(orig);
      const t2 = performance.now();
      let M = tr.matrix();
      if (photo.flip_horizontal) { const [a, b, tx, c, d, ty] = M; M = [-a, b, tx + a * bmp.width, -c, d, ty + c * bmp.width]; }
      const o = I.warpAffine(bmp, M, W, H, { bg: "rgb(24,24,27)" });
      const t3 = performance.now();
      const jpg = await I.toJpeg(o, 0.92);
      const t4 = performance.now();
      await blobs.put(`tmp/${f.id}`, jpg);
      const t5 = performance.now();
      bmp.close();
      R.get = R.get || []; R.get.push(t1 - t0);
      R.decode.push(t2 - t1); R.warp.push(t3 - t2); R.encode.push(t4 - t3); R.put.push(t5 - t4);
      R.old.push(await time(async () => { oldBlobs.set(f.id, await oldRender(photo, tr)); }) + (t5 - t4) + (t1 - t0));
      R.cur.push(await time(() => A.renderAligned(photo, tr, W, H)));
      // floor: one decode at the needed size + one drawImage with transform + one JPEG encode
      const s = Math.sqrt(Math.abs(tr.scale * tr.scale));
      const tf0 = performance.now();
      const fb = await createImageBitmap(orig, { imageOrientation: "from-image", resizeWidth: Math.max(1, Math.round(f.w * Math.min(1, s))), resizeHeight: Math.max(1, Math.round(f.h * Math.min(1, s))), resizeQuality: "high" });
      const tf1 = performance.now();
      const c = new OffscreenCanvas(W, H); const g = c.getContext("2d");
      g.fillStyle = "rgb(24,24,27)"; g.fillRect(0, 0, W, H);
      const m = tr.matrix(); const k = f.w / fb.width;
      g.setTransform(m[0] * k, m[3] * k, m[1] * k, m[4] * k, m[2], m[5]);
      g.drawImage(fb, 0, 0);
      const tf2 = performance.now();
      await c.convertToBlob({ type: "image/jpeg", quality: 0.92 });
      const tf3 = performance.now();
      fb.close();
      R.floorDecode.push(tf1 - tf0); R.floorDraw.push(tf2 - tf1); R.floorEnc.push(tf3 - tf2); R.floor.push(tf3 - tf0);
    }
  }
  // pipelined throughput of the current renderAligned
  R.pipe = {};
  const Ks = [1, 2, 3, 4, 6];
  for (let round = 0; round < 3; round++) for (const K of (round % 2 ? [...Ks].reverse() : Ks)) {
    const t = performance.now();
    let next = 0;
    const worker = async () => { for (;;) { const i = next++; if (i >= files.length) return; const { photo, tr } = mat(files[i]); await A.renderAligned(photo, tr, W, H); } };
    await Promise.all(Array.from({ length: K }, worker));
    (R.pipe[K] = R.pipe[K] || []).push((performance.now() - t) / files.length);
  }
  for (const K of Ks) R.pipe[K] = +med(R.pipe[K]).toFixed(1);
  // worker pool throughput (what the align_photos job uses): lanes = workers + 1
  R.poolRun = {};
  for (let round = 0; round < 3; round++) for (const K of (round % 2 ? [4, 2, 1] : [1, 2, 4])) {
    const pool = RenderPool.create(K);
    // warm the workers
    await Promise.all(files.slice(0, K).map((f) => { const { photo, tr } = mat(f); return A.renderAligned(photo, tr, W, H, pool); }));
    const t = performance.now();
    let next = 0;
    const lane = async () => { for (;;) { const i = next++; if (i >= files.length) return; const { photo, tr } = mat(files[i]); await A.renderAligned(photo, tr, W, H, pool); } };
    await Promise.all(Array.from({ length: K + 1 }, lane));
    (R.poolRun[K] = R.poolRun[K] || []).push((performance.now() - t) / files.length);
    pool.dispose();
  }
  for (const K of [1, 2, 4]) R.poolRun[K] = +med(R.poolRun[K]).toFixed(1);
  {
    const pool = RenderPool.create(2);
    for (const f of files) { const { photo, tr } = mat(f); await A.renderAligned(photo, tr, W, H, pool); }
    pool.dispose();
  }
  // pixel parity current vs original implementation
  const px = async (blob) => { const b = await createImageBitmap(blob); const c = new OffscreenCanvas(b.width, b.height); const g = c.getContext("2d"); g.drawImage(b, 0, 0); return g.getImageData(0, 0, b.width, b.height).data; };
  let maxd = 0, sumd = 0, cnt = 0, bad = 0, identical = 0, worstId = null;
  let sizeOld = 0, sizeNew = 0;
  const ppool = RenderPool.create(3);
  for (const f of files) {
    const { photo, tr } = mat(f);
    await A.renderAligned(photo, tr, W, H, ppool);
    const nb = await blobs.get(`aligned/${f.id}`);
    const ob = oldBlobs.get(f.id);
    sizeOld += ob.size; sizeNew += nb.size;
    const a = await px(ob), b = await px(nb);
    let fm = 0, same = true;
    for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); if (d) same = false; if (d > fm) fm = d; sumd += d; cnt++; if (d > 8) bad++; }
    if (same) identical++;
    if (fm > maxd) { maxd = fm; worstId = f.id; }
  }
  ppool.dispose();
  R.parity = { identicalFrames: identical, of: files.length, maxDiff: maxd, worstId, meanAbsDiff: sumd / cnt, fracOver8: bad / cnt, bytesOld: sizeOld, bytesNew: sizeNew };
  return R;
}, { files, REPEAT });
await browser.close();
const m = (a) => { const s = [...a].sort((x, y) => x - y); return +s[Math.floor(s.length / 2)].toFixed(2); };
const sum = { n: res.n };
for (const k of ["get", "decode", "warp", "encode", "put", "old", "cur", "floorDecode", "floorDraw", "floorEnc", "floor"]) sum[k + "_ms"] = m(res[k]);
sum.pipelined_ms_per_photo = res.pipe; sum.worker_pool_ms_per_photo = res.poolRun; sum.parity = res.parity;
console.log(JSON.stringify(sum, null, 1));
if (out) writeFileSync(out, JSON.stringify(sum));
