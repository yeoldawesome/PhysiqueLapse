import { describe, expect, it } from "vitest";
import { addDaysNaive, dateFromFilename, dateFromMtime, parseExifDatetime, parseIsoInput, resolveDate, utcToLocal } from "../services/dates";
import { localIso } from "../db";

// expected values computed with backend/app/services/dates.py
const FILENAMES: [string, string | null][] = [
  ["IMG_20240315_093000.jpg", "2024-03-15T09:30:00"],
  ["PXL_20240315_093000123.jpg", "2024-03-15T09:30:00"],
  ["Screenshot_20240315-093000.png", "2024-03-15T09:30:00"],
  ["2024-03-15 09.30.00.jpg", "2024-03-15T09:30:00"],
  ["2024-03-15_09-30-00.jpg", "2024-03-15T09:30:00"],
  ["2024-03-15T093000.jpg", "2024-03-15T09:30:00"],
  ["Snapchat-2024-03-15.jpg", "2024-03-15T00:00:00"],
  ["20240315.jpg", "2024-03-15T00:00:00"],
  ["IMG_0058.JPEG", null],
  ["photo_20241345_120000.jpg", null],
  ["memories/2023-12-31_23-59-59-main.jpg", "2023-12-31T23:59:59"],
  ["abc20240230def.jpg", null],
  ["2024-03-15_25-30-00.jpg", "2024-03-15T00:00:00"],
  ["x_2019-02-28 07.05.jpg", "2019-02-28T07:05:00"],
  ["20240101_999999.jpg", "2024-01-01T00:00:00"],
  ["12345678.jpg", null],
  ["2036-01-01.jpg", null],
  ["IMG-20240315-WA0001.jpg", "2024-03-15T00:00:00"],
  ["folder\\2022-06-01 10.11.12.heic", "2022-06-01T10:11:12"],
];

describe("dates (port of services/dates.py)", () => {
  it.each(FILENAMES)("filename %s", (name, want) => {
    expect(dateFromFilename(name)).toBe(want);
  });

  it("epoch names are local time", () => {
    const ms = 1700000000123;
    expect(dateFromFilename(`snap_${ms}.jpg`)).toBe(localIso(new Date(ms)));
    expect(dateFromFilename("1700000000.jpg")).toBe(localIso(new Date(1700000000 * 1000)));
  });

  it.each([
    ["2024:03:15 09:30:00", "2024-03-15T09:30:00"],
    ["0000:00:00 00:00:00", null],
    ["2024:03:15 09:30", "2024-03-15T09:30:00"],
    ["2024-03-15T09:30:60", "2024-03-15T09:30:59"],
    ["  2024:02:30 10:00:00", null],
    ["2024:03:15 24:00:00", null],
  ])("exif %s", (v, want) => {
    expect(parseExifDatetime(v)).toBe(want);
  });

  it("resolves in priority order", () => {
    const mtime = new Date(2021, 4, 6, 7, 8, 9).getTime();
    expect(resolveDate({ exif: { DateTimeOriginal: "2020:01:02 03:04:05" }, filename: "20240101.jpg", mtimeMs: mtime })).toEqual({
      taken_at: "2020-01-02T03:04:05",
      source: "exif",
      confidence: "high",
    });
    expect(resolveDate({ exif: { DateTimeDigitized: "2020:01:02 03:04:05" } }).source).toBe("exif");
    expect(resolveDate({ snapchatDate: "2022-02-02T10:00:00", snapchatConfidence: "medium", filename: "20240101.jpg" })).toEqual({
      taken_at: "2022-02-02T10:00:00",
      source: "snapchat_metadata",
      confidence: "medium",
    });
    expect(resolveDate({ filename: "20240101.jpg", mtimeMs: mtime })).toEqual({ taken_at: "2024-01-01T00:00:00", source: "filename", confidence: "medium" });
    expect(resolveDate({ filename: "IMG_1.jpg", mtimeMs: mtime })).toEqual({ taken_at: "2021-05-06T07:08:09", source: "file_mtime", confidence: "low" });
    expect(resolveDate({ filename: "IMG_1.jpg" })).toEqual({ taken_at: null, source: "none", confidence: "low" });
    expect(dateFromMtime(new Date(1990, 1, 1).getTime())).toBeNull();
  });

  it("naive datetime helpers", () => {
    expect(parseIsoInput("2024-03-15T09:30")).toBe("2024-03-15T09:30:00");
    expect(parseIsoInput("2024-03-15T09:30:12.123Z")).toBe("2024-03-15T09:30:12");
    expect(parseIsoInput("2024-03-15T09:30:12junk")).toBeNull();
    expect(parseIsoInput("2024-03-15 09:30:12+02:00")).toBe("2024-03-15T09:30:12");
    expect(parseIsoInput("2024-03-15")).toBe("2024-03-15T00:00:00");
    expect(parseIsoInput("2024-02-30T00:00")).toBeNull();
    expect(addDaysNaive("2024-03-09T23:30:00", 1)).toBe("2024-03-10T23:30:00");
    expect(addDaysNaive("2024-03-01T00:00:00", -1)).toBe("2024-02-29T00:00:00");
    expect(addDaysNaive("2024-03-01T00:00:00", 0.5)).toBe("2024-03-01T12:00:00");
    expect(utcToLocal("2024-07-01 12:00:00 UTC", "America/New_York")).toBe("2024-07-01T08:00:00");
    expect(utcToLocal("2024-01-01 00:30:00", "Europe/Berlin")).toBe("2024-01-01T01:30:00");
  });
});
