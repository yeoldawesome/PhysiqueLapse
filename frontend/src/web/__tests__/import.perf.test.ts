import "fake-indexeddb/auto";
import { beforeAll, describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { blobs, db } from "../db";
import { hexOf, peekSize } from "../imaging";
import { ZipReader } from "../services/zipread";

/** A JPEG skeleton: SOI, optional Exif APP1 with one orientation tag, SOF0 with the size, EOI. */
function jpegHeader(w: number, h: number, orientation?: number): Blob {
  const parts: number[] = [0xff, 0xd8];
  if (orientation !== undefined) {
    const tiff = [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0];
    const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    parts.push(0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255, ...body);
  }
  parts.push(0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xd9);
  return new Blob([Uint8Array.from(parts)]);
}

describe("peekSize", () => {
  it("reads JPEG dimensions and applies EXIF rotation", async () => {
    expect(await peekSize(jpegHeader(1242, 2208))).toEqual([1242, 2208]);
    expect(await peekSize(jpegHeader(1242, 2208, 1))).toEqual([1242, 2208]);
    expect(await peekSize(jpegHeader(1242, 2208, 6))).toEqual([2208, 1242]);
    expect(await peekSize(jpegHeader(300, 200, 8))).toEqual([200, 300]);
  });
  it("returns null for unknown data", async () => {
    expect(await peekSize(new Blob(["hello world, not an image"]))).toBeNull();
  });
  it("reads PNG dimensions", async () => {
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(await peekSize(new Blob([png]))).toEqual([640, 480]);
  });
});

describe("hexOf", () => {
  it("matches the per-byte padStart form", () => {
    const b = Uint8Array.from([0, 1, 15, 16, 255]).buffer;
    expect(hexOf(b)).toBe("00010f10ff");
  });
});

describe("ZipReader.readMany", () => {
  const rnd = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 17 + ((i >> 3) ^ seed)) & 255);
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]> = {};
  for (let i = 0; i < 12; i++) files[`memories/p${i}.jpg`] = [rnd(2000 + i * 300, i), { level: i % 2 ? 0 : 6 }];
  files["memories/big-video.mp4"] = [rnd(600_000, 99), { level: 0 }];
  files["json/x.json"] = new TextEncoder().encode('{"a":1}');

  it("returns the same bytes as read(), for stored and deflated entries, across runs and gaps", async () => {
    const reader = new ZipReader(new Blob([zipSync(files as never) as BlobPart]));
    const all = (await reader.entries()).filter((e) => !e.isDir);
    const wanted = all.filter((e) => !e.name.endsWith(".mp4"));
    const seen = new Map<string, Uint8Array>();
    // tiny runs and a tiny gap force many slices, including the skipped video between entries
    await reader.readMany(wanted, (e, d) => void seen.set(e.name, d.slice()), { maxRunBytes: 9000, maxGapBytes: 1000 });
    expect(seen.size).toBe(wanted.length);
    for (const e of wanted) expect(seen.get(e.name)).toEqual(await reader.read(e));
    const one = new Map<string, Uint8Array>();
    await reader.readMany(wanted, (e, d) => void one.set(e.name, d.slice()));
    for (const e of wanted) expect(one.get(e.name)).toEqual(seen.get(e.name));
  });

  it("falls back to read() for an entry larger than a run", async () => {
    const reader = new ZipReader(new Blob([zipSync(files as never) as BlobPart]));
    const video = (await reader.entries()).find((e) => e.name.endsWith(".mp4"))!;
    let got: Uint8Array | null = null;
    await reader.readMany([video], (_e, d) => void (got = d.slice()), { maxRunBytes: 100_000 });
    expect(got).toEqual(rnd(600_000, 99));
  });
});

describe("blobs: picked files held by handle", () => {
  beforeAll(async () => {
    await db.open();
  });

  it("reads, lists, sizes and deletes lazily held files like stored ones, and persist() stores them", async () => {
    await blobs.put("staging/9/stored.jpg", new Blob(["stored"]));
    blobs.putLazy("staging/9/held.jpg", new Blob(["held-bytes"]));
    expect(await (await blobs.get("staging/9/held.jpg"))!.text()).toBe("held-bytes");
    expect(await blobs.has("staging/9/held.jpg")).toBe(true);
    expect(await blobs.keys("staging/9/")).toEqual(["staging/9/held.jpg", "staging/9/stored.jpg"]);
    expect((await blobs.sizes("staging/9/")).get("staging/9/held.jpg")).toBe(10);
    await blobs.persist("staging/9/held.jpg");
    expect(blobs.lazyCount).toBe(0);
    expect(await (await blobs.get("staging/9/held.jpg"))!.text()).toBe("held-bytes");
    blobs.putLazy("staging/9/other.jpg", new Blob(["x"]));
    expect(await blobs.deletePrefix("staging/9/")).toBe(3);
    expect(await blobs.keys("staging/9/")).toEqual([]);
    expect(await blobs.has("staging/9/other.jpg")).toBe(false);
  });

  it("persistAll() moves every held file into the store", async () => {
    blobs.putLazy("staging/8/a.jpg", new Blob(["a"]));
    blobs.putLazy("staging/8/b.jpg", new Blob(["b"]));
    await blobs.persistAll();
    expect(blobs.lazyCount).toBe(0);
    expect(await blobs.keys("staging/8/")).toEqual(["staging/8/a.jpg", "staging/8/b.jpg"]);
    await blobs.deletePrefix("staging/8/");
  });
});

describe("Snapchat extraction records hashes while unzipping", () => {
  it("stores the sha256 and size of every staged photo and skips already staged ones on resume", async () => {
    const { extractZip } = await import("../services/snapchat");
    await db.open();
    const photo = (n: number) => Uint8Array.from({ length: 3000 }, (_, i) => (i * 7 + n * 13) & 255);
    const zip = zipSync({
      "memories/2023-01-01_a.jpg": [photo(1), { level: 6 }],
      "memories/2023-01-02_b.jpg": [photo(2), { level: 0 }],
      "memories/2023-01-02_b-overlay.png": photo(3),
      "memories/2023-01-03_c.mp4": photo(4),
      "json/memories_history.json": new TextEncoder().encode("{}"),
    });
    const staged: Record<string, [string, number]> = {};
    const existing = new Map<string, number>();
    const counts: Record<string, number> = {};
    await extractZip(new ZipReader(new Blob([zip as BlobPart])), 77, counts, existing, 0, undefined, undefined, undefined, staged);
    expect(counts.photos_extracted).toBe(2);
    expect(counts.overlays_skipped).toBe(1);
    expect(counts.videos_skipped).toBe(1);
    const keys = Object.keys(staged).sort();
    expect(keys).toEqual(["staging/77/json/memories_history.json", "staging/77/memories/2023-01-01_a.jpg", "staging/77/memories/2023-01-02_b.jpg"]);
    for (const k of keys) {
      const blob = (await blobs.get(k))!;
      const want = hexOf(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
      expect(staged[k]).toEqual([want, blob.size]);
    }
    const again: Record<string, number> = {};
    await extractZip(new ZipReader(new Blob([zip as BlobPart])), 77, again, existing, 0, undefined, undefined, undefined, {});
    expect(again.already_extracted).toBe(3);
    expect(again.photos_extracted).toBeUndefined();
    await blobs.deletePrefix("staging/77/");
  });
});
