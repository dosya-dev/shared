/**
 * Which viewer opens a file, written down once for the web app and the share
 * page.
 *
 * Before this module the web app's viewer, the API's share family table and
 * the share page each carried their own extension lists. They drifted: a .kt,
 * .scss, .diff or README rendered as text in the app but showed "no preview"
 * to the person the file was shared with, and the share page sent .pages and
 * .key files to an office viewer that cannot open them.
 *
 * Like the validation policy, this file is COPIED rather than imported:
 * apps/web deploys from a mirror that holds only apps/web/, and apps/api has
 * no dependency on this package. scripts/gen-preview-formats.mjs writes a
 * byte-identical copy into each, and its --check mode fails the gate when a
 * copy is stale. So: no imports, no dependencies, no environment assumptions.
 *
 * Two different questions live here, and they must stay separate:
 *
 *   previewKindFor  - which viewer opens the file. The web app's file viewer
 *                     and the share page both dispatch on it.
 *   contentFamilyFor - what the file IS. A TIFF is an image even though no
 *                     browser draws one, and that matters beyond previews:
 *                     the share metadata stripper refuses an image it cannot
 *                     clean, so a TIFF leaving the image family would start
 *                     leaking its GPS tags. Link cards and file nouns use it
 *                     too.
 */

/** Lowercased text after the last dot, or "" when the name has none. */
export function extOf(name: string): string {
    return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

// ── Extension lists ────────────────────────────────────────────────────────

/**
 * Raster and vector formats a browser draws, plus HEIC/HEIF, which the server
 * turns into a WebP thumbnail. TIFF and DNG are NOT here: no browser decodes
 * them and the server thumbnailer does not either, so the honest rendering is
 * the download card. They stay images by family (IMAGE_FAMILY_ONLY_EXTS).
 */
export const IMAGE_PREVIEW_EXTS: ReadonlySet<string> = new Set([
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico", "heic", "heif",
]);

/** Images by nature that nothing in the product can draw yet. */
export const IMAGE_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set(["tif", "tiff"]);

/**
 * Formats the video player is handed. Not all of them play in every browser
 * (wmv, flv and mpg rarely do); the player's own decode-failure card answers
 * for those, which reads better than a generic "no preview".
 */
export const VIDEO_EXTS: ReadonlySet<string> = new Set([
    "mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "flv", "mpg", "mpeg",
]);

/**
 * opus/oga play natively in Chromium and Firefox; mka rides Chromium's
 * Matroska demuxer; aiff plays in Safari. wma plays nowhere, and stays listed
 * so the player's decode-failure card claims it rather than the generic one.
 */
export const AUDIO_EXTS: ReadonlySet<string> = new Set([
    "mp3", "wav", "ogg", "oga", "opus", "flac", "aac", "m4a", "mka", "wma", "aiff",
]);

export const PDF_EXTS: ReadonlySet<string> = new Set(["pdf"]);

/**
 * What the vendored foliate-js reader opens. .pdf is deliberately absent: the
 * PDF viewer renders those.
 */
export const BOOK_READABLE_EXTS: ReadonlySet<string> = new Set(["epub", "mobi", "azw3", "fb2", "cbz"]);
/** Books by family that the reader cannot open. */
export const BOOK_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set(["azw", "cbr"]);

/**
 * The containers the API can list (apps/api/src/lib/container/kinds.ts). A raw
 * .img the API cannot read is refused with a sentence the pane shows.
 */
export const ARCHIVE_BROWSABLE_EXTS: ReadonlySet<string> = new Set(["zip", "iso", "img"]);
/** Archives by family with no browser in either viewer. */
export const ARCHIVE_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set([
    "rar", "7z", "tar", "gz", "bz2", "xz", "dmg",
]);

/**
 * The ONLYOFFICE formats (apps/api/src/lib/onlyoffice/formats.ts), split by
 * the kind of document. Apple's .pages, .numbers and .key are documents by
 * family but ONLYOFFICE cannot open them (the *_FAMILY_ONLY sets).
 */
export const OFFICE_DOCUMENT_EXTS: ReadonlySet<string> = new Set(["doc", "docx", "odt", "rtf"]);
export const OFFICE_SPREADSHEET_EXTS: ReadonlySet<string> = new Set(["xls", "xlsx", "ods", "csv"]);
export const OFFICE_PRESENTATION_EXTS: ReadonlySet<string> = new Set(["ppt", "pptx", "odp"]);
export const DOCUMENT_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set(["pages"]);
export const SPREADSHEET_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set(["numbers"]);
export const PRESENTATION_FAMILY_ONLY_EXTS: ReadonlySet<string> = new Set(["key"]);

/**
 * Formats no browser draws that client-decode.ts decodes in the viewer's own
 * browser: TIFF, camera RAW (its embedded JPEG preview), Photoshop, and the
 * first-page preview image inside Pages, Numbers and Keynote files.
 *
 * They never decode on their own. Both viewers show an Open button first and
 * load the decoder only when it is clicked, so nobody who does not ask pays
 * for the download or the code. Keep in step with the sets in client-decode.ts
 * (a unit test compares them).
 */
export const CLIENT_DECODE_EXTS: ReadonlySet<string> = new Set([
    "tif", "tiff",
    "dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "3fr", "iiq", "erf", "mrw", "x3f",
    "psd", "psb",
    "pages", "numbers", "key",
]);

/**
 * The most an Open button will pull into the browser to decode. Above it the
 * card says the file is too large to preview and offers the download.
 */
export const CLIENT_DECODE_MAX_BYTES = 200 * 1024 * 1024;

export const CONTACT_EXTS: ReadonlySet<string> = new Set(["vcf", "vcard"]);
/** iCalendar files: a calendar export (Google Takeout writes one per calendar) or an invite. */
export const CALENDAR_EXTS: ReadonlySet<string> = new Set(["ics", "ical", "icalendar"]);
export const MARKDOWN_EXTS: ReadonlySet<string> = new Set(["md", "markdown"]);
/** Delimited text with a better shape available than a wall of commas. */
export const TABLE_EXTS: ReadonlySet<string> = new Set(["csv", "tsv"]);

/** Extensions that render as text. */
export const TEXT_READABLE_EXTS: ReadonlySet<string> = new Set([
    // plain / docs / data
    "txt", "log", "md", "markdown", "rst", "tex", "csv", "tsv", "json", "jsonc",
    "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties",
    "diff", "patch", "sql", "graphql", "proto",
    // subtitles: they ride alongside the videos they belong to
    "srt", "vtt", "ass", "ssa",
    // web
    "html", "htm", "css", "scss", "less", "styl", "svg",
    "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte",
    // general programming
    "py", "rb", "php", "go", "rs", "java", "kt", "kts", "scala", "swift", "dart",
    "c", "h", "cpp", "cc", "hpp", "cs", "lua", "pl", "r", "sh", "bash", "zsh",
    "fish", "bat", "ps1", "gradle", "dockerfile", "makefile",
    // dotfiles / config files (".gitignore" has the extension "gitignore")
    "gitignore", "gitattributes", "editorconfig", "npmrc", "dockerignore",
    "prettierrc", "babelrc",
]);

/** Base names (lowercased) that are text even with no extension. */
export const EXTENSIONLESS_TEXT_NAMES: ReadonlySet<string> = new Set([
    "dockerfile", "makefile", "readme", "license", "licence", "changelog",
    "authors", "notice", "copying", ".gitignore", ".gitattributes", ".env",
    ".editorconfig", ".npmrc", ".dockerignore", ".prettierrc", ".babelrc",
]);

const TEXT_APPLICATION_MIMES: ReadonlySet<string> = new Set([
    "application/json", "application/xml", "application/javascript",
    "application/x-yaml", "application/x-sh", "application/toml",
    "application/x-www-form-urlencoded",
]);

function bareMime(mime: string | null | undefined): string {
    return (mime ?? "").split(";")[0].trim().toLowerCase();
}

/** A mime type that says "this is text", whatever the name says. */
export function isTextMime(mime: string | null | undefined): boolean {
    const m = bareMime(mime);
    if (!m) return false;
    return m.startsWith("text/") || TEXT_APPLICATION_MIMES.has(m);
}

/** Whether the text viewer can show this file. */
export function isTextReadable(name: string, mime?: string | null): boolean {
    const ext = extOf(name);
    if (ext && TEXT_READABLE_EXTS.has(ext)) return true;
    if (!ext && EXTENSIONLESS_TEXT_NAMES.has(name.toLowerCase())) return true;
    return isTextMime(mime);
}

export function isOfficeExt(ext: string): boolean {
    return OFFICE_DOCUMENT_EXTS.has(ext) || OFFICE_SPREADSHEET_EXTS.has(ext) || OFFICE_PRESENTATION_EXTS.has(ext);
}

// ── The two questions ──────────────────────────────────────────────────────

/**
 * Which viewer opens a file.
 *
 * The order is the web viewer's dispatch order and it is load-bearing: a
 * .vcf is text but reads better as a contact, an .ics as a calendar; an .svg
 * is text but is drawn; an .fb2 is XML but is a book; a .cbz is a zip but is a comic; a .csv is
 * text and an office format, but a table is the best shape for it.
 */
export type PreviewKind =
    | "contact"
    | "calendar"
    | "image"
    | "video"
    | "audio"
    | "pdf"
    | "ebook"
    | "archive"
    | "markdown"
    | "table"
    | "text"
    | "office"
    /** Decoded in the browser, behind an Open button (CLIENT_DECODE_EXTS). */
    | "decode"
    | "none";

export function previewKindFor(name: string, mime?: string | null): PreviewKind {
    const ext = extOf(name);
    if (CONTACT_EXTS.has(ext)) return "contact";
    if (CALENDAR_EXTS.has(ext)) return "calendar";
    if (IMAGE_PREVIEW_EXTS.has(ext)) return "image";
    if (VIDEO_EXTS.has(ext)) return "video";
    if (AUDIO_EXTS.has(ext)) return "audio";
    if (PDF_EXTS.has(ext)) return "pdf";
    if (BOOK_READABLE_EXTS.has(ext)) return "ebook";
    if (ARCHIVE_BROWSABLE_EXTS.has(ext)) return "archive";
    if (MARKDOWN_EXTS.has(ext)) return "markdown";
    if (TABLE_EXTS.has(ext)) return "table";
    if (isTextReadable(name, mime)) return "text";
    if (isOfficeExt(ext)) return "office";
    if (CLIENT_DECODE_EXTS.has(ext)) return "decode";
    // A name that says nothing (no extension, or one no list knows) can still
    // carry a specific mime. Never let the mime override a known extension: a
    // .dng sniffed as image/x-adobe-dng must not reach the image viewer.
    if (!FAMILY_BY_EXT.has(ext)) {
        const m = bareMime(mime);
        if (DRAWABLE_IMAGE_MIMES.has(m)) return "image";
        if (m.startsWith("video/")) return "video";
        if (m.startsWith("audio/")) return "audio";
        if (m === "application/pdf") return "pdf";
    }
    return "none";
}

/** Image mimes a browser draws (or the server thumbnails, for HEIC/HEIF). */
const DRAWABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
    "image/svg+xml", "image/x-icon", "image/vnd.microsoft.icon", "image/heic", "image/heif",
]);

/** What a file is, independent of whether anything can show it. */
export type ContentFamily =
    | "image"
    | "video"
    | "audio"
    | "pdf"
    | "document"
    | "spreadsheet"
    | "presentation"
    | "text"
    | "ebook"
    | "archive"
    | "other";

// A Map, not an object literal: a file named `x.constructor` or `x.__proto__`
// must not find an Object.prototype member here. That handed callers a
// function instead of a family, so a JPEG named that way skipped the share
// metadata stripper (bounty report 2026-12-17, zizkingp).
const FAMILY_BY_EXT = new Map<string, ContentFamily>();
function claim(family: ContentFamily, ...sets: ReadonlySet<string>[]): void {
    for (const set of sets) {
        for (const ext of set) if (!FAMILY_BY_EXT.has(ext)) FAMILY_BY_EXT.set(ext, family);
    }
}
// Earlier claims win, so the order settles the overlaps: a .csv is a
// spreadsheet (not text), an .svg an image, a .vcf and an .ics text.
claim("image", IMAGE_PREVIEW_EXTS, IMAGE_FAMILY_ONLY_EXTS);
claim("video", VIDEO_EXTS);
claim("audio", AUDIO_EXTS);
claim("pdf", PDF_EXTS);
claim("document", OFFICE_DOCUMENT_EXTS, DOCUMENT_FAMILY_ONLY_EXTS);
claim("spreadsheet", OFFICE_SPREADSHEET_EXTS, SPREADSHEET_FAMILY_ONLY_EXTS);
claim("presentation", OFFICE_PRESENTATION_EXTS, PRESENTATION_FAMILY_ONLY_EXTS);
claim("ebook", BOOK_READABLE_EXTS, BOOK_FAMILY_ONLY_EXTS);
claim("archive", ARCHIVE_BROWSABLE_EXTS, ARCHIVE_FAMILY_ONLY_EXTS);
claim("text", CONTACT_EXTS, CALENDAR_EXTS, TEXT_READABLE_EXTS);

/**
 * Classify a file by name, falling back to its mime type when the name says
 * nothing. Rows written before mime sniffing store application/octet-stream
 * for everything, which tells us nothing, so that mime is ignored.
 */
export function contentFamilyFor(name: string, mime?: string | null): ContentFamily {
    const ext = extOf(name);
    const byExt = FAMILY_BY_EXT.get(ext);
    if (byExt) return byExt;
    if (!ext && EXTENSIONLESS_TEXT_NAMES.has(name.toLowerCase())) return "text";

    const m = bareMime(mime);
    if (m && m !== "application/octet-stream") {
        if (m === "application/pdf") return "pdf";
        if (m.startsWith("image/")) return "image";
        if (m.startsWith("video/")) return "video";
        if (m.startsWith("audio/")) return "audio";
        if (isTextMime(m)) return "text";
    }
    return "other";
}
