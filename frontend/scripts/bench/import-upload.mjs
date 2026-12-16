/** Upload staging cost per photo through the in-page router (what lib/upload.ts does), dev server:
 *  node scripts/bench/import-upload.mjs <dev url> [n] [runs] */
import { chromium } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [url, nArg = "60", runsArg = "3"] = process.argv.slice(2);
const N = Number(nArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const rows = [];
for (let r = 0; r < Number(runsArg); r++) {
  const ctx = await browser.newContext();
  await ctx.route("**/__photo/*", (rt) => rt.fulfill({ body: readFileSync(join(PHOTOS, decodeURIComponent(new URL(rt.request().url()).pathname.split("/").pop()))), contentType: "image/jpeg" }));
  await ctx.route("**/__blank", (rt) => rt.fulfill({ body: "<!doctype html><title>x</title>", contentType: "text/html" }));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
  await page.goto(new URL("/__blank", url).href);
  rows.push(await page.evaluate(async ({ picked, base }) => {
    const ing = await import(`${base}services/ingest_old_bench.ts`);
    const { db, blobs } = ing; await db.open();
    await import(`${base}api/imports.ts`);
    const { handle } = await import(`${base}router.ts`);
    const call = async (m, u, body) => { const r = await handle(m, u, new Headers(body && !(body instanceof Blob) ? { "content-type": "application/json" } : {}), body ?? null); const t = typeof r.body === "string" ? r.body : r.body ? await r.body.text() : ""; return t ? JSON.parse(t) : {}; };
    const files = []; for (const f of picked) files.push(new File([await (await fetch(`/__photo/${f}`)).blob()], f, { type: "image/jpeg", lastModified: 1e12 }));
    const out = {};
    const stageAll = async (label) => {
      const s = await call("POST", "/imports/upload-session"); const sid = s.id;
      const t = performance.now();
      for (const f of files) { const it = await call("POST", `/imports/upload-session/${sid}/files/init`, { rel_path: f.name, size: f.size, last_modified: f.lastModified }); await call("PUT", `/imports/upload-session/${sid}/files/${it.id}?offset=0`, f); }
      out[`stage ${label} ms/photo`] = (performance.now() - t) / files.length;
      const keys = await blobs.keys(`staging/${sid}/`);
      const t2 = performance.now();
      let n = 0; for (const k of keys) { const b = await blobs.get(k); n += (await b.arrayBuffer()).byteLength; }
      out[`read back ${label} ms/photo`] = (performance.now() - t2) / files.length;
      await call("DELETE", `/imports/upload-session/${sid}`);
    };
    await stageAll("(direct handle, new)");
    // old behaviour: persist every file right away
    const s = await call("POST", "/imports/upload-session"); const sid = s.id;
    const t = performance.now();
    for (const f of files) { const it = await call("POST", `/imports/upload-session/${sid}/files/init`, { rel_path: f.name, size: f.size, last_modified: f.lastModified }); await call("PUT", `/imports/upload-session/${sid}/files/${it.id}?offset=0`, f); }
    await blobs.persistAll();
    out["stage (copy into IDB, old) ms/photo"] = (performance.now() - t) / files.length;
    const keys = await blobs.keys(`staging/${sid}/`);
    const t2 = performance.now();
    for (const k of keys) { const b = await blobs.get(k); await b.arrayBuffer(); }
    out["read back (copy into IDB, old) ms/photo"] = (performance.now() - t2) / files.length;
    return out;
  }, { picked, base: "/PhysiqueLapse/src/web/" }));
  await ctx.close();
}
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
for (const k of Object.keys(rows[0])) console.log(k.padEnd(45), med(rows.map((r) => r[k])).toFixed(2));
await browser.close();
