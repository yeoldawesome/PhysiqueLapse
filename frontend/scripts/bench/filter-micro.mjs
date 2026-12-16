/**
 * Physique-filter micro-benchmark (filter agent), against a dev server (modules are imported from src):
 *   node scripts/bench/filter-micro.mjs <dev url> <section> [n] [runs]
 * sections: floor | snap | upload | parity
 *   floor   raw primitives per photo: IDB read, decode, 512 resize, CLIP pass, pose
 *   snap    old Snapchat phase 2 (inline copy of the previous code) vs the new pipeline, positives and negatives
 *   upload  runIngestSession with filter_uploads off vs on
 *   parity  decisions/scores of the old path vs the new one on the same photos
 * Real photos come from ../data/originals (read only) via a Playwright route. Negatives are synthetic
 * (rendered in the page, never saved).
 */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [url, section = "floor", nArg = "24", runsArg = "3"] = process.argv.slice(2);
const N = Number(nArg);
const RUNS = Number(runsArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const mobile = process.env.PL_MOBILE === "1";
const browser = await chromium.launch({
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"],
});
const ctx = await browser.newContext(
  mobile
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1" }
    : {},
);
await ctx.route("**/__photo/*", (r) => {
  const f = decodeURIComponent(new URL(r.request().url()).pathname.split("/").pop());
  r.fulfill({ body: readFileSync(join(PHOTOS, f)), contentType: "image/jpeg" });
});
const page = await ctx.newPage();
page.on("console", (m) => {
  if (m.type() === "error" || m.text().startsWith("[bench]")) console.log("  [page]", m.text().slice(0, 300));
});
page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
await page.goto(url);
await page.waitForTimeout(1500);
const throttle = Number(process.env.PL_THROTTLE ?? 1);
if (throttle > 1) {
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
}

const res = await page.evaluate(
  async ({ picked, section, runs, base, mobile }) => {
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const R = (x) => Math.round(x * 10) / 10;
    const T = async (fn) => { const t = performance.now(); const r = await fn(); return [performance.now() - t, r]; };
    const [dbm, im, ing, IF, PF, clip, pose, st, rs] = await window.__plBench();
    await dbm.db.open();
    const { db, blobs } = dbm;
    const { loadSettings, saveSettings } = st;
    const { fromImageData } = rs;
    const { ZipReader } = { ZipReader: null };
    const settings = loadSettings();
    const sid = 9001;
    const key = (n) => `staging/${sid}/memories/${n}`;

    // ---- photos
    const files = [];
    for (const f of picked) {
      const b = await (await fetch(`/__photo/${f}`)).blob();
      files.push(new File([b], f, { type: "image/jpeg", lastModified: 1700000000000 }));
    }
    // synthetic negatives: scenery/texture/text-like images at photo size, JPEG encoded
    const negs = [];
    for (let i = 0; i < picked.length; i++) {
      const W = 3024, H = 4032;
      const c = new OffscreenCanvas(W, H);
      const g = c.getContext("2d");
      const grad = g.createLinearGradient(0, 0, W, H);
      grad.addColorStop(0, `hsl(${(i * 47) % 360},60%,${30 + (i % 5) * 8}%)`);
      grad.addColorStop(1, `hsl(${(i * 83 + 120) % 360},50%,${60 - (i % 4) * 6}%)`);
      g.fillStyle = grad; g.fillRect(0, 0, W, H);
      for (let k = 0; k < 40; k++) {
        g.fillStyle = `hsla(${(i * 31 + k * 29) % 360},${40 + (k % 5) * 10}%,${30 + (k * 7) % 50}%,0.7)`;
        const x = ((k * 997 + i * 131) % W), y = ((k * 613 + i * 71) % H), r = 60 + ((k * 53) % 400);
        if (k % 3 === 0) g.fillRect(x, y, r * 2, r); else { g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); }
      }
      g.fillStyle = "#111"; g.font = "bold 90px sans-serif";
      for (let k = 0; k < 14; k++) g.fillText(`Invoice ${i}-${k} total due 0${k}.00 USD`, 120, 200 + k * 130);
      const b = await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
      negs.push(new File([b], `neg${i}.jpg`, { type: "image/jpeg", lastModified: 1700000000000 }));
    }
    const stage = async (set) => {
      await blobs.deletePrefix(`staging/${sid}/`);
      for (const f of set) await blobs.put(key(f.name), f);
    };
    const reset = async () => {
      for (const p of db.all("photos")) await ing.deletePhoto(p, { remember: false });
      db.deleteWhere("candidates", () => true);
      db.deleteWhere("import_sessions", () => true);
      await db.flush();
    };
    const fakeCtx = { jobId: 1, params: {}, progress() {}, message() {}, cancelled: false, checkCancelled: async () => {} };
    const out = { n: files.length, mobile, batch: IF.FILTER_BATCH };

    // ---- warm-up (model loading excluded from timings, reported once)
    {
      const p = await IF.preparePhoto(files[0]);
      const [tl] = await T(() => IF.scorePrepared([p], settings));
      out.warmup_ms = R(tl);
      IF.closePrepared(p);
    }

    // ---- old Snapchat phase 2 (copy of the previous code): per-batch decode to 512, CLIP, pose; accepted re-read+decode in ingestFile
    const oldPhase2 = async (cands, index) => {
      const bs = mobile ? 8 : 32;
      const decisions = new Map();
      for (let i = 0; i < cands.length; i += bs) {
        const batch = cands.slice(i, i + bs);
        const imgs = [];
        for (const c of batch) {
          const blob = await blobs.get(c.file_path);
          const bmp = await im.decode(blob);
          imgs.push({ c, canvas: im.resizeLongSide(bmp, 512) });
          bmp.close();
        }
        const rasters = imgs.map(({ canvas }) => fromImageData(im.getImageData(canvas)));
        const clips = await clip.positiveProbability(rasters, settings.clip_positive_prompts, settings.clip_negative_prompts);
        for (let k = 0; k < imgs.length; k++) {
          const { c, canvas } = imgs[k];
          let ps = null;
          if (clips[k] >= settings.filter_pose_gate) {
            const { poses } = await pose.detectPoses(canvas, { numPoses: 2 });
            ps = PF.poseScore(poses, canvas.height);
          }
          c.clip_score = Math.round(clips[k] * 10000) / 10000; c.pose_score = ps; c.score = PF.combine(clips[k], ps, settings);
          c.decision = PF.decide(c.score, settings);
        }
        for (const c of batch) db.put("candidates", c);
        for (const c of batch) {
          decisions.set(c.file_name, [c.decision, c.clip_score, c.pose_score, c.score]);
          if (c.decision !== "auto_accept") continue;
          const blob = await blobs.get(c.file_path);
          await ing.ingestFile(blob, { name: c.file_name, source: "snapchat", sessionId: sid, fileKey: c.file_path, snapchatDate: null, index, settings });
        }
      }
      return decisions;
    };
    const newPhase2 = async (cands, index) => {
      const decisions = new Map();
      await IF.filterStream(cands, {
        settings,
        sha: (c) => c.sha256,
        load: (c) => blobs.get(c.file_path),
        consume: async (batch, prepared, scores) => {
          batch.forEach((c, i) => {
            const r = scores[i];
            c.clip_score = Math.round(r.clip * 10000) / 10000; c.pose_score = r.pose; c.score = r.score; c.decision = r.decision;
            db.put("candidates", c);
            decisions.set(c.file_name, [c.decision, c.clip_score, c.pose_score, c.score]);
          });
          for (let i = 0; i < batch.length; i++) {
            const c = batch[i];
            if (c.decision !== "auto_accept") continue;
            const p = prepared[i];
            const blob = await blobs.get(c.file_path);
            await ing.ingestFile(blob, { name: c.file_name, source: "snapchat", sessionId: sid, fileKey: c.file_path, snapchatDate: null, index, settings, sha256: p.sha256, bytes: p.bytes, bitmap: p.bitmap });
          }
        },
      });
      return decisions;
    };
    const mkCands = async (set) => {
      const cs = [];
      for (const f of set) {
        const sha = await im.sha256Hex(f);
        cs.push(db.insert("candidates", { session_id: sid, file_path: key(f.name), file_name: f.name, sha256: sha, phash: null, source_date: null, date_source: "filename", media_type: "image", clip_score: null, pose_score: null, score: null, decision: "pending", decided_by: "auto", prev_decision: null, photo_id: null, duplicate_of_photo_id: null, error: null, created_at: dbm.now(), decided_at: null }));
      }
      return cs;
    };
    const sets = { pos: files, neg: negs };

    if (section === "floor") {
      const col = {};
      const add = (k, v) => (col[k] ??= []).push(v);
      await stage(files);
      const rasters = [];
      const canvases = [];
      for (const f of files) {
        add("idb.get", (await T(() => blobs.get(key(f.name))))[0]);
        add("blob.arrayBuffer", (await T(() => f.arrayBuffer()))[0]);
        const [d, bmp] = await T(() => im.decode(f));
        add("decode.full", d);
        const [r, cv] = await T(() => im.resizeLongSide(bmp, 512));
        add("resize512", r);
        const [g, id] = await T(() => im.getImageData(cv));
        add("getImageData", g);
        bmp.close();
        canvases.push(cv); rasters.push(fromImageData(id));
      }
      const feats = [];
      for (let i = 0; i < rasters.length; i += 8) {
        const b = rasters.slice(i, i + 8);
        const [t, c] = await T(() => clip.positiveProbability(b, settings.clip_positive_prompts, settings.clip_negative_prompts));
        for (let k = 0; k < b.length; k++) add("clip.perImage", t / b.length);
        feats.push(...c);
      }
      for (let i = 0; i < canvases.length; i++) add("pose.perImage", (await T(() => pose.detectPoses(canvases[i], { numPoses: 2 })))[0]);
      out.medians = Object.fromEntries(Object.entries(col).map(([k, v]) => [k, R(med(v))]));
      out.means = Object.fromEntries(Object.entries(col).map(([k, v]) => [k, R(v.reduce((a, b) => a + b, 0) / v.length)]));
      out.clips = feats.map((x) => Math.round(x * 1000) / 1000);
      out.pose_delegate = pose.poseDelegate();
    }

    if (section === "snap" || section === "parity") {
      out.runs = {};
      const par = {};
      for (const [name, set] of Object.entries(sets)) {
        for (const variant of ["old", "new"]) {
          const ms = [];
          let dec;
          for (let r = 0; r < runs; r++) {
            await reset(); await stage(set);
            const cands = await mkCands(set);
            const index = ing.loadIngestIndex();
            IF.filterStats.photos = 0; IF.filterStats.poseRun = 0; IF.filterStats.poseSkippedDecisive = 0; IF.filterStats.belowGate = 0;
            window.__plPerf.reset();
            const [t, d] = await T(() => (variant === "old" ? oldPhase2(cands, index) : newPhase2(cands, index)));
            ms.push(t / set.length);
            dec = d;
            if (r === runs - 1) out[`stages_${name}_${variant}`] = Object.fromEntries(Object.entries(window.__plPerf.snapshot()).filter(([k]) => /decode|clip|pose|filter|idb|phash|encode|resize|sha|exif/.test(k)).map(([k, v]) => [k, `${v.n}x avg ${R(v.avg)} sum ${R(v.ms)}`]));
            if (variant === "new" && r === runs - 1) out[`stats_${name}`] = { ...IF.filterStats };
          }
          out.runs[`${name}.${variant}.ms_per_photo`] = ms.map(R);
          out.runs[`${name}.${variant}.median`] = R(med(ms));
          par[`${name}.${variant}`] = [...dec.entries()];
        }
        const a = par[`${name}.old`], b = par[`${name}.new`];
        out[`parity_${name}`] = { same_decisions: a.every(([n, v], i) => b[i][0] === n && b[i][1][0] === v[0]), same_clip: a.every(([, v], i) => b[i][1][1] === v[1]), same_pose_score: a.every(([, v], i) => b[i][1][2] === v[2]), same_score: a.every(([, v], i) => b[i][1][3] === v[3]), counts: a.reduce((m, [, v]) => ((m[v[0]] = (m[v[0]] ?? 0) + 1), m), {}), diffs: a.filter(([, v], i) => b[i][1][0] !== v[0] || b[i][1][3] !== v[3]).map(([n, v], i) => [n, v, b[i][1]]).slice(0, 5) };
      }
    }

    if (section === "upload") {
      out.runs = {};
      for (const [name, set] of Object.entries(sets)) {
        for (const filt of [false, true]) {
          const ms = [];
          for (let r = 0; r < runs; r++) {
            await reset(); await stage(set);
            saveSettings({ filter_uploads: filt });
            const sess = db.insert("import_sessions", { kind: "upload", root_path: null, status: "queued", counts: {}, options: {}, job_id: null, created_at: dbm.now(), finished_at: null });
            const fl = set.map((f) => ({ key: key(f.name), name: f.name, mtimeMs: f.lastModified }));
            IF.filterStats.photos = 0; IF.filterStats.poseRun = 0; IF.filterStats.poseSkippedDecisive = 0; IF.filterStats.belowGate = 0;
            window.__plPerf.reset();
            const [t, result] = await T(() => ing.runIngestSession(fakeCtx, sess.id, fl, "upload"));
            ms.push(t / set.length);
            if (r === runs - 1) {
              out[`counts_${name}_${filt ? "on" : "off"}`] = result.counts;
              out[`msg_${name}_${filt ? "on" : "off"}`] = result.message;
              out[`stages_${name}_${filt ? "on" : "off"}`] = Object.fromEntries(Object.entries(window.__plPerf.snapshot()).filter(([k]) => /decode|clip|pose|filter|idb|phash|encode|resize|sha|exif/.test(k)).map(([k, v]) => [k, `${v.n}x avg ${R(v.avg)} sum ${R(v.ms)}`]));
              out[`cands_${name}_${filt ? "on" : "off"}`] = db.all("candidates").reduce((m, c) => ((m[c.decision] = (m[c.decision] ?? 0) + 1), m), {});
              out[`stagedLeft_${name}_${filt ? "on" : "off"}`] = (await blobs.keys(`staging/${sid}/`)).length;
            }
          }
          out.runs[`${name}.filter_${filt ? "on" : "off"}.ms_per_photo`] = ms.map(R);
          out.runs[`${name}.filter_${filt ? "on" : "off"}.median`] = R(med(ms));
        }
      }
      saveSettings({ filter_uploads: true });
    }
    await reset();
    await blobs.deletePrefix(`staging/${sid}/`);
    return out;
  },
  { picked, section, runs: RUNS, base: "/PhysiqueLapse/src/web/", mobile },
);
console.log(JSON.stringify(res, null, 1));
await browser.close();
