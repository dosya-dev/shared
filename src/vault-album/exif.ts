/**
 * A small, dependency-free EXIF reader for Vault photos (B3).
 *
 * It reads only what the photo index needs: the capture time, GPS position,
 * pixel size and orientation. The bytes come from a decrypted Vault file, so
 * they are treated as hostile: every offset is bounds-checked, each IFD is
 * read at most once, an IFD is capped at 512 entries, and the search for the
 * EXIF block stops after the first 512 KB. It never throws; anything it
 * cannot read comes back as null.
 *
 * Works for JPEG (APP1 "Exif\0\0") and HEIC/HEIF (the Exif item also starts
 * with "Exif\0\0" before its TIFF header). Nothing it reads leaves the device.
 */

export interface PhotoMeta {
  takenAt: number | null;
  lat: number | null;
  lng: number | null;
  width: number | null;
  height: number | null;
  orientation: number | null;
}

const SCAN_LIMIT = 524_288;
const MAX_IFD_ENTRIES = 512;

const TAG_ORIENTATION = 0x0112;
const TAG_EXIF_IFD = 0x8769;
const TAG_GPS_IFD = 0x8825;
const TAG_DATETIME_ORIGINAL = 0x9003;
const TAG_PIXEL_X = 0xa002;
const TAG_PIXEL_Y = 0xa003;
const TAG_GPS_LAT_REF = 1;
const TAG_GPS_LAT = 2;
const TAG_GPS_LNG_REF = 3;
const TAG_GPS_LNG = 4;

/** Byte size of one value, by TIFF type. Unknown types are skipped. */
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

function empty(): PhotoMeta {
  return { takenAt: null, lat: null, lng: null, width: null, height: null, orientation: null };
}

interface IfdEntry {
  type: number;
  count: number;
  /** Absolute offset of the value bytes in the whole buffer, already bounds-checked. */
  at: number;
}

class Tiff {
  constructor(
    private readonly b: Uint8Array,
    /** Absolute offset of the TIFF header; IFD offsets are relative to it. */
    private readonly base: number,
    private readonly le: boolean,
  ) {}

  u16(abs: number): number | null {
    if (abs < 0 || abs + 2 > this.b.length) return null;
    const x = this.b[abs]!;
    const y = this.b[abs + 1]!;
    return this.le ? x | (y << 8) : (x << 8) | y;
  }

  u32(abs: number): number | null {
    if (abs < 0 || abs + 4 > this.b.length) return null;
    const [p, q, r, s] = [this.b[abs]!, this.b[abs + 1]!, this.b[abs + 2]!, this.b[abs + 3]!];
    return this.le ? ((s << 24) >>> 0) + (r << 16) + (q << 8) + p : ((p << 24) >>> 0) + (q << 16) + (r << 8) + s;
  }

  /** Read the IFD at `rel` (relative to the TIFF header). Null when it is out of bounds. */
  ifd(rel: number): Map<number, IfdEntry> | null {
    const start = this.base + rel;
    const n = this.u16(start);
    if (n === null) return null;
    const out = new Map<number, IfdEntry>();
    const count = Math.min(n, MAX_IFD_ENTRIES);
    for (let i = 0; i < count; i++) {
      const e = start + 2 + i * 12;
      if (e + 12 > this.b.length) break;
      const tag = this.u16(e)!;
      const type = this.u16(e + 2)!;
      const valueCount = this.u32(e + 4)!;
      const size = TYPE_SIZE[type];
      if (size === undefined || valueCount === 0) continue;
      const total = size * valueCount;
      let at: number;
      if (total <= 4) at = e + 8;
      else at = this.base + this.u32(e + 8)!;
      if (at < 0 || at + total > this.b.length) continue;
      if (!out.has(tag)) out.set(tag, { type, count: valueCount, at });
    }
    return out;
  }

  uint(entry: IfdEntry | undefined): number | null {
    if (!entry) return null;
    if (entry.type === 3) return this.u16(entry.at);
    if (entry.type === 4) return this.u32(entry.at);
    return null;
  }

  ascii(entry: IfdEntry | undefined, max: number): string | null {
    if (!entry || (entry.type !== 2 && entry.type !== 7)) return null;
    const n = Math.min(entry.count, max);
    let s = "";
    for (let i = 0; i < n; i++) {
      const c = this.b[entry.at + i]!;
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  /** `count` unsigned rationals; null if any denominator is zero. */
  rationals(entry: IfdEntry | undefined, count: number): number[] | null {
    if (!entry || entry.type !== 5 || entry.count < count) return null;
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const num = this.u32(entry.at + i * 8);
      const den = this.u32(entry.at + i * 8 + 4);
      if (num === null || den === null || den === 0) return null;
      out.push(num / den);
    }
    return out;
  }
}

/** Find "Exif\0\0" followed by a TIFF header within the first 512 KB. */
function findTiff(b: Uint8Array): { base: number; le: boolean } | null {
  const end = Math.min(b.length, SCAN_LIMIT) - 10;
  for (let i = 0; i <= end; i++) {
    if (b[i] !== 0x45 || b[i + 1] !== 0x78 || b[i + 2] !== 0x69 || b[i + 3] !== 0x66 || b[i + 4] !== 0 || b[i + 5] !== 0) continue;
    const t = i + 6;
    if (b[t] === 0x49 && b[t + 1] === 0x49 && b[t + 2] === 0x2a && b[t + 3] === 0) return { base: t, le: true };
    if (b[t] === 0x4d && b[t + 1] === 0x4d && b[t + 2] === 0 && b[t + 3] === 0x2a) return { base: t, le: false };
  }
  return null;
}

const DATE_RE = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/;

/** "YYYY:MM:DD HH:MM:SS" read as UTC wall clock -> unix seconds. */
function parseExifDate(s: string | null): number | null {
  if (!s) return null;
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (y < 1800 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || se > 60) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, se);
  if (!Number.isFinite(ms)) return null;
  // Reject a day that does not exist (Date.UTC rolls 31 Feb into March).
  if (new Date(ms).getUTCDate() !== d && se !== 60) return null;
  return Math.floor(ms / 1000);
}

function dms(parts: number[] | null, ref: string | null, negative: string): number | null {
  if (!parts) return null;
  const [d, m, s] = parts as [number, number, number];
  const v = d + m / 60 + s / 3600;
  if (!Number.isFinite(v)) return null;
  return ref !== null && ref.trim().toUpperCase() === negative ? -v : v;
}

/** The api's validateCoords rules: finite, in range, and not Null Island. */
function validCoords(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  return !(Math.abs(lat) < 1e-9 && Math.abs(lng) < 1e-9);
}

function positive(n: number | null): number | null {
  return n !== null && n > 0 ? n : null;
}

/** Never throws: all-null on anything unreadable. */
export function readPhotoMeta(bytes: Uint8Array): PhotoMeta {
  const meta = empty();
  try {
    if (!(bytes instanceof Uint8Array) || bytes.length < 16) return meta;
    const found = findTiff(bytes);
    if (!found) return meta;
    const t = new Tiff(bytes, found.base, found.le);
    const ifd0Rel = t.u32(found.base + 4);
    if (ifd0Rel === null) return meta;
    const ifd0 = t.ifd(ifd0Rel);
    if (!ifd0) return meta;

    const orientation = t.uint(ifd0.get(TAG_ORIENTATION));
    if (orientation !== null && orientation >= 1 && orientation <= 8) meta.orientation = orientation;

    // Each sub-IFD is read once, and never when it points back at IFD0.
    const seen = new Set<number>([ifd0Rel]);
    const exifRel = t.uint(ifd0.get(TAG_EXIF_IFD));
    if (exifRel !== null && !seen.has(exifRel)) {
      seen.add(exifRel);
      const exif = t.ifd(exifRel);
      if (exif) {
        meta.takenAt = parseExifDate(t.ascii(exif.get(TAG_DATETIME_ORIGINAL), 32));
        meta.width = positive(t.uint(exif.get(TAG_PIXEL_X)));
        meta.height = positive(t.uint(exif.get(TAG_PIXEL_Y)));
      }
    }

    const gpsRel = t.uint(ifd0.get(TAG_GPS_IFD));
    if (gpsRel !== null && !seen.has(gpsRel)) {
      seen.add(gpsRel);
      const gps = t.ifd(gpsRel);
      if (gps) {
        const lat = dms(t.rationals(gps.get(TAG_GPS_LAT), 3), t.ascii(gps.get(TAG_GPS_LAT_REF), 2), "S");
        const lng = dms(t.rationals(gps.get(TAG_GPS_LNG), 3), t.ascii(gps.get(TAG_GPS_LNG_REF), 2), "W");
        if (validCoords(lat, lng)) {
          meta.lat = lat;
          meta.lng = lng;
        }
      }
    }
    return meta;
  } catch {
    return empty();
  }
}
