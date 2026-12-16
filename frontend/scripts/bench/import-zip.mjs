/**
 * Snapchat-zip unpack: floors and old vs new, against a dev server, with a real disk-backed File
 * (setInputFiles), so slice reads cost what they cost in a browser.
 *   node scripts/bench/import-zip.mjs <dev url> [n photos] [level 0|6] [runs]
 */
import { chromium } from "@playwright/test";
import { zipSync } from "fflate";
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
const [url, nArg = "100", levelArg = "6", runsArg = "3"] = process.argv.slice(2);
const N = Number(nArg);
const LEVEL = Number(levelArg);
const PHOTOS = resolve(import.meta.dirname, "..", "..", "..", "data", "originals");
const all = readdirSync(PHOTOS).filter((f) => /\.jpe?g$/i.test(f)).sort();
const step = all.length / N;
const picked = Array.from({ length: N }, (_, i) => all[Math.floor(i * step)]);
const tmp = join(tmpdir(), "pl-bench-import");
mkdirSync(tmp, { recursive: true });
const zipPath = join(tmp, `snap-${N}-L${LEVEL}.zip`);
const files = {};
picked.forEach((f, i) => { const day = new Date(Date.UTC(2023, 0, 1) + i * 86400_000).toISOString().slice(0, 10); files[`memories/${day}_${f}`] = [readFileSync(join(PHOTOS, f)), { level: LEVEL }]; });
writeFileSync(zipPath, zipSync(files));
const browser = await chromium.launch({ args: ["--enable-gpu", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-angle=d3d11"] });
const runs = [];
for (let r = 0; r < Number(runsArg); r++) {
  const ctx = await browser.newContext();
  await ctx.route("**/__blank", (rt) => rt.fulfill({ body: "<!doctype html><title>x</title><input type=file id=f>", contentType: "text/html" }));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("  [pageerror]", e.message.slice(0, 300)));
  await page.goto(new URL("/__blank", url).href);
  await page.setInputFiles("#f", zipPath);
  runs.push(await page.evaluate(async ({ base, n }) => {
    const { db, blobs } = await import(`${base}db.ts`);
    await db.open();
    const zr = await import(`${base}services/zipread.ts`);
    const snap = await import(`${base}services/snapchat.ts`);
    const im = await import(`${base}imaging.ts`);
    const { inflateSync } = await import(`/PhysiqueLapse/node_modules/.vite/deps/fflate.js`);
    const file = document.getElementById("f").files[0];
    const T = async (fn) => { const t = performance.now(); const x = await fn(); return [performance.now() - t, x]; };
    const out = { zipMB: +(file.size / 1e6).toFixed(1), n };
    const reader = new zr.ZipReader(file);
    const entries = (await reader.entries()).filter((e) => !e.isDir);
    out.method = entries[0].method;
    out.uncompMB = +(entries.reduce((a, e) => a + e.size, 0) / 1e6).toFixed(1);
    // floors
    out["floor.file.arrayBuffer ms (whole zip)"] = (await T(() => file.arrayBuffer()))[0];
    const whole = new Uint8Array(await file.arrayBuffer());
    const comps = entries.map((e) => { const h = new DataView(whole.buffer, e.offset); return whole.subarray(e.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true), e.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true) + e.compressedSize); });
    out["floor.inflateSync ms (all, in memory)"] = (await T(async () => entries.forEach((e, i) => (e.method === 8 ? inflateSync(comps[i], { out: new Uint8Array(e.size) }) : comps[i].slice()))))[0];
    if (entries[0].method === 8) {
      const ds = async (c) => new Uint8Array(await new Response(new Blob([c]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      out["floor.DecompressionStream seq ms (all)"] = (await T(async () => { for (const c of comps) await ds(c); }))[0];
      for (const conc of [4]) out[`floor.DecompressionStream x${conc} parallel ms (all)`] = (await T(async () => { let nx = 0; await Promise.all(Array.from({ length: conc }, async () => { while (nx < comps.length) await ds(comps[nx++]); })); }))[0];
      const chk = await ds(comps[0]); const ref = inflateSync(comps[0]); out["DS.equals.fflate"] = chk.length === ref.length && chk.every((v, k) => v === ref[k]) ? 1 : 0;
    }
    const datas = entries.map((e, i) => (e.method === 8 ? inflateSync(comps[i], { out: new Uint8Array(e.size) }) : comps[i]));
    out["floor.sha256 ms (all, in memory, sequential)"] = (await T(async () => { for (const d of datas) await crypto.subtle.digest("SHA-256", d); }))[0];
    out["floor.new File([bytes]) ms (all)"] = (await T(async () => datas.map((d) => new File([d], "x.jpg"))))[0];
    // old read path emulation: two sequential slice reads per entry
    const bytesOf = async (a, b) => new Uint8Array(await file.slice(a, b).arrayBuffer());
    out["read.old: 2 slices/entry + inflate ms"] = (await T(async () => { for (const e of entries) { const h = await bytesOf(e.offset, e.offset + 30); const hv = new DataView(h.buffer); const st = e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true); const c = await bytesOf(st, st + e.compressedSize); if (e.method === 8) inflateSync(c, { out: new Uint8Array(e.size) }); } }))[0];
    out["read.new: reader.read per entry ms"] = (await T(async () => { for (const e of entries) await reader.read(e); }))[0];
    out["read.new: reader.readMany ms"] = (await T(async () => { await reader.readMany(entries, () => {}); }))[0];
    // full unpack + phase-1 equivalent. OLD: read each entry, File, putMany per 25, then get + sha256Hex per photo
    await blobs.deletePrefix("staging/");
    const oldFlow = async () => {
      let batch = []; const keys = [];
      for (const e of entries) { const d = await (async () => { const h = await bytesOf(e.offset, e.offset + 30); const hv = new DataView(h.buffer); const st = e.offset + 30 + hv.getUint16(26, true) + hv.getUint16(28, true); const c = await bytesOf(st, st + e.compressedSize); return e.method === 8 ? inflateSync(c, { out: new Uint8Array(e.size) }) : c; })(); const k = `staging/old/${e.name}`; keys.push(k); batch.push([k, new File([d], "x.jpg")]); if (batch.length >= 25) { await blobs.putMany(batch); batch = []; } }
      if (batch.length) await blobs.putMany(batch);
      return keys;
    };
    const [tOld, keys] = await T(oldFlow);
    const [tOldH] = await T(async () => { for (let i = 0; i < keys.length; i += 2) await Promise.all(keys.slice(i, i + 2).map(async (k) => im.sha256Hex(await blobs.get(k)))); });
    out["unpack.old ms/photo"] = tOld / n; out["phase1 hash.old ms/photo"] = tOldH / n; out["TOTAL.old ms/photo"] = (tOld + tOldH) / n;
    await blobs.deletePrefix("staging/");
    // NEW: real extractZip (hash while in memory, readMany), phase 1 = lookup
    const staged = {};
    const [tNew] = await T(() => snap.extractZip(new zr.ZipReader(file), 1, {}, new Map(), 0, undefined, undefined, undefined, staged));
    const [tNewH] = await T(async () => { for (const k of Object.keys(staged)) void staged[k][0]; });
    out["unpack.new (extractZip incl. hash) ms/photo"] = tNew / n; out["phase1 hash.new ms/photo"] = tNewH / n; out["TOTAL.new ms/photo"] = (tNew + tNewH) / n;
    out.stagedCount = Object.keys(staged).length;
    // correctness: the recorded hash equals a fresh hash of the stored blob
    let bad = 0; for (const k of Object.keys(staged).slice(0, 20)) { const h = await im.sha256Hex(await blobs.get(k)); if (h !== staged[k][0]) bad++; }
    out.hashMismatches = bad;
    return out;
  }, { base: "/PhysiqueLapse/src/web/", n: N }));
  await ctx.close();
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
console.log(`zip ${runs[0].zipMB} MB, uncompressed ${runs[0].uncompMB} MB, method ${runs[0].method} (0 stored, 8 deflate), ${N} photos, ${runs.length} runs (medians)`);
for (const k of Object.keys(runs[0])) if (typeof runs[0][k] === "number" && !["zipMB", "n", "uncompMB", "method"].includes(k)) console.log(`  ${k.padEnd(50)} ${med(runs.map((r) => r[k])).toFixed(2)}`);
await browser.close();
