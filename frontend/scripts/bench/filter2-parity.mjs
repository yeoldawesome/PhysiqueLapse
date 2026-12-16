/**
 * End-to-end web benchmark on real photos, through the real UI.
 *
 *   node scripts/bench/bench.mjs --mode upload|snapchat [--n 150] [--throttle 4] [--mobile] [--headed]
 *                                [--url http://127.0.0.1:4174/PhysiqueLapse/] [--photos ../data/originals]
 *                                [--label before] [--out results.json]
 *
 * Needs the web build served (npm run build:web && npm run preview:web), or PL_WEB_URL pointing at
 * a dev server. Each run uses a fresh browser profile (empty IndexedDB). The photo folder is only
 * read. The Snapchat zip is built in the OS temp folder and never committed.
 *
 * Prints: wall time per job type (from first-seen running to finished), and the summed time
 * inside each timed primitive (window.__plPerf, see src/web/perf.ts).
 */
import { chromium } from "@playwright/test";
import { zipSync } from "fflate";
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
    return acc;
  }, []),
);
const MODE = args.mode ?? "upload";
const N = Number(args.n ?? 150);
const URL = args.url ?? process.env.PL_WEB_URL ?? "http://127.0.0.1:4174/PhysiqueLapse/";
const PHOTOS = resolve(args.photos ?? join(import.meta.dirname, "..", "..", "..", "data", "originals"));
const THROTTLE = Number(args.throttle ?? 1);
const TIMEOUT_MS = Number(args.timeout ?? 30 * 60_000);

// ---------------------------------------------------------------- pick photos (evenly spaced, deterministic)
const all = readdirSync(PHOTOS)
  .filter((f) => /\.(jpe?g|png)$/i.test(f))
  .sort();
const step = all.length / Math.min(N, all.length);
const picked = Array.from({ length: Math.min(N, all.length) }, (_, i) => all[Math.floor(i * step)]);
const bytes = picked.reduce((s, f) => s + statSync(join(PHOTOS, f)).size, 0);

const tmp = join(tmpdir(), "pl-bench");
mkdirSync(tmp, { recursive: true });

/** A Snapchat-style export: memories/<date>_<name>, json/memories_history.json, deflated like Snapchat's. */
function buildSnapZip() {
  const path = join(tmp, `snapchat-${picked.length}.zip`);
  if (existsSync(path)) return path;
  const files = {};
  const meta = [];
  picked.forEach((f, i) => {
    const d = new Date(Date.UTC(2023, 0, 1) + i * 86400_000);
    const day = d.toISOString().slice(0, 10);
    files[`memories/${day}_${f}`] = [readFileSync(join(PHOTOS, f)), { level: 6 }];
    meta.push({ Date: `${day} 12:00:00 UTC`, "Media Type": "Image", Location: "" });
  });
  files["json/memories_history.json"] = new TextEncoder().encode(JSON.stringify({ "Saved Media": meta }));
  writeFileSync(path, zipSync(files));
  return path;
}

// ---------------------------------------------------------------- browser
const mobile = !!args.mobile;
const browser = await chromium.launch({
  ...(args.channel ? { channel: args.channel } : {}), // --channel chrome: the installed Chrome (real WebGPU)
  headless: !args.headed,
  args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"],
});
const context = await browser.newContext(
  mobile
    ? {
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      }
    : { viewport: { width: 1280, height: 900 } },
);
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
  if (args.verbose) console.log("  [page]", m.text());
});
if (THROTTLE > 1) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
}

await page.goto(URL + "import");
await page.waitForFunction(() => typeof window.__plPerf?.jobs === "function", null, { timeout: 120_000 });
const gl = await page.evaluate(() => {
  const c = document.createElement("canvas").getContext("webgl2");
  const ext = c?.getExtension("WEBGL_debug_renderer_info");
  return {
    webgl: c ? c.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : c.RENDERER) : "none",
    webgpu: !!navigator.gpu,
    cores: navigator.hardwareConcurrency,
    isolated: crossOriginIsolated,
  };
});
// first-run tutorial: close it (marks it seen)
const tut = page.locator('[role=dialog][aria-label="Tutorial"]');
await tut.waitFor({ timeout: 5000 }).catch(() => undefined);
if (await tut.isVisible().catch(() => false)) {
  await tut.locator("button.btn-ghost").first().click();
  await tut.waitFor({ state: "hidden", timeout: 5000 }).catch(() => undefined);
}
await page.evaluate(() => window.__plPerf.reset());

// ---------------------------------------------------------------- start the import through the UI
const t0 = Date.now();
if (MODE === "upload") {
  await page.locator('input[type=file][accept^="image/"]').setInputFiles(picked.map((f) => join(PHOTOS, f)));
  const btn = page.getByRole("button", { name: /Import \d+ images/ });
  if (await btn.isVisible().catch(() => false)) await btn.click();
} else if (MODE === "snapchat") {
  const zip = buildSnapZip();
  await page.locator('input[type=file][accept=".zip,application/zip"]').first().setInputFiles(zip);
  await page.getByRole("button", { name: /Upload and process everything/ }).click({ timeout: 60_000 });
} else throw new Error(`unknown --mode ${MODE}`);

// ---------------------------------------------------------------- watch jobs until idle
const seen = new Map(); // id -> {type, start, end, status}
let idleSince = 0;
for (;;) {
  const jobs = await page.evaluate(() => window.__plPerf.jobs());
  const t = Date.now() - t0;
  for (const j of jobs) {
    const s = seen.get(j.id) ?? { type: j.type, start: null, end: null, status: j.status };
    if (j.status === "running" && s.start === null) s.start = t;
    if (["done", "failed", "cancelled"].includes(j.status) && s.end === null) {
      s.end = t;
      s.start ??= t;
      if (j.status !== "done") s.error = j.error;
    }
    s.status = j.status;
    s.message = j.message;
    seen.set(j.id, s);
  }
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  if (args.progress && active[0]) process.stdout.write(`\r  ${(t / 1000).toFixed(0)}s ${active[0].type} ${active[0].done}/${active[0].total}      `);
  if (!active.length && seen.size) {
    idleSince ||= Date.now();
    if (Date.now() - idleSince > 4000) break;
  } else idleSince = 0;
  if (t > TIMEOUT_MS) {
    console.error("timeout");
    break;
  }
  await new Promise((r) => setTimeout(r, 150));
}
const wall = (Date.now() - t0 - (idleSince ? Date.now() - idleSince : 0)) / 1000;
const perf = await page.evaluate(() => window.__plPerf.snapshot());
const counts = await page.evaluate(() => window.__plPerf.counts());

const dumpOut = await page.evaluate(async () => {
  const dbs = await indexedDB.databases();
  const name = dbs[0].name;
  const db = await new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const all = (store) => new Promise((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); });
  const keys = (store) => new Promise((res) => { const r = db.transaction(store).objectStore(store).getAllKeys(); r.onsuccess = () => res(r.result); });
  const get = (store, k) => new Promise((res) => { const r = db.transaction(store).objectStore(store).get(k); r.onsuccess = () => res(r.result); });
  const cands = (await all("candidates")).map((c) => ({ name: c.file_name, sha: c.sha256, clip: c.clip_score, pose: c.pose_score, score: c.score, dec: c.decision }));
  const photos = await all("photos");
  const out = [];
  for (const p of photos) {
    const row = { name: p.original_filename, sha: p.sha256, phash: p.phash, w: p.width, h: p.height };
    for (const k of ["thumb", "preview"]) {
      const b = await get("blobs", `${k}/${p.id}`);
      if (b) {
        const buf = new Uint8Array(await (b.arrayBuffer ? b.arrayBuffer() : new Blob([b]).arrayBuffer()));
        const h = await crypto.subtle.digest("SHA-256", buf);
        row[k] = buf.length + ":" + [...new Uint8Array(h)].slice(0, 6).join(",");
      } else row[k] = null;
    }
    out.push(row);
  }
  return { cands: cands.sort((a, b) => a.name.localeCompare(b.name)), photos: out.sort((a, b) => a.name.localeCompare(b.name)) };
});
writeFileSync(args.dump, JSON.stringify(dumpOut, null, 1));
await browser.close();

// ---------------------------------------------------------------- report
const jobsOut = [...seen.values()].map((s) => ({ ...s, secs: s.end !== null && s.start !== null ? (s.end - s.start) / 1000 : null }));
const result = {
  label: args.label ?? null,
  mode: MODE,
  n: picked.length,
  mb: +(bytes / 1e6).toFixed(1),
  throttle: THROTTLE,
  mobile,
  env: gl,
  wall_s: +wall.toFixed(2),
  per_photo_ms: +((wall * 1000) / picked.length).toFixed(1),
  jobs: jobsOut,
  perf,
  counts,
  errors: errors.slice(0, 20),
};
console.log(`\n== ${MODE}  n=${picked.length} (${result.mb} MB)  throttle=${THROTTLE}x${mobile ? " mobile" : ""}  ${gl.webgl}  cores=${gl.cores}`);
console.log(`wall ${wall.toFixed(1)}s  (${result.per_photo_ms} ms/photo)   counts ${JSON.stringify(counts)}`);
console.log("jobs:");
for (const j of jobsOut) console.log(`  ${j.type.padEnd(22)} ${String(j.secs ?? "?").padStart(8)}s  ${j.status}${j.error ? " " + j.error : ""}  ${(j.message ?? "").slice(0, 70)}`);
console.log("primitives (summed ms / calls / avg ms):");
for (const [k, s] of Object.entries(perf)) console.log(`  ${k.padEnd(26)} ${s.ms.toFixed(0).padStart(9)} ${String(s.n).padStart(6)} ${s.avg.toFixed(2).padStart(9)}`);
if (errors.length) console.log("page errors:", errors.slice(0, 5));
if (args.out) {
  const out = resolve(args.out);
  const prev = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : [];
  prev.push({ at: new Date().toISOString(), ...result });
  writeFileSync(out, JSON.stringify(prev, null, 2));
}
