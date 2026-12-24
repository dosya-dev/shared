/**
 * Album in a Vault Space (B3): the on-disk formats and their merge rules.
 *
 * Everything here is a plain file inside the Space, encrypted by the
 * e2ee-client file calls. The server never sees any of it in plaintext. Two
 * devices editing at once can leave conflicted copies of one file. Every file
 * says inside what it is (an album `id` or a shard number), so readers merge
 * all copies by that and never trust file names.
 *
 * Pure and dependency-free: no imports, no TextEncoder/TextDecoder (Hermes),
 * no Intl. Copied into web and mobile by scripts/gen-vault-album.mjs.
 */

/** The e2ee-client ROOT_FOLDER_ID, where the Space name and `.album` live. */
export const VAULT_ROOT_FOLDER_ID = "root";

export const ALBUM_SYS = { id: "album-sys", name: ".album" };
export const ALBUM_SYS_ALBUMS = { id: "album-sys-albums", name: "albums" };
export const ALBUM_SYS_PHOTOS = { id: "album-sys-photos", name: "photos" };
export const ALBUM_SYS_THUMBS = { id: "album-sys-thumbs", name: "thumbs" };

const SYSTEM_IDS: readonly string[] = [ALBUM_SYS.id, ALBUM_SYS_ALBUMS.id, ALBUM_SYS_PHOTOS.id, ALBUM_SYS_THUMBS.id];

/**
 * True for the hidden system folder and everything in it. Decided by entry
 * id, never by name: a person's own folder called `.album` stays visible.
 * `album-sys` counts under either root (`"root"` on mobile, `""` on web); the
 * three inner ids count wherever they appear, and so does anything whose
 * parent is one of the four.
 */
export function isAlbumSystemEntry(parentFolderId: string, entryId: string): boolean {
  if (entryId === ALBUM_SYS.id) return parentFolderId === VAULT_ROOT_FOLDER_ID || parentFolderId === "" || SYSTEM_IDS.includes(parentFolderId);
  if (SYSTEM_IDS.includes(entryId)) return true;
  return SYSTEM_IDS.includes(parentFolderId);
}

export const MAX_ALBUM_ITEMS = 20_000;
export const MAX_TOMBSTONES = 2_000;
/**
 * 2 MiB. v1 said 1 MiB, but v2 stores an add time per item: 20,000 uuid ids
 * plus their 13-digit times come to about 1.1 MB, so the cap doubled.
 */
export const MAX_ALBUM_BYTES = 2_097_152;
export const SHARD_SIZE = 2_000;
export const TITLE_MAX = 100;
export const CAPTION_MAX = 280;
/** Parse cap for one index shard file: far above 2,000 entries (~400 KB). */
const MAX_SHARD_BYTES = 8 * 1_048_576;

export type VaultAlbumLayout = "gallery" | "story";

/** The album format written today. Version 1 files (no add times) are still read. */
export const ALBUM_FORMAT_VERSION = 2;

export interface VaultAlbum {
  v: 2;
  id: string;
  title: string;
  layout: VaultAlbumLayout;
  cover: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  items: string[];
  /**
   * ms; parallel to `items`: when each item was (last) added. The merge keeps
   * an item only when its newest add time beats its tombstone, so a copy that
   * never saw a remove cannot bring the photo back. 0 = unknown (v1 file).
   */
  added_at: number[];
  /** 'YYYY-MM-DD' (UTC day of taken_at) -> text */
  captions: Record<string, string>;
  /**
   * 'YYYY-MM-DD' -> ms: when that day's caption was last written or taken away.
   * A day in here without a caption had one that was removed, which is what
   * keeps an older copy from bringing it back. Absent in files of before.
   */
  caption_at?: Record<string, number>;
  /** tombstones: fileId -> ms */
  removed: Record<string, number>;
}

export type AlbumOp =
  | { type: "rename"; title: string }
  | { type: "layout"; layout: VaultAlbumLayout }
  | { type: "cover"; fileId: string | null }
  | { type: "add"; fileIds: string[] }
  | { type: "remove"; fileIds: string[] }
  | { type: "caption"; day: string; text: string };

/** Over MAX_ALBUM_ITEMS items or MAX_ALBUM_BYTES encoded bytes. */
export class AlbumLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlbumLimitError";
  }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── own-property helpers (ids are untrusted strings: "__proto__" must stay a key) ──

function has(rec: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

function put<T>(rec: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(rec, key, { value, enumerable: true, writable: true, configurable: true });
}

function isLayout(v: unknown): v is VaultAlbumLayout {
  return v === "gallery" || v === "story";
}

function cleanTitle(raw: string): string {
  const title = raw.trim();
  if (title.length === 0 || title.length > TITLE_MAX) throw new RangeError(`album title must be 1-${TITLE_MAX} characters`);
  return title;
}

/** Parse never rejects a file over its title: trim, cut to TITLE_MAX, "Album" when empty. */
function parsedTitle(raw: string): string {
  let title = raw.trim().slice(0, TITLE_MAX);
  // Never leave half of a surrogate pair at the cut.
  if (/[\uD800-\uDBFF]$/.test(title)) title = title.slice(0, -1);
  title = title.trim();
  return title.length === 0 ? "Album" : title;
}

function copyTimes(from: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(from)) put(out, k, from[k]!);
  return out;
}

/** Times of captions that are there, and of the newest `MAX_TOMBSTONES` that were removed; undefined when there are none. */
function trimCaptionTimes(times: Record<string, number>, captions: Record<string, string>): Record<string, number> | undefined {
  const live: Record<string, number> = {};
  const gone: Record<string, number> = {};
  for (const k of Object.keys(times)) put(has(captions, k) ? live : gone, k, times[k]!);
  const out = { ...live, ...trimTombstones(gone) };
  return Object.keys(out).length > 0 ? out : undefined;
}

function cloneAlbum(a: VaultAlbum): VaultAlbum {
  const captions: Record<string, string> = {};
  for (const k of Object.keys(a.captions)) put(captions, k, a.captions[k]!);
  const removed: Record<string, number> = {};
  for (const k of Object.keys(a.removed)) put(removed, k, a.removed[k]!);
  const next: VaultAlbum = { ...a, items: a.items.slice(), added_at: a.added_at.slice(), captions, removed };
  if (a.caption_at) next.caption_at = copyTimes(a.caption_at);
  return next;
}

/** Keep the newest `MAX_TOMBSTONES` (ties: smaller id first, so it stays deterministic). */
function trimTombstones(removed: Record<string, number>): Record<string, number> {
  const keys = Object.keys(removed);
  if (keys.length <= MAX_TOMBSTONES) return removed;
  keys.sort((x, y) => removed[y]! - removed[x]! || (x < y ? -1 : x > y ? 1 : 0));
  const out: Record<string, number> = {};
  for (const k of keys.slice(0, MAX_TOMBSTONES)) put(out, k, removed[k]!);
  return out;
}

export function newAlbum(i: { id: string; title: string; layout: VaultAlbumLayout; items?: string[]; me: string; now: number }): VaultAlbum {
  if (!isLayout(i.layout)) throw new RangeError("unknown album layout");
  const items = dedupe(i.items ?? []);
  if (items.length > MAX_ALBUM_ITEMS) throw new AlbumLimitError(`an album holds at most ${MAX_ALBUM_ITEMS} items`);
  return {
    v: 2,
    id: i.id,
    title: cleanTitle(i.title),
    layout: i.layout,
    cover: null,
    created_by: i.me,
    created_at: i.now,
    updated_at: i.now,
    items,
    added_at: items.map(() => i.now),
    captions: {},
    removed: {},
  };
}

function dedupe(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Pure: returns a new album with the op applied and `updated_at` moved forward. */
export function applyAlbumOp(a: VaultAlbum, op: AlbumOp, now: number): VaultAlbum {
  const next = cloneAlbum(a);
  // Strictly later than the copy it came from, even when the clock stalls or
  // steps back, so the merge sees this edit (and its add/remove times) as newer.
  const at = Math.max(now, a.updated_at + 1);
  switch (op.type) {
    case "rename":
      next.title = cleanTitle(op.title);
      break;
    case "layout":
      if (!isLayout(op.layout)) throw new RangeError("unknown album layout");
      next.layout = op.layout;
      break;
    case "cover":
      next.cover = op.fileId;
      break;
    case "add": {
      const present = new Set(next.items);
      for (const id of dedupe(op.fileIds)) {
        if (has(next.removed, id)) delete next.removed[id];
        if (present.has(id)) continue;
        present.add(id);
        next.items.push(id);
        next.added_at.push(at);
      }
      if (next.items.length > MAX_ALBUM_ITEMS) throw new AlbumLimitError(`an album holds at most ${MAX_ALBUM_ITEMS} items`);
      break;
    }
    case "remove": {
      const gone = new Set(dedupe(op.fileIds));
      const keep = next.items.map((id) => !gone.has(id));
      next.items = next.items.filter((_, i) => keep[i]);
      next.added_at = next.added_at.filter((_, i) => keep[i]);
      for (const id of gone) put(next.removed, id, at);
      next.removed = trimTombstones(next.removed);
      if (next.cover !== null && gone.has(next.cover)) next.cover = null;
      break;
    }
    case "caption": {
      if (!DAY_RE.test(op.day)) throw new RangeError("caption day must be YYYY-MM-DD");
      if (op.text.length > CAPTION_MAX) throw new RangeError(`a caption is at most ${CAPTION_MAX} characters`);
      if (op.text.length === 0) delete next.captions[op.day];
      else put(next.captions, op.day, op.text);
      next.caption_at = trimCaptionTimes({ ...next.caption_at, [op.day]: at }, next.captions);
      break;
    }
    default:
      throw new RangeError("unknown album op");
  }
  next.updated_at = at;
  return next;
}

function compareBytes(x: Uint8Array, y: Uint8Array): number {
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/**
 * Merge every copy of one album (they share one `id`). Commutative: copies
 * are first put in a fixed order (newest `updated_at` first, ties broken by
 * the larger encoded bytes), so any input order gives the same output.
 */
export function mergeAlbumCopies(copies: VaultAlbum[]): VaultAlbum {
  if (copies.length === 0) throw new Error("mergeAlbumCopies: no copies");
  const id = copies[0]!.id;
  if (copies.some((c) => c.id !== id)) throw new Error("mergeAlbumCopies: copies of different albums");
  const keyed = copies.map((c) => ({ c, bytes: encodeRaw(c) }));
  keyed.sort((x, y) => y.c.updated_at - x.c.updated_at || compareBytes(y.bytes, x.bytes));
  const ordered = keyed.map((k) => k.c);
  const winner = ordered[0]!;

  let oldest = ordered[0]!;
  for (const c of ordered) if (c.created_at < oldest.created_at) oldest = c;

  const removed: Record<string, number> = {};
  for (const c of ordered) {
    for (const k of Object.keys(c.removed)) {
      const t = c.removed[k]!;
      if (!has(removed, k) || t > removed[k]!) put(removed, k, t);
    }
  }

  // Each item's newest add time across the copies that hold it.
  const addedAt = new Map<string, number>();
  const union: string[] = [];
  for (const c of ordered) {
    c.items.forEach((item, i) => {
      const t = c.added_at[i] ?? 0;
      const prev = addedAt.get(item);
      if (prev === undefined) union.push(item);
      if (prev === undefined || t > prev) addedAt.set(item, t);
    });
  }
  // An item stays only when it was added after its tombstone: an explicit
  // re-add carries a newer add time, while a copy that never saw the remove
  // still carries the old one (or 0 from a v1 file) and loses.
  const items = union
    .filter((item) => !has(removed, item) || addedAt.get(item)! > removed[item]!)
    .slice(0, MAX_ALBUM_ITEMS);

  // Survivors carry no tombstone (their add time already beat it).
  const kept = new Set(items);
  for (const k of Object.keys(removed)) if (kept.has(k)) delete removed[k];

  const captions: Record<string, string> = {};
  const captionAt: Record<string, number> = {};
  // Each day goes to the copy that wrote or removed its caption last. Oldest
  // first, so the newer copy wins a tie, as between files without these times.
  for (let i = ordered.length - 1; i >= 0; i--) {
    const c = ordered[i]!;
    const times = c.caption_at ?? {};
    for (const k of new Set([...Object.keys(c.captions), ...Object.keys(times)])) {
      const t = has(times, k) ? times[k]! : 0;
      if (has(captionAt, k) && t < captionAt[k]!) continue;
      put(captionAt, k, t);
      if (has(c.captions, k)) put(captions, k, c.captions[k]!);
      else delete captions[k];
    }
  }
  for (const k of Object.keys(captionAt)) if (captionAt[k] === 0) delete captionAt[k];
  const caption_at = trimCaptionTimes(captionAt, captions);

  const cover = winner.cover !== null && kept.has(winner.cover) ? winner.cover : null;
  return {
    v: 2,
    id,
    title: winner.title,
    layout: winner.layout,
    cover,
    created_by: oldest.created_by,
    created_at: oldest.created_at,
    updated_at: winner.updated_at,
    items,
    added_at: items.map((item) => addedAt.get(item)!),
    captions,
    ...(caption_at ? { caption_at } : {}),
    removed: trimTombstones(removed),
  };
}

function isRecordOf(v: unknown, ok: (key: string, value: unknown) => boolean): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  for (const k of Object.keys(v)) if (!ok(k, (v as Record<string, unknown>)[k])) return false;
  return true;
}

function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function parseJson(bytes: Uint8Array, cap: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.length > cap) return undefined;
  try {
    return JSON.parse(utf8Decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Null on bad UTF-8, bad JSON, a wrong shape, or a `v` other than 1 or 2. A
 * v1 file (no add times) comes back as v2 with every add time 0, so any
 * tombstone beats it in a merge.
 */
export function parseAlbum(bytes: Uint8Array): VaultAlbum | null {
  const raw = parseJson(bytes, MAX_ALBUM_BYTES) as Record<string, unknown> | undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  if (raw.v !== 1 && raw.v !== 2) return null;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  if (typeof raw.title !== "string" || !isLayout(raw.layout)) return null;
  if (raw.cover !== null && typeof raw.cover !== "string") return null;
  if (typeof raw.created_by !== "string" || !finite(raw.created_at) || !finite(raw.updated_at)) return null;
  if (!Array.isArray(raw.items) || raw.items.length > MAX_ALBUM_ITEMS || raw.items.some((x) => typeof x !== "string")) return null;
  if (!isRecordOf(raw.captions, (k, v) => DAY_RE.test(k) && typeof v === "string")) return null;
  if (!isRecordOf(raw.removed, (_k, v) => finite(v))) return null;
  let addedRaw: number[];
  if (raw.v === 1) {
    addedRaw = raw.items.map(() => 0);
  } else {
    if (!Array.isArray(raw.added_at) || raw.added_at.length !== raw.items.length || !raw.added_at.every(finite)) return null;
    addedRaw = raw.added_at as number[];
  }
  // Drop duplicate ids, keeping each one's first position and newest add time.
  const items: string[] = [];
  const added_at: number[] = [];
  const pos = new Map<string, number>();
  (raw.items as string[]).forEach((id, i) => {
    if (id.length === 0) return;
    const at = pos.get(id);
    if (at === undefined) {
      pos.set(id, items.length);
      items.push(id);
      added_at.push(addedRaw[i]!);
    } else if (addedRaw[i]! > added_at[at]!) {
      added_at[at] = addedRaw[i]!;
    }
  });
  const captions: Record<string, string> = {};
  for (const k of Object.keys(raw.captions)) put(captions, k, raw.captions[k] as string);
  const removed: Record<string, number> = {};
  for (const k of Object.keys(raw.removed)) put(removed, k, raw.removed[k] as number);
  // Optional, and never a reason to refuse the album.
  const times: Record<string, number> = {};
  if (typeof raw.caption_at === "object" && raw.caption_at !== null && !Array.isArray(raw.caption_at)) {
    for (const [k, t] of Object.entries(raw.caption_at)) if (DAY_RE.test(k) && finite(t)) put(times, k, t);
  }
  const caption_at = trimCaptionTimes(times, captions);
  return {
    v: 2,
    id: raw.id,
    title: parsedTitle(raw.title),
    layout: raw.layout,
    cover: raw.cover as string | null,
    created_by: raw.created_by,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    items,
    added_at,
    captions,
    ...(caption_at ? { caption_at } : {}),
    removed,
  };
}

/** Canonical key order, no limit checks (the merge compares these bytes). */
function encodeRaw(a: VaultAlbum): Uint8Array {
  return utf8Encode(
    JSON.stringify({
      v: 2,
      id: a.id,
      title: a.title,
      layout: a.layout,
      cover: a.cover,
      created_by: a.created_by,
      created_at: a.created_at,
      updated_at: a.updated_at,
      items: a.items,
      added_at: a.added_at,
      captions: a.captions,
      caption_at: a.caption_at, // left out of the file when there is none
      removed: a.removed,
    }),
  );
}

/** Throws AlbumLimitError over MAX_ALBUM_ITEMS items or MAX_ALBUM_BYTES bytes. */
export function encodeAlbum(a: VaultAlbum): Uint8Array {
  if (a.added_at.length !== a.items.length) throw new Error("encodeAlbum: added_at must be parallel to items");
  if (a.items.length > MAX_ALBUM_ITEMS) throw new AlbumLimitError(`an album holds at most ${MAX_ALBUM_ITEMS} items`);
  const bytes = encodeRaw(a);
  if (bytes.length > MAX_ALBUM_BYTES) throw new AlbumLimitError(`an album file is at most ${MAX_ALBUM_BYTES} bytes`);
  return bytes;
}

// ── photo index ──

export interface PhotoIndexEntry {
  fileId: string;
  folderId: string;
  /** first 16 hex of the entry's contentRef */
  ref: string;
  /** ms; when that version of the photo was uploaded. Absent in entries of before. */
  at?: number;
  /** unix s; EXIF wall clock as UTC, else upload time */
  taken_at: number;
  lat?: number;
  lng?: number;
  w: number;
  h: number;
  kind: "image";
  thumb: string | null;
}

export interface PhotoIndexShard {
  v: 1;
  shard: number;
  entries: PhotoIndexEntry[];
}

function validCoords(lat: unknown, lng: unknown): boolean {
  if (!finite(lat) || !finite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  return !(Math.abs(lat) < 1e-9 && Math.abs(lng) < 1e-9);
}

/** The Date range in unix seconds (8.64e15 ms). */
const MAX_TAKEN_AT = 8.64e12;

function parseEntry(raw: unknown): PhotoIndexEntry | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.fileId !== "string" || r.fileId.length === 0) return null;
  if (typeof r.folderId !== "string" || typeof r.ref !== "string") return null;
  if (!finite(r.taken_at) || !finite(r.w) || !finite(r.h) || r.kind !== "image") return null;
  // Past +-8.64e12 s a Date is invalid and dayKey/monthKey would throw.
  if (Math.abs(r.taken_at) > MAX_TAKEN_AT) return null;
  if (r.thumb !== null && typeof r.thumb !== "string") return null;
  const e: PhotoIndexEntry = {
    fileId: r.fileId,
    folderId: r.folderId,
    ref: r.ref,
    taken_at: r.taken_at,
    w: r.w,
    h: r.h,
    kind: "image",
    thumb: r.thumb as string | null,
  };
  if (finite(r.at) && r.at > 0) e.at = r.at;
  if (validCoords(r.lat, r.lng)) {
    e.lat = r.lat as number;
    e.lng = r.lng as number;
  }
  return e;
}

/** Null on bad bytes or shape. Single malformed entries are dropped, not the whole shard. */
export function parseShard(bytes: Uint8Array): PhotoIndexShard | null {
  const raw = parseJson(bytes, MAX_SHARD_BYTES) as Record<string, unknown> | undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.shard !== "number" || !Number.isInteger(raw.shard) || raw.shard < 0) return null;
  if (!Array.isArray(raw.entries)) return null;
  const entries: PhotoIndexEntry[] = [];
  for (const x of raw.entries) {
    const e = parseEntry(x);
    if (e) entries.push(e);
  }
  return { v: 1, shard: raw.shard, entries };
}

function encodeEntry(e: PhotoIndexEntry): Record<string, unknown> {
  const o: Record<string, unknown> = { fileId: e.fileId, folderId: e.folderId, ref: e.ref, taken_at: e.taken_at };
  if (e.at !== undefined) o.at = e.at;
  if (e.lat !== undefined && e.lng !== undefined) {
    o.lat = e.lat;
    o.lng = e.lng;
  }
  o.w = e.w;
  o.h = e.h;
  o.kind = "image";
  o.thumb = e.thumb;
  return o;
}

export function encodeShard(s: PhotoIndexShard): Uint8Array {
  return utf8Encode(JSON.stringify({ v: 1, shard: s.shard, entries: s.entries.map(encodeEntry) }));
}

/** Of two entries for one version of a photo: a thumbnail beats none, then the later `taken_at`, then the smaller encoding. */
function preferSameVersion(a: PhotoIndexEntry, b: PhotoIndexEntry): PhotoIndexEntry {
  if ((a.thumb !== null) !== (b.thumb !== null)) return a.thumb !== null ? a : b;
  if (a.taken_at !== b.taken_at) return a.taken_at > b.taken_at ? a : b;
  return JSON.stringify(encodeEntry(a)) <= JSON.stringify(encodeEntry(b)) ? a : b;
}

/**
 * One entry per fileId, in the order the ids first come. The newest version of
 * the photo is the one to keep: the picture of an old one shows what is no
 * longer there. Versions are told apart by `ref` and ordered by `at`; where no
 * entry says when, the old rule stands (a thumbnail, the later `taken_at`, the
 * smaller `ref`). The choice never depends on the order of the input.
 */
export function mergeIndexEntries(entries: Iterable<PhotoIndexEntry>): PhotoIndexEntry[] {
  const byId = new Map<string, Map<string, { best: PhotoIndexEntry; at: number }>>();
  for (const e of entries) {
    let versions = byId.get(e.fileId);
    if (!versions) byId.set(e.fileId, (versions = new Map()));
    const prev = versions.get(e.ref);
    versions.set(e.ref, prev ? { best: preferSameVersion(prev.best, e), at: Math.max(prev.at, e.at ?? 0) } : { best: e, at: e.at ?? 0 });
  }
  return [...byId.values()].map((versions) => {
    const { best, at } = [...versions.values()].reduce((a, b) => {
      if (a.at !== b.at) return a.at > b.at ? a : b;
      if ((a.best.thumb !== null) !== (b.best.thumb !== null)) return a.best.thumb !== null ? a : b;
      if (a.best.taken_at !== b.best.taken_at) return a.best.taken_at > b.best.taken_at ? a : b;
      return a.best.ref < b.best.ref ? a : b;
    });
    // An entry without its time learns it from another one of the same version.
    return at > 0 && best.at !== at ? { ...best, at } : best;
  });
}

/** Union by fileId, sorted by fileId. Every copy must carry the same `shard`. */
export function mergeShardCopies(copies: PhotoIndexShard[]): PhotoIndexShard {
  if (copies.length === 0) throw new Error("mergeShardCopies: no copies");
  const shard = copies[0]!.shard;
  if (copies.some((c) => c.shard !== shard)) throw new Error("mergeShardCopies: copies of different shards");
  const entries = mergeIndexEntries(copies.flatMap((c) => c.entries)).sort((x, y) => (x.fileId < y.fileId ? -1 : x.fileId > y.fileId ? 1 : 0));
  return { v: 1, shard, entries };
}

// ── names and keys ──

export const albumFileName = (id: string) => `${id}.json`;
export const shardFileName = (n: number) => `index-${n}.json`;

/** A thumbnail's key inside its shard: the same fileId + ref is the same picture. */
export function thumbKey(fileId: string, ref: string, ext: "webp" | "jpg"): string {
  return `${fileId}-${ref}.${ext}`;
}

const THUMB_KEY_RE = /^(.+)-[0-9a-f]{16}\.(webp|jpg)$/i;

/** The fileId a thumb key was made for, or null when it is not a thumb key. */
export function thumbKeyFileId(key: string): string | null {
  const m = THUMB_KEY_RE.exec(key);
  return m ? m[1]! : null;
}

// ── thumbnail shards ──
//
// Thumbnails live packed, up to 256 to an encrypted file (`thumbs/thumbs-<n>.bin`),
// never one file per photo: every file is an entry in the folder index the
// signed head carries, so thousands of thumb files would bloat every head
// fetch and every commit. Shards fill in order (the highest one until it is
// full, then the next), like the index shards; an index entry names its
// thumbnail as `<shard>/<key>` (`thumbRef`). Two devices writing one shard at
// once leave conflicted copies; readers take the union by key.

export const THUMB_SHARD_MAX_ITEMS = 256;
/** Write cap for one shard file; a single thumbnail over it still gets a shard of its own. */
export const THUMB_SHARD_MAX_BYTES = 8 * 1_048_576;
/** Parse cap: merged copies may run past the write cap until the next rewrite. */
const THUMB_SHARD_PARSE_BYTES = 64 * 1_048_576;
/** "DVTS" */
const THUMB_MAGIC = [0x44, 0x56, 0x54, 0x53];

export interface ThumbShard {
  v: 1;
  shard: number;
  /** key -> image bytes, in write order */
  items: Map<string, Uint8Array>;
}

export const thumbShardFileName = (n: number) => `thumbs-${n}.bin`;

/** The shard number in a thumb shard file name (a rebase suffix after it is fine), else null. */
export function thumbShardNumberOf(name: string): number | null {
  const m = /^thumbs-(\d{1,9})\.bin(?:$| )/.exec(name);
  return m ? Number(m[1]) : null;
}

export const thumbRef = (shard: number, key: string) => `${shard}/${key}`;

/** `<shard>/<key>` -> its parts; null for anything else (an old flat-file name included). */
export function parseThumbRef(ref: string): { shard: number; key: string } | null {
  const m = /^(\d{1,9})\/(.+)$/.exec(ref);
  return m ? { shard: Number(m[1]), key: m[2]! } : null;
}

/** The image bytes a shard holds (its payload, without the header). */
export function thumbShardBytes(s: ThumbShard): number {
  let n = 0;
  for (const b of s.items.values()) n += b.length;
  return n;
}

/**
 * "DVTS" | version 1 (1 byte) | header length (u32 BE) | header JSON
 * `{shard, items: [[key, length], ...]}` | the thumbnails back to back.
 */
export function encodeThumbShard(s: ThumbShard): Uint8Array {
  const header = utf8Encode(JSON.stringify({ shard: s.shard, items: [...s.items].map(([k, b]) => [k, b.length]) }));
  const out = new Uint8Array(9 + header.length + thumbShardBytes(s));
  out.set(THUMB_MAGIC, 0);
  out[4] = 1;
  const n = header.length;
  out[5] = (n >>> 24) & 255;
  out[6] = (n >>> 16) & 255;
  out[7] = (n >>> 8) & 255;
  out[8] = n & 255;
  out.set(header, 9);
  let at = 9 + header.length;
  for (const b of s.items.values()) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

/** Null on bad magic, a bad header, or lengths that do not add up to the file. */
export function parseThumbShard(bytes: Uint8Array): ThumbShard | null {
  if (!(bytes instanceof Uint8Array) || bytes.length < 9 || bytes.length > THUMB_SHARD_PARSE_BYTES) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== THUMB_MAGIC[i]) return null;
  if (bytes[4] !== 1) return null;
  const n = ((bytes[5]! << 24) >>> 0) + (bytes[6]! << 16) + (bytes[7]! << 8) + bytes[8]!;
  if (9 + n > bytes.length) return null;
  const raw = parseJson(bytes.subarray(9, 9 + n), n) as Record<string, unknown> | undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  if (typeof raw.shard !== "number" || !Number.isInteger(raw.shard) || raw.shard < 0 || !Array.isArray(raw.items)) return null;
  const items = new Map<string, Uint8Array>();
  let at = 9 + n;
  for (const it of raw.items) {
    if (!Array.isArray(it) || typeof it[0] !== "string" || !Number.isInteger(it[1]) || (it[1] as number) < 0) return null;
    const len = it[1] as number;
    if (at + len > bytes.length) return null;
    if (!items.has(it[0])) items.set(it[0], bytes.subarray(at, at + len));
    at += len;
  }
  if (at !== bytes.length) return null;
  return { v: 1, shard: raw.shard, items };
}

/** Union by key; for a key in several copies the first copy's bytes win (same key = same picture). */
export function mergeThumbShardCopies(copies: ThumbShard[]): ThumbShard {
  if (copies.length === 0) throw new Error("mergeThumbShardCopies: no copies");
  const shard = copies[0]!.shard;
  if (copies.some((c) => c.shard !== shard)) throw new Error("mergeThumbShardCopies: copies of different shards");
  const items = new Map<string, Uint8Array>();
  for (const c of copies) for (const [k, b] of c.items) if (!items.has(k)) items.set(k, b);
  return { v: 1, shard, items };
}

const INDEXABLE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".heic", ".heif", ".webp", ".gif", ".avif"];

/** v1 indexes images only. */
export function isIndexableImage(name: string): boolean {
  const lower = name.toLowerCase();
  return INDEXABLE_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length);
}

/** UTC 'YYYY-MM-DD' of unix seconds; the same as the api's storyDayKey. */
export function dayKey(takenAt: number): string {
  return new Date(takenAt * 1000).toISOString().slice(0, 10);
}

/** UTC 'YYYY-MM' of unix seconds. */
export function monthKey(takenAt: number): string {
  return new Date(takenAt * 1000).toISOString().slice(0, 7);
}

// ── UTF-8 by hand (Hermes has no TextEncoder/TextDecoder everywhere we run) ──

/** Lone surrogates become U+FFFD, as TextEncoder does. */
export function utf8Encode(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      } else {
        c = 0xfffd;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      c = 0xfffd;
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return Uint8Array.from(out);
}

/** Strict: throws on truncated, overlong, surrogate or out-of-range sequences. */
export function utf8Decode(b: Uint8Array): string {
  const units: number[] = [];
  let out = "";
  const flush = () => {
    out += String.fromCharCode.apply(null, units);
    units.length = 0;
  };
  let i = 0;
  while (i < b.length) {
    const x = b[i]!;
    let cp: number;
    let need: number;
    let min: number;
    if (x < 0x80) {
      cp = x;
      need = 0;
      min = 0;
    } else if (x >= 0xc2 && x <= 0xdf) {
      cp = x & 0x1f;
      need = 1;
      min = 0x80;
    } else if (x >= 0xe0 && x <= 0xef) {
      cp = x & 0x0f;
      need = 2;
      min = 0x800;
    } else if (x >= 0xf0 && x <= 0xf4) {
      cp = x & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw new Error("utf8Decode: invalid lead byte");
    }
    if (i + need >= b.length && need > 0) throw new Error("utf8Decode: truncated sequence");
    for (let k = 1; k <= need; k++) {
      const y = b[i + k];
      if (y === undefined || (y & 0xc0) !== 0x80) throw new Error("utf8Decode: bad continuation byte");
      cp = (cp << 6) | (y & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new Error("utf8Decode: invalid code point");
    if (cp < 0x10000) units.push(cp);
    else units.push(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
    if (units.length >= 8192) flush();
    i += need + 1;
  }
  flush();
  return out;
}
