/**
 * Browser smoke test: MediaPipe pose detection in the web build vs the desktop's cached landmarks.
 *
 *   node scripts/parity/browser_pose.mjs <library data dir> <photo id> [<photo id> ...]
 *
 * Needs `npm run dev:web` running (http://127.0.0.1:5174/PhysiqueLapse/). Opens the app in
 * Playwright's Chromium, runs services/pose.ts on each photo's original exactly like the
 * extract_landmarks job (decode upright, resize to landmark_input_long_side, detect, scale back)
 * and compares with data/derived/landmarks/{id}.json. Read-only on the library.
 */
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [dataDir, ...idArgs] = process.argv.slice(2);
if (!dataDir || !idArgs.length) {
  console.error("usage: node scripts/parity/browser_pose.mjs <data dir> <photo id> ...");
  process.exit(2);
}
const ids = idArgs.map(Number);
const URL = process.env.PL_WEB_URL ?? "http://127.0.0.1:5174/PhysiqueLapse/";
const python = process.env.PL_PYTHON ?? join(dataDir, "..", ".venv", "Scripts", "python");

// original file of each photo (sqlite, read-only)
const rows = JSON.parse(
  execFileSync(python, [
    "-c",
    "import sqlite3,json,sys; c=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True); " +
      "print(json.dumps([list(r) for r in c.execute('select id, original_path, model from (select id, original_path, null as model from photos) where id in (%s)' % sys.argv[2])]))",
    join(dataDir, "physiquelapse.db"),
    ids.join(","),
  ]).toString(),
);

const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"] });
const page = await browser.newPage();
page.on("console", (m) => {
  if (m.type() === "error" || m.text().startsWith("[pose]")) console.log("  [page]", m.text());
});
await page.goto(URL);
await page.waitForLoadState("networkidle");
await page.waitForTimeout(3000);

for (const [id, rel] of rows) {
  const b64 = readFileSync(join(dataDir, rel)).toString("base64");
  const want = JSON.parse(readFileSync(join(dataDir, "derived", "landmarks", `${id}.json`), "utf8"));
  const res = await page.evaluate(
    async ({ b64, variant, cpu }) => {
      const base = "/PhysiqueLapse/src/web/";
      const { db } = await import(`${base}db.ts`);
      await db.open();
      const pose = await import(`${base}services/pose.ts`);
      const imaging = await import(`${base}imaging.ts`);
      if (cpu) pose.usePoseCpu(true);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const t0 = performance.now();
      const bmp = await imaging.decode(new Blob([bytes], { type: "image/jpeg" }));
      const W = bmp.width;
      const H = bmp.height;
      const small = imaging.resizeLongSide(bmp, 1280);
      const tDecode = performance.now() - t0;
      await pose.getLandmarker(1, variant);
      const t1 = performance.now();
      const r = await pose.detectImage(small, { tta: false });
      const tDetect = performance.now() - t1;
      const sx = W / small.width;
      const sy = H / small.height;
      bmp.close();
      return {
        W,
        H,
        delegate: pose.poseDelegate(),
        tDecode,
        tDetect,
        n: r.n,
        mask: r.mask ? [r.mask.width, r.mask.height] : null,
        points: r.pose ? r.pose.map((p) => pose.pointAsDict({ ...p, x_px: p.x_px * sx, y_px: p.y_px * sy })) : null,
      };
    },
    { b64, variant: (want.model ?? "mediapipe-pose-heavy").split("-").pop(), cpu: process.env.PL_POSE_CPU === "1" },
  );
  if (!res.points) {
    console.log(`photo ${id}: no pose found (desktop: ${want.detected ? "found" : "none"})`);
    continue;
  }
  const byName = new Map(want.points.map((p) => [p.name, p]));
  const d = [];
  let dv = 0;
  for (const p of res.points) {
    const q = byName.get(p.name);
    if (q.visibility >= 0.5) d.push(Math.hypot(p.x_px - q.x_px, p.y_px - q.y_px));
    dv = Math.max(dv, Math.abs(p.visibility - q.visibility));
  }
  d.sort((a, b) => a - b);
  const mean = d.reduce((a, b) => a + b, 0) / d.length;
  console.log(
    `photo ${id} (${res.W}x${res.H}, ${res.delegate}): decode+resize ${res.tDecode.toFixed(0)} ms, detect ${res.tDetect.toFixed(0)} ms; ` +
      `${d.length} visible landmarks: mean ${mean.toFixed(1)} px, median ${d[d.length >> 1].toFixed(1)} px, max ${d[d.length - 1].toFixed(1)} px ` +
      `(${((100 * mean) / Math.max(res.W, res.H)).toFixed(2)}% of the long side); max visibility diff ${dv.toFixed(3)}; mask ${res.mask}`,
  );
}
await browser.close();
