/** preprocessFast (the optimised CLIP preprocessing) must equal preprocess (Pillow resize + crop + normalise) bit for bit. */
import { describe, expect, it } from "vitest";
import { preprocess, preprocessFast } from "../services/clip";

const CFG = { image_size: 224, mean: [0.48145466, 0.4578275, 0.40821073], std: [0.26862954, 0.26130258, 0.27577711] };

function noise(w: number, h: number, seed: number) {
  const data = new Uint8ClampedArray(w * h * 4);
  let x = seed;
  for (let i = 0; i < data.length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0;
    // mix of smooth gradient and noise, with saturated extremes to hit the clipping paths
    data[i] = i % 4 === 3 ? 255 : ((x >>> 24) & 1 ? (x >>> 16) & 255 : ((i >> 2) % w) * (255 / w)) | 0;
  }
  return { w, h, data };
}

describe("preprocessFast", () => {
  const sizes: [number, number][] = [
    [512, 384], [384, 512], [448, 336], [720, 720], [300, 450], [1200, 900], [224, 224], [224, 300], [300, 224], [225, 224],
    [100, 80], [80, 100], [1000, 223], [223, 1000], [640, 480], [333, 777],
  ];
  for (const [w, h] of sizes) {
    it(`${w}x${h}`, () => {
      const img = noise(w, h, w * 31 + h);
      const a = preprocess(img, CFG);
      const b = preprocessFast(img, CFG);
      expect(b.length).toBe(a.length);
      let diff = 0;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
      expect(diff).toBe(0);
    });
  }
  it("writes at an offset of a larger batch buffer", () => {
    const img = noise(400, 300, 5);
    const per = 3 * 224 * 224;
    const buf = new Float32Array(per * 2);
    preprocessFast(img, CFG, buf, per);
    expect(Array.from(buf.subarray(per, per + 50))).toEqual(Array.from(preprocess(img, CFG).subarray(0, 50)));
    expect(buf[0]).toBe(0);
  });
});
