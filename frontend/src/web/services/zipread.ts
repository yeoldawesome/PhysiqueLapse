/**
 * Read zip files lazily from a Blob / File: the central directory once, then one entry at a time
 * with blob.slice(), so a multi-GB Snapchat export picked on a phone is never loaded (or copied)
 * whole. Handles ZIP64 (archives over 4 GB or with more than 65,535 entries), stored and deflated
 * entries (fflate). Works in browsers and in Node (Blob).
 */
import { Inflate, inflateSync } from "fflate";
import { timed } from "../perf";

export interface ZipEntry {
  name: string;
  method: number; // 0 stored, 8 deflate
  compressedSize: number;
  size: number;
  offset: number; // local header offset
  dosTime: number;
  dosDate: number;
  isDir: boolean;
}

const u16 = (v: DataView, o: number) => v.getUint16(o, true);
const u32 = (v: DataView, o: number) => v.getUint32(o, true);
const u64 = (v: DataView, o: number) => v.getUint32(o, true) + v.getUint32(o + 4, true) * 2 ** 32;

async function bytesOf(b: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await b.slice(start, end).arrayBuffer());
}

const utf8 = new TextDecoder("utf-8");
const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
function decodeName(b: Uint8Array, isUtf8: boolean): string {
  if (isUtf8 || b.every((c) => c < 0x80)) return utf8.decode(b);
  return [...b].map((c) => (c < 0x80 ? String.fromCharCode(c) : CP437[c - 0x80])).join("");
}

export class ZipReader {
  constructor(readonly blob: Blob) {}

  /** Every entry (central directory order). Throws when the blob is not a readable zip. */
  async entries(maxEntries = Number.POSITIVE_INFINITY, maxDirectoryBytes = Number.POSITIVE_INFINITY): Promise<ZipEntry[]> {
    const size = this.blob.size;
    if (size < 22) throw new Error("not a zip file (too small)");
    const tailLen = Math.min(size, 22 + 65535 + 20);
    const tail = await bytesOf(this.blob, size - tailLen, size);
    const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (u32(tv, i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error("not a zip file (no end of central directory)");
    let count = u16(tv, eocd + 10);
    let cdSize = u32(tv, eocd + 12);
    let cdOffset = u32(tv, eocd + 16);
    // ZIP64: the locator sits right before the EOCD record
    if (eocd >= 20 && u32(tv, eocd - 20) === 0x07064b50) {
      const recOff = u64(tv, eocd - 20 + 8);
      const rec = await bytesOf(this.blob, recOff, recOff + 56);
      const rv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
      if (u32(rv, 0) !== 0x06064b50) throw new Error("broken zip64 record");
      count = u64(rv, 32);
      cdSize = u64(rv, 40);
      cdOffset = u64(rv, 48);
    }
    if (Number.isFinite(maxEntries) && (!Number.isSafeInteger(count) || count > maxEntries)) {
      throw new Error(`zip has more than ${maxEntries} entries`);
    }
    if (Number.isFinite(maxDirectoryBytes) && cdSize > maxDirectoryBytes) {
      throw new Error(`zip central directory exceeds ${maxDirectoryBytes} bytes`);
    }
    if (cdOffset + cdSize > size) throw new Error("not a zip file (central directory out of range; is the download complete?)");
    const cd = await bytesOf(this.blob, cdOffset, cdOffset + cdSize);
    const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const out: ZipEntry[] = [];
    let p = 0;
    for (let n = 0; n < count && p + 46 <= cd.length; n++) {
      if (u32(v, p) !== 0x02014b50) throw new Error("broken central directory");
      const flags = u16(v, p + 8);
      const method = u16(v, p + 10);
      const dosTime = u16(v, p + 12);
      const dosDate = u16(v, p + 14);
      let comp = u32(v, p + 20);
      let unc = u32(v, p + 24);
      const nameLen = u16(v, p + 28);
      const extraLen = u16(v, p + 30);
      const commentLen = u16(v, p + 32);
      let offset = u32(v, p + 42);
      const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);
      // zip64 extended information: only the fields that are 0xFFFFFFFF, in this order
      let e = p + 46 + nameLen;
      const eEnd = e + extraLen;
      while (e + 4 <= eEnd) {
        const id = u16(v, e);
        const len = u16(v, e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (unc === 0xffffffff) {
            unc = u64(v, q);
            q += 8;
          }
          if (comp === 0xffffffff) {
            comp = u64(v, q);
            q += 8;
          }
          if (offset === 0xffffffff) offset = u64(v, q);
        }
        e += 4 + len;
      }
      out.push({ name, method, compressedSize: comp, size: unc, offset, dosTime, dosDate, isDir: name.endsWith("/") });
      p = eEnd + commentLen;
    }
    return out;
  }

  /** Where the entry's compressed bytes start (after its local header). */
  private async dataStart(e: ZipEntry): Promise<number> {
    const h = await bytesOf(this.blob, e.offset, e.offset + 30);
    const hv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    if (u32(hv, 0) !== 0x04034b50) throw new Error(`broken local header for ${e.name}`);
    return e.offset + 30 + u16(hv, 26) + u16(hv, 28);
  }

  /** Bytes to fetch from the local header offset so header + data usually arrive in one read. */
  private span(e: ZipEntry): number {
    return 30 + e.name.length * 3 + 64 + e.compressedSize;
  }

  /** The compressed bytes of `e` out of `raw` (which starts at e.offset), or null when raw is too short. */
  private payload(e: ZipEntry, raw: Uint8Array): Uint8Array | null {
    if (raw.length < 30) return null;
    const hv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (u32(hv, 0) !== 0x04034b50) throw new Error(`broken local header for ${e.name}`);
    const start = 30 + u16(hv, 26) + u16(hv, 28);
    return start + e.compressedSize <= raw.length ? raw.subarray(start, start + e.compressedSize) : null;
  }

  private check(e: ZipEntry, maxOutputBytes: number): void {
    if (!Number.isSafeInteger(e.size) || e.size < 0) throw new Error(`${e.name}: invalid uncompressed size`);
    if (e.size > maxOutputBytes) throw new Error(`${e.name}: uncompressed entry exceeds the ${maxOutputBytes}-byte limit`);
    if (!Number.isSafeInteger(e.compressedSize) || e.compressedSize < 0) throw new Error(`${e.name}: invalid compressed size`);
    if (e.offset + 30 + e.compressedSize > this.blob.size) throw new Error(`${e.name}: compressed entry extends beyond the archive`);
  }

  /** Uncompress the whole compressed bytes of an entry (<= 16 MB compressed). */
  private unpack(e: ZipEntry, comp: Uint8Array): Uint8Array {
    if (e.method === 0) {
      if (comp.length !== e.size) throw new Error(`${e.name}: uncompressed size does not match the ZIP directory`);
      return comp;
    }
    if (e.method !== 8) throw new Error(`${e.name}: unsupported compression method ${e.method}`);
    const out = timed("inflate", () => inflateSync(comp, e.size ? { out: new Uint8Array(e.size) } : undefined));
    if (out.length !== e.size) throw new Error(`${e.name}: uncompressed size does not match the ZIP directory`);
    return out;
  }

  /** The entry's bytes, uncompressed. Large deflated entries are inflated in 4 MB slices. */
  async read(e: ZipEntry, maxOutputBytes = Number.POSITIVE_INFINITY): Promise<Uint8Array> {
    this.check(e, maxOutputBytes);
    if (e.compressedSize <= 16 << 20) {
      // header and data in one read (the old path did two sequential blob reads per entry)
      const raw = await bytesOf(this.blob, e.offset, Math.min(this.blob.size, e.offset + this.span(e)));
      let comp = this.payload(e, raw);
      if (!comp) {
        const start = await this.dataStart(e);
        if (start + e.compressedSize > this.blob.size) throw new Error(`${e.name}: compressed entry extends beyond the archive`);
        comp = await bytesOf(this.blob, start, start + e.compressedSize);
      }
      return this.unpack(e, comp);
    }
    const start = await this.dataStart(e);
    if (start + e.compressedSize > this.blob.size) throw new Error(`${e.name}: compressed entry extends beyond the archive`);
    if (e.method === 0) {
      const out = await bytesOf(this.blob, start, start + e.compressedSize);
      if (out.length !== e.size) throw new Error(`${e.name}: uncompressed size does not match the ZIP directory`);
      return out;
    }
    if (e.method !== 8) throw new Error(`${e.name}: unsupported compression method ${e.method}`);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const inf = new Inflate((chunk) => {
      if (total + chunk.length > e.size || total + chunk.length > maxOutputBytes) {
        throw new Error(`${e.name}: uncompressed entry exceeds its declared size or configured limit`);
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    const STEP = 4 << 20;
    for (let o = 0; o < e.compressedSize; o += STEP) {
      const end = Math.min(e.compressedSize, o + STEP);
      inf.push(await bytesOf(this.blob, start + o, start + end), end >= e.compressedSize);
    }
    if (total !== e.size) throw new Error(`${e.name}: uncompressed size does not match the ZIP directory`);
    const out = new Uint8Array(total);
    let q = 0;
    for (const c of chunks) {
      out.set(c, q);
      q += c.length;
    }
    return out;
  }

  /**
   * Read many entries with few blob reads: entries that sit close together in the archive are
   * fetched as one slice (up to `maxRunBytes`, gaps up to `maxGapBytes`, e.g. a skipped video
   * between two photos is not read when it is bigger than the gap), and the next slice is
   * fetched while `each` works on the current one. Entries are visited in archive order.
   * Memory held: about two slices.
   */
  async readMany(
    entries: ZipEntry[],
    each: (e: ZipEntry, data: Uint8Array) => Promise<void> | void,
    opts: { maxRunBytes?: number; maxGapBytes?: number; maxOutputBytes?: number } = {},
  ): Promise<void> {
    const maxRun = opts.maxRunBytes ?? 8 << 20;
    const maxGap = opts.maxGapBytes ?? 256 << 10;
    const maxOut = opts.maxOutputBytes ?? Number.POSITIVE_INFINITY;
    const sorted = [...entries].sort((a, b) => a.offset - b.offset);
    const runs: { from: number; to: number; items: ZipEntry[] }[] = [];
    for (const e of sorted) {
      this.check(e, maxOut);
      const end = Math.min(this.blob.size, e.offset + this.span(e));
      const last = runs[runs.length - 1];
      if (last && e.compressedSize <= maxRun && last.items[0].compressedSize <= maxRun && e.offset - last.to <= maxGap && end - last.from <= maxRun) {
        last.items.push(e);
        last.to = Math.max(last.to, end);
      } else runs.push({ from: e.offset, to: end, items: [e] });
    }
    const fetchRun = (r: (typeof runs)[number]) => (r.items.length === 1 && r.items[0].compressedSize > maxRun ? null : bytesOf(this.blob, r.from, r.to));
    let next = runs.length ? fetchRun(runs[0]) : null;
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const raw = next ? await next : null;
      next = i + 1 < runs.length ? fetchRun(runs[i + 1]) : null;
      for (const e of run.items) {
        let comp: Uint8Array | null = null;
        if (raw) comp = this.payload(e, raw.subarray(e.offset - run.from));
        await each(e, comp ? this.unpack(e, comp) : await this.read(e, maxOut));
      }
    }
  }
}

/** A zip entry's DOS timestamp as local time in ms (like time.mktime(info.date_time)). */
export function dosTimeMs(e: Pick<ZipEntry, "dosDate" | "dosTime">): number {
  const d = e.dosDate;
  const t = e.dosTime;
  return new Date(((d >> 9) & 0x7f) + 1980, ((d >> 5) & 0xf) - 1, d & 0x1f, (t >> 11) & 0x1f, (t >> 5) & 0x3f, (t & 0x1f) * 2).getTime();
}
