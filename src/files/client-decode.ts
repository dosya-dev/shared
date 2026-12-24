/// <reference lib="dom" />
/**
 * Previews for formats no browser draws, decoded in the viewer's own browser.
 *
 * TIFF scans, camera RAW files, Photoshop documents and Apple iWork files have
 * no native rendering anywhere, and the server's thumbnail pipeline cannot hold
 * another decoder inside its 128MB isolate. The viewer's browser has room, so
 * this module decodes there instead. It is loaded ONLY after the person clicks
 * Open on one of these files (see CLIENT_DECODE_EXTS in preview-formats.ts):
 * nobody else downloads a byte of it.
 *
 * Like preview-formats.ts it is COPIED into apps/web by
 * scripts/gen-preview-formats.mjs, so it has no imports and no dependencies.
 * Everything it needs is built into browsers: DecompressionStream for Deflate
 * and zip, createImageBitmap for JPEG, a canvas for the final image.
 *
 * What each format gives:
 *
 *   TIFF        decoded here: uncompressed, PackBits, LZW, Deflate, JPEG and fax,
 *               strips or tiles, 1/4/8/16-bit, gray, RGB, palette, CMYK.
 *               CCITT Group 3/4 fax scans too. Every page, one at a time.
 *   Camera RAW  the full-size JPEG preview the camera writes into the file.
 *               Every modern RAW format carries one; demosaicing the sensor
 *               data itself is not attempted.
 *   PSD / PSB   the flattened image Photoshop stores next to the layers.
 *   iWork       the preview image of the first page or slide that Pages,
 *               Numbers and Keynote save inside the document.
 *
 * Big images are downscaled while they decode, a row at a time, so a 300MP
 * scan never exists in memory at full size: only the preview does.
 */

/** Why a preview could not be made. The viewers show one sentence for all three. */
export type PreviewDecodeFailure = "unsupported" | "too-large" | "damaged";

export class PreviewDecodeError extends Error {
    constructor(public readonly reason: PreviewDecodeFailure, message: string) {
        super(message);
        this.name = "PreviewDecodeError";
    }
}

/** A decoded image: RGBA, 8 bits a channel, rows top to bottom. */
export interface Raster {
    width: number;
    height: number;
    data: Uint8ClampedArray<ArrayBuffer>;
}

/** Turns a complete JPEG into pixels. The browser's own decoder by default. */
export type JpegDecoder = (jpeg: Uint8Array) => Promise<Raster>;

export type DecodedPreview = (
    /** A JPEG the browser draws as it is: RAW and iWork previews. */
    | { kind: "jpeg"; bytes: Uint8Array; orientation: number }
    /** Pixels decoded here: TIFF and PSD. */
    | { kind: "raster"; raster: Raster; orientation: number }
) & {
    /** The page shown, from 0, and how many there are (only TIFFs have more than one). */
    page: number;
    pageCount: number;
};

/** What a viewer shows: the image, and the page controls it needs. */
export interface PreviewImage {
    blob: Blob;
    page: number;
    pageCount: number;
}

export interface DecodeOptions {
    /** Longest edge of the preview. Larger images are downscaled while they decode. */
    maxEdge?: number;
    /** Swap the JPEG decoder (tests run where there is no browser). */
    decodeJpeg?: JpegDecoder;
    /** Which page of a multi-page TIFF, from 0. Clamped to the pages there are. */
    page?: number;
}

/** Longest edge of a decoded preview: sharp at 2x zoom on a laptop screen, ~37MB of pixels at most. */
export const DEFAULT_MAX_EDGE = 3072;
/** Source images above this are refused rather than ground through for a minute. */
export const MAX_SOURCE_PIXELS = 300_000_000;
/** The most a TIFF of that size unpacks to: eight samples of 16 bits a pixel. */
const MAX_UNPACKED_BYTES = MAX_SOURCE_PIXELS * 16;
/** A strip or tile is unpacked this much at a time, however big the file says it is. */
const PIECE_BYTES = 256 * 1024;
/** Longest edge any source may claim. Width alone sizes several buffers. */
const MAX_DIMENSION = 1 << 17;
/** The most a compressed preview inside an iWork file may expand to. */
const MAX_EMBEDDED_PREVIEW_BYTES = 64 * 1024 * 1024;

function tooLarge(): PreviewDecodeError {
    return new PreviewDecodeError("too-large", "This image is too large to preview in the browser.");
}

const TIFF_EXTS = new Set(["tif", "tiff"]);
const RAW_EXTS = new Set(["dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "3fr", "iiq", "erf", "mrw", "x3f"]);
const PSD_EXTS = new Set(["psd", "psb"]);
const IWORK_EXTS = new Set(["pages", "numbers", "key"]);

function extOf(name: string): string {
    return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

function damaged(what: string): PreviewDecodeError {
    return new PreviewDecodeError("damaged", `This ${what} is damaged or incomplete.`);
}

function unsupported(what: string): PreviewDecodeError {
    return new PreviewDecodeError("unsupported", what);
}

/**
 * Hands the thread back to the page every ~30ms. Decoding a big scan takes
 * seconds; without this the tab would freeze for all of them, spinner and
 * scrolling included.
 */
function makeYielder(): () => Promise<void> {
    let last = Date.now();
    return async () => {
        if (Date.now() - last < 30) return;
        await new Promise<void>((r) => setTimeout(r, 0));
        last = Date.now();
    };
}

// ── Entry points ───────────────────────────────────────────────────────────

/**
 * Decode a file's bytes into something a browser can draw. Pure: no DOM is
 * touched unless a TIFF holds JPEG-compressed data and no `decodeJpeg` was
 * given.
 */
export async function decodePreview(name: string, bytes: Uint8Array, opts: DecodeOptions = {}): Promise<DecodedPreview> {
    const ext = extOf(name);
    const maxEdge = opts.maxEdge ?? DEFAULT_MAX_EDGE;
    const decodeJpeg = opts.decodeJpeg ?? browserJpegDecoder;
    const single = { page: 0, pageCount: 1 };

    if (TIFF_EXTS.has(ext)) {
        const tiff = parseTiff(bytes);
        const pageCount = tiffPageCount(tiff);
        const page = Math.min(Math.max(0, opts.page ?? 0), pageCount - 1);
        const orientation = pageOrientation(tiff, page);
        return { kind: "raster", raster: await decodeTiff(tiff, maxEdge, decodeJpeg, page), orientation, page, pageCount };
    }
    if (RAW_EXTS.has(ext)) {
        const orientation = isTiffHeader(bytes) ? safeOrientation(bytes) : 1;
        const jpeg = findLargestEmbeddedJpeg(bytes);
        if (jpeg) return { kind: "jpeg", bytes: jpeg, orientation, ...single };
        // A DNG without a JPEG preview can still carry an RGB preview strip.
        if (isTiffHeader(bytes)) {
            const tiff = parseTiff(bytes);
            return { kind: "raster", raster: await decodeTiff(tiff, maxEdge, decodeJpeg), orientation, ...single };
        }
        throw unsupported("This RAW file carries no preview image.");
    }
    if (PSD_EXTS.has(ext)) {
        return { kind: "raster", raster: await decodePsd(bytes, maxEdge), orientation: 1, ...single };
    }
    if (IWORK_EXTS.has(ext)) {
        const jpeg = await findIworkPreview(bytes);
        if (!jpeg) throw unsupported("This document was saved without a preview image.");
        return { kind: "jpeg", bytes: jpeg, orientation: 1, ...single };
    }
    throw unsupported(`No in-browser decoder for .${ext} files.`);
}

/**
 * Decode and hand back an image Blob ready for an <img>, with the page it
 * shows and how many pages there are. Browser only. The caller owns the
 * object URL it makes from the Blob.
 */
export async function renderPreview(name: string, bytes: Uint8Array, opts: DecodeOptions = {}): Promise<PreviewImage> {
    const maxEdge = opts.maxEdge ?? DEFAULT_MAX_EDGE;
    const decoded = await decodePreview(name, bytes, opts);
    const meta = { page: decoded.page, pageCount: decoded.pageCount };
    if (decoded.kind === "jpeg") {
        const blob = new Blob([asBlobPart(decoded.bytes)], { type: "image/jpeg" });
        // The browser honours an EXIF orientation inside the JPEG on its own.
        // A RAW file's preview usually has none, and the orientation lives in
        // the RAW's own header instead, so apply that one here.
        if (decoded.orientation <= 1 || jpegHasExif(decoded.bytes)) return { blob, ...meta };
        const raster = await browserJpegDecoder(decoded.bytes);
        return { blob: await rasterToBlob(await downscaleRaster(raster, maxEdge), decoded.orientation), ...meta };
    }
    return { blob: await rasterToBlob(decoded.raster, decoded.orientation), ...meta };
}

// ── Browser helpers ────────────────────────────────────────────────────────

function asBlobPart(bytes: Uint8Array): BlobPart {
    return bytes as unknown as BlobPart;
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

async function browserJpegDecoder(jpeg: Uint8Array): Promise<Raster> {
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(new Blob([asBlobPart(jpeg)], { type: "image/jpeg" }));
    } catch {
        throw damaged("image");
    }
    const canvas = makeCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { width: image.width, height: image.height, data: image.data };
}

/** Paint a raster, turned upright per its TIFF/EXIF orientation (1-8), and encode it. */
async function rasterToBlob(raster: Raster, orientation: number): Promise<Blob> {
    const src = makeCanvas(raster.width, raster.height);
    src.getContext("2d")!.putImageData(new ImageData(raster.data, raster.width, raster.height), 0, 0);
    let out = src;
    if (orientation > 1 && orientation <= 8) {
        const swap = orientation >= 5;
        out = makeCanvas(swap ? raster.height : raster.width, swap ? raster.width : raster.height);
        const ctx = out.getContext("2d")!;
        const w = raster.width;
        const h = raster.height;
        // The standard EXIF orientation transforms.
        const transforms: Record<number, [number, number, number, number, number, number]> = {
            2: [-1, 0, 0, 1, w, 0],
            3: [-1, 0, 0, -1, w, h],
            4: [1, 0, 0, -1, 0, h],
            5: [0, 1, 1, 0, 0, 0],
            6: [0, 1, -1, 0, h, 0],
            7: [0, -1, -1, 0, h, w],
            8: [0, -1, 1, 0, 0, w],
        };
        ctx.setTransform(...transforms[orientation]!);
        ctx.drawImage(src, 0, 0);
    }
    return new Promise<Blob>((resolve, reject) => {
        // WebP where the browser can encode it (Safari answers PNG instead).
        out.toBlob((blob) => (blob ? resolve(blob) : reject(damaged("image"))), "image/webp", 0.92);
    });
}

// ── Streaming downscaler ───────────────────────────────────────────────────

/**
 * Area-averages rows into a smaller image as they arrive, top to bottom. Only
 * the output rows still being filled are held as sums besides the output
 * itself, so the source is never materialised.
 */
export class RowDownscaler {
    readonly width: number;
    readonly height: number;
    private readonly out: Uint8ClampedArray<ArrayBuffer>;
    private readonly colOf: Uint32Array;
    private readonly colCount: Uint32Array;
    /** Sums of the `open` output rows from `first` on; row ty is at ty % open. */
    private acc: Uint16Array | Uint32Array | Float32Array;
    /** Set once a pixel lets something through: colours are then summed by how much of them shows. */
    private seeThrough = false;
    private readonly rowsIn: Uint32Array;
    private readonly open: number;
    private first = 0;

    /**
     * `tall`: how many source rows arrive in parts. A row of tiles comes one
     * tile after the other, each with its own columns of all those rows.
     */
    constructor(private readonly srcWidth: number, private readonly srcHeight: number, maxEdge: number, tall = 1) {
        const scale = Math.min(1, maxEdge / Math.max(srcWidth, srcHeight));
        this.width = Math.max(1, Math.round(srcWidth * scale));
        this.height = Math.max(1, Math.round(srcHeight * scale));
        this.out = new Uint8ClampedArray(this.width * this.height * 4);
        this.colOf = new Uint32Array(srcWidth);
        this.colCount = new Uint32Array(this.width);
        for (let x = 0; x < srcWidth; x++) {
            const tx = Math.min(this.width - 1, Math.floor((x * this.width) / srcWidth));
            this.colOf[x] = tx;
            this.colCount[tx] = this.colCount[tx]! + 1;
        }
        this.open = Math.min(this.height, Math.ceil((tall * this.height) / srcHeight) + 1);
        // Half the memory where the sums fit, which they do for all but very long images.
        const most = 255 * Math.ceil(srcWidth / this.width) * Math.ceil(srcHeight / this.height);
        const sums = this.width * 4 * this.open;
        this.acc = most <= 0xffff ? new Uint16Array(sums) : new Uint32Array(sums);
        this.rowsIn = new Uint32Array(this.open);
    }

    /** Add source row `y`, or `cols` pixels of it from column `x0` on (RGBA, starting at `offset`). */
    push(y: number, rgba: Uint8Array | Uint8ClampedArray, offset = 0, x0 = 0, cols = this.srcWidth): void {
        const ty = Math.min(this.height - 1, Math.floor((y * this.height) / this.srcHeight));
        while (ty >= this.first + this.open) this.flush();
        const { colOf } = this;
        const slot = ty % this.open;
        const base = slot * this.width * 4;
        if (!this.seeThrough) {
            for (let i = offset + 3, end = offset + cols * 4; i < end; i += 4) {
                if (rgba[i] === 255) continue;
                // The sums so far are all of solid pixels, so they stay as they are.
                this.seeThrough = true;
                this.acc = Float32Array.from(this.acc);
                break;
            }
        }
        const { acc } = this;
        if (this.seeThrough) {
            // What cannot be seen has no colour to give: a clear pixel often
            // still holds one, and it would show as a rim around the picture.
            for (let x = x0, i = offset; x < x0 + cols; x++, i += 4) {
                const a = rgba[i + 3]!;
                if (a === 0) continue;
                const t = base + colOf[x]! * 4;
                const part = a / 255;
                acc[t] += rgba[i]! * part;
                acc[t + 1] += rgba[i + 1]! * part;
                acc[t + 2] += rgba[i + 2]! * part;
                acc[t + 3] += a;
            }
            if (x0 === 0) this.rowsIn[slot]!++;
            return;
        }
        for (let x = x0, i = offset; x < x0 + cols; x++, i += 4) {
            const t = base + colOf[x]! * 4;
            acc[t] += rgba[i]!;
            acc[t + 1] += rgba[i + 1]!;
            acc[t + 2] += rgba[i + 2]!;
            acc[t + 3] += rgba[i + 3]!;
        }
        if (x0 === 0) this.rowsIn[slot]!++;
    }

    /** Write the oldest row of sums out, and make its place free. */
    private flush(): void {
        const { acc, out, colCount } = this;
        const slot = this.first % this.open;
        const from = slot * this.width * 4;
        const base = this.first * this.width * 4;
        const rows = this.rowsIn[slot]!;
        for (let tx = 0; tx < this.width; tx++) {
            const n = colCount[tx]! * rows;
            const t = tx * 4;
            // How many solid pixels the colours stand for.
            const shown = this.seeThrough ? acc[from + t + 3]! / 255 || 1 : n;
            out[base + t] = Math.round(acc[from + t]! / shown);
            out[base + t + 1] = Math.round(acc[from + t + 1]! / shown);
            out[base + t + 2] = Math.round(acc[from + t + 2]! / shown);
            out[base + t + 3] = Math.round(acc[from + t + 3]! / n);
        }
        acc.fill(0, from, from + this.width * 4);
        this.rowsIn[slot] = 0;
        this.first++;
    }

    finish(): Raster {
        while (this.first < this.height) this.flush();
        return { width: this.width, height: this.height, data: this.out };
    }
}

async function downscaleRaster(raster: Raster, maxEdge: number): Promise<Raster> {
    if (Math.max(raster.width, raster.height) <= maxEdge) return raster;
    const scaler = new RowDownscaler(raster.width, raster.height, maxEdge);
    const pause = makeYielder();
    for (let y = 0; y < raster.height; y++) {
        scaler.push(y, raster.data, y * raster.width * 4);
        if ((y & 15) === 15) await pause();
    }
    return scaler.finish();
}

// ── TIFF ───────────────────────────────────────────────────────────────────

interface IfdEntry {
    type: number;
    count: number;
    /** Byte offset of the value, inline or not. */
    at: number;
}

interface Ifd {
    entries: Map<number, IfdEntry>;
    /** True for a page in the main chain, false for a SubIFD. */
    main: boolean;
    /** Index of the main-chain IFD this one is, or belongs to (SubIFDs). */
    chain: number;
}

export interface ParsedTiff {
    bytes: Uint8Array;
    view: DataView;
    le: boolean;
    ifds: Ifd[];
    orientation: number;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

const T = {
    subfileType: 254,
    width: 256,
    height: 257,
    bitsPerSample: 258,
    compression: 259,
    photometric: 262,
    fillOrder: 266,
    stripOffsets: 273,
    orientation: 274,
    samplesPerPixel: 277,
    rowsPerStrip: 278,
    stripByteCounts: 279,
    planar: 284,
    predictor: 317,
    colorMap: 320,
    tileWidth: 322,
    tileLength: 323,
    tileOffsets: 324,
    tileByteCounts: 325,
    subIfds: 330,
    inkSet: 332,
    t4Options: 292,
    extraSamples: 338,
    sampleFormat: 339,
    jpegTables: 347,
} as const;

/** TIFF, and the TIFF-shaped RAW containers (ORF and RW2 use their own magic). */
export function isTiffHeader(bytes: Uint8Array): boolean {
    if (bytes.length < 8) return false;
    const le = bytes[0] === 0x49 && bytes[1] === 0x49;
    const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
    if (!le && !be) return false;
    const magic = le ? bytes[2]! | (bytes[3]! << 8) : (bytes[2]! << 8) | bytes[3]!;
    return magic === 42 || magic === 0x4f52 || magic === 0x5352 || magic === 0x55;
}

/** The orientation tag of one page (each page of a TIFF carries its own). */
function pageOrientation(tiff: ParsedTiff, page: number): number {
    const ifd = pagesOf(tiff)[page] ?? tiff.ifds[0]!;
    const o = int(tiff, ifd, T.orientation, 1);
    return o >= 1 && o <= 8 ? o : 1;
}

function safeOrientation(bytes: Uint8Array): number {
    try {
        return parseTiff(bytes).orientation;
    } catch {
        return 1;
    }
}

export function parseTiff(bytes: Uint8Array): ParsedTiff {
    if (bytes.length >= 4 && (bytes[2] === 43 || bytes[3] === 43) && (bytes[0] === 0x49 || bytes[0] === 0x4d)) {
        throw unsupported("BigTIFF files are not supported yet.");
    }
    if (!isTiffHeader(bytes)) throw damaged("TIFF");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const le = bytes[0] === 0x49;
    const ifds: Ifd[] = [];
    const seen = new Set<number>();
    // Directories lie next to each other, so together they are never longer
    // than the file. Stacked on the same bytes, a few kilobytes would be read,
    // and kept, a thousand times.
    let room = bytes.length;

    const readIfd = (offset: number, main: boolean, chain: number): number => {
        if (offset <= 0 || offset + 2 > bytes.length || seen.has(offset) || ifds.length >= 1024) return 0;
        seen.add(offset);
        const n = view.getUint16(offset, le);
        if (offset + 2 + n * 12 + 4 > bytes.length) throw damaged("TIFF");
        room -= 2 + n * 12 + 4;
        if (room < 0) return 0;
        const entries = new Map<number, IfdEntry>();
        for (let i = 0; i < n; i++) {
            const e = offset + 2 + i * 12;
            const tag = view.getUint16(e, le);
            const type = view.getUint16(e + 2, le);
            const count = view.getUint32(e + 4, le);
            const size = (TYPE_SIZE[type] ?? 0) * count;
            if (!TYPE_SIZE[type]) continue;
            const at = size <= 4 ? e + 8 : view.getUint32(e + 8, le);
            if (at + size > bytes.length) continue;
            entries.set(tag, { type, count, at });
        }
        const ifd: Ifd = { entries, main, chain };
        ifds.push(ifd);
        for (const sub of ints({ view, le }, ifd, T.subIfds, 16)) readIfd(sub, false, chain);
        return view.getUint32(offset + 2 + n * 12, le);
    };

    let next = view.getUint32(4, le);
    for (let page = 0; next && page < 512; page++) next = readIfd(next, true, page);
    if (!ifds.length) throw damaged("TIFF");

    const tiff: ParsedTiff = { bytes, view, le, ifds, orientation: 1 };
    // A reduced-resolution copy stored in the main chain (pyramid TIFFs keep
    // their levels there) belongs to the page before it, as do its SubIFDs.
    const owner = new Map<number, number>();
    let lastPage = 0;
    for (const ifd of ifds) {
        if (!ifd.main) continue;
        if ((int(tiff, ifd, T.subfileType, 0) & 1) === 1) owner.set(ifd.chain, lastPage);
        else lastPage = ifd.chain;
    }
    for (const ifd of ifds) ifd.chain = owner.get(ifd.chain) ?? ifd.chain;
    const o = ints(tiff, ifds[0]!, T.orientation)[0] ?? 1;
    tiff.orientation = o >= 1 && o <= 8 ? o : 1;
    return tiff;
}

/**
 * A tag's values. A tag claiming more than `max` values reads as absent: the
 * count comes from the file, and a hostile one would otherwise size an array
 * at eight bytes per byte of the file.
 */
function ints(tiff: Pick<ParsedTiff, "view" | "le">, ifd: Ifd, tag: number, max = 16): number[] {
    const e = ifd.entries.get(tag);
    if (!e || e.count > max) return [];
    const out: number[] = new Array(e.count);
    for (let i = 0; i < e.count; i++) {
        const v = valueAt(tiff, e, i);
        if (v === null) return [];
        out[i] = v;
    }
    return out;
}

/** Value `i` of a tag, or null for a type that holds no whole numbers. */
function valueAt({ view, le }: Pick<ParsedTiff, "view" | "le">, e: IfdEntry, i: number): number | null {
    switch (e.type) {
        case 1: case 7: return view.getUint8(e.at + i);
        case 6: return view.getInt8(e.at + i);
        case 3: return view.getUint16(e.at + i * 2, le);
        case 8: return view.getInt16(e.at + i * 2, le);
        case 4: case 13: return view.getUint32(e.at + i * 4, le);
        case 9: return view.getInt32(e.at + i * 4, le);
        default: return null;
    }
}

function int(tiff: ParsedTiff, ifd: Ifd, tag: number, fallback: number): number {
    return ints(tiff, ifd, tag)[0] ?? fallback;
}

interface Layout {
    ifd: Ifd;
    width: number;
    height: number;
    bps: number;
    spp: number;
    compression: number;
    photometric: number;
    planar: number;
    predictor: number;
    tiled: boolean;
    blockW: number;
    blockH: number;
    /** The strip or tile table. It stays in the file: every directory can point at the same large one. */
    offsets: IfdEntry;
    counts: IfdEntry | undefined;
    colorMap: number[];
    alpha: boolean;
    jpegTables: Uint8Array | null;
    t4Options: number;
    fillOrder: number;
}

/** 2, 3, 4: CCITT fax. 5: LZW. 7: JPEG. 8, 32946: Deflate. 32773: PackBits. */
const SUPPORTED_COMPRESSION = new Set([1, 2, 3, 4, 5, 7, 8, 32773, 32946]);
const FAX = new Set([2, 3, 4]);

/** Everything needed to decode one IFD, or why it cannot be decoded. */
function layoutOf(tiff: ParsedTiff, ifd: Ifd): Layout | string {
    const width = int(tiff, ifd, T.width, 0);
    const height = int(tiff, ifd, T.height, 0);
    if (!width || !height) return "no dimensions";
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) return "dimensions too large";
    const spp = int(tiff, ifd, T.samplesPerPixel, 1);
    if (spp < 1 || spp > 8) return `${spp} samples per pixel`;
    const bpsAll = ints(tiff, ifd, T.bitsPerSample, 8);
    const bps = bpsAll[0] ?? 1;
    if (bpsAll.some((b) => b !== bps)) return "mixed bit depths";
    const compression = int(tiff, ifd, T.compression, 1);
    if (!SUPPORTED_COMPRESSION.has(compression)) return `compression ${compression}`;
    if (ints(tiff, ifd, T.sampleFormat, 8).some((f) => f !== 1)) return "floating point samples";
    const photometric = int(tiff, ifd, T.photometric, spp >= 3 ? 2 : 1);
    const planar = int(tiff, ifd, T.planar, 1);
    const predictor = int(tiff, ifd, T.predictor, 1);
    if (predictor !== 1 && predictor !== 2) return `predictor ${predictor}`;

    if (FAX.has(compression)) {
        if (bps !== 1 || spp !== 1 || (photometric !== 0 && photometric !== 1)) return "fax layout";
    } else if (compression === 7) {
        if (bps !== 8 || planar !== 1) return "JPEG layout";
        if (photometric !== 6 && photometric !== 2 && photometric !== 1) return `JPEG photometric ${photometric}`;
    } else {
        if (![1, 4, 8, 16].includes(bps)) return `${bps}-bit samples`;
        if ((bps === 1 || bps === 4) && spp !== 1) return "packed color";
        if (photometric === 3 && bps > 8) return "16-bit palette";
        const need: Record<number, number> = { 0: 1, 1: 1, 2: 3, 3: 1, 5: 4 };
        if (!(photometric in need) || spp < need[photometric]!) return `photometric ${photometric}`;
        if (photometric === 5 && int(tiff, ifd, T.inkSet, 1) !== 1) return "non-CMYK ink set";
    }

    const tiled = ifd.entries.has(T.tileOffsets);
    const blockW = tiled ? int(tiff, ifd, T.tileWidth, 0) : width;
    const blockH = tiled ? int(tiff, ifd, T.tileLength, 0) : Math.min(height, int(tiff, ifd, T.rowsPerStrip, height) || height);
    if (!blockW || !blockH) return "no block size";
    if (blockW > MAX_DIMENSION || blockH > MAX_DIMENSION) return "block too large";
    // The strip or tile table has exactly one entry per block (per plane), so
    // its size is known before reading it; a table of any other size is not
    // read at all.
    const blocks = (tiled ? Math.ceil(width / blockW) : 1) * Math.ceil(height / blockH) * (planar === 2 ? spp : 1);
    const offsets = ifd.entries.get(tiled ? T.tileOffsets : T.stripOffsets);
    if (!offsets || offsets.count !== blocks || valueAt(tiff, offsets, 0) === null) return "no image data";
    let counts = ifd.entries.get(tiled ? T.tileByteCounts : T.stripByteCounts);
    if (counts && (counts.count > blocks || valueAt(tiff, counts, 0) === null)) counts = undefined;

    let colorMap: number[] = [];
    if (photometric === 3) {
        colorMap = ints(tiff, ifd, T.colorMap, 3 * 256);
        if (colorMap.length < 3 * (1 << bps)) return "no color map";
    }
    const extra = ints(tiff, ifd, T.extraSamples, 8);
    const base = photometric === 2 ? 3 : photometric === 5 ? 4 : 1;
    const alpha = spp > base && (extra[0] === 1 || extra[0] === 2);
    const jt = ifd.entries.get(T.jpegTables);
    const jpegTables = jt && jt.count <= 1 << 20 ? tiff.bytes.subarray(jt.at, jt.at + jt.count) : null;

    const t4Options = int(tiff, ifd, T.t4Options, 0);
    const fillOrder = int(tiff, ifd, T.fillOrder, 1);
    return { ifd, width, height, bps, spp, compression, photometric, planar, predictor, tiled, blockW, blockH, offsets, counts, colorMap, alpha, jpegTables, t4Options, fillOrder };
}

/** Says which parts of another image are see-through; not a picture of its own. */
function isMask(tiff: ParsedTiff, ifd: Ifd): boolean {
    return (int(tiff, ifd, T.subfileType, 0) & 4) !== 0 || int(tiff, ifd, T.photometric, 1) === 4;
}

/** The pages of a TIFF: main-chain images that are neither reduced copies nor masks. */
function pagesOf(tiff: ParsedTiff): Ifd[] {
    return tiff.ifds.filter((ifd) => ifd.main && (int(tiff, ifd, T.subfileType, 0) & 1) === 0 && !isMask(tiff, ifd));
}

/** How many pages a TIFF holds, for the viewers' page controls. */
export function tiffPageCount(tiff: ParsedTiff): number {
    return Math.max(1, pagesOf(tiff).length);
}

/**
 * The image to show for `pageIndex`: that page, or a reduced-resolution copy
 * of it (pyramid levels, DNG previews) that is still at least as big as the
 * preview. Only copies that belong to the same page qualify.
 */
function pickLayout(tiff: ParsedTiff, maxEdge: number, pageIndex: number): Layout {
    const pages = pagesOf(tiff);
    let page: Layout;
    if (pages.length) {
        const ifd = pages[Math.min(Math.max(0, pageIndex), pages.length - 1)]!;
        const l = layoutOf(tiff, ifd);
        if (typeof l === "string") throw unsupported(`This TIFF uses a layout the preview cannot read (${l}).`);
        page = l;
    } else {
        // No plain page (only reduced images): show the largest image there is.
        let why = "";
        const all: Layout[] = [];
        for (const ifd of tiff.ifds) {
            const l = layoutOf(tiff, ifd);
            if (typeof l === "string") why ||= l;
            else all.push(l);
        }
        if (!all.length) throw unsupported(`This TIFF uses a layout the preview cannot read (${why}).`);
        return all.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
    }
    const ratio = page.width / page.height;
    const target = Math.min(maxEdge, Math.max(page.width, page.height));
    let smaller: Layout | null = null;
    for (const ifd of tiff.ifds) {
        if (ifd === page.ifd || ifd.chain !== page.ifd.chain || isMask(tiff, ifd)) continue;
        const l = layoutOf(tiff, ifd);
        if (typeof l === "string") continue;
        if (Math.abs(l.width / l.height - ratio) >= 0.01 || Math.max(l.width, l.height) < target) continue;
        if (l.width * l.height >= page.width * page.height) continue;
        if (!smaller || l.width * l.height < smaller.width * smaller.height) smaller = l;
    }
    return smaller ?? page;
}

export async function decodeTiff(tiff: ParsedTiff, maxEdge: number, decodeJpeg: JpegDecoder, pageIndex = 0): Promise<Raster> {
    const l = pickLayout(tiff, maxEdge, pageIndex);
    if (l.width * l.height > MAX_SOURCE_PIXELS) throw tooLarge();
    const across = l.tiled ? Math.ceil(l.width / l.blockW) : 1;
    const down = Math.ceil(l.height / l.blockH);
    const planes = l.planar === 2 ? l.spp : 1;
    const perPlane = across * down;
    const rowBytes = Math.ceil((l.blockW * (l.planar === 2 ? 1 : l.spp) * l.bps) / 8);
    // A tile can be far wider than the picture, and its padding is unpacked too.
    if (rowBytes * across * planes * l.height > MAX_UNPACKED_BYTES) throw tooLarge();

    // Strips and tiles go to the downscaler one after the other, through one
    // row buffer. Nothing is sized by how tall they are: a few bytes can claim
    // a single one as big as the picture.
    const scaler = new RowDownscaler(l.width, l.height, maxEdge, across > 1 ? l.blockH : 1);
    const row = new Uint8Array(Math.min(l.blockW, l.width) * 4);
    const pause = makeYielder();
    for (let by = 0; by < down; by++) {
        const y0 = by * l.blockH;
        const rows = Math.min(l.blockH, l.height - y0);
        for (let bx = 0; bx < across; bx++) {
            await pause();
            const x0 = bx * l.blockW;
            const cols = Math.min(l.blockW, l.width - x0);
            const index = by * across + bx;
            if (l.compression === 7) {
                const raster = await decodeJpeg(jpegBlock(tiff, l, index));
                for (let r = 0; r < rows; r++) {
                    for (let c = 0; c < cols; c++) {
                        const s = (r * raster.width + c) * 4;
                        const d = c * 4;
                        row[d] = raster.data[s] ?? 0;
                        row[d + 1] = raster.data[s + 1] ?? 0;
                        row[d + 2] = raster.data[s + 2] ?? 0;
                        row[d + 3] = 255;
                    }
                    scaler.push(y0 + r, row, 0, x0, cols);
                    if ((r & 15) === 15) await pause();
                }
                continue;
            }
            const readers = Array.from({ length: planes }, (_, p) => blockRows(tiff, l, p * perPlane + index, rowBytes, rows, pause));
            try {
                for (let r = 0; r < rows;) {
                    const blocks: Uint8Array[] = [];
                    for (const reader of readers) {
                        const next = await reader.next();
                        if (next.done) throw damaged("TIFF");
                        blocks.push(next.value);
                    }
                    for (let at = 0; at < blocks[0]!.length; at += rowBytes, r++) {
                        convertRow(tiff, l, blocks, at, cols, row);
                        scaler.push(y0 + r, row, 0, x0, cols);
                        if ((r & 15) === 15) await pause();
                    }
                }
            } finally {
                // Lets go of the decompressors, also when one plane is damaged.
                for (const reader of readers) await reader.return();
            }
        }
    }
    return scaler.finish();
}

/** Where strip or tile `index` starts, and how long it is if the file says so. */
function blockAt(tiff: ParsedTiff, l: Layout, index: number): { start: number; length: number | undefined } {
    const length = l.counts && index < l.counts.count ? valueAt(tiff, l.counts, index)! : undefined;
    return { start: valueAt(tiff, l.offsets, index)!, length };
}

/** A strip or tile as a complete JPEG, with the shared tables spliced in. */
function jpegBlock(tiff: ParsedTiff, l: Layout, index: number): Uint8Array {
    const { start, length = 0 } = blockAt(tiff, l, index);
    let data = tiff.bytes.subarray(start, start + length);
    if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) throw damaged("TIFF");
    if (l.jpegTables && l.jpegTables.length >= 4) {
        // Tables: SOI ... EOI. Block: SOI ... EOI. Joined: tables minus EOI + block minus SOI.
        const out = new Uint8Array(l.jpegTables.length - 2 + data.length - 2);
        out.set(l.jpegTables.subarray(0, l.jpegTables.length - 2), 0);
        out.set(data.subarray(2), l.jpegTables.length - 2);
        data = out;
    }
    // A TIFF can store JPEG data as plain RGB (photometric 2). Nothing in the
    // stream says so, and Safari then assumes YCbCr and shifts every colour.
    // An Adobe APP14 marker with transform 0 means "no colour transform" to
    // every decoder.
    if (l.photometric === 2 && !hasMarker(data, 0xee)) data = withAdobeNoTransform(data);
    const size = jpegSize(data);
    if (!size || !canHold(data.length, size.width, size.height)) throw damaged("TIFF");
    return data;
}

const ADOBE_NO_TRANSFORM = new Uint8Array([0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00]);

function withAdobeNoTransform(jpeg: Uint8Array): Uint8Array {
    const out = new Uint8Array(jpeg.length + ADOBE_NO_TRANSFORM.length);
    out.set(jpeg.subarray(0, 2), 0);
    out.set(ADOBE_NO_TRANSFORM, 2);
    out.set(jpeg.subarray(2), 2 + ADOBE_NO_TRANSFORM.length);
    return out;
}

/** Whether a header segment with this marker appears before the scan. */
function hasMarker(b: Uint8Array, marker: number): boolean {
    let p = 2;
    while (p + 4 <= b.length && b[p] === 0xff) {
        const m = b[p + 1]!;
        if (m === marker) return true;
        if (m === 0xda) return false;
        p += 2 + ((b[p + 2]! << 8) | b[p + 3]!);
    }
    return false;
}

/**
 * The rows of one strip or tile, a few at a time. A short last block is common,
 * so what is missing reads as zero rather than refusing the whole image. The
 * array handed out is filled again for the next rows.
 */
async function* blockRows(tiff: ParsedTiff, l: Layout, index: number, rowBytes: number, rows: number, pause: () => Promise<void>): AsyncGenerator<Uint8Array, void, undefined> {
    const { start, length = tiff.bytes.length - start } = blockAt(tiff, l, index);
    if (start >= tiff.bytes.length) throw damaged("TIFF");
    const raw = tiff.bytes.subarray(start, Math.min(tiff.bytes.length, start + length));
    const step = Math.min(rows, Math.max(1, Math.floor(PIECE_BYTES / rowBytes)));
    const out = new Uint8Array(step * rowBytes);
    let left = rows;
    let filled = 0;
    const ready = (size: number): Uint8Array => {
        const part = out.subarray(0, size);
        if (l.predictor === 2) undoPredictor(part, rowBytes, size / rowBytes, l.planar === 2 ? 1 : l.spp, l.bps, tiff.le);
        left -= size / rowBytes;
        filled = 0;
        return part;
    };
    for await (const piece of unpack(raw, l, rowBytes, rows)) {
        await pause();
        for (let at = 0; at < piece.length && left > 0;) {
            const size = Math.min(step, left) * rowBytes;
            const take = Math.min(piece.length - at, size - filled);
            out.set(piece.subarray(at, at + take), filled);
            at += take;
            filled += take;
            if (filled === size) yield ready(size);
        }
        if (left === 0) return;
    }
    while (left > 0) {
        const size = Math.min(step, left) * rowBytes;
        out.fill(0, filled, size);
        yield ready(size);
    }
}

/** A zlib header as it should be: FillOrder says "reversed", the data says it is not. */
const startsAsDeflate = (b: Uint8Array) => b.length > 1 && (b[0]! & 15) === 8 && ((b[0]! << 8) | b[1]!) % 31 === 0;

/** What a strip or tile holds, in order and in pieces of any size. */
function unpack(stored: Uint8Array, l: Layout, rowBytes: number, rows: number): Iterable<Uint8Array> | AsyncIterable<Uint8Array> {
    // FillOrder 2 stores every byte with its lowest bit first, packed data too.
    // The fax reader turns its own.
    const deflate = l.compression === 8 || l.compression === 32946;
    const turned = l.fillOrder === 2 && !FAX.has(l.compression) && !(deflate && startsAsDeflate(stored));
    const raw = turned ? stored.map((b) => REVERSED[b]!) : stored;
    switch (l.compression) {
        case 1: return [raw];
        case 32773: return packBitsPieces(raw, rowBytes * rows);
        case 5: return lzwPieces(raw, rowBytes * rows);
        case 2: case 3: case 4: return faxPieces(raw, l.blockW, rows, l.compression, l.t4Options, l.fillOrder);
        // The planes of a picture are unpacked side by side, so they share the slice.
        default: return inflatePieces(raw, "deflate", rowBytes * rows, Math.ceil(16384 / (l.planar === 2 ? l.spp : 1)));
    }
}

function undoPredictor(buf: Uint8Array, rowBytes: number, rows: number, spp: number, bps: number, le: boolean): void {
    if (bps === 8) {
        for (let r = 0; r < rows; r++) {
            const base = r * rowBytes;
            for (let i = spp; i < rowBytes; i++) buf[base + i] = (buf[base + i]! + buf[base + i - spp]!) & 0xff;
        }
    } else if (bps === 16) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        for (let r = 0; r < rows; r++) {
            const base = r * rowBytes;
            for (let i = spp * 2; i + 1 < rowBytes; i += 2) {
                view.setUint16(base + i, (view.getUint16(base + i, le) + view.getUint16(base + i - spp * 2, le)) & 0xffff, le);
            }
        }
    }
}

/** Fill `cols` RGBA pixels of `dest` from one row of decoded block(s). */
function convertRow(tiff: ParsedTiff, l: Layout, blocks: Uint8Array[], rowStart: number, cols: number, dest: Uint8Array): void {
    const { bps, photometric } = l;
    const planar = blocks.length > 1;
    const stride = planar ? 1 : l.spp;
    const max = (1 << Math.min(bps, 8)) - 1;
    const hiByte = tiff.le ? 1 : 0;

    // Sample s of pixel x, scaled to 0-255 (raw index for palettes).
    const sample = (x: number, s: number, raw = false): number => {
        const buf = planar ? blocks[s]! : blocks[0]!;
        const i = x * stride + (planar ? 0 : s);
        if (bps === 8) return buf[rowStart + i]!;
        if (bps === 16) return buf[rowStart + i * 2 + hiByte]!;
        const bit = i * bps;
        const v = (buf[rowStart + (bit >> 3)]! >> (8 - bps - (bit & 7))) & max;
        return raw ? v : Math.round((v * 255) / max);
    };

    for (let x = 0, d = 0; x < cols; x++, d += 4) {
        let r: number, g: number, b: number;
        let a = 255;
        if (photometric === 2) {
            r = sample(x, 0); g = sample(x, 1); b = sample(x, 2);
            if (l.alpha) a = sample(x, 3);
        } else if (photometric === 3) {
            if (l.alpha) a = sample(x, 1);
            const n = 1 << bps;
            const idx = sample(x, 0, true);
            r = l.colorMap[idx]! >> 8; g = l.colorMap[n + idx]! >> 8; b = l.colorMap[2 * n + idx]! >> 8;
        } else if (photometric === 5) {
            if (l.alpha) a = sample(x, 4);
            const k = 255 - sample(x, 3);
            r = ((255 - sample(x, 0)) * k) / 255; g = ((255 - sample(x, 1)) * k) / 255; b = ((255 - sample(x, 2)) * k) / 255;
        } else {
            const v = sample(x, 0);
            r = g = b = photometric === 0 ? 255 - v : v;
            if (l.alpha) a = sample(x, 1);
        }
        dest[d] = r; dest[d + 1] = g; dest[d + 2] = b; dest[d + 3] = a;
    }
}

// ── Decompressors ──────────────────────────────────────────────────────────

/*
 * Each one hands out what it has every PIECE_BYTES or so and goes on when asked
 * for more, so a strip never exists in full and the page gets its turn while a
 * long one is unpacked. `expected` is where the caller has enough. A piece is
 * only good until the next one: its array is used again.
 */

/** All the pieces as one array of `expected` bytes, zeros where the data ends early. */
function joined(pieces: Iterable<Uint8Array>, expected: number): Uint8Array {
    const out = new Uint8Array(expected);
    let o = 0;
    for (const piece of pieces) {
        out.set(piece.length > expected - o ? piece.subarray(0, expected - o) : piece, o);
        o += piece.length;
        if (o >= expected) break;
    }
    return out;
}

export function unpackBits(src: Uint8Array, expected: number): Uint8Array {
    return joined(packBitsPieces(src, expected), expected);
}

function* packBitsPieces(src: Uint8Array, expected: number): Generator<Uint8Array, void, undefined> {
    const out = new Uint8Array(Math.min(expected, PIECE_BYTES) + 128); // and one more run
    let i = 0;
    let o = 0;
    let given = 0;
    while (i < src.length && given + o < expected) {
        if (o >= PIECE_BYTES) {
            yield out.subarray(0, o);
            given += o;
            o = 0;
        }
        const n = (src[i++]! << 24) >> 24;
        if (n >= 0) {
            const len = Math.min(n + 1, src.length - i);
            out.set(src.subarray(i, i + len), o);
            i += n + 1;
            o += len;
        } else if (n !== -128) {
            out.fill(src[i++] ?? 0, o, o + 1 - n);
            o += 1 - n;
        }
    }
    if (o) yield out.subarray(0, o);
}

export function lzwDecode(src: Uint8Array, expected: number): Uint8Array {
    return joined(lzwPieces(src, expected), expected);
}

/** TIFF LZW: MSB-first codes, 9 to 12 bits, the "early change" width bump. */
function* lzwPieces(src: Uint8Array, expected: number): Generator<Uint8Array, void, undefined> {
    const out = new Uint8Array(Math.min(expected, PIECE_BYTES) + 4096); // and one more string: none is longer than the table
    const prefix = new Int32Array(4096);
    const suffix = new Uint8Array(4096);
    const first = new Uint8Array(4096);
    const length = new Uint16Array(4096);
    for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; first[i] = i; length[i] = 1; }
    let state = { pos: 0, bits: 0, count: 0, width: 9, next: 258, old: -1 };

    // Unpacks `want` bytes or a few more, 0 at the end. A plain function on
    // variables of its own: inside the generator this loop takes half as long again.
    const fill = (want: number): number => {
        let { pos, bits, count, width, next, old } = state;
        let o = 0;
        while (o < want) {
            // MSB-first bit buffer: at most 12 + 7 bits are ever held.
            while (count < width && pos < src.length) {
                bits = ((bits << 8) | src[pos++]!) & 0xfffff;
                count += 8;
            }
            if (count < width) break;
            count -= width;
            const code = (bits >>> count) & ((1 << width) - 1);
            if (code === 256) { width = 9; next = 258; old = -1; continue; }
            if (code === 257 || code > (old < 0 ? 255 : next)) {
                // The end, or a code that means nothing yet: what follows is not read.
                pos = src.length;
                count = 0;
                break;
            }
            if (old >= 0 && next < 4096) {
                prefix[next] = old;
                suffix[next] = first[code < next ? code : old]!;
                first[next] = first[old]!;
                length[next] = length[old]! + 1;
                next++;
            }
            const end = o + length[code]!;
            for (let k = end - 1, c = code; k >= o; k--) {
                out[k] = suffix[c]!;
                c = prefix[c]!;
            }
            o = end;
            old = code;
            if (next + 1 >= 1 << width && width < 12) width++;
        }
        state = { pos, bits, count, width, next, old };
        return o;
    };

    for (let given = 0; given < expected;) {
        const o = fill(Math.min(expected - given, PIECE_BYTES));
        if (!o) return;
        yield out.subarray(0, o);
        given += o;
    }
}

/**
 * Inflate at most `limit` bytes, then stop reading. The limit is what the
 * caller can use; anything past it is a decompression bomb, and reading it all
 * first would take the tab down with it.
 */
async function inflate(data: Uint8Array, format: "deflate" | "deflate-raw", limit: number): Promise<Uint8Array> {
    const out = new Uint8Array(limit);
    let o = 0;
    for await (const piece of inflatePieces(data, format, limit)) {
        const take = Math.min(piece.length, limit - o);
        out.set(take === piece.length ? piece : piece.subarray(0, take), o);
        o += take;
        if (o === limit) break;
    }
    return o === limit ? out : out.subarray(0, o);
}

async function* inflatePieces(data: Uint8Array, format: "deflate" | "deflate-raw", expected: number, slice = 16384): AsyncGenerator<Uint8Array, void, undefined> {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    // Taken out as soon as it is there: a stream that fails drops what it still
    // holds, and what was decoded before the failure is kept, so a truncated
    // strip still shows.
    let got: Uint8Array[] = [];
    let total = 0;
    const taking = (async () => {
        while (total < expected) {
            const { done, value } = await reader.read();
            if (done) break;
            got.push(value);
            total += value.length;
        }
        return true;
    })().catch(() => false);
    try {
        // Feed the input in small slices, each when the last one is used up.
        // Handed the whole input at once, the decompressor expands all of it
        // before anyone can stop it: a 1MB bomb becomes a gigabyte. A slice of
        // 16KB can expand to ~16MB at most. The last byte goes in alone: where
        // a file was cut off the stream fails there, with all the rest out.
        const last = data.length - 1;
        for (let at = 0, open = true; open;) {
            const to = at < last ? Math.min(last, at + slice) : data.length;
            const fed = at < to ? writer.write(data.subarray(at, to) as Uint8Array<ArrayBuffer>) : writer.close();
            open = (await Promise.race([fed.then(() => true, () => false), taking.then(() => false)])) && at < to;
            if (!open) await taking;
            at = to;
            const pieces = got;
            got = [];
            yield* pieces;
        }
    } finally {
        reader.cancel().catch(() => {});
        writer.abort().catch(() => {});
        await taking;
    }
    if (total || (await taking)) return;
    if (format !== "deflate") throw damaged("file");
    // Some writers emit raw Deflate under the zlib tag.
    yield* inflatePieces(data, "deflate-raw", expected, slice);
}

// ── CCITT fax (TIFF compression 2, 3 and 4) ───────────────────────────────

/*
 * Office scanners and fax software save black-and-white pages this way: a
 * scanned A4 page at 300dpi is ~60KB. The codes are ITU-T T.4 (Group 3) and
 * T.6 (Group 4). A white run decodes to 0 bits and a black run to 1 bits;
 * the TIFF's photometric interpretation then says which of those is paper.
 */

type FaxCode = readonly [bits: string, run: number];

const WHITE_TERMINATING = "00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 101010 101011 0100111 0001100 0001000 0010111 0000011 0000100 0101000 0101011 0010011 0100100 0011000 00000010 00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 00101000 00101001 00101010 00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 01010100 01010101 00100100 00100101 01011000 01011001 01011010 01011011 01001010 01001011 00110010 00110011 00110100";
const WHITE_MAKEUP = "11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 011010010 011010011 011010100 011010101 011010110 011010111 011011000 011011001 011011010 011011011 010011000 010011001 010011010 011000 010011011";
const BLACK_TERMINATING = "0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 000011000 0000010111 0000011000 0000001000 00001100111 00001101000 00001101100 00000110111 00000101000 00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 000001101000 000001101001 000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 000001101100 000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 000001100100 000001100101 000001010010 000001010011 000000100100 000000110111 000000111000 000000100111 000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 000001100111";
const BLACK_MAKEUP = "0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 0000001101101 0000001001010 0000001001011 0000001001100 0000001001101 0000001110010 0000001110011 0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 0000001010100 0000001010101 0000001011010 0000001011011 0000001100100 0000001100101";
/** Makeup codes 1792-2560, shared by both colours. */
const EXTENDED_MAKEUP = "00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 000000010111 000000011100 000000011101 000000011110 000000011111";

/** Two-dimensional modes, as trie values: vertical offset k is k + 3. */
const MODE_PASS = 7;
const MODE_HORIZONTAL = 8;
const MODE_EXTENSION = 9;
const MODE_EOL = 10;
const MODE_CODES: FaxCode[] = [
    ["1", 3], ["011", 4], ["000011", 5], ["0000011", 6], ["010", 2], ["000010", 1], ["0000010", 0],
    ["0001", MODE_PASS], ["001", MODE_HORIZONTAL], ["0000001", MODE_EXTENSION], ["000000000001", MODE_EOL],
];

interface FaxTrie {
    next: Int32Array;
    value: Int32Array;
}

function faxTrie(codes: FaxCode[]): FaxTrie {
    const next: number[] = [-1, -1];
    const value: number[] = [-1];
    for (const [bits, run] of codes) {
        let n = 0;
        for (const ch of bits) {
            const b = ch === "1" ? 1 : 0;
            if (next[n * 2 + b] === -1) {
                next[n * 2 + b] = value.length;
                next.push(-1, -1);
                value.push(-1);
            }
            n = next[n * 2 + b]!;
        }
        value[n] = run;
    }
    return { next: Int32Array.from(next), value: Int32Array.from(value) };
}

function runCodes(terminating: string, makeup: string): FaxCode[] {
    const codes: FaxCode[] = [];
    terminating.split(" ").forEach((bits, i) => codes.push([bits, i]));
    makeup.split(" ").forEach((bits, i) => codes.push([bits, (i + 1) * 64]));
    EXTENDED_MAKEUP.split(" ").forEach((bits, i) => codes.push([bits, 1792 + i * 64]));
    return codes;
}

let faxTries: { white: FaxTrie; black: FaxTrie; mode: FaxTrie } | null = null;
function tries() {
    faxTries ??= {
        white: faxTrie(runCodes(WHITE_TERMINATING, WHITE_MAKEUP)),
        black: faxTrie(runCodes(BLACK_TERMINATING, BLACK_MAKEUP)),
        mode: faxTrie(MODE_CODES),
    };
    return faxTries;
}

class FaxBits {
    pos = 0;
    private readonly end: number;
    constructor(private readonly b: Uint8Array) {
        this.end = b.length * 8;
    }
    bit(): number {
        if (this.pos >= this.end) return -1;
        const v = (this.b[this.pos >> 3]! >> (7 - (this.pos & 7))) & 1;
        this.pos++;
        return v;
    }
    /** One code from a trie, or -1 at the end of the data or on a bad code. */
    code(t: FaxTrie): number {
        let n = 0;
        for (;;) {
            const b = this.bit();
            if (b < 0) return -1;
            n = t.next[n * 2 + b]!;
            if (n < 0) return -1;
            const v = t.value[n]!;
            if (v >= 0) return v;
        }
    }
    /** A whole run: makeup codes, then the terminating code under 64. */
    run(t: FaxTrie): number {
        let total = 0;
        for (;;) {
            const v = this.code(t);
            if (v < 0) return -1;
            total += v;
            if (v < 64) return total;
            if (total > MAX_DIMENSION) return -1;
        }
    }
    align(): void {
        this.pos = (this.pos + 7) & ~7;
    }
    /** Skip an EOL (eleven or more 0 bits, then a 1) if one starts here. */
    skipEol(): boolean {
        let p = this.pos;
        let zeros = 0;
        while (p < this.end && zeros < 256 && ((this.b[p >> 3]! >> (7 - (p & 7))) & 1) === 0) { zeros++; p++; }
        if (zeros >= 11 && p < this.end) {
            this.pos = p + 1;
            return true;
        }
        return false;
    }
}

const REVERSED = (() => {
    const t = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
        let r = 0;
        for (let k = 0; k < 8; k++) r |= ((i >> k) & 1) << (7 - k);
        t[i] = r;
    }
    return t;
})();

/** Set bits [from, to) of a packed MSB-first row. */
function fillBits(out: Uint8Array, base: number, from: number, to: number): void {
    for (let x = from; x < to;) {
        if ((x & 7) === 0 && to - x >= 8) {
            out[base + (x >> 3)] = 0xff;
            x += 8;
        } else {
            out[base + (x >> 3)]! |= 0x80 >> (x & 7);
            x++;
        }
    }
}

/** A row from its changing elements: colour flips at each, starting white. */
function paintRow(out: Uint8Array, base: number, changes: number[], width: number): void {
    let x = 0;
    let black = false;
    for (const c0 of changes) {
        const c = Math.min(c0, width);
        if (black && c > x) fillBits(out, base, x, c);
        if (c > x) x = c;
        black = !black;
    }
    if (black && x < width) fillBits(out, base, x, width);
}

function faxLine1D(r: FaxBits, width: number): number[] | null {
    const { white, black } = tries();
    const changes: number[] = [];
    let a = 0;
    let isBlack = false;
    while (a < width) {
        const run = r.run(isBlack ? black : white);
        if (run < 0) return null;
        a = Math.min(width, a + run);
        changes.push(a);
        isBlack = !isBlack;
    }
    return changes;
}

/** One 2D-coded line against the line above it. "eofb" ends the strip. */
function faxLine2D(r: FaxBits, ref: number[], width: number): number[] | null | "eofb" {
    const { white, black, mode } = tries();
    const cur: number[] = [];
    let a0 = -1;
    let color = 0; // 0 white, 1 black: the colour of the run starting at a0
    let bi = 0;
    let steps = 0;
    while (a0 < width) {
        if (++steps > width * 2 + 16) return null;
        // b1: the first change on the line above, right of a0, to the colour
        // opposite a0's. Changes alternate, so the index parity is the colour.
        while (bi > 0 && ref[bi - 1]! > a0) bi--;
        while (ref[bi]! <= a0) bi++;
        if ((bi & 1) !== color) bi++;
        const b1 = ref[bi]!;
        const b2 = ref[bi + 1]!;
        const m = r.code(mode);
        if (m < 0) return null;
        if (m === MODE_PASS) {
            a0 = b2;
        } else if (m === MODE_HORIZONTAL) {
            const start = Math.max(a0, 0);
            const r1 = r.run(color ? black : white);
            const r2 = r1 < 0 ? -1 : r.run(color ? white : black);
            if (r2 < 0) return null;
            const a1 = Math.min(width, start + r1);
            const a2 = Math.min(width, a1 + r2);
            cur.push(a1, a2);
            a0 = a2;
        } else if (m <= 6) {
            const a1 = Math.min(width, Math.max(0, a0, b1 + m - 3));
            cur.push(a1);
            a0 = a1;
            color ^= 1;
        } else if (m === MODE_EOL) {
            return "eofb";
        } else {
            throw unsupported("This fax image uses uncompressed mode, which the preview cannot read yet.");
        }
    }
    return cur;
}

/**
 * Decode one strip or tile of fax data into packed 1-bit rows (white = 0).
 * A damaged line ends the strip early; the rows before it are kept, and
 * the rest stay white.
 */
export function decodeFax(src: Uint8Array, width: number, rows: number, compression: number, t4Options: number, fillOrder: number): Uint8Array {
    return joined(faxPieces(src, width, rows, compression, t4Options, fillOrder), Math.ceil(width / 8) * rows);
}

function* faxPieces(src: Uint8Array, width: number, rows: number, compression: number, t4Options: number, fillOrder: number): Generator<Uint8Array, void, undefined> {
    const data = fillOrder === 2 ? src.map((b) => REVERSED[b]!) : src;
    const rowBytes = Math.ceil(width / 8);
    const step = Math.min(rows, Math.max(1, Math.floor(PIECE_BYTES / rowBytes)));
    const out = new Uint8Array(rowBytes * step);
    let held = 0; // rows in `out`
    const r = new FaxBits(data);
    const g3TwoD = compression === 3 && (t4Options & 1) === 1;
    const sentinels = [width, width, width];
    let ref: number[] = sentinels.slice();
    for (let row = 0; row < rows; row++) {
        if (held === step) {
            yield out;
            out.fill(0);
            held = 0;
        }
        let twoD = compression === 4;
        if (compression === 2) {
            r.align(); // Modified Huffman: every row starts on a byte
        } else if (compression === 3) {
            r.skipEol();
            if (g3TwoD) {
                const tag = r.bit();
                if (tag < 0) break;
                twoD = tag === 0;
            }
        }
        const line = twoD ? faxLine2D(r, ref, width) : faxLine1D(r, width);
        if (line === null || line === "eofb") break;
        paintRow(out, held++ * rowBytes, line, width);
        ref = line.concat(sentinels);
    }
    if (held) yield out.subarray(0, held * rowBytes);
}

// ── Embedded JPEGs (camera RAW) ────────────────────────────────────────────

interface JpegInfo {
    end: number;
    width: number;
    height: number;
    sof: number;
}

/** Walk a JPEG from its SOI: its size, its frame type and where it ends. */
export function readJpeg(b: Uint8Array, start: number): JpegInfo | null {
    return scanJpeg(b, start, b.length).info;
}

/**
 * Walk a JPEG, giving up at `limit`. `reached` says how far the walk got, so a
 * caller scanning many candidates can charge each one what it cost.
 */
function scanJpeg(b: Uint8Array, start: number, limit: number): { info: JpegInfo | null; reached: number } {
    const end = Math.min(b.length, limit);
    const fail = (at: number) => ({ info: null, reached: at });
    if (b[start] !== 0xff || b[start + 1] !== 0xd8) return fail(start);
    let p = start + 2;
    let width = 0;
    let height = 0;
    let sof = 0;
    let scanned = false;
    while (p + 2 <= end) {
        if (b[p] !== 0xff) {
            if (!scanned) return fail(p);
            // Entropy-coded data: the next marker is an FF not followed by 00 or RSTn.
            p = b.indexOf(0xff, p);
            if (p < 0 || p >= end) return fail(end);
            continue;
        }
        const m = b[p + 1]!;
        if (m === 0xff) { p++; continue; }
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
            if (!scanned) return fail(p);
            p += 2;
            continue;
        }
        if (m === 0xd9) return sof && width && height ? { info: { end: p + 2, width, height, sof }, reached: p + 2 } : fail(p + 2);
        if (m === 0x01) { p += 2; continue; }
        if (p + 4 > end) return fail(end);
        const len = (b[p + 2]! << 8) | b[p + 3]!;
        if (len < 2 || p + 2 + len > end) return fail(p);
        if (isFrame(m)) {
            sof = m;
            height = (b[p + 5]! << 8) | b[p + 6]!;
            width = (b[p + 7]! << 8) | b[p + 8]!;
        }
        p += 2 + len;
        if (m === 0xda) scanned = true;
    }
    return fail(end);
}

/** A frame header (SOF), the one that says how big the image is. */
function isFrame(marker: number): boolean {
    return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** The size in a JPEG's frame header, found the way decoders find it: whatever lies between two segments is skipped. */
function jpegSize(b: Uint8Array): { width: number; height: number } | null {
    let p = 2;
    for (;;) {
        p = b.indexOf(0xff, p);
        if (p < 0 || p + 9 > b.length) return null;
        const m = b[p + 1]!;
        if (m === 0xff) p++;
        else if (m <= 0x01 || (m >= 0xd0 && m <= 0xd7)) p += 2;
        else if (m >= 0xd8 && m <= 0xda) return null;
        else if (isFrame(m)) return { height: (b[p + 5]! << 8) | b[p + 6]!, width: (b[p + 7]! << 8) | b[p + 8]! };
        else p += 2 + Math.max(2, (b[p + 2]! << 8) | b[p + 3]!);
    }
}

/**
 * Whether a JPEG of `bytes` bytes can hold an image of this size: it spends at
 * least one bit on every 8 x 8 block. The browser makes room for what the
 * header says before it looks any further, which can be gigabytes.
 */
function canHold(bytes: number, width: number, height: number): boolean {
    return width * height <= bytes * 8 * 64;
}

/**
 * The biggest JPEG a browser can draw inside a file: a RAW's full-size
 * preview. Lossless JPEG (the sensor data in DNG and CR2) is skipped, since
 * no browser decodes it.
 */
export function findLargestEmbeddedJpeg(bytes: Uint8Array): Uint8Array | null {
    let best: { start: number; info: JpegInfo } | null = null;
    let i = 0;
    let candidates = 0;
    // Every candidate may walk to the end of the file before failing, so the
    // search as a whole gets a byte budget: a few passes over the file, not
    // one per fake SOI marker.
    let budget = bytes.length * 4 + (1 << 20);
    while (candidates < 256 && budget > 0) {
        i = bytes.indexOf(0xff, i);
        if (i < 0 || i + 3 >= bytes.length) break;
        if (bytes[i + 1] !== 0xd8 || bytes[i + 2] !== 0xff) { i++; continue; }
        candidates++;
        const { info, reached } = scanJpeg(bytes, i, i + budget);
        budget -= Math.max(2, reached - i);
        if (!info) { i += 2; continue; }
        const drawable = (info.sof === 0xc0 || info.sof === 0xc1 || info.sof === 0xc2) && canHold(info.end - i, info.width, info.height);
        if (drawable && (!best || info.width * info.height > best.info.width * best.info.height)) best = { start: i, info };
        // An EXIF thumbnail lives inside its JPEG's APP1; skipping to the end
        // of the outer JPEG skips it, which is fine: it is the smaller one.
        i = info.end;
    }
    return best ? bytes.subarray(best.start, best.info.end) : null;
}

function jpegHasExif(b: Uint8Array): boolean {
    let p = 2;
    while (p + 10 < b.length && b[p] === 0xff) {
        const m = b[p + 1]!;
        if (m === 0xda) return false;
        const len = (b[p + 2]! << 8) | b[p + 3]!;
        if (m === 0xe1 && b[p + 4] === 0x45 && b[p + 5] === 0x78 && b[p + 6] === 0x69 && b[p + 7] === 0x66) return true;
        p += 2 + len;
    }
    return false;
}

// ── PSD / PSB ──────────────────────────────────────────────────────────────

/**
 * Does the flattened picture come with its transparency? Then the first channel
 * after the colours is it, and the number of layers is written as a negative
 * one. Without that, a further channel is a selection somebody saved. Documents
 * of 16 bits keep their layers in a block of their own (Lr16).
 */
function hasMergedAlpha(view: DataView, start: number, length: number, big: boolean): boolean {
    const end = Math.min(view.byteLength, start + length);
    const size = big ? 8 : 4;
    const sizeAt = (p: number, wide: boolean) => (wide ? Number(view.getBigUint64(p)) : view.getUint32(p));
    if (start + size + 2 > end) return false;
    const info = sizeAt(start, big);
    if (info > 0) return view.getInt16(start + size) < 0;
    let p = start + size;
    if (p + 4 > end) return false;
    p += 4 + view.getUint32(p);
    for (let i = 0; i < 1000 && p + 8 + size + 2 <= end; i++) {
        const key = view.getUint32(p + 4);
        const wide = big && PSB_WIDE_KEYS.has(key);
        const len = sizeAt(p + 8, wide);
        const data = p + 8 + (wide ? 8 : 4);
        if (key === 0x4c723136) return len >= 2 && data + 2 <= end && view.getInt16(data) < 0;
        p = data + Math.ceil(len / 4) * 4;
    }
    return false;
}

/** The blocks whose length takes eight bytes in a large document: LMsk Lr16 Lr32 Layr Mt16 Mt32 Mtrn Alph FMsk lnk2 FEid FXid PxSD. */
const PSB_WIDE_KEYS: ReadonlySet<number> = new Set(
    ["LMsk", "Lr16", "Lr32", "Layr", "Mt16", "Mt32", "Mtrn", "Alph", "FMsk", "lnk2", "FEid", "FXid", "PxSD"]
        .map((k) => ((k.charCodeAt(0) << 24) | (k.charCodeAt(1) << 16) | (k.charCodeAt(2) << 8) | k.charCodeAt(3)) >>> 0));

/** Photoshop's flattened composite: what the document looks like with every layer applied. */
export async function decodePsd(bytes: Uint8Array, maxEdge: number): Promise<Raster> {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < 26 || view.getUint32(0) !== 0x38425053) throw damaged("Photoshop file");
    const version = view.getUint16(4);
    if (version !== 1 && version !== 2) throw damaged("Photoshop file");
    const big = version === 2;
    const channels = view.getUint16(12);
    const height = view.getUint32(14);
    const width = view.getUint32(18);
    const depth = view.getUint16(22);
    const mode = view.getUint16(24);
    if (!width || !height || !channels || channels > 56) throw damaged("Photoshop file");
    if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_SOURCE_PIXELS) throw tooLarge();
    if (![1, 8, 16].includes(depth)) throw unsupported(`${depth}-bit Photoshop documents cannot be previewed yet.`);
    if (![0, 1, 2, 3, 4, 7, 8].includes(mode)) throw unsupported("This Photoshop color mode cannot be previewed yet.");

    const need = (p: number) => { if (p > bytes.length) throw damaged("Photoshop file"); };
    let p = 26;
    need(p + 4);
    const colorDataLen = view.getUint32(p);
    const palette = bytes.subarray(p + 4, p + 4 + colorDataLen);
    p += 4 + colorDataLen;
    need(p + 4);
    p += 4 + view.getUint32(p);
    need(p + (big ? 8 : 4));
    const layerLen = big ? Number(view.getBigUint64(p)) : view.getUint32(p);
    const layersAt = p + (big ? 8 : 4);
    p = layersAt + layerLen;
    need(p + 2);
    const compression = view.getUint16(p);
    p += 2;
    if (compression !== 0 && compression !== 1) throw unsupported("This Photoshop file stores its preview in a way the browser cannot read yet.");

    const rowBytes = depth === 1 ? Math.ceil(width / 8) : width * (depth / 8);
    const colors = mode === 3 ? 3 : mode === 4 ? 4 : 1;
    if (channels < colors) throw damaged("Photoshop file");
    const alpha = depth > 1 && channels > colors && hasMergedAlpha(view, layersAt, layerLen, big);
    const used = colors + (alpha ? 1 : 0);

    // The file must hold what the header promises BEFORE anything is sized
    // from the header: a 64-byte file can claim a height of 300 million.
    const countSize = big ? 4 : 2;
    need(compression === 0 ? p + used * height * rowBytes : p + channels * height * countSize);
    // Where every channel row starts, so rows can be assembled in order.
    const rowAt = new Float64Array(used * height);
    const rowLen = new Uint32Array(used * height);
    if (compression === 0) {
        for (let c = 0; c < used; c++) for (let y = 0; y < height; y++) {
            rowAt[c * height + y] = p + (c * height + y) * rowBytes;
            rowLen[c * height + y] = rowBytes;
        }
    } else {
        const total = channels * height;
        let data = p + total * countSize;
        for (let i = 0; i < total; i++) {
            const len = big ? view.getUint32(p + i * 4) : view.getUint16(p + i * 2);
            if (i < used * height) { rowAt[i] = data; rowLen[i] = len; }
            data += len;
        }
        need(rowAt[used * height - 1]! + rowLen[used * height - 1]!);
    }

    const scaler = new RowDownscaler(width, height, maxEdge);
    const rgba = new Uint8Array(width * 4);
    const rowsOf: Uint8Array[] = new Array(used);
    const pause = makeYielder();
    for (let y = 0; y < height; y++) {
        if ((y & 63) === 0) await pause();
        for (let c = 0; c < used; c++) {
            const at = rowAt[c * height + y]!;
            const src = bytes.subarray(at, at + rowLen[c * height + y]!);
            rowsOf[c] = compression === 1 ? unpackBits(src, rowBytes) : src;
        }
        for (let x = 0; x < width; x++) {
            const v = (c: number): number => (depth === 8 ? rowsOf[c]![x]! : depth === 16 ? rowsOf[c]![x * 2]! : (rowsOf[c]![x >> 3]! >> (7 - (x & 7))) & 1 ? 0 : 255);
            const d = x * 4;
            if (mode === 3) {
                rgba[d] = v(0); rgba[d + 1] = v(1); rgba[d + 2] = v(2);
            } else if (mode === 4) {
                // Photoshop stores CMYK inverted: 255 is no ink.
                const k = v(3);
                rgba[d] = (v(0) * k) / 255; rgba[d + 1] = (v(1) * k) / 255; rgba[d + 2] = (v(2) * k) / 255;
            } else if (mode === 2) {
                const i = v(0);
                rgba[d] = palette[i] ?? 0; rgba[d + 1] = palette[256 + i] ?? 0; rgba[d + 2] = palette[512 + i] ?? 0;
            } else {
                rgba[d] = rgba[d + 1] = rgba[d + 2] = v(0);
            }
            const a = alpha ? v(colors) : 255;
            rgba[d + 3] = a;
            if (a > 0 && a < 255) {
                // The flattened picture lies on white. Take the white out again
                // where something shows through, or it stays as a pale rim.
                for (let c = d; c < d + 3; c++) rgba[c] = Math.max(0, Math.min(255, Math.round(((rgba[c]! - 255 + a) * 255) / a)));
            }
        }
        scaler.push(y, rgba);
    }
    return scaler.finish();
}

// ── Apple iWork ────────────────────────────────────────────────────────────

/** Preview images iWork saves, best first. */
const IWORK_PREVIEWS = ["preview.jpg", "preview-web.jpg", "quicklook/thumbnail.jpg", "preview-micro.jpg"];

/**
 * The first-page preview inside a .pages, .numbers or .key file. They are zip
 * archives; this reads the central directory and inflates one entry.
 */
export async function findIworkPreview(bytes: Uint8Array): Promise<Uint8Array | null> {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
        if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw damaged("document");
    const entries = view.getUint16(eocd + 10, true);
    let p = view.getUint32(eocd + 16, true);
    const found = new Map<string, { method: number; size: number; unpacked: number; local: number }>();
    for (let n = 0; n < entries && p + 46 <= bytes.length; n++) {
        if (view.getUint32(p, true) !== 0x02014b50) break;
        const method = view.getUint16(p + 10, true);
        const size = view.getUint32(p + 20, true);
        const unpacked = view.getUint32(p + 24, true);
        const nameLen = view.getUint16(p + 28, true);
        const extraLen = view.getUint16(p + 30, true);
        const commentLen = view.getUint16(p + 32, true);
        const local = view.getUint32(p + 42, true);
        const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen)).toLowerCase();
        if (IWORK_PREVIEWS.includes(name)) found.set(name, { method, size, unpacked, local });
        p += 46 + nameLen + extraLen + commentLen;
    }
    for (const name of IWORK_PREVIEWS) {
        const e = found.get(name);
        if (!e || e.local + 30 > bytes.length || view.getUint32(e.local, true) !== 0x04034b50) continue;
        // A preview is a few megabytes; a bigger claim is a damaged or hostile file.
        if (e.size > MAX_EMBEDDED_PREVIEW_BYTES || e.unpacked > MAX_EMBEDDED_PREVIEW_BYTES) continue;
        const start = e.local + 30 + view.getUint16(e.local + 26, true) + view.getUint16(e.local + 28, true);
        const data = bytes.subarray(start, start + e.size);
        if (e.method === 0) return data;
        if (e.method === 8) return inflate(data, "deflate-raw", e.unpacked || MAX_EMBEDDED_PREVIEW_BYTES);
    }
    return null;
}
