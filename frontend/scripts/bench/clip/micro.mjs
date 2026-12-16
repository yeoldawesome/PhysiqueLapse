// node micro.mjs '<json array of cases>' [--coi] [--headed]   cases: {model, ep, threads, batch, iters, proxy}
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { join } from "node:path";
const here = import.meta.dirname;
const cases = JSON.parse(process.argv[2]);
const coi = process.argv.includes("--coi");
const port = coi ? 4191 : 4190;
const work = process.env.CLIP_WORK;
const srv = spawn("node", [join(here, "server.mjs"), String(port), coi ? "1" : "0", here, join(here, "..", "..", "..", "public"), work], { stdio: "inherit" });
await new Promise((r) => setTimeout(r, 700));
try {
  const browser = await chromium.launch({ headless: !process.argv.includes("--headed"), channel: process.env.CH || undefined, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", ...(process.env.CARGS ? process.env.CARGS.split(" ") : [])] });
  for (const c of cases) {
    const page = await (await browser.newContext()).newPage();
    page.on("pageerror", (e) => console.log("pageerror", e.message));
    await page.goto(`http://127.0.0.1:${port}/page.html`);
    await page.waitForFunction("window.ready", null, { timeout: 30000 });
    if (c.ep === "webgpu") {
      console.log("adapter", JSON.stringify(await page.evaluate(async () => { const a = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" }); return a ? { f16: a.features.has("shader-f16"), info: a.info && { v: a.info.vendor, a: a.info.architecture, d: a.info.description } } : null; })));
    }
    if (c.variants) { const r = await page.evaluate((c) => window.runAB(c), c); console.log(JSON.stringify({ batch: c.batch, threads: c.threads, coi, rounds: c.rounds, res: r.res })); await page.context().close(); continue; }
    const r = await page.evaluate((c) => window.runCase(c), c);
    console.log(JSON.stringify({ model: c.model, ep: c.ep, threads: c.threads, batch: c.batch, proxy: c.proxy, coi: r.crossOriginIsolated, create: r.createMs && Math.round(r.createMs), first: r.firstRunMs && Math.round(r.firstRunMs), batchMs: r.medianBatchMs && Math.round(r.medianBatchMs), gap: r.maxGap, msPerImage: r.msPerImage && +r.msPerImage.toFixed(1), seq: r.seq && JSON.stringify(r.seq), emb: r.emb0 && r.emb0.slice(0,4).map((v)=>+v.toFixed(3)), error: r.error }));
    await page.context().close();
  }
  await browser.close();
} finally { srv.kill(); }
