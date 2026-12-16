/**
 * Pose examples: the images the classifier learns each pose from (port of services/examples.py).
 *
 * Two sources, both treated the same: library photos whose pose was set by hand (labels table),
 * and images uploaded for a pose (examples table; files in blobs example/{id}, example_thumb/{id}).
 * Left/right pairs are mirrors of each other, so every example also counts, mirrored, for its
 * sibling pose.
 */
import { blobs, db, now, type PoseCategoryRow, type PoseExampleRow } from "../db";
import { decode, resizeLongSide, toJpeg } from "../imaging";
import * as F from "./features";
import { detectImage, pointAsDict, type DetectInput } from "./pose";

export const THUMB_LONG_SIDE = 400;
export const IMAGE_LONG_SIDE = 1600;

/** Categories that exist as a left/right pair. */
export const SIDE_PAIRS: [string, string][] = [
  ["selfie_front_left", "selfie_front_right"],
  ["selfie_flex_left", "selfie_flex_right"],
  ["selfie_side_down_left", "selfie_side_down_right"],
  ["selfie_side_90_left", "selfie_side_90_right"],
  ["side_left", "side_right"],
];

export interface Example {
  category_id: number;
  vector: number[];
  source: "photo" | "upload" | "mirror";
  ref_id: number;
}

export const exampleKey = (id: number) => `example/${id}`;
export const thumbKey = (id: number) => `example_thumb/${id}`;

/** Landmarks -> feature vector for an image that is not in the library (no caching). */
export async function featuresForImage(img: ImageBitmap, opts: { longSide: number; tta: boolean }): Promise<number[] | null> {
  const small = resizeLongSide(img, opts.longSide);
  const { pose } = await detectImage(small as DetectInput, { tta: opts.tta, masks: false });
  const w = small.width;
  const h = small.height;
  small.width = 1;
  if (!pose) return null;
  return F.compute({ model: "", detected: true, num_people: 1, image_w: w, image_h: h, points: pose.map(pointAsDict) });
}

/** Store an uploaded example image and its pose features. Throws RangeError when no person is found. */
export async function addUpload(category: PoseCategoryRow, filename: string, file: Blob, opts: { longSide: number; tta: boolean }): Promise<PoseExampleRow> {
  const img = await decode(file);
  try {
    const vec = await featuresForImage(img, opts);
    if (vec === null) throw new RangeError(`no person found in ${filename}`);
    const ex = db.insert("examples", {
      pose_category_id: category.id,
      original_filename: filename,
      vector: vec,
      feature_version: F.FEATURE_VERSION,
      created_at: now(),
    });
    const big = resizeLongSide(img, IMAGE_LONG_SIDE);
    await blobs.put(exampleKey(ex.id), await toJpeg(big, 0.9));
    big.width = 1;
    const th = resizeLongSide(img, THUMB_LONG_SIDE);
    await blobs.put(thumbKey(ex.id), await toJpeg(th, 0.85));
    th.width = 1;
    return ex;
  } finally {
    img.close();
  }
}

export async function deleteExample(ex: PoseExampleRow): Promise<void> {
  await blobs.deleteMany([exampleKey(ex.id), thumbKey(ex.id)]);
  db.delete("examples", ex.id);
}

/** category id -> id of its mirror-image pose (left <-> right). */
export function siblingMap(): Map<number, number> {
  const byKey = new Map<string, number>();
  for (const c of db.all("categories")) if (c.rule_key) byKey.set(c.rule_key, c.id);
  const out = new Map<number, number>();
  for (const [a, b] of SIDE_PAIRS) {
    if (byKey.has(a) && byKey.has(b)) {
      out.set(byKey.get(a)!, byKey.get(b)!);
      out.set(byKey.get(b)!, byKey.get(a)!);
    }
  }
  return out;
}

/** Every usable example (library labels + uploads), plus each one mirrored for its sibling pose. */
export function trainingSet(opts: { excludePhoto?: number | null; excludeExample?: number | null; mirror?: boolean } = {}): Example[] {
  const n = F.FEATURE_NAMES.length;
  const out: Example[] = [];
  for (const lab of db.all("labels").sort((a, b) => a.id - b.id)) {
    if (lab.photo_id === opts.excludePhoto) continue;
    const feats = db.get("features", lab.photo_id);
    const vec = feats && feats.vector?.length ? feats.vector : lab.vector;
    if (vec?.length === n) out.push({ category_id: lab.pose_category_id, vector: [...vec], source: "photo", ref_id: lab.photo_id });
  }
  for (const ex of db.all("examples").sort((a, b) => a.id - b.id)) {
    if (ex.id === opts.excludeExample) continue;
    if (ex.vector?.length === n) out.push({ category_id: ex.pose_category_id, vector: [...ex.vector], source: "upload", ref_id: ex.id });
  }
  if (opts.mirror ?? true) {
    const sib = siblingMap();
    const mirrored = out.map((e) => ({ category_id: sib.get(e.category_id) ?? e.category_id, vector: F.mirror(e.vector), source: "mirror" as const, ref_id: e.ref_id }));
    out.push(...mirrored);
  }
  return out;
}
