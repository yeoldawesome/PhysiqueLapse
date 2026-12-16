// node preprocess-micro.mjs   (needs: npx vite --mode web --port 4281 --strictPort)
import { chromium } from "@playwright/test";
const URL = process.env.DEV_URL ?? "http://127.0.0.1:4281/PhysiqueLapse/";
const b = await chromium.launch({ channel: "chrome" });
const p = await b.newPage();
p.on("console", (m) => m.type() === "error" && console.log("[page]", m.text()));
await p.goto(URL);
const res = await p.evaluate(async () => {
  const clip = await import("/PhysiqueLapse/src/web/services/clip.ts");
  const cfg = { image_size: 224, mean: [0.48145466, 0.4578275, 0.40821073], std: [0.26862954, 0.26130258, 0.27577711] };
  const sizes = [[512, 384], [384, 512], [448, 336], [720, 720], [300, 450], [1200, 900]];
  const out = {};
  for (const [w, h] of sizes) {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 3)) & 255;
    const r = { w, h, data };
    const buf = new Float32Array(3 * 224 * 224);
    clip.preprocess(r, cfg, buf, 0);
    const n = 40; const t = performance.now();
    for (let i = 0; i < n; i++) clip.preprocess(r, cfg, buf, 0);
    out[`${w}x${h}`] = +((performance.now() - t) / n).toFixed(2);
    if (clip.preprocessFast) {
      const b2 = new Float32Array(3 * 224 * 224);
      clip.preprocessFast(r, cfg, b2, 0);
      let md = 0; for (let i = 0; i < buf.length; i++) md = Math.max(md, Math.abs(buf[i] - b2[i]));
      const t2 = performance.now();
      for (let i = 0; i < n; i++) clip.preprocessFast(r, cfg, b2, 0);
      out[`${w}x${h}_fast`] = +((performance.now() - t2) / n).toFixed(2);
      out[`${w}x${h}_maxdiff`] = md;
    }
  }
  return out;
});
console.log(JSON.stringify(res, null, 1));
await b.close();
