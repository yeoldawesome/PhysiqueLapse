/**
 * The crop worker's geometry (services/checks_crop_core.ts) is a copy of abs_view / sleeves /
 * face_view code (those import the db); these tests pin it to the originals, and check that
 * cropping before flipping gives the same pixels as flipping the whole image first.
 */
import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { torsoCrop as absTorso } from "../services/abs_view";
import { box as faceBox, closeupRaster as faceCloseup, facePointsOk as faceOk } from "../services/face_view";
import { cropsFor } from "../services/sleeves";
import * as C from "../services/checks_crop_core";
import { flipH, newRaster, type Raster } from "../services/raster";
import type { PointsDict } from "../services/landmarks";

function noise(w: number, h: number, seed: number): Raster {
  const r = newRaster(w, h);
  let s = seed;
  for (let i = 0; i < r.data.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    r.data[i] = i % 4 === 3 ? 255 : (s >>> 24) ^ ((i >> 2) % 251);
  }
  return r;
}
const P = (name: string, x: number, y: number, v = 0.9) => ({ name, x_px: x, y_px: y, z: 0, visibility: v, presence: 1 });
function points(w: number, h: number, tilt = 0): PointsDict {
  const L = [
    P("nose", 0.5 * w, 0.2 * h), P("left_eye", 0.46 * w, 0.17 * h), P("right_eye", 0.54 * w, 0.17 * h + tilt),
    P("mouth_left", 0.47 * w, 0.23 * h), P("mouth_right", 0.53 * w, 0.23 * h),
    P("left_shoulder", 0.34 * w, 0.3 * h), P("right_shoulder", 0.66 * w, 0.3 * h + tilt),
    P("left_elbow", 0.28 * w, 0.45 * h), P("right_elbow", 0.72 * w, 0.45 * h),
    P("left_wrist", 0.26 * w, 0.6 * h), P("right_wrist", 0.55 * w, 0.28 * h),
    P("left_hip", 0.4 * w, 0.62 * h), P("right_hip", 0.6 * w, 0.62 * h + tilt),
  ];
  return Object.fromEntries(L.map((p) => [p.name, p]));
}
const same = (a: Raster | null, b: Raster | null) => {
  expect(!!a).toBe(!!b);
  if (a && b) {
    expect([a.w, a.h]).toEqual([b.w, b.h]);
    expect(Buffer.compare(Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength), Buffer.from(b.data.buffer, b.data.byteOffset, b.data.byteLength))).toBe(0);
  }
};

describe.each([[640, 900, 0], [801, 1203, 25], [333, 500, -60]])("crop core %ix%i tilt %i", (w, h, tilt) => {
  const img = noise(w, h, w + h);
  const pts = points(w, h, tilt);
  it("abs torso crop equals abs_view, and crop-then-flip equals flip-then-crop", () => {
    same(C.torsoCrop(img, pts), absTorso(img, pts));
    same(C.torsoCropOfFlipped(img, pts), absTorso(flipH(img), pts));
  });
  it("sleeves crops equal sleeves.cropsFor", () => {
    const [a, b] = C.sleeveCrops(img, pts);
    const [a2, b2] = cropsFor(img, pts);
    same(a, a2);
    same(b, b2);
  });
  it("face close-up and boxes equal face_view", () => {
    expect(C.facePointsOk(pts)).toBe(faceOk(pts));
    const c = C.closeupRaster(img, pts);
    const c2 = faceCloseup(img, pts);
    same(c, c2);
    same(C.box(c, C.CENTER_BOX), faceBox(c2, C.CENTER_BOX));
    same(C.box(c, C.MOUTH_BOX), faceBox(c2, C.MOUTH_BOX));
  });
});

describe("flip handling without flipping the full image", () => {
  it.each([[640, 900], [2400, 3200], [1801, 2402]])("face close-up of a mirrored %ix%i photo is bit-identical", (w, h) => {
    const img = noise(w, h, w * 3);
    const pts = points(w, h, 8);
    same(C.closeupRasterOfFlipped(img, pts), C.closeupRaster(flipH(img), pts));
  });
});
