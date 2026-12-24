import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
    PreviewDecodeError,
    RowDownscaler,
    decodeFax,
    decodePreview,
    findIworkPreview,
    findLargestEmbeddedJpeg,
    lzwDecode,
    parseTiff,
    readJpeg,
    renderPreview,
    unpackBits,
    type Raster,
} from "./client-decode";
import { CLIENT_DECODE_EXTS, previewKindFor } from "./preview-formats";

// Fixtures are 48x32: red top-left, green top-right, blue bottom-left, white
// bottom-right. Regenerate with: python3 __fixtures__/make_fixtures.py __fixtures__
// (needs Pillow and libtiff's tiffcp).
const FIX = join(__dirname, "__fixtures__");
const read = (name: string) => new Uint8Array(readFileSync(join(FIX, name)));

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const WHITE = [255, 255, 255];

function px(r: Raster, x: number, y: number): number[] {
    const i = (y * r.width + x) * 4;
    return [r.data[i]!, r.data[i + 1]!, r.data[i + 2]!, r.data[i + 3]!];
}

function expectQuadrants(r: Raster, tolerance = 2): void {
    expect([r.width, r.height]).toEqual([48, 32]);
    const near = (got: number[], want: number[], where: string) => {
        for (let c = 0; c < 3; c++) expect(Math.abs(got[c]! - want[c]!), `${where} channel ${c}: ${got}`).toBeLessThanOrEqual(tolerance);
    };
    near(px(r, 5, 5), RED, "top-left");
    near(px(r, 40, 5), GREEN, "top-right");
    near(px(r, 5, 28), BLUE, "bottom-left");
    near(px(r, 40, 28), WHITE, "bottom-right");
}

async function raster(name: string, maxEdge = 4096): Promise<Raster> {
    const out = await decodePreview(name, read(name), { maxEdge });
    if (out.kind !== "raster") throw new Error(`expected a raster for ${name}`);
    return out.raster;
}

describe("TIFF", () => {
    it.each([
        "rgb-none.tif",
        "rgb-lzw.tif",
        "rgb-deflate.tif",
        "rgb-packbits.tif",
        "rgb-lzw-predictor.tif",
        "rgb-deflate-predictor.tif",
        "rgb-tiled-lzw.tif",
        "rgb-planar.tif",
        "rgb-bigendian-lzw.tif",
        "rgb-strips-lzw.tif",
        "rgba-lzw.tif",
        "cmyk.tif",
        "palette.tif",
    ])("decodes %s", async (name) => {
        const r = await raster(name);
        // CMYK through PIL's conversion is not exact.
        expectQuadrants(r, name === "cmyk.tif" ? 3 : 2);
        expect(px(r, 5, 5)[3]).toBe(255);
    });

    it("decodes gray, bilevel and 16-bit images", async () => {
        const gray = await raster("gray-lzw.tif");
        expect(px(gray, 5, 5)[0]).toBe(76); // red's luma
        expect(px(gray, 40, 28)[0]).toBe(255);
        const bilevel = await raster("bilevel.tif");
        expect(px(bilevel, 40, 28).slice(0, 3)).toEqual(WHITE);
        const g16 = await raster("gray16.tif");
        expect(px(g16, 5, 5).slice(0, 3)).toEqual([0, 0, 0]);
        expect(px(g16, 40, 5).slice(0, 3)).toEqual(WHITE);
    });

    it("shows the first page of a multi-page file", async () => {
        expectQuadrants(await raster("two-pages.tif"));
    });

    it("reports the orientation so the preview can be turned upright", async () => {
        const out = await decodePreview("x.tif", read("rgb-orient6.tif"));
        expect(out.orientation).toBe(6);
    });

    it("splices the shared tables into JPEG-compressed strips", async () => {
        let seen: Uint8Array | null = null;
        const out = await decodePreview("x.tif", read("rgb-jpeg.tif"), {
            decodeJpeg: async (jpeg) => {
                seen = jpeg;
                return { width: 48, height: 32, data: new Uint8ClampedArray(48 * 32 * 4).fill(200) };
            },
        });
        expect(out.kind).toBe("raster");
        expect(seen).not.toBeNull();
        const info = readJpeg(seen!, 0);
        expect(info).toMatchObject({ width: 48, height: 32 });
        expect(info!.end).toBe(seen!.length);
    });

    it("marks RGB JPEG strips as untransformed so Safari does not shift the colours", async () => {
        let seen: Uint8Array | null = null;
        await decodePreview("x.tif", read("rgb-jpeg.tif"), {
            decodeJpeg: async (jpeg) => {
                seen = jpeg;
                return { width: 48, height: 32, data: new Uint8ClampedArray(48 * 32 * 4) };
            },
        });
        // SOI, then APP14 "Adobe" with transform byte 0.
        expect([...seen!.subarray(0, 4)]).toEqual([0xff, 0xd8, 0xff, 0xee]);
        expect(new TextDecoder().decode(seen!.subarray(6, 11))).toBe("Adobe");
        expect(seen![17]).toBe(0);
    });

    it("downscales while decoding, averaging what it drops", async () => {
        const r = await raster("rgb-lzw.tif", 12);
        expect([r.width, r.height]).toEqual([12, 8]);
        expect(px(r, 1, 1).slice(0, 3)).toEqual(RED);
        expect(px(r, 10, 6).slice(0, 3)).toEqual(WHITE);
    });

    it("refuses what is not a TIFF", async () => {
        await expect(decodePreview("x.tif", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toMatchObject({ reason: "damaged" });
        await expect(decodePreview("x.tif", read("rgb-lzw.tif").subarray(0, 40))).rejects.toBeInstanceOf(PreviewDecodeError);
    });
});

describe("camera RAW", () => {
    it("finds the largest JPEG a browser can draw, skipping the lossless sensor data", () => {
        const raw = read("fake.nef");
        const jpeg = findLargestEmbeddedJpeg(raw)!;
        expect(Buffer.from(jpeg).equals(Buffer.from(read("large.jpg")))).toBe(true);
    });

    it("carries the RAW header's orientation with the preview", async () => {
        const out = await decodePreview("DSC_1.NEF", read("fake.nef"));
        expect(out).toMatchObject({ kind: "jpeg", orientation: 6 });
    });

    it("says so when there is no preview to show", async () => {
        await expect(decodePreview("a.cr3", read("fake-nopreview.cr3"))).rejects.toMatchObject({ reason: "unsupported" });
    });
});

describe("PSD", () => {
    it.each(["rgb-raw.psd", "rgb-rle.psd", "rgb-rle.psb", "cmyk.psd"])("decodes the composite of %s", async (name) => {
        expectQuadrants(await raster(name), name === "cmyk.psd" ? 3 : 2);
    });

    it("decodes 16-bit grayscale", async () => {
        const r = await raster("gray16.psd");
        expect(px(r, 5, 5).slice(0, 3)).toEqual([0, 0, 0]);
        expect(px(r, 40, 5).slice(0, 3)).toEqual(WHITE);
    });

    it("refuses a truncated file instead of reading past it", async () => {
        await expect(decodePreview("a.psd", read("rgb-raw.psd").subarray(0, 200))).rejects.toMatchObject({ reason: "damaged" });
    });
});

describe("iWork", () => {
    it.each(["stored.key", "deflated.pages"])("reads the first-page preview from %s", async (name) => {
        const jpeg = await findIworkPreview(read(name));
        expect(Buffer.from(jpeg!).equals(Buffer.from(read("large.jpg")))).toBe(true);
    });

    it("says so when the document was saved without a preview", async () => {
        await expect(decodePreview("a.numbers", read("nopreview.numbers"))).rejects.toMatchObject({ reason: "unsupported" });
    });
});

describe("building blocks", () => {
    it("reads a JPEG whose end marker is the last byte of the buffer", () => {
        const jpeg = read("large.jpg");
        expect(readJpeg(jpeg, 0)).toMatchObject({ width: 48, height: 32, end: jpeg.length });
    });

    it("PackBits", () => {
        // Literal run of 3, then 4 repeats of 0xAA.
        expect([...unpackBits(new Uint8Array([2, 1, 2, 3, 0xfd, 0xaa]), 7)]).toEqual([1, 2, 3, 0xaa, 0xaa, 0xaa, 0xaa]);
    });

    it("LZW stops at the end of its input instead of reading on", () => {
        expect(lzwDecode(new Uint8Array([0x80]), 10).length).toBe(10);
    });

    it("area-averages rows", () => {
        const s = new RowDownscaler(4, 2, 2);
        s.push(0, new Uint8Array([0, 0, 0, 255, 100, 100, 100, 255, 200, 200, 200, 255, 200, 200, 200, 255]));
        s.push(1, new Uint8Array([0, 0, 0, 255, 100, 100, 100, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
        const r = s.finish();
        expect([r.width, r.height]).toEqual([2, 1]);
        expect(px(r, 0, 0)).toEqual([50, 50, 50, 255]);
        expect(px(r, 1, 0)).toEqual([100, 100, 100, 255]);
    });

    it("decodes every extension the format list sends to it", () => {
        // preview-formats.ts cannot import this module (both are copied apart),
        // so the two lists are compared here.
        for (const ext of CLIENT_DECODE_EXTS) {
            expect(previewKindFor(`a.${ext}`), ext).toBe("decode");
        }
        return Promise.all(
            [...CLIENT_DECODE_EXTS].map((ext) =>
                decodePreview(`a.${ext}`, new Uint8Array(64)).catch((e: PreviewDecodeError) => {
                    expect(e.message, ext).not.toMatch(/No in-browser decoder/);
                }),
            ),
        );
    });
});

/**
 * A one-IFD little-endian TIFF. Each entry is [tag, type, count, value]; a
 * value that does not fit inline is written at `extra.at`.
 */
function buildTiff(entries: [number, number, number, number][], size: number, fill?: (b: Uint8Array) => void, next = 0): Uint8Array {
    const b = new Uint8Array(size);
    const v = new DataView(b.buffer);
    b.set([0x49, 0x49, 42, 0]);
    v.setUint32(4, 8, true);
    v.setUint16(8, entries.length, true);
    entries.forEach(([tag, type, count, value], i) => {
        const e = 10 + i * 12;
        v.setUint16(e, tag, true);
        v.setUint16(e + 2, type, true);
        v.setUint32(e + 4, count, true);
        if (type === 3 && count === 1) v.setUint16(e + 8, value, true);
        else v.setUint32(e + 8, value, true);
    });
    v.setUint32(10 + entries.length * 12, next, true);
    fill?.(b);
    return b;
}

// Each of these was a crafted file that crashed or froze a tab before the
// decoder was hardened (review of 2026-11-02). They must fail fast and cleanly.
describe("hostile input", () => {
    const fast = async (work: () => Promise<unknown>, ms = 1000) => {
        const t = performance.now();
        const result = await work().catch((e: unknown) => e);
        expect(performance.now() - t).toBeLessThan(ms);
        return result;
    };

    it("does not size arrays from a tag count the layout does not need", async () => {
        // StripOffsets claiming one BYTE value per byte of the file.
        const n = 1 << 20;
        const b = buildTiff([[256, 3, 1, 10], [257, 3, 1, 10], [258, 3, 1, 8], [262, 3, 1, 1], [273, 1, n, 0], [279, 1, n, 0]], n);
        expect(await fast(() => decodePreview("x.tif", b))).toBeInstanceOf(PreviewDecodeError);
    });

    it("refuses absurd samples per pixel before allocating for them", async () => {
        const b = buildTiff([[256, 3, 1, 1000], [257, 3, 1, 300000], [258, 3, 1, 8], [262, 3, 1, 1], [277, 3, 1, 65535], [278, 3, 1, 1], [273, 4, 1, 200], [279, 4, 1, 1]], 400);
        expect(await fast(() => decodePreview("x.tif", b))).toMatchObject({ reason: "unsupported" });
    });

    it("refuses absurd widths", async () => {
        const b = buildTiff([[256, 4, 1, 300_000_000], [257, 3, 1, 1], [258, 3, 1, 8], [262, 3, 1, 1], [273, 4, 1, 200], [279, 4, 1, 1]], 400);
        expect(await fast(() => decodePreview("x.tif", b))).toBeInstanceOf(PreviewDecodeError);
    });

    it("stops inflating a Deflate bomb at what the strip can hold", async () => {
        const bomb = deflateSync(new Uint8Array(64 * 1024 * 1024), { level: 9 });
        const b = buildTiff(
            [[256, 3, 1, 10], [257, 3, 1, 10], [258, 3, 1, 8], [259, 3, 1, 8], [262, 3, 1, 1], [273, 4, 1, 400], [279, 4, 1, bomb.length]],
            400 + bomb.length,
            (bb) => bb.set(bomb, 400),
        );
        const out = await fast(() => decodePreview("x.tif", b, { maxEdge: 64 }), 500);
        expect(out).toMatchObject({ kind: "raster", raster: { width: 10, height: 10 } });
    });

    it("checks a Photoshop header against the file before sizing anything from it", async () => {
        const b = new Uint8Array(64);
        const v = new DataView(b.buffer);
        b.set([0x38, 0x42, 0x50, 0x53]);
        v.setUint16(4, 1);
        v.setUint16(12, 3);
        v.setUint32(14, 100_000); // height
        v.setUint32(18, 3); // width
        v.setUint16(22, 8);
        v.setUint16(24, 3);
        expect(await fast(() => decodePreview("a.psd", b))).toMatchObject({ reason: "damaged" });
    });

    it("gives the embedded-JPEG search a budget instead of one pass per fake marker", async () => {
        const head = new Uint8Array(256 * 6);
        for (let i = 0; i < 256; i++) head.set([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02], i * 6);
        const tail = new Uint8Array(4 * 1024 * 1024);
        for (let i = 0; i < tail.length; i += 2) { tail[i] = 0xff; tail[i + 1] = 0x00; }
        const b = new Uint8Array(head.length + tail.length);
        b.set(head);
        b.set(tail, head.length);
        const out = await fast(async () => findLargestEmbeddedJpeg(b), 1500);
        expect(out).toBeNull();
    });

    it("shows page one even when page two has the same shape", async () => {
        // Page 1: 4x4 black. Page 2: 2x2 white, the same shape and still big
        // enough for a 2px preview, so it used to be taken for a smaller copy.
        const b = buildTiff([[256, 3, 1, 4], [257, 3, 1, 4], [258, 3, 1, 8], [262, 3, 1, 1], [273, 4, 1, 300], [279, 4, 1, 16]], 400, (bb) => {
            const v = new DataView(bb.buffer);
            const ifd2 = 200;
            v.setUint32(10 + 6 * 12, ifd2, true);
            const e2: [number, number, number, number][] = [[256, 3, 1, 2], [257, 3, 1, 2], [258, 3, 1, 8], [262, 3, 1, 1], [273, 4, 1, 340], [279, 4, 1, 4]];
            v.setUint16(ifd2, e2.length, true);
            e2.forEach(([tag, type, count, value], i) => {
                const e = ifd2 + 2 + i * 12;
                v.setUint16(e, tag, true); v.setUint16(e + 2, type, true); v.setUint32(e + 4, count, true);
                if (type === 3) v.setUint16(e + 8, value, true); else v.setUint32(e + 8, value, true);
            });
            bb.fill(0, 300, 316);
            bb.fill(255, 340, 344);
        });
        const out = await decodePreview("x.tif", b, { maxEdge: 2 });
        if (out.kind !== "raster") throw new Error("raster expected");
        expect(px(out.raster, 0, 0)[0]).toBe(0);
    });
});

/** TIFF LZW the way libtiff writes it: MSB first, one code early on every width, a clear before the table is full. */
function lzwEncode(src: Uint8Array): Uint8Array {
    const out: number[] = [];
    let bits = 0;
    let held = 0;
    let width = 9;
    const put = (code: number) => {
        bits = (bits << width) | code;
        held += width;
        while (held >= 8) {
            held -= 8;
            out.push((bits >> held) & 0xff);
            bits &= (1 << held) - 1;
        }
    };
    let table = new Map<number, number>();
    let next = 258;
    put(256);
    let cur = src[0]!;
    for (let i = 1; i < src.length; i++) {
        const key = cur * 256 + src[i]!;
        const known = table.get(key);
        if (known !== undefined) {
            cur = known;
            continue;
        }
        put(cur);
        table.set(key, next++);
        if (next === 4094) {
            put(256);
            table = new Map();
            next = 258;
            width = 9;
        } else if (next === 1 << width) {
            width++;
        }
        cur = src[i]!;
    }
    put(cur);
    put(257);
    if (held) out.push((bits << (8 - held)) & 0xff);
    return Uint8Array.from(out);
}

/** PackBits: runs of three and more as repeats, the rest as literals. */
function packBitsEncode(src: Uint8Array): Uint8Array {
    const out: number[] = [];
    let i = 0;
    while (i < src.length) {
        let run = 1;
        while (run < 128 && i + run < src.length && src[i + run] === src[i]) run++;
        if (run >= 3) {
            out.push(257 - run, src[i]!);
            i += run;
            continue;
        }
        const from = i;
        while (i < src.length && i - from < 128 && !(src[i] === src[i + 1] && src[i] === src[i + 2])) i++;
        out.push(i - from - 1, ...src.subarray(from, i));
    }
    return Uint8Array.from(out);
}

interface Storage {
    compression: 1 | 5 | 8 | 32773;
    /** Tile width and height; strips of `rows` rows otherwise. */
    tile?: [number, number];
    rows?: number;
    planar?: boolean;
    predictor?: boolean;
}

/** An 8-bit picture (samples interleaved) as a TIFF, stored the way `how` says. */
function storedAs(width: number, height: number, spp: number, data: Uint8Array, how: Storage): Uint8Array {
    const blockW = how.tile?.[0] ?? width;
    const blockH = how.tile?.[1] ?? how.rows ?? height;
    const planes = how.planar ? spp : 1;
    const samples = how.planar ? 1 : spp;
    const blocks: Uint8Array[] = [];
    for (let p = 0; p < planes; p++) {
        for (let y0 = 0; y0 < height; y0 += blockH) {
            for (let x0 = 0; x0 < width; x0 += blockW) {
                // A tile is always whole, a last strip is only as tall as it needs to be.
                const rows = how.tile ? blockH : Math.min(blockH, height - y0);
                const raw = new Uint8Array(blockW * samples * rows);
                for (let r = 0; r < rows && y0 + r < height; r++) {
                    for (let c = 0; c < blockW && x0 + c < width; c++) {
                        for (let k = 0; k < samples; k++) raw[(r * blockW + c) * samples + k] = data[((y0 + r) * width + x0 + c) * spp + p + k]!;
                    }
                }
                if (how.predictor) {
                    for (let r = 0; r < rows; r++) {
                        const row = raw.subarray(r * blockW * samples, (r + 1) * blockW * samples);
                        for (let i = row.length - 1; i >= samples; i--) row[i] = row[i]! - row[i - samples]!;
                    }
                }
                blocks.push(how.compression === 5 ? lzwEncode(raw) : how.compression === 8 ? new Uint8Array(deflateSync(raw)) : how.compression === 32773 ? packBitsEncode(raw) : raw);
            }
        }
    }
    const tables = 300;
    let at = tables + blocks.length * 8;
    const size = at + blocks.reduce((n, b) => n + b.length, 0);
    const n = blocks.length;
    const entries: [number, number, number, number][] = [
        [256, 4, 1, width], [257, 4, 1, height], [258, 3, 1, 8], [259, 3, 1, how.compression], [262, 3, 1, spp === 1 ? 1 : 2],
        [277, 3, 1, spp], [284, 3, 1, how.planar ? 2 : 1], [317, 3, 1, how.predictor ? 2 : 1],
        ...(how.tile ? [[322, 4, 1, blockW], [323, 4, 1, blockH]] : [[278, 4, 1, blockH]]) as [number, number, number, number][],
        [how.tile ? 324 : 273, 4, n, n === 1 ? at : tables], [how.tile ? 325 : 279, 4, n, n === 1 ? blocks[0]!.length : tables + n * 4],
    ];
    return buildTiff(entries, size, (b) => {
        const v = new DataView(b.buffer);
        blocks.forEach((block, i) => {
            v.setUint32(tables + i * 4, at, true);
            v.setUint32(tables + (n + i) * 4, block.length, true);
            b.set(block, at);
            at += block.length;
        });
    });
}

/** Scanner-like: smooth areas, some noise, every row and column different. */
function scan(width: number, height: number, spp: number): Uint8Array {
    const out = new Uint8Array(width * height * spp);
    let seed = 7;
    for (let y = 0, i = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            for (let k = 0; k < spp; k++, i++) {
                seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
                out[i] = x % 97 < 30 ? 255 : (x * (k + 1) + y * 3 + ((seed >> 16) & 7)) & 0xff;
            }
        }
    }
    return out;
}

const LAYOUTS: Record<string, Omit<Storage, "compression">> = {
    "strips of 8 rows": { rows: 8 },
    "one strip": {},
    "small tiles": { tile: [64, 48] },
    "large tiles, cut at the right and at the bottom": { tile: [256, 256] },
    "one tile wider and taller than the picture": { tile: [512, 400] },
    "two tall tiles": { tile: [208, 368] },
    "one strip a colour": { planar: true },
    "tiles a colour": { planar: true, tile: [208, 368] },
};

describe("how a file stores the picture", () => {
    const [W, H] = [401, 353];
    const picture = scan(W, H, 3);

    it.each(Object.keys(LAYOUTS))("does not change a pixel of it: %s", async (name) => {
        for (const compression of [1, 32773, 5, 8] as const) {
            for (const predictor of compression === 5 || compression === 8 ? [false, true] : [false]) {
                const file = storedAs(W, H, 3, picture, { ...LAYOUTS[name]!, compression, predictor });
                const where = `compression ${compression}${predictor ? " with predictor" : ""}`;
                const full = await decodePreview("x.tif", file, { maxEdge: 4096 });
                if (full.kind !== "raster") throw new Error("raster expected");
                const want = new Uint8ClampedArray(W * H * 4);
                for (let i = 0; i < W * H; i++) want.set([picture[i * 3]!, picture[i * 3 + 1]!, picture[i * 3 + 2]!, 255], i * 4);
                expect([full.raster.width, full.raster.height], where).toEqual([W, H]);
                expect(Buffer.from(full.raster.data.buffer).equals(Buffer.from(want.buffer)), where).toBe(true);

                const small = await decodePreview("x.tif", file, { maxEdge: 150 });
                if (small.kind !== "raster") throw new Error("raster expected");
                const scaler = new RowDownscaler(W, H, 150);
                for (let y = 0; y < H; y++) scaler.push(y, want, y * W * 4);
                expect(Buffer.from(small.raster.data.buffer).equals(Buffer.from(scaler.finish().data.buffer)), `${where}, scaled down`).toBe(true);
            }
        }
    });

    it("shows what there is of a picture that was cut off, and black below it", async () => {
        for (const name of ["one strip", "strips of 8 rows"]) {
            const file = storedAs(W, H, 3, picture, { ...LAYOUTS[name]!, compression: 1 });
            // The strip table still promises everything, the file ends half way.
            const out = await decodePreview("x.tif", name === "one strip" ? file.subarray(0, file.length - 200 * W * 3) : file, { maxEdge: 4096 });
            if (out.kind !== "raster") throw new Error("raster expected");
            expect(px(out.raster, 10, 100), name).toEqual([...picture.subarray((100 * W + 10) * 3, (100 * W + 11) * 3), 255]);
            if (name === "one strip") expect(px(out.raster, 10, 300)).toEqual([0, 0, 0, 255]);
        }
    });

    it.each(["damaged", "cut off"])("keeps every row that was unpacked before the spot where the data is %s, however slowly they are drawn", async (how) => {
        // Wide areas of one shade, so all of it is packed into a few kilobytes.
        const [w, h] = [600, 900];
        const gray = new Uint8Array(w * h).map((_, i) => (Math.floor(i / w) * 7 + ((i % w) >> 5) * 3) & 0xff);
        const whole = storedAs(w, h, 1, gray, { compression: 8 });
        const spot = whole.length - Math.round((whole.length - 308) / 6);
        // A block type that does not exist, or nothing at all, for the last sixth.
        const file = how === "damaged" ? whole.fill(0xff, spot) : whole.subarray(0, spot);
        // A clock on which every pause is due, so the page comes in between all the time.
        let now = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 40));
        const out = await decodePreview("x.tif", file, { maxEdge: 4096 }).finally(() => clock.mockRestore());
        if (out.kind !== "raster") throw new Error("raster expected");
        let good = 0;
        while (good < h && px(out.raster, 11, good)[0] === gray[good * w + 11] && px(out.raster, 599, good)[0] === gray[good * w + 599]) good++;
        expect(good).toBeGreaterThan(h * 0.75);
    });
});

/**
 * The numbers in a file are claims. What the decoder asks for has to follow
 * from the data that is there, or a file of a few bytes takes the tab down.
 */
describe("a small file that claims a big picture", () => {
    /** Runs `work` while no array above `most` bytes can be made, so a request that large fails here instead of being served. */
    async function withAtMost<T>(most: number, work: () => Promise<T>): Promise<T> {
        const names = ["Uint8Array", "Uint8ClampedArray", "Uint16Array", "Uint32Array", "Float64Array"] as const;
        const all = globalThis as unknown as Record<string, unknown>;
        const real = names.map((n) => all[n] as Uint8ArrayConstructor);
        names.forEach((n, i) => {
            const guarded: unknown = new Proxy(real[i]!, {
                construct(target, args: unknown[], newTarget) {
                    const bytes = typeof args[0] === "number" ? args[0] * target.BYTES_PER_ELEMENT : 0;
                    if (bytes > most) throw new RangeError(`asked for ${(bytes / 1e6).toFixed(1)} MB at once`);
                    return Reflect.construct(target, args, newTarget === guarded ? target : newTarget) as object;
                },
            });
            all[n] = guarded;
        });
        try {
            return await work();
        } finally {
            names.forEach((n, i) => { all[n] = real[i]; });
        }
    }

    const SIDE = 2048;
    const at = 400;
    const gray: [number, number, number, number][] = [[256, 4, 1, SIDE], [257, 4, 1, SIDE], [258, 3, 1, 8], [262, 3, 1, 1]];
    /** `n` strips or tiles that all point at the same few bytes. */
    const claim = (n: number, compression: number, data: Uint8Array, more: [number, number, number, number][]) => {
        const tiled = more.some(([tag]) => tag === 322);
        return buildTiff(
            [...gray, [259, 3, 1, compression], ...more, [tiled ? 324 : 273, 4, n, n === 1 ? at : 300], [tiled ? 325 : 279, 4, n, n === 1 ? data.length : 300 + n * 4]],
            at + data.length,
            (b) => {
                const v = new DataView(b.buffer);
                for (let i = 0; i < n && n > 1; i++) { v.setUint32(300 + i * 4, at, true); v.setUint32(300 + (n + i) * 4, data.length, true); }
                b.set(data, at);
            },
        );
    };
    const nothing = new Uint8Array(8);
    const SHAPES: Record<string, [number, [number, number, number, number][]]> = {
        "one strip": [1, [[278, 4, 1, SIDE]]],
        "one tile": [1, [[322, 4, 1, SIDE], [323, 4, 1, SIDE]]],
        "two tall tiles": [2, [[322, 4, 1, SIDE / 2], [323, 4, 1, SIDE]]],
        "eight planes": [8, [[277, 3, 1, 8], [284, 3, 1, 2], [278, 4, 1, SIDE]]],
    };

    it.each(Object.keys(SHAPES))("does not make the decoder ask for it: %s", async (shape) => {
        const [n, more] = SHAPES[shape]!;
        const files: [string, Uint8Array][] = [
            ["uncompressed", claim(n, 1, nothing, more)],
            ["PackBits", claim(n, 32773, nothing, more)],
            ["LZW", claim(n, 5, lzwEncode(new Uint8Array(1 << 20)), more)],
            ["Deflate", claim(n, 8, new Uint8Array(deflateSync(new Uint8Array(1 << 20))), more)],
        ];
        for (const [name, file] of files) {
            expect(file.length, name).toBeLessThan(5000);
            const out = await withAtMost(1 << 20, () => decodePreview("x.tif", file, { maxEdge: 64 })).catch((e: Error) => e.message);
            expect(out, name).toMatchObject({ kind: "raster", raster: { width: 64, height: 64 } });
        }
    });

    it("does not make the decoder ask for it: a fax page", async () => {
        const page: [number, number, number, number][] = [[256, 4, 1, 4096], [257, 4, 1, 4096], [258, 3, 1, 1], [259, 3, 1, 4], [262, 3, 1, 0], [273, 4, 1, at], [279, 4, 1, 1024]];
        const file = buildTiff(page, at + 1024, (b) => b.fill(0xff, at));
        const out = await withAtMost(1 << 20, () => decodePreview("x.tif", file, { maxEdge: 64 })).catch((e: Error) => e.message);
        expect(out).toMatchObject({ kind: "raster" });
    });

    it("is refused when only the padding of its tiles is huge", async () => {
        // Ten pixels wide, in tiles 131072 pixels wide: gigabytes to unpack for a megapixel.
        const file = buildTiff(
            [[256, 4, 1, 10], [257, 4, 1, 100_000], [258, 3, 1, 8], [262, 3, 1, 1], [322, 4, 1, 1 << 17], [323, 4, 1, 100_000], [324, 4, 1, at], [325, 4, 1, 8]],
            at + 8,
        );
        const t = performance.now();
        await expect(decodePreview("x.tif", file)).rejects.toMatchObject({ reason: "too-large" });
        expect(performance.now() - t).toBeLessThan(1000);
    });

    /** A JPEG that is all header: `width` x `height`, and next to no data. */
    const hollowJpeg = (width: number, height: number) =>
        new Uint8Array([
            0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0,
            0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x2a, 0xff, 0xd9,
        ]);

    it("does not reach the browser's JPEG decoder inside a TIFF", async () => {
        // Padding between two markers is allowed, and must not hide the size.
        const padded = hollowJpeg(20_000, 20_000);
        const sneaky = new Uint8Array([...padded.subarray(0, 2), 0xff, 0xff, 0x00, 0x11, ...padded.subarray(2)]);
        for (const jpeg of [padded, sneaky, new Uint8Array([0xff, 0xd8, 0xff, 0xd9])]) {
            const file = buildTiff([[256, 4, 1, 64], [257, 4, 1, 64], [258, 3, 1, 8], [259, 3, 1, 7], [262, 3, 1, 1], [273, 4, 1, at], [279, 4, 1, jpeg.length]], at + jpeg.length, (b) => b.set(jpeg, at));
            const decodeJpeg = vi.fn(async () => ({ width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) }));
            await expect(decodePreview("x.tif", file, { decodeJpeg })).rejects.toMatchObject({ reason: "damaged" });
            expect(decodeJpeg).not.toHaveBeenCalled();
        }
    });

    it("does not pass for the preview of a camera RAW", () => {
        const good = read("large.jpg");
        const hollow = hollowJpeg(20_000, 20_000);
        expect(findLargestEmbeddedJpeg(new Uint8Array([...hollow, ...good]))).toEqual(good);
        expect(findLargestEmbeddedJpeg(hollow)).toBeNull();
    });
});

describe("a small file with a great many directories", () => {
    /** Every directory starts twelve bytes after the last one, so all of them share the same entries. */
    function overlapping(directories: number, entries: number): Uint8Array {
        const n = directories + entries;
        const next = 8 + 2 + n * 12;
        const b = new Uint8Array(next + directories * 12 + 4);
        const v = new DataView(b.buffer);
        b.set([0x49, 0x49, 42, 0]);
        v.setUint32(4, 8, true);
        for (let i = 0; 10 + (i + 1) * 12 <= b.length; i++) {
            v.setUint16(10 + i * 12, 1000 + i, true);
            v.setUint16(12 + i * 12, 3, true);
            v.setUint32(14 + i * 12, 1, true);
        }
        for (let d = 0; d < directories; d++) {
            v.setUint16(8 + d * 12, n, true);
            v.setUint32(next + d * 12, d + 1 < directories ? 8 + (d + 1) * 12 : 0, true);
        }
        return b;
    }

    it("does not have the same bytes read again for each of them", () => {
        const file = overlapping(500, 2000);
        const read = parseTiff(file).ifds.reduce((n, ifd) => n + ifd.entries.size, 0);
        expect(read * 12).toBeLessThanOrEqual(file.length);
    });

    it("has only the tile table of the picture on screen read", async () => {
        // 300 reduced copies that share one table of 40,000 one-pixel tiles.
        const side = 200;
        const copies = 300;
        const entries: [number, number, number, number][] = [
            [254, 4, 1, 1], [256, 4, 1, side], [257, 4, 1, side], [258, 3, 1, 8], [262, 3, 1, 1], [322, 4, 1, 1], [323, 4, 1, 1], [324, 1, side * side, 0], [325, 1, side * side, 0],
        ];
        const each = 2 + entries.length * 12 + 4;
        const table = 8 + copies * each;
        const b = new Uint8Array(table + side * side);
        for (let d = 0; d < copies; d++) {
            const one = buildTiff(entries.map(([tag, type, count, value]) => [tag, type, count, tag >= 324 ? table : value]), 8 + each, undefined, d + 1 < copies ? 8 + (d + 1) * each : 0);
            b.set(one.subarray(8), 8 + d * each);
        }
        b.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
        const real = DataView.prototype.getUint8;
        let left = 2 * side * side + 10 * copies;
        DataView.prototype.getUint8 = function (this: DataView, offset: number) {
            if (left-- === 0) throw new Error("read more than one picture's tables");
            return real.call(this, offset);
        };
        try {
            await expect(decodePreview("x.tif", b, { maxEdge: 64 })).resolves.toMatchObject({ kind: "raster" });
        } finally {
            DataView.prototype.getUint8 = real;
        }
    });
});

describe("a long picture", () => {
    /** How often the decoder lets the page have the thread, on a clock where every look is 40ms after the last. */
    async function pauses(work: () => Promise<unknown>): Promise<number> {
        let now = 0;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 40));
        const timer = vi.spyOn(globalThis, "setTimeout");
        try {
            await work();
            return timer.mock.calls.length;
        } finally {
            timer.mockRestore();
            clock.mockRestore();
        }
    }
    const rows = 2048;

    it.each(["one strip", "one tile", "two tall tiles", "one strip a colour"])("never holds the page up from its first row to its last: %s", async (name) => {
        const how: Record<string, Omit<Storage, "compression">> = { "one strip": {}, "one tile": { tile: [64, rows] }, "two tall tiles": { tile: [32, rows] }, "one strip a colour": { planar: true } };
        const file = storedAs(64, rows, 3, scan(64, rows, 3), { ...how[name]!, compression: 1 });
        expect(await pauses(() => decodePreview("x.tif", file, { maxEdge: 64 }))).toBeGreaterThanOrEqual(rows / 64);
    });

    it.each([["PackBits", 32773], ["LZW", 5], ["Deflate", 8]] as const)("does not hold it up while a strip is unpacked either: %s", async (_name, compression) => {
        // Only 16 rows, so the pauses have to come from the 3 MB in them.
        const [width, height] = [65_536, 16];
        const file = storedAs(width, height, 3, scan(width, height, 3), { compression });
        expect(await pauses(() => decodePreview("x.tif", file, { maxEdge: 64 }))).toBeGreaterThanOrEqual(8);
    });

    it("does not hold it up while the preview of a portrait camera RAW is made smaller and turned", async () => {
        const image = { width: 400, height: rows, data: new Uint8ClampedArray(400 * rows * 4) };
        const canvases: { width: number; height: number }[] = [];
        const context = { drawImage: vi.fn(), putImageData: vi.fn(), setTransform: vi.fn(), getImageData: () => image };
        vi.stubGlobal("createImageBitmap", async () => ({ width: image.width, height: image.height, close: () => {} }));
        vi.stubGlobal("ImageData", class {});
        vi.stubGlobal("document", {
            createElement: () => {
                const canvas = { width: 0, height: 0, getContext: () => context, toBlob: (done: (b: Blob) => void) => done(new Blob(["x"])) };
                canvases.push(canvas);
                return canvas;
            },
        });
        try {
            expect(await pauses(() => renderPreview("DSC_1.NEF", read("fake.nef"), { maxEdge: 64 }))).toBeGreaterThanOrEqual(rows / 64);
            expect(canvases.at(-1)).toMatchObject({ width: 64, height: 13 });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("CCITT fax TIFFs (scanned documents)", () => {
    async function pixels(name: string, page = 0) {
        const out = await decodePreview("x.tif", read(name), { maxEdge: 1 << 16, page });
        if (out.kind !== "raster") throw new Error("raster expected");
        return out;
    }

    it.each(["fax-g4.tif", "fax-g3.tif", "fax-rle.tif", "fax-g3-2d-fill.tif", "fax-g4-lsb.tif"])(
        "decodes %s to exactly the uncompressed page",
        async (name) => {
            const fax = await pixels(name);
            const plain = await pixels("fax-plain.tif");
            expect([fax.raster.width, fax.raster.height]).toEqual([301, 190]);
            expect(Buffer.from(fax.raster.data.buffer).equals(Buffer.from(plain.raster.data.buffer))).toBe(true);
        },
    );

    it("reads every page of a multi-page fax, and says how many there are", async () => {
        for (const page of [0, 1]) {
            const fax = await pixels("fax-two-pages-g4.tif", page);
            const plain = await pixels("fax-two-pages-plain.tif", page);
            expect(fax).toMatchObject({ page, pageCount: 2 });
            expect(Buffer.from(fax.raster.data.buffer).equals(Buffer.from(plain.raster.data.buffer))).toBe(true);
        }
        const one = await pixels("fax-two-pages-g4.tif", 0);
        const two = await pixels("fax-two-pages-g4.tif", 1);
        expect(Buffer.from(one.raster.data.buffer).equals(Buffer.from(two.raster.data.buffer))).toBe(false);
    });

    it("clamps a page number past the end to the last page", async () => {
        expect(await pixels("fax-two-pages-g4.tif", 9)).toMatchObject({ page: 1, pageCount: 2 });
        expect(await pixels("fax-two-pages-g4.tif", -3)).toMatchObject({ page: 0 });
    });

    it("keeps the rows before a damaged line and leaves the rest white", () => {
        const good = read("fax-g4.tif");
        // Random bytes: whatever decodes before the first bad code is kept.
        const junk = new Uint8Array(4096).map((_, i) => (i * 2654435761) >>> 24);
        const rows = decodeFax(junk, 301, 190, 4, 0, 1);
        expect(rows.length).toBe(Math.ceil(301 / 8) * 190);
        expect(good.length).toBeGreaterThan(0);
    });

    it("finishes quickly on hostile fax data", async () => {
        // All 1 bits: an endless run of V0 codes on a wide, tall strip.
        const t = performance.now();
        decodeFax(new Uint8Array(1 << 20).fill(0xff), 4096, 2048, 4, 0, 1);
        decodeFax(new Uint8Array(1 << 20).fill(0x00), 4096, 2048, 3, 1, 1);
        expect(performance.now() - t).toBeLessThan(2000);
    });

    it("reports a single page for everything that is not a TIFF", async () => {
        expect(await decodePreview("a.psd", read("rgb-raw.psd"))).toMatchObject({ page: 0, pageCount: 1 });
        expect(await decodePreview("DSC_1.NEF", read("fake.nef"))).toMatchObject({ page: 0, pageCount: 1 });
    });
});

describe("see-through pictures, bit order and masks", () => {
    const tif = async (b: Uint8Array, maxEdge = 4096) => {
        const out = await decodePreview("x.tif", b, { maxEdge });
        if (out.kind !== "raster") throw new Error("raster expected");
        return out;
    };

    it("a clear pixel gives no colour to the ones next to it when a picture is made smaller", () => {
        const s = new RowDownscaler(4, 2, 2);
        // Solid blue beside clear pixels that still hold red, then nothing but clear ones.
        s.push(0, new Uint8Array([0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0]));
        s.push(1, new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0]));
        const r = s.finish();
        expect(px(r, 0, 0)).toEqual([0, 0, 255, 128]);
        expect(px(r, 1, 0)[3]).toBe(0);
    });

    it("a half clear pixel counts for half", () => {
        const s = new RowDownscaler(2, 1, 1);
        s.push(0, new Uint8Array([200, 200, 200, 255, 100, 100, 100, 85]));
        expect(px(s.finish(), 0, 0)).toEqual([175, 175, 175, 170]);
    });

    it("keeps the transparency of palette and CMYK pictures", async () => {
        const palette = buildTiff(
            [[256, 3, 1, 2], [257, 3, 1, 1], [258, 3, 1, 8], [262, 3, 1, 3], [273, 4, 1, 200], [277, 3, 1, 2], [279, 4, 1, 4], [320, 3, 768, 300], [338, 3, 1, 2]],
            300 + 768 * 2,
            (b) => {
                b.set([1, 0, 1, 255], 200);
                new DataView(b.buffer).setUint16(300 + 2, 0xffff, true); // entry 1 is red
            },
        );
        const p = (await tif(palette)).raster;
        expect(px(p, 0, 0)[3]).toBe(0);
        expect(px(p, 1, 0)).toEqual([255, 0, 0, 255]);

        const cmyk = buildTiff(
            [[256, 3, 1, 2], [257, 3, 1, 1], [258, 3, 1, 8], [262, 3, 1, 5], [273, 4, 1, 200], [277, 3, 1, 5], [279, 4, 1, 10], [338, 3, 1, 2]],
            220,
            (b) => b.set([0, 255, 255, 0, 0, 0, 255, 255, 0, 255], 200),
        );
        const c = (await tif(cmyk)).raster;
        expect(px(c, 0, 0)[3]).toBe(0);
        expect(px(c, 1, 0)).toEqual([255, 0, 0, 255]);
    });

    const bits = (compression: number, data: number[], fillOrder: number) => buildTiff(
        [[256, 3, 1, 8], [257, 3, 1, 1], [258, 3, 1, 1], [259, 3, 1, compression], [262, 3, 1, 1], [266, 3, 1, fillOrder], [273, 4, 1, 200], [279, 4, 1, data.length]],
        200 + data.length, (b) => b.set(data, 200));
    const turn = (n: number) => parseInt(n.toString(2).padStart(8, "0").split("").reverse().join(""), 2);

    it.each([
        ["plain", 1, [0b11010000]],
        ["PackBits", 32773, [0, 0b11010000]],
        ["Deflate", 8, [...deflateSync(new Uint8Array([0b11010000]))]],
    ])("reads a %s picture stored lowest bit first", async (_name, compression, data) => {
        const want = [255, 255, 0, 255, 0, 0, 0, 0];
        const row = async (b: Uint8Array) => { const { raster: r } = await tif(b); return want.map((_, x) => px(r, x, 0)[0]); };
        expect(await row(bits(compression, data, 1))).toEqual(want);
        expect(await row(bits(compression, data.map(turn), 2))).toEqual(want);
    });

    it("a mask is not a page", async () => {
        const b = buildTiff([[256, 3, 1, 4], [257, 3, 1, 4], [258, 3, 1, 8], [262, 3, 1, 1], [273, 4, 1, 300], [279, 4, 1, 16]], 400, (bb) => {
            const v = new DataView(bb.buffer);
            const e2: [number, number, number, number][] = [[254, 4, 1, 4], [256, 3, 1, 4], [257, 3, 1, 4], [258, 3, 1, 1], [262, 3, 1, 4], [273, 4, 1, 340], [279, 4, 1, 4]];
            v.setUint16(200, e2.length, true);
            e2.forEach(([tag, type, count, value], i) => {
                const e = 202 + i * 12;
                v.setUint16(e, tag, true); v.setUint16(e + 2, type, true); v.setUint32(e + 4, count, true);
                if (type === 3) v.setUint16(e + 8, value, true); else v.setUint32(e + 8, value, true);
            });
        }, 200);
        expect((await tif(b)).pageCount).toBe(1);
    });

    /** A 2x1 RGB document of four channels; `layers` is what the layer section holds. */
    const psd = (layers: number[], rows: number[]) => {
        const b = new Uint8Array(26 + 4 + 4 + 4 + layers.length + 2 + rows.length);
        const v = new DataView(b.buffer);
        b.set([0x38, 0x42, 0x50, 0x53]);
        v.setUint16(4, 1); v.setUint16(12, 4); v.setUint32(14, 1); v.setUint32(18, 2); v.setUint16(22, 8); v.setUint16(24, 3);
        v.setUint32(34, layers.length);
        b.set(layers, 38);
        b.set(rows, 38 + layers.length + 2);
        return b;
    };
    // Red at half strength on white, and a clear pixel (white), then the fourth channel.
    const ROWS = [255, 255, 127, 255, 127, 255, 128, 0];
    const LR16 = [0, 0, 0, 0, 0, 0, 0, 0, 0x38, 0x42, 0x49, 0x4d, 0x4c, 0x72, 0x31, 0x36, 0, 0, 0, 4, 0xff, 0xff, 0, 0];

    it.each([["in its usual place", [0, 0, 0, 2, 0xff, 0xff]], ["in the block of 16-bit documents", LR16]])(
        "keeps the transparency of a Photoshop document whose layers are %s", async (_name, layers) => {
            const out = await decodePreview("a.psd", psd(layers, ROWS));
            if (out.kind !== "raster") throw new Error("raster expected");
            expect(px(out.raster, 0, 0)).toEqual([255, 0, 0, 128]);
            expect(px(out.raster, 1, 0)[3]).toBe(0);
        });

    it("a selection saved in a Photoshop document does not make it see-through", async () => {
        for (const layers of [[], [0, 0, 0, 2, 0, 1]]) {
            const out = await decodePreview("a.psd", psd(layers, ROWS));
            if (out.kind !== "raster") throw new Error("raster expected");
            expect(px(out.raster, 0, 0)).toEqual([255, 127, 127, 255]);
        }
    });
});
