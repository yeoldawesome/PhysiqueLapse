/**
 * Agreement with the desktop app on real photos: abs / sleeves / face CLIP scores and the
 * Filter-people face fingerprints, computed with the browser code (TS pixel ports + onnxruntime-web
 * running the files in public/models) from the same decoded pixels the desktop used.
 *
 * Fixtures (decoded originals + the desktop's stored values) come from a small dump script:
 *   PL_AI_VALIDATE_DIR=<dir> npx vitest run src/web/__tests__/ai.validate.test.ts
 * <dir> holds {id}.rgb (packed RGB, EXIF-upright, as PIL decodes it) and meta.json
 * ([{id, w, h, flip, landmarks, abs_score, sleeves_score, face_score, feature}]).
 * Skipped when PL_AI_VALIDATE_DIR is not set. Prints the agreement numbers.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type * as OrtNS from "onnxruntime-web";
import { setClipAssets, positiveProbability } from "../services/clip";
import { setPeopleModelLoader, analyseRaster } from "../services/people";
import { NEGATIVE, POSITIVE, torsoCrop } from "../services/abs_view";
import { ARM_NEGATIVE, ARM_POSITIVE, PERSON_NEGATIVE, PERSON_POSITIVE, cropsFor } from "../services/sleeves";
import {
  CENTER_BOX,
  CENTER_NEGATIVE,
  CENTER_POSITIVE,
  MOUTH_BOX,
  MOUTH_NEGATIVE,
  MOUTH_POSITIVE,
  box,
  closeupRaster,
  facePointsOk,
} from "../services/face_view";
import { applyFlip, pointsDict, type LandmarkData } from "../services/landmarks";
import { flipH, fromRGB, resizeLongSidePIL } from "../services/raster";

const DIR = process.env.PL_AI_VALIDATE_DIR ?? "";
const PUB = join(__dirname, "..", "..", "..", "public", "models");

interface Meta {
  id: number;
  w: number;
  h: number;
  flip: boolean;
  landmarks: LandmarkData;
  abs_score: number;
  sleeves_score: number;
  face_score: number;
  feature: number[] | null;
}

const stats = (xs: number[]) => ({
  n: xs.length,
  mean: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN,
  max: xs.length ? Math.max(...xs) : NaN,
});

describe.skipIf(!DIR || !existsSync(join(DIR, "meta.json")))("AI checks agree with the desktop", () => {
  it("abs / sleeves / face scores and face fingerprints", { timeout: 3_600_000 }, async () => {
    const ort = (await import("onnxruntime-web")) as unknown as typeof OrtNS;
    ort.env.wasm.numThreads = 1;
    setClipAssets(
      {
        json: async <T,>(f: string) => JSON.parse(readFileSync(join(PUB, "clip", f), "utf8")) as T,
        bytes: async (f: string) => new Uint8Array(readFileSync(join(PUB, "clip", f))),
      },
      ort,
    );
    setPeopleModelLoader(async (name) => new Uint8Array(readFileSync(join(PUB, name))));
    const meta = JSON.parse(readFileSync(join(DIR, "meta.json"), "utf8")) as Meta[];
    const d = { abs: [] as number[], sleeves: [] as number[], face: [] as number[] };
    const agree = { abs: 0, sleeves: 0, face: 0 };
    const cos: number[] = [];
    const t = { clip: 0, clipN: 0, people: 0, peopleN: 0 };
    const worst: string[] = [];
    for (const m of meta) {
      const raw = fromRGB(m.w, m.h, new Uint8Array(readFileSync(join(DIR, `${m.id}.rgb`))));
      const shown = m.flip ? flipH(raw) : raw;
      const pts = pointsDict(applyFlip(m.landmarks, m.flip));
      let t0 = performance.now();
      // abs
      const tc = torsoCrop(shown, pts);
      const abs = tc ? (await positiveProbability([resizeLongSidePIL(tc, 448)], POSITIVE, NEGATIVE))[0] : 0;
      // sleeves (the desktop crops the un-mirrored original with the displayed landmarks)
      const [arm, person] = cropsFor(raw, pts);
      const sc: number[] = [];
      if (arm) sc.push((await positiveProbability([arm], ARM_POSITIVE, ARM_NEGATIVE))[0]);
      if (person) sc.push((await positiveProbability([person], PERSON_POSITIVE, PERSON_NEGATIVE))[0]);
      const sleeves = sc.length ? Math.min(...sc) : 1;
      // face
      let face = 0;
      if (facePointsOk(pts)) {
        const im = closeupRaster(shown, pts);
        const a = (await positiveProbability([box(im, CENTER_BOX)], CENTER_POSITIVE, CENTER_NEGATIVE))[0];
        const b = (await positiveProbability([box(im, MOUTH_BOX)], MOUTH_POSITIVE, MOUTH_NEGATIVE))[0];
        face = Math.min(a, b);
      }
      t.clip += performance.now() - t0;
      t.clipN += 1;
      d.abs.push(Math.abs(abs - m.abs_score));
      d.sleeves.push(Math.abs(sleeves - m.sleeves_score));
      d.face.push(Math.abs(face - m.face_score));
      agree.abs += +(abs >= 0.5 === m.abs_score >= 0.5);
      agree.sleeves += +(sleeves < 0.5 === m.sleeves_score < 0.5);
      agree.face += +(face >= 0.85 === m.face_score >= 0.85);
      if (Math.max(Math.abs(abs - m.abs_score), Math.abs(sleeves - m.sleeves_score), Math.abs(face - m.face_score)) > 0.05)
        worst.push(
          `#${m.id}: abs ${abs.toFixed(3)}/${m.abs_score} sleeves ${sleeves.toFixed(3)}/${m.sleeves_score} face ${face.toFixed(3)}/${m.face_score}`,
        );
      // people (desktop: PIL LANCZOS to 1280, YuNet, SFace)
      if (m.feature?.length) {
        t0 = performance.now();
        const small = resizeLongSidePIL(raw, 1280);
        const nose = m.landmarks?.detected ? (m.landmarks.points.find((q) => q.name === "nose") ?? null) : null;
        const r = await analyseRaster(small, raw.w / small.w, nose);
        t.people += performance.now() - t0;
        t.peopleN += 1;
        cos.push(r.feature.length ? r.feature.reduce((a, v, i) => a + v * m.feature![i], 0) : 0);
      }
    }
    const n = meta.length;
    const report = {
      photos: n,
      abs: { ...stats(d.abs), threshold_agreement: agree.abs / n },
      sleeves: { ...stats(d.sleeves), threshold_agreement: agree.sleeves / n },
      face: { ...stats(d.face), threshold_agreement: agree.face / n },
      fingerprint_cosine: { n: cos.length, min: Math.min(...cos), mean: cos.reduce((a, b) => a + b, 0) / cos.length, below_095: cos.filter((c) => c < 0.95).length },
      ms_per_photo_clip_all_checks: Math.round(t.clip / t.clipN),
      ms_per_photo_people: Math.round(t.people / Math.max(1, t.peopleN)),
      differing: worst,
    };
    console.log(JSON.stringify(report, null, 2));
    expect(report.abs.threshold_agreement).toBeGreaterThan(0.9);
    expect(report.fingerprint_cosine.mean).toBeGreaterThan(0.95);
  });
});
