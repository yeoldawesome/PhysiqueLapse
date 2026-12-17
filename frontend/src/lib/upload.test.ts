import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { inspectPhotoArchives } from "./upload";
import { ZipReader } from "../web/services/zipread";

describe("photo ZIP import", () => {
  const photo = (n: number) => Uint8Array.from([0xff, 0xd8, n, 0xff, 0xd9]);

  it("lists supported photos lazily, preserves archive paths, cleans odd paths and skips macOS metadata", async () => {
    const bytes = zipSync({
      "Album/one.jpg": photo(1),
      "Album/two.heic": photo(2),
      "Album/._hidden.jpg": photo(3),
      "../outside.jpg": photo(4),
      "Album/notes.txt": new TextEncoder().encode("not a photo"),
    });
    const archive = new File([bytes as BlobPart], "iCloud export.zip");
    const plan = await inspectPhotoArchives([archive]);

    expect(plan.photos).toBe(3);
    expect(plan.bytes).toBe(15);
    expect(plan.skippedUnsafe).toBe(0);
    expect(plan.pathAt(0)).toBe("iCloud export/Album/one.jpg");
    // "../" is dropped, the photo stays inside the archive's folder
    expect([0, 1, 2].map((i) => plan.pathAt(i))).toContain("iCloud export/outside.jpg");
    const file = await plan.readFile(0);
    expect(file.name).toBe("one.jpg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(photo(1));
  });

  it("rejects archives with an excessive entry count before reading their directory", async () => {
    const bytes = zipSync({ "one.jpg": photo(1), "two.jpg": photo(2) });
    await expect(new ZipReader(new Blob([bytes as BlobPart])).entries(1)).rejects.toThrow(/more than 1 entries/);
  });

  it("bounds extracted bytes and rejects inconsistent entry sizes", async () => {
    const bytes = zipSync({ "one.jpg": photo(1) });
    const reader = new ZipReader(new Blob([bytes as BlobPart]));
    const [entry] = await reader.entries();

    await expect(reader.read(entry, entry.size - 1)).rejects.toThrow(/exceeds the .* limit/);
    await expect(reader.read({ ...entry, size: entry.size + 1 })).rejects.toThrow(/size does not match/i);
  });

  it("reports invalid archives and archives without supported photos", async () => {
    const invalid = new File(["not a zip"], "broken.zip");
    await expect(inspectPhotoArchives([invalid])).rejects.toThrow(/broken\.zip:.*not a zip/i);

    const bytes = zipSync({ "readme.txt": new TextEncoder().encode("no photos") });
    const archive = new File([bytes as BlobPart], "documents.zip");
    await expect(inspectPhotoArchives([archive])).rejects.toThrow(/no supported photos/i);
  });
});
