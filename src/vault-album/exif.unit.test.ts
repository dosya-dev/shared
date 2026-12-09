import { describe, expect, it } from "vitest";
import { readPhotoMeta, type PhotoMeta } from "./exif";

// ── a tiny TIFF/EXIF builder ──

type Value =
  | { short: number[] }
  | { long: number[] }
  | { ascii: string }
  | { rational: [number, number][] }
  | { ifd: number }; // LONG pointer to IFD #n (laid out by the builder)

type Entry = { tag: number; v: Value };

const NULL_META: PhotoMeta = { takenAt: null, lat: null, lng: null, width: null, height: null, orientation: null };

function buildTiff(le: boolean, ifds: Entry[][]): number[] {
  const u16 = (n: number) => (le ? [n & 255, (n >> 8) & 255] : [(n >> 8) & 255, n & 255]);
  const u32 = (n: number) => (le ? [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255] : [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const ifdSize = (es: Entry[]) => 2 + es.length * 12 + 4;
  const ifdOffsets: number[] = [];
  let at = 8;
  for (const es of ifds) {
    ifdOffsets.push(at);
    at += ifdSize(es);
  }
  const data: number[] = [];
  const dataBase = at;
  const out: number[] = [...(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a]), ...u32(8)];
  for (const es of ifds) {
    out.push(...u16(es.length));
    for (const { tag, v } of es) {
      let type: number;
      let count: number;
      let bytes: number[];
      if ("short" in v) [type, count, bytes] = [3, v.short.length, v.short.flatMap(u16)];
      else if ("long" in v) [type, count, bytes] = [4, v.long.length, v.long.flatMap(u32)];
      else if ("ifd" in v) [type, count, bytes] = [4, 1, u32(ifdOffsets[v.ifd]!)];
      else if ("ascii" in v) [type, count, bytes] = [2, v.ascii.length + 1, [...v.ascii].map((c) => c.charCodeAt(0)).concat(0)];
      else [type, count, bytes] = [5, v.rational.length, v.rational.flatMap(([n, d]) => [...u32(n), ...u32(d)])];
      out.push(...u16(tag), ...u16(type), ...u32(count));
      if (bytes.length <= 4) {
        out.push(...bytes, ...new Array(4 - bytes.length).fill(0));
      } else {
        out.push(...u32(dataBase + data.length));
        data.push(...bytes);
      }
    }
    out.push(...u32(0));
  }
  return [...out, ...data];
}

function jpeg(tiff: number[]): Uint8Array {
  const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const len = payload.length + 2;
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe1, (len >> 8) & 255, len & 255, ...payload, 0xff, 0xd9]);
}

const fullPhoto: Entry[][] = [
  [
    { tag: 0x0112, v: { short: [6] } },
    { tag: 0x8769, v: { ifd: 1 } },
    { tag: 0x8825, v: { ifd: 2 } },
  ],
  [
    { tag: 0x9003, v: { ascii: "2026:07:12 14:30:05" } },
    { tag: 0xa002, v: { long: [4032] } },
    { tag: 0xa003, v: { short: [3024] } },
  ],
  [
    { tag: 1, v: { ascii: "S" } },
    { tag: 2, v: { rational: [[33, 1], [52, 1], [1080, 100]] } },
    { tag: 3, v: { ascii: "W" } },
    { tag: 4, v: { rational: [[70, 1], [30, 1], [0, 1]] } },
  ],
];

const expected: PhotoMeta = {
  takenAt: Date.UTC(2026, 6, 12, 14, 30, 5) / 1000,
  lat: -(33 + 52 / 60 + 10.8 / 3600),
  lng: -(70 + 30 / 60),
  width: 4032,
  height: 3024,
  orientation: 6,
};

function expectMeta(got: PhotoMeta, want: PhotoMeta) {
  expect({ ...got, lat: null, lng: null }).toEqual({ ...want, lat: null, lng: null });
  if (want.lat === null) expect(got.lat).toBeNull();
  else expect(got.lat).toBeCloseTo(want.lat, 9);
  if (want.lng === null) expect(got.lng).toBeNull();
  else expect(got.lng).toBeCloseTo(want.lng, 9);
}

describe("readPhotoMeta", () => {
  it("reads a little-endian JPEG", () => {
    expectMeta(readPhotoMeta(jpeg(buildTiff(true, fullPhoto))), expected);
  });

  it("reads a big-endian JPEG", () => {
    expectMeta(readPhotoMeta(jpeg(buildTiff(false, fullPhoto))), expected);
  });

  it("N/E refs give positive coordinates", () => {
    const ifds = fullPhoto.map((es) => es.map((e) => (e.tag === 1 ? { tag: 1, v: { ascii: "N" } } : e.tag === 3 ? { tag: 3, v: { ascii: "E" } } : e)));
    const m = readPhotoMeta(jpeg(buildTiff(true, ifds)));
    expect(m.lat).toBeCloseTo(-expected.lat!, 9);
    expect(m.lng).toBeCloseTo(-expected.lng!, 9);
  });

  it("finds Exif\\0\\0 at offset 3,000 in a HEIC-like buffer", () => {
    const tiff = buildTiff(false, fullPhoto);
    const buf = new Uint8Array(3000 + 6 + tiff.length + 500);
    buf.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63], 0); // ....ftypheic
    buf.set([0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff], 3000);
    expectMeta(readPhotoMeta(buf), expected);
  });

  it("ignores an EXIF block past the first 512 KB", () => {
    const tiff = buildTiff(true, fullPhoto);
    const buf = new Uint8Array(600_000);
    buf.set([0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff], 550_000);
    expect(readPhotoMeta(buf)).toEqual(NULL_META);
  });

  it("GPS (0, 0) gives null coordinates but keeps the rest", () => {
    const ifds = fullPhoto.slice(0, 2).concat([
      [
        { tag: 1, v: { ascii: "N" } },
        { tag: 2, v: { rational: [[0, 1], [0, 1], [0, 1]] } },
        { tag: 3, v: { ascii: "E" } },
        { tag: 4, v: { rational: [[0, 1], [0, 1], [0, 1]] } },
      ],
    ]);
    expectMeta(readPhotoMeta(jpeg(buildTiff(true, ifds))), { ...expected, lat: null, lng: null });
  });

  it("a zero denominator or out-of-range latitude gives null coordinates", () => {
    const zeroDen = fullPhoto.map((es) => es.map((e) => (e.tag === 2 && "rational" in e.v ? { tag: 2, v: { rational: [[1, 0], [0, 1], [0, 1]] as [number, number][] } } : e)));
    expect(readPhotoMeta(jpeg(buildTiff(true, zeroDen))).lat).toBeNull();
    const far = fullPhoto.map((es) => es.map((e) => (e.tag === 2 && "rational" in e.v ? { tag: 2, v: { rational: [[95, 1], [0, 1], [0, 1]] as [number, number][] } } : e)));
    expect(readPhotoMeta(jpeg(buildTiff(true, far))).lat).toBeNull();
  });

  it("a bad date or orientation is null", () => {
    const ifds: Entry[][] = [
      [{ tag: 0x0112, v: { short: [9] } }, { tag: 0x8769, v: { ifd: 1 } }],
      [{ tag: 0x9003, v: { ascii: "0000:00:00 00:00:00" } }],
    ];
    expect(readPhotoMeta(jpeg(buildTiff(true, ifds)))).toEqual(NULL_META);
    const feb31: Entry[][] = [[{ tag: 0x8769, v: { ifd: 1 } }], [{ tag: 0x9003, v: { ascii: "2026:02:31 10:00:00" } }]];
    expect(readPhotoMeta(jpeg(buildTiff(true, feb31))).takenAt).toBeNull();
  });

  it("junk and an empty buffer give all-null", () => {
    expect(readPhotoMeta(new Uint8Array(0))).toEqual(NULL_META);
    const junk = new Uint8Array(50_000);
    let x = 12345;
    for (let i = 0; i < junk.length; i++) junk[i] = (x = (x * 1103515245 + 12345) & 0x7fffffff) & 255;
    expect(readPhotoMeta(junk)).toEqual(NULL_META);
    expect(readPhotoMeta("not bytes" as unknown as Uint8Array)).toEqual(NULL_META);
  });

  it("an IFD pointing past the end gives all-null", () => {
    const tiff = buildTiff(true, fullPhoto);
    // IFD0 offset (bytes 4..7) -> far past the end.
    tiff.splice(4, 4, 0xff, 0xff, 0xff, 0x7f);
    expect(readPhotoMeta(jpeg(tiff))).toEqual(NULL_META);
  });

  it("sub-IFD pointers past the end and truncated buffers give all-null", () => {
    const ifds: Entry[][] = [[{ tag: 0x8769, v: { long: [0x7ffffff0] } }, { tag: 0x8825, v: { long: [0xfffffff0] } }]];
    expect(readPhotoMeta(jpeg(buildTiff(true, ifds)))).toEqual(NULL_META);
    const whole = jpeg(buildTiff(true, fullPhoto));
    for (let cut = 0; cut < whole.length; cut += 7) expect(() => readPhotoMeta(whole.subarray(0, cut))).not.toThrow();
  });

  it("a self-loop IFD gives all-null without hanging", () => {
    const ifds: Entry[][] = [[{ tag: 0x8769, v: { ifd: 0 } }, { tag: 0x8825, v: { ifd: 0 } }]];
    expect(readPhotoMeta(jpeg(buildTiff(true, ifds)))).toEqual(NULL_META);
  });

  it("an IFD claiming 65,535 entries is capped and finishes", () => {
    const tiff = buildTiff(true, fullPhoto);
    tiff.splice(8, 2, 0xff, 0xff);
    const t0 = Date.now();
    readPhotoMeta(jpeg(tiff));
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
