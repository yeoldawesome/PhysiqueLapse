import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hamming, PhashIndex, phashFromRgba } from "../services/phash";

/** The same synthetic RGB image as the Python script that produced the expected hashes. */
function synth(w: number, h: number, k: number): Uint8Array {
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      out[i] = ((x * 7 + y * 13 + k) ^ (x * y)) % 256;
      out[i + 1] = Math.floor((x * x + 3 * y + 5 * k) / 3) % 256;
      const b = Math.trunc(128 + 100 * Math.sin(x / 9.0 + k) * Math.cos(y / 13.0));
      out[i + 2] = ((b % 256) + 256) % 256;
    }
  return out;
}

// str(imagehash.phash(Image.fromarray(synth(w, h, k)))) with imagehash + Pillow (see the report)
const EXPECTED: [number, number, number, string][] = [
  [97, 131, 1, "80036f5157a56ddb"],
  [640, 480, 2, "ff24db2424db245c"],
  [1000, 1500, 3, "fe298629b6698669"],
  [32, 32, 4, "943d362d7e10b336"],
];

describe("phash (port of imagehash.phash)", () => {
  it.each(EXPECTED)("synthetic %ix%i #%i", (w, h, k, want) => {
    const got = phashFromRgba(synth(w, h, k), w, h, 3);
    expect(got).toHaveLength(16);
    expect(hamming(got, want)).toBeLessThanOrEqual(1);
    expect(got).toBe(want);
  });

  // Real photos: raw upright RGB dumped by PIL plus imagehash's value (set PL_PHASH_FIXTURES to a
  // folder with real.json + *.rgb; not committed, they are personal photos).
  const dir = process.env.PL_PHASH_FIXTURES ?? "";
  const real = dir && existsSync(join(dir, "real.json")) ? (JSON.parse(readFileSync(join(dir, "real.json"), "utf8")) as { file: string; w: number; h: number; raw: string; phash: string }[]) : [];
  it.skipIf(!real.length)("real photos match the desktop (distance <= 4)", () => {
    for (const r of real) {
      const px = new Uint8Array(readFileSync(r.raw));
      const got = phashFromRgba(px, r.w, r.h, 3);
      expect(hamming(got, r.phash), `${r.file}: ${got} vs ${r.phash}`).toBeLessThanOrEqual(4);
    }
  });

  it("hamming + index", () => {
    expect(hamming("0000000000000000", "ffffffffffffffff")).toBe(64);
    expect(hamming("8000000000000001", "0000000000000000")).toBe(2);
    const idx = new PhashIndex();
    expect(idx.nearest("0000000000000000")).toEqual([null, 64]);
    idx.add(1, "00000000000000ff");
    idx.add(2, "000000000000000f");
    idx.add(3, null);
    idx.add(4, "000000000000000f");
    expect(idx.nearest("0000000000000000")).toEqual([2, 4]);
    expect(idx.nearest("00000000000000ff")).toEqual([1, 0]);
  });

  it("finds the same nearest match within the configured Hamming radius", () => {
    let state = 0x12345678;
    const randomHash = () => {
      let hash = "";
      for (let i = 0; i < 16; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        hash += (state >>> 28).toString(16);
      }
      return hash;
    };
    const values = Array.from({ length: 3000 }, randomHash);
    const index = new PhashIndex();
    values.forEach((value, i) => index.add(i + 1, value));

    for (let i = 0; i < 80; i++) {
      const query = randomHash();
      let bestId: number | null = null;
      let bestDistance = 65;
      for (let j = 0; j < values.length; j++) {
        const distance = hamming(query, values[j]);
        if (distance < bestDistance) {
          bestId = j + 1;
          bestDistance = distance;
        }
      }
      const expected: [number | null, number] = bestDistance <= 6 ? [bestId, bestDistance] : [null, 64];
      expect(index.nearest(query, 6)).toEqual(expected);
    }

    const newHash = randomHash();
    index.add(3001, newHash);
    index.add(3002, newHash);
    expect(index.nearest(newHash, 6)).toEqual([3001, 0]);
  });
});
