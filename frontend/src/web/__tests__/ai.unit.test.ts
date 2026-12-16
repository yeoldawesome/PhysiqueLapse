/**
 * Unit tests for the CLIP / face / Snapchat ports. Pixel and tokenizer references come from
 * Pillow 11, OpenCV 4.11 and open_clip (fixtures/ai_pixels.json, made by a small script).
 */
import "fake-indexeddb/auto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, strFromU8, zipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { blobs, db } from "../db";
import { ClipTokenizer, positiveShare, preprocess } from "../services/clip";
import { crop, fromRGB, resizeAreaCv, resizePIL, rotatePIL, warpAffineCv, type Raster } from "../services/raster";
import { freeIoShapes, nmsBoxes, padTo32, similarityTransform, TEMPLATE, yunetDecode } from "../services/people";
import { classifyFile, extractZip, loadMetadata, matchMetadata, parseUtc, wanted, zipSummary } from "../services/snapchat";
import { combine, decide, poseScore } from "../services/physique_filter";
import { ZipReader } from "../services/zipread";
import { utcToLocal } from "../services/dates";

const FX = JSON.parse(readFileSync(join(__dirname, "fixtures", "ai_pixels.json"), "utf8"));
const SRC: Raster = fromRGB(FX.w, FX.h, Uint8Array.from(FX.src));
const rgb = (r: Raster) => {
  const out: number[] = [];
  for (let i = 0; i < r.w * r.h; i++) out.push(r.data[i * 4], r.data[i * 4 + 1], r.data[i * 4 + 2]);
  return out;
};
const maxDiff = (a: number[], b: number[]) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);

describe("pixel ports match Pillow / OpenCV", () => {
  it("Pillow BICUBIC resize is bit exact", () => {
    expect(rgb(resizePIL(SRC, 15, 29, "bicubic"))).toEqual(FX.bicubic_15x29);
    expect(rgb(resizePIL(SRC, 11, 7, "bicubic"))).toEqual(FX.bicubic_11x7);
  });
  it("Pillow LANCZOS resize is bit exact", () => {
    expect(rgb(resizePIL(SRC, 20, 12, "lanczos"))).toEqual(FX.lanczos_20x12);
  });
  it("Pillow rotate(BICUBIC, center, fillcolor) within 1 level", () => {
    expect(maxDiff(rgb(rotatePIL(SRC, 17, 20.5, 9.25, [128, 128, 128])), FX.rotate_17)).toBeLessThanOrEqual(1);
    // the windowed variant is the same pixels, cropped
    const win = rotatePIL(SRC, 17, 20.5, 9.25, [128, 128, 128], [5, 3, 30, 20]);
    expect(rgb(win)).toEqual(rgb(crop(rotatePIL(SRC, 17, 20.5, 9.25, [128, 128, 128]), 5, 3, 30, 20)));
  });
  it("cv2.warpAffine INTER_LINEAR within 1 level", () => {
    expect(maxDiff(rgb(warpAffineCv(SRC, FX.warp_M, 30, 20, [24, 24, 27])), FX.warp_30x20)).toBeLessThanOrEqual(1);
  });
  it("cv2.resize INTER_AREA within 1 level", () => {
    expect(maxDiff(rgb(resizeAreaCv(SRC, 13, 9)), FX.area_13x9)).toBeLessThanOrEqual(1);
  });
  it("CLIP preprocessing: short side to 224, centre crop, normalise", () => {
    const t = preprocess(SRC, { image_size: 224, mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] });
    expect(t.length).toBe(3 * 224 * 224);
    expect(t.reduce((a, b) => Math.max(a, b), -9)).toBeLessThanOrEqual(1 + 1e-6);
    expect(t.reduce((a, b) => Math.min(a, b), 9)).toBeGreaterThanOrEqual(-1 - 1e-6);
  });
});

describe("CLIP scoring math", () => {
  it("softmax share over logit scale 100, summed over the positives", () => {
    const img = Float32Array.from([1, 0]);
    const text = [Float32Array.from([1, 0]), Float32Array.from([0, 1]), Float32Array.from([0.99, 0.141])];
    const l = [100, 0, 99];
    const e = l.map((x) => Math.exp(x - 100));
    expect(positiveShare(img, text, 1)).toBeCloseTo(e[0] / (e[0] + e[1] + e[2]), 5); // float32 embeddings
    expect(positiveShare(img, text, 3)).toBeCloseTo(1, 10);
    expect(positiveShare(img, text, 0)).toBe(0);
    // numerically stable with large logits
    expect(positiveShare(Float32Array.from([50, 0]), text, 1)).toBeGreaterThan(0.99);
  });

  const vocab = join(__dirname, "..", "..", "..", "public", "models", "clip", "bpe_simple_vocab_16e6.txt.gz");
  it.skipIf(!existsSync(vocab))("tokenizer matches open_clip", () => {
    const tok = new ClipTokenizer(strFromU8(gunzipSync(readFileSync(vocab))));
    FX.prompts.forEach((p: string, i: number) => expect([tok.sot, ...tok.encode(p), tok.eot]).toEqual(FX.tokens[i]));
    const ids = tok.encodeBatch(["a b"]);
    expect(ids.length).toBe(77);
    expect(Number(ids[0])).toBe(tok.sot);
  });
});

describe("YuNet post-processing (FaceDetectorYN)", () => {
  function outputs(padW: number, padH: number) {
    const o: Record<string, Float32Array> = {};
    for (const s of [8, 16, 32]) {
      const n = (padW / s) * (padH / s);
      o[`cls_${s}`] = new Float32Array(n);
      o[`obj_${s}`] = new Float32Array(n);
      o[`bbox_${s}`] = new Float32Array(n * 4);
      o[`kps_${s}`] = new Float32Array(n * 10);
    }
    return o;
  }
  it("pads to multiples of 32", () => {
    expect(padTo32(1280)).toBe(1280);
    expect(padTo32(721)).toBe(736);
    expect(padTo32(1)).toBe(32);
  });
  it("decodes boxes and landmarks per stride with score sqrt(cls * obj)", () => {
    const o = outputs(64, 32);
    // stride 16: cols = 4; anchor (r=1, c=2) -> idx 6
    o.cls_16[6] = 0.81;
    o.obj_16[6] = 1.2; // clamped to 1
    o.bbox_16.set([0.5, 0.25, Math.log(2), Math.log(3)], 24);
    o.kps_16.set([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0], 60);
    o.cls_8[0] = 0.3; // sqrt(0.3 * 0.5) < 0.6: dropped
    o.obj_8[0] = 0.5;
    const f = yunetDecode(o, 64, 32);
    expect(f).toHaveLength(1);
    const [x, y, w, h] = f[0];
    expect(f[0][14]).toBeCloseTo(0.9, 6);
    expect(w).toBeCloseTo(32, 4);
    expect(h).toBeCloseTo(48, 4);
    expect(x).toBeCloseTo((2 + 0.5) * 16 - 16, 4);
    expect(y).toBeCloseTo((1 + 0.25) * 16 - 24, 4);
    expect(f[0][4]).toBeCloseTo((0.1 + 2) * 16, 4);
    expect(f[0][5]).toBeCloseTo((0.2 + 1) * 16, 4);
    expect(f[0][13]).toBeCloseTo((1.0 + 1) * 16, 4);
  });
  it("NMS keeps the best of overlapping boxes, by descending score", () => {
    const boxes = [
      [10, 10, 100, 100],
      [12, 12, 100, 100], // IoU with #0 ~0.92
      [300, 300, 50, 50],
      [11, 300, 100, 100],
    ];
    expect(nmsBoxes(boxes, [0.8, 0.9, 0.7, 0.65], 0.6, 0.3)).toEqual([1, 2, 3]);
    expect(nmsBoxes(boxes, [0.8, 0.9, 0.7, 0.6], 0.6, 0.3)).toEqual([1, 2]); // strictly above the score threshold
    // touching boxes (IoU 0) both stay; equal scores keep input order
    expect(nmsBoxes([[0, 0, 10, 10], [10, 0, 10, 10]], [0.7, 0.7], 0.6, 0.3)).toEqual([0, 1]);
  });
  it("drops the fixed 640 x 640 input/output shapes from the ONNX file", () => {
    const f = join(__dirname, "..", "..", "..", "public", "models", "face_detection_yunet_2023mar.onnx");
    if (!existsSync(f)) return;
    const orig = new Uint8Array(readFileSync(f));
    const out = freeIoShapes(orig);
    expect(out.length).toBeLessThan(orig.length);
    expect(out.length).toBeGreaterThan(orig.length - 2000);
    expect(freeIoShapes(out)).toEqual(out); // nothing left to drop
  });
});

describe("SFace alignCrop transform", () => {
  const apply = (M: number[], p: [number, number]) => [M[0] * p[0] + M[1] * p[1] + M[2], M[3] * p[0] + M[4] * p[1] + M[5]];
  it("maps a scaled / rotated / shifted template back onto the template", () => {
    const s = 3.1;
    const t = 0.4;
    const src = TEMPLATE.map(([x, y]) => [s * (Math.cos(t) * x - Math.sin(t) * y) + 412.5, s * (Math.sin(t) * x + Math.cos(t) * y) + 87.25] as [number, number]);
    const M = similarityTransform(src);
    src.forEach((p, i) => {
      const q = apply(M, p);
      // the template's own mean differs slightly from OpenCV's dst_mean constant (56.0262, 71.9008)
      expect(Math.abs(q[0] - TEMPLATE[i][0])).toBeLessThan(0.01);
      expect(Math.abs(q[1] - TEMPLATE[i][1])).toBeLessThan(0.01);
    });
    expect(Math.hypot(M[0], M[3])).toBeCloseTo(1 / s, 4);
  });
  it("is a proper rotation even for mirrored landmarks (Umeyama with d = [1, -1])", () => {
    const src = TEMPLATE.map(([x, y]) => [200 - x, y] as [number, number]);
    const M = similarityTransform(src);
    expect(M[0] * M[4] - M[1] * M[3]).toBeGreaterThan(0);
    expect(M[0]).toBeCloseTo(M[4], 10);
    expect(M[1]).toBeCloseTo(-M[3], 10);
  });
});

describe("Snapchat dates", () => {
  it("parses the export's UTC dates like _parse_utc", () => {
    expect(parseUtc("2024-03-15 18:22:01 UTC")).toBe("2024-03-15 18:22:01");
    expect(parseUtc("2024-03-15T18:22:01")).toBe("2024-03-15 18:22:01");
    expect(parseUtc("2024-03-15 18:22")).toBe("2024-03-15 18:22:00");
    expect(parseUtc("2024-02-30 10:00:00")).toBeNull();
    expect(parseUtc("yesterday")).toBeNull();
  });
  it("reads memories_history.json", () => {
    const m = loadMetadata(
      JSON.stringify({
        "Saved Media": [
          { Date: "2024-03-15 18:22:01 UTC", "Media Type": "Image" },
          { Date: "2024-03-15 19:00:00 UTC", "Media Type": "Video" },
          { Date: "bad", "Media Type": "Image" },
          "junk",
        ],
      }),
    );
    expect(m).toEqual([
      { utc: "2024-03-15 18:22:01", type: "image" },
      { utc: "2024-03-15 19:00:00", type: "video" },
    ]);
  });
  it("matches files to metadata like match_metadata", () => {
    const entries = loadMetadata(
      JSON.stringify([
        { Date: "2024-03-15 18:22:01 UTC", "Media Type": "Image" },
        { Date: "2024-03-15 19:00:00 UTC", "Media Type": "Video" },
        { Date: "2024-03-16 08:00:00 UTC", "Media Type": "Image" },
        { Date: "2024-03-16 09:00:00 UTC", "Media Type": "Image" },
        { Date: "2024-03-17 09:00:00 UTC", "Media Type": "Image" },
      ]),
    );
    const files = [
      classifyFile("k1", "memories/2024-03-15_aaa-main.jpg"),
      classifyFile("k2", "memories/2024-03-15_bbb-main.mp4"),
      classifyFile("k3", "memories/2024-03-16_ccc-main.jpg"), // two entries that day: day only
      classifyFile("k4", "memories/2024-03-17_ddd-main.jpg"), // one entry, but two images that day
      classifyFile("k5", "memories/2024-03-17_eee-main.jpg"),
      classifyFile("k6", "memories/IMG_0001.jpg"), // no date in the name
      classifyFile("k7", "memories/2024-03-15_aaa-overlay.png"),
    ];
    expect(files.map((f) => f.kind)).toEqual(["image", "video", "image", "image", "image", "image", "overlay"]);
    const m = matchMetadata(entries, files);
    expect(m.get("k1")).toEqual(["2024-03-15 18:22:01", "high"]);
    expect(m.get("k3")).toEqual(["2024-03-16 12:00:00", "medium"]);
    expect(m.get("k4")).toEqual(["2024-03-17 12:00:00", "medium"]);
    expect(m.has("k6")).toBe(false);
    expect(m.has("k2")).toBe(false);
  });
  it("converts UTC to local time in the chosen zone", () => {
    expect(utcToLocal("2024-03-15 18:22:01", "America/New_York")).toBe("2024-03-15T14:22:01");
    expect(utcToLocal("2024-01-15 03:00:00", "Europe/Berlin")).toBe("2024-01-15T04:00:00");
  });
});

describe("Snapchat zips", () => {
  beforeAll(async () => {
    await db.open();
  });
  it("filters zip entries like _wanted", () => {
    expect(wanted("memories/2024-03-15_x-main.jpg")).toBe("image");
    expect(wanted("memories/2024-03-15_x-overlay.png")).toBeNull();
    expect(wanted("memories/2024-03-15_x-main.mp4")).toBeNull();
    expect(wanted("json/memories_history.json")).toBe("meta");
    expect(wanted("json/other.json")).toBeNull();
    expect(wanted("memories/2024-03-15_x.zip")).toBe("zip");
    expect(wanted("__MACOSX/memories/._a.jpg")).toBeNull();
    expect(wanted("memories/.hidden.jpg")).toBeNull();
    expect(wanted("memories/")).toBeNull();
  });

  const jpg = (n: number) => Uint8Array.from({ length: 200 + n }, (_, i) => (i * 31 + n) & 255);
  const nested = zipSync({ "2024-03-16_n-main.jpg": jpg(3), "2024-03-16_n-overlay.png": jpg(4) });
  const outer = zipSync({
    "json/memories_history.json": new TextEncoder().encode('{"Saved Media": []}'),
    "memories/2024-03-15_a-main.jpg": [jpg(1), { level: 0 }],
    "memories/2024-03-15_a-overlay.png": jpg(2),
    "memories/2024-03-15_b-main.mp4": jpg(5),
    "memories/2024-03-16_n.zip": nested,
    "index.html": jpg(6),
  });

  it("reads the central directory and entries lazily", async () => {
    const z = new ZipReader(new Blob([outer as BlobPart]));
    const entries = await z.entries();
    expect(entries.map((e) => e.name).sort()).toEqual([
      "index.html",
      "json/memories_history.json",
      "memories/2024-03-15_a-main.jpg",
      "memories/2024-03-15_a-overlay.png",
      "memories/2024-03-15_b-main.mp4",
      "memories/2024-03-16_n.zip",
    ]);
    const a = entries.find((e) => e.name.endsWith("a-main.jpg"))!;
    expect(a.method).toBe(0);
    expect(await z.read(a)).toEqual(jpg(1));
    const html = entries.find((e) => e.name === "index.html")!;
    expect(await z.read(html)).toEqual(jpg(6));
    await expect(new ZipReader(new Blob([jpg(9) as BlobPart])).entries()).rejects.toThrow(/not a zip/);
  });

  it("summarises a zip without extracting", async () => {
    const s = await zipSummary("zip:x", "x.zip", new Blob([outer as BlobPart]));
    expect(s).toMatchObject({ photos: 1, videos: 1, nested_zips: 1, has_metadata: true, error: null });
  });

  it("extracts only photos and the metadata, nested zips included, and resumes", async () => {
    const counts: Record<string, number> = {};
    const existing = new Map<string, number>();
    await extractZip(new ZipReader(new Blob([outer as BlobPart])), 99, counts, existing);
    const keys = (await blobs.keys("staging/99/")).sort();
    expect(keys).toEqual(["staging/99/json/memories_history.json", "staging/99/memories/2024-03-15_a-main.jpg", "staging/99/memories/2024-03-16_n-main.jpg"]);
    expect(await blobs.sizes("staging/99/")).toEqual(new Map(keys.map((key) => [key, key.includes("a-main") ? 201 : key.includes("n-main") ? 203 : 19])));
    expect(counts).toMatchObject({ photos_extracted: 2, metadata_files: 1, videos_skipped: 1, overlays_skipped: 2 });
    const b = await blobs.get("staging/99/memories/2024-03-16_n-main.jpg");
    expect(new Uint8Array(await b!.arrayBuffer())).toEqual(jpg(3));
    const again: Record<string, number> = {};
    await extractZip(new ZipReader(new Blob([outer as BlobPart])), 99, again, existing);
    expect(again.already_extracted).toBe(3);
    expect(again.photos_extracted).toBeUndefined();
    await blobs.deletePrefix("staging/99/");
  });
});

describe("physique filter", () => {
  const S = { filter_clip_weight: 0.65, filter_pose_weight: 0.35, filter_accept: 0.7, filter_reject: 0.3 };
  const pose = (h: number, vis = 1) =>
    ["nose", "left_shoulder", "right_shoulder", "left_elbow", "right_elbow", "left_hip", "right_hip", "left_ankle"].map((name, i) => ({
      name,
      x_px: 10,
      y_px: (i / 7) * h,
      visibility: vis,
      presence: vis,
    }));
  it("scores pose presence, visibility and size", () => {
    expect(poseScore([], 512)).toBe(0);
    expect(poseScore([pose(256)], 512)).toBe(1);
    expect(poseScore([pose(64)], 512)).toBe(0.5);
    expect(poseScore([pose(256), pose(100)], 512)).toBe(0.5);
  });
  it("combines and decides", () => {
    expect(combine(0.8, null, S)).toBe(0.52);
    expect(combine(0.8, 1, S)).toBe(0.87);
    expect(decide(0.7, S)).toBe("auto_accept");
    expect(decide(0.3, S)).toBe("review");
    expect(decide(0.29, S)).toBe("auto_reject");
  });
});
