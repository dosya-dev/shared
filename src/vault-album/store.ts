/**
 * The Vault album store (B3): albums, the photo index and thumbnails as
 * encrypted files in a Space's hidden `.album` folder.
 *
 * It talks to the Space only through the injected `VaultFileOps` (the apps
 * wire it to the e2ee-client file calls), so it never sees keys, never
 * touches the network itself and never persists anything on the device.
 *
 * Concurrency: a write names the `contentRef` it read (`expectRef`). When
 * another device moved the file first, the adapter either throws
 * `StaleWriteError` (we re-read and apply the op again, up to 5 retries) or
 * the e2ee rebase keeps both versions as a conflicted copy. Readers therefore
 * group every file by the id written inside it, merge the copies, and, when
 * this member can write, heal them back into one file. A member who cannot
 * write never causes a single mutating call.
 */
import {
  ALBUM_SYS,
  ALBUM_SYS_ALBUMS,
  ALBUM_SYS_PHOTOS,
  ALBUM_SYS_THUMBS,
  SHARD_SIZE,
  THUMB_SHARD_MAX_BYTES,
  THUMB_SHARD_MAX_ITEMS,
  VAULT_ROOT_FOLDER_ID,
  albumFileName,
  applyAlbumOp,
  encodeAlbum,
  encodeShard,
  encodeThumbShard,
  isAlbumSystemEntry,
  isIndexableImage,
  mergeAlbumCopies,
  mergeShardCopies,
  mergeThumbShardCopies,
  newAlbum,
  parseAlbum,
  parseShard,
  parseThumbRef,
  parseThumbShard,
  preferIndexEntry,
  shardFileName,
  thumbKey,
  thumbKeyFileId,
  thumbRef,
  thumbShardBytes,
  thumbShardFileName,
  thumbShardNumberOf,
} from "./format";
import type { AlbumOp, PhotoIndexEntry, PhotoIndexShard, ThumbShard, VaultAlbum, VaultAlbumLayout } from "./format";

export interface VaultFolderEntry {
  id: string;
  name: string;
  kind: "file" | "folder";
  contentRef: string;
  timestamp: number;
}

/**
 * How the store reaches a Space. The apps wire it to the e2ee-client file
 * calls (`listFolderAt`, `uploadFile`, `updateFile`, `downloadFile`,
 * `deleteEntry`, `commitFolderOps`).
 *
 * ADAPTER CONTRACT: `list` of a folder that does not exist (yet) MUST resolve
 * to `[]`, never reject. That covers the `""` root on mobile, the `"root"`
 * root on web, and the `.album` folders before the first write. A rejection
 * means "this folder could not be read" (network, decrypt, signature) and
 * the store surfaces it: reads reject, and `walkSpaceTree` marks its result
 * `truncated`, which makes `pruneIndex` refuse instead of deleting entries
 * for photos it merely failed to see.
 */
export interface VaultFileOps {
  /** `fresh: true` skips any shared head snapshot: use it right after a write made outside these ops (an upload). Unfiltered: sees system entries. `[]` for a missing folder; reject only on a real read failure. */
  list(folderId: string, opts?: { fresh?: boolean }): Promise<VaultFolderEntry[]>;
  /** Put a folder with that exact id; a no-op when it is already there. */
  ensureFolder(parentId: string, folderId: string, name: string): Promise<void>;
  /** Returns the new entry id. */
  upload(folderId: string, name: string, bytes: Uint8Array): Promise<string>;
  /** Throws StaleWriteError when the entry's contentRef is no longer `expectRef`. */
  update(folderId: string, entryId: string, bytes: Uint8Array, expectRef: string): Promise<void>;
  download(folderId: string, entryId: string): Promise<Uint8Array>;
  remove(folderId: string, entryId: string): Promise<void>;
  canWrite(): boolean;
  /** The user id for created_by. */
  me(): string;
}

export class StaleWriteError extends Error {
  constructor(message = "the file changed since it was read") {
    super(message);
    this.name = "StaleWriteError";
  }
}

export class ReadOnlySpaceError extends Error {
  constructor(message = "this Space is read-only for you") {
    super(message);
    this.name = "ReadOnlySpaceError";
  }
}

export interface VaultAlbumStore {
  /** Merged, newest updated_at first; heals when canWrite(). */
  listAlbums(): Promise<VaultAlbum[]>;
  getAlbum(id: string): Promise<VaultAlbum | null>;
  createAlbum(i: { title: string; layout: VaultAlbumLayout; items?: string[] }): Promise<VaultAlbum>;
  /** read -> apply -> update(expectRef); retries StaleWriteError up to 5 times. */
  mutateAlbum(id: string, op: AlbumOp): Promise<VaultAlbum>;
  /** Removes every copy. */
  deleteAlbum(id: string): Promise<void>;
  /** Every shard merged; heals when canWrite(). */
  readIndex(): Promise<PhotoIndexEntry[]>;
  /** Replaces same fileId; fills the highest shard, then opens new ones; stale retry. */
  addIndexEntries(e: PhotoIndexEntry[]): Promise<void>;
  /**
   * Drops index entries (and thumbs) for files not in `walk`. Refuses, with no
   * call at all, when the walk was truncated: an unseen folder is not a
   * deleted one.
   */
  pruneIndex(walk: SpaceTreeWalk): Promise<PruneResult>;
  /**
   * Packs thumbnails into the thumb shards: the highest shard takes what fits
   * (256 thumbnails / 8 MiB), then new shards open. One write per touched
   * shard, so a backfill batch costs one or two shard writes, not one per
   * photo. Returns fileId -> thumb ref (`<shard>/<key>`) for every input; a
   * picture already in the top shard (same fileId + ref) is not stored twice.
   */
  putThumbs(items: ThumbInput[]): Promise<Map<string, string>>;
  /** `putThumbs` for one; returns its thumb ref. */
  putThumb(fileId: string, ref: string, bytes: Uint8Array, ext: "webp" | "jpg"): Promise<string>;
  /**
   * The thumbnail a ref names, or null. Its shard is downloaded once and kept
   * (a few shards, keyed by their contentRef) so a grid costs one download
   * per shard, not per photo.
   */
  readThumb(ref: string): Promise<Uint8Array | null>;
  /**
   * The thumb refs of `index` (read when not given) that can still be found:
   * their shard file exists and, when that shard was loaded, holds the key.
   * Feed it to `planBackfill` so a lost thumbnail is made again.
   */
  thumbNames(index?: PhotoIndexEntry[]): Promise<Set<string>>;
}

export interface ThumbInput {
  fileId: string;
  /** first 16 hex of the photo's contentRef */
  ref: string;
  bytes: Uint8Array;
  ext: "webp" | "jpg";
}

export type PruneResult = { pruned: number; refused: null } | { pruned: 0; refused: "truncated-walk" };

/** 1 attempt + 5 retries on StaleWriteError. */
const MAX_WRITE_ATTEMPTS = 6;

interface Copy<T> {
  entry: VaultFolderEntry;
  doc: T;
}

interface Group<T> {
  merged: T;
  copies: Copy<T>[];
}

function byEntryId<T>(copies: Copy<T>[]): Copy<T>[] {
  return copies.slice().sort((x, y) => (x.entry.id < y.entry.id ? -1 : x.entry.id > y.entry.id ? 1 : 0));
}

/** Thumb shards kept decoded in memory (each up to 8 MiB, typically 3-5 MiB). */
const THUMB_SHARD_CACHE = 4;
/** After a thumb miss, the shard listing is fetched again at most this often. */
const THUMB_MISS_RELIST_MS = 10_000;

function isNoSuchEntry(err: unknown): boolean {
  return err instanceof Error && /no such (entry|file)/i.test(err.message);
}

export function createVaultAlbumStore(ops: VaultFileOps, deps: { now(): number; newId(): string }): VaultAlbumStore {
  let systemReady: Promise<void> | null = null;
  /**
   * Plaintext of album and index files by entry id, valid while the entry's
   * contentRef is unchanged: a re-read downloads only what moved.
   */
  const fileCache = new Map<string, { contentRef: string; bytes: Uint8Array }>();
  /** Decoded thumb shards, least recently used first; the key names every copy and its contentRef. */
  const thumbCache = new Map<string, ThumbShard>();
  const thumbLoads = new Map<string, Promise<ThumbShard | null>>();
  /** The thumbs folder listing, shared by every reader; one fetch in flight at a time. */
  let thumbList: { at: number; entries: Promise<VaultFolderEntry[]> } | null = null;
  /** Refs whose shard was read and did not hold them. */
  const missingThumbs = new Set<string>();
  let thumbListSig: string | null = null;
  /** putThumbs runs one at a time per store (backfill and the upload hook share it). */
  let thumbWrites: Promise<unknown> = Promise.resolve();

  function requireWrite(): void {
    if (!ops.canWrite()) throw new ReadOnlySpaceError();
  }

  /** The first write puts the four fixed-id system folders (idempotent across devices). */
  function ensureSystem(): Promise<void> {
    if (!systemReady) {
      systemReady = (async () => {
        await ops.ensureFolder(VAULT_ROOT_FOLDER_ID, ALBUM_SYS.id, ALBUM_SYS.name);
        await ops.ensureFolder(ALBUM_SYS.id, ALBUM_SYS_ALBUMS.id, ALBUM_SYS_ALBUMS.name);
        await ops.ensureFolder(ALBUM_SYS.id, ALBUM_SYS_PHOTOS.id, ALBUM_SYS_PHOTOS.name);
        await ops.ensureFolder(ALBUM_SYS.id, ALBUM_SYS_THUMBS.id, ALBUM_SYS_THUMBS.name);
      })();
      systemReady.catch(() => {
        systemReady = null;
      });
    }
    return systemReady;
  }

  async function downloadCached(folderId: string, entry: VaultFolderEntry): Promise<Uint8Array> {
    const key = `${folderId}\u0000${entry.id}`;
    const hit = fileCache.get(key);
    if (hit && hit.contentRef === entry.contentRef && entry.contentRef !== "") return hit.bytes;
    const bytes = await ops.download(folderId, entry.id);
    fileCache.set(key, { contentRef: entry.contentRef, bytes });
    return bytes;
  }

  /** Download and parse every file in `folderId`; unreadable files are skipped (and never healed away). */
  async function readCopies<T>(folderId: string, parse: (b: Uint8Array) => T | null): Promise<Copy<T>[]> {
    const entries = (await ops.list(folderId)).filter((e) => e.kind === "file");
    const live = new Set(entries.map((e) => `${folderId}\u0000${e.id}`));
    for (const k of fileCache.keys()) if (k.startsWith(`${folderId}\u0000`) && !live.has(k)) fileCache.delete(k);
    const out: Copy<T>[] = [];
    for (const entry of entries) {
      let bytes: Uint8Array;
      try {
        bytes = await downloadCached(folderId, entry);
      } catch {
        continue;
      }
      const doc = parse(bytes);
      if (doc !== null) out.push({ entry, doc });
    }
    return out;
  }

  async function albumGroups(): Promise<Map<string, Group<VaultAlbum>>> {
    const byId = new Map<string, Copy<VaultAlbum>[]>();
    for (const c of await readCopies(ALBUM_SYS_ALBUMS.id, parseAlbum)) {
      const list = byId.get(c.doc.id) ?? [];
      list.push(c);
      byId.set(c.doc.id, list);
    }
    const out = new Map<string, Group<VaultAlbum>>();
    for (const [id, copies] of byId) out.set(id, { merged: mergeAlbumCopies(copies.map((c) => c.doc)), copies: byEntryId(copies) });
    return out;
  }

  async function shardGroups(): Promise<Map<number, Group<PhotoIndexShard>>> {
    const byShard = new Map<number, Copy<PhotoIndexShard>[]>();
    for (const c of await readCopies(ALBUM_SYS_PHOTOS.id, parseShard)) {
      const list = byShard.get(c.doc.shard) ?? [];
      list.push(c);
      byShard.set(c.doc.shard, list);
    }
    const out = new Map<number, Group<PhotoIndexShard>>();
    for (const [n, copies] of byShard) out.set(n, { merged: mergeShardCopies(copies.map((c) => c.doc)), copies: byEntryId(copies) });
    return out;
  }

  /** A remove that finds the entry already gone (another device healed first) did its job. */
  async function removeIfThere(folderId: string, entryId: string): Promise<void> {
    try {
      await ops.remove(folderId, entryId);
    } catch (err) {
      if (!isNoSuchEntry(err)) throw err;
    }
  }

  /**
   * Write `bytes` to the copy with the smallest entry id, then remove the
   * others. Throws whatever `update` throws (StaleWriteError included); the
   * other copies are only removed once the write landed.
   */
  async function writeGroup<T>(folderId: string, copies: Copy<T>[], bytes: Uint8Array): Promise<void> {
    const [target, ...rest] = copies;
    if (!target) throw new Error("writeGroup: no copies");
    await ops.update(folderId, target.entry.id, bytes, target.entry.contentRef);
    for (const other of rest) await removeIfThere(folderId, other.entry.id);
  }

  /** Best-effort heal on the read path: only for writers, only when there are copies, never fatal. */
  async function heal<T>(folderId: string, group: Group<T>, encode: (doc: T) => Uint8Array): Promise<void> {
    if (group.copies.length < 2 || !ops.canWrite()) return;
    try {
      await writeGroup(folderId, group.copies, encode(group.merged));
    } catch {
      // A stale ref, a limit or a network error: the next reader heals.
    }
  }

  async function withStaleRetry<R>(fn: () => Promise<R>): Promise<R> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof StaleWriteError) || attempt >= MAX_WRITE_ATTEMPTS) throw err;
      }
    }
  }

  async function listAlbums(): Promise<VaultAlbum[]> {
    const groups = await albumGroups();
    for (const g of groups.values()) await heal(ALBUM_SYS_ALBUMS.id, g, encodeAlbum);
    return [...groups.values()]
      .map((g) => g.merged)
      .sort((x, y) => y.updated_at - x.updated_at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  }

  async function getAlbum(id: string): Promise<VaultAlbum | null> {
    const g = (await albumGroups()).get(id);
    if (!g) return null;
    await heal(ALBUM_SYS_ALBUMS.id, g, encodeAlbum);
    return g.merged;
  }

  async function createAlbum(i: { title: string; layout: VaultAlbumLayout; items?: string[] }): Promise<VaultAlbum> {
    requireWrite();
    const album = newAlbum({ id: `al_${deps.newId()}`, title: i.title, layout: i.layout, items: i.items, me: ops.me(), now: deps.now() });
    const bytes = encodeAlbum(album);
    await ensureSystem();
    await ops.upload(ALBUM_SYS_ALBUMS.id, albumFileName(album.id), bytes);
    return album;
  }

  async function mutateAlbum(id: string, op: AlbumOp): Promise<VaultAlbum> {
    requireWrite();
    await ensureSystem();
    return withStaleRetry(async () => {
      const g = (await albumGroups()).get(id);
      if (!g) throw new Error("album not found");
      const next = applyAlbumOp(g.merged, op, deps.now());
      await writeGroup(ALBUM_SYS_ALBUMS.id, g.copies, encodeAlbum(next));
      return next;
    });
  }

  async function deleteAlbum(id: string): Promise<void> {
    requireWrite();
    const g = (await albumGroups()).get(id);
    if (!g) return;
    for (const c of g.copies) await removeIfThere(ALBUM_SYS_ALBUMS.id, c.entry.id);
  }

  async function readIndex(): Promise<PhotoIndexEntry[]> {
    const groups = await shardGroups();
    const byId = new Map<string, PhotoIndexEntry>();
    for (const n of [...groups.keys()].sort((a, b) => a - b)) {
      const g = groups.get(n)!;
      await heal(ALBUM_SYS_PHOTOS.id, g, encodeShard);
      for (const e of g.merged.entries) {
        const prev = byId.get(e.fileId);
        byId.set(e.fileId, prev ? preferIndexEntry(prev, e) : e);
      }
    }
    return [...byId.values()];
  }

  /** Write every changed shard: existing ones through their copies, new ones as uploads. */
  async function writeShards(groups: Map<number, Group<PhotoIndexShard>>, changed: Map<number, PhotoIndexEntry[]>): Promise<void> {
    for (const n of [...changed.keys()].sort((a, b) => a - b)) {
      const bytes = encodeShard({ v: 1, shard: n, entries: changed.get(n)! });
      const g = groups.get(n);
      if (g) await writeGroup(ALBUM_SYS_PHOTOS.id, g.copies, bytes);
      else await ops.upload(ALBUM_SYS_PHOTOS.id, shardFileName(n), bytes);
    }
  }

  async function addIndexEntries(input: PhotoIndexEntry[]): Promise<void> {
    requireWrite();
    const incoming = new Map<string, PhotoIndexEntry>();
    for (const e of input) incoming.set(e.fileId, e);
    if (incoming.size === 0) return;
    await ensureSystem();
    /** Thumbs the replaced entries named and the new ones do not: garbage once the index is written. */
    let replacedThumbs = new Set<string>();
    let stillNamed = new Set<string>();
    await withStaleRetry(async () => {
      replacedThumbs = new Set();
      stillNamed = new Set();
      const groups = await shardGroups();
      const shards = new Map<number, PhotoIndexEntry[]>();
      for (const [n, g] of groups) shards.set(n, g.merged.entries.slice());
      const changed = new Set<number>();

      // Replace in place: the lowest shard holding the fileId keeps it, any other copy goes.
      const placed = new Set<string>();
      for (const n of [...shards.keys()].sort((a, b) => a - b)) {
        const entries = shards.get(n)!;
        const next: PhotoIndexEntry[] = [];
        for (const e of entries) {
          const repl = incoming.get(e.fileId);
          if (!repl) {
            next.push(e);
            if (e.thumb) stillNamed.add(e.thumb);
            continue;
          }
          if (e.thumb && e.thumb !== repl.thumb) replacedThumbs.add(e.thumb);
          if (!placed.has(e.fileId)) {
            next.push(repl);
            placed.add(e.fileId);
          }
          changed.add(n);
        }
        shards.set(n, next);
      }

      // New ones fill the highest shard, then open the next.
      let top = shards.size === 0 ? 0 : Math.max(...shards.keys());
      if (!shards.has(top)) shards.set(top, []);
      for (const [fileId, e] of incoming) {
        if (placed.has(fileId)) continue;
        if (shards.get(top)!.length >= SHARD_SIZE) {
          top += 1;
          shards.set(top, []);
        }
        shards.get(top)!.push(e);
        changed.add(top);
      }

      const toWrite = new Map<number, PhotoIndexEntry[]>();
      for (const n of changed) toWrite.set(n, shards.get(n)!);
      await writeShards(groups, toWrite);
    });
    for (const e of incoming.values()) if (e.thumb) stillNamed.add(e.thumb);
    for (const t of stillNamed) replacedThumbs.delete(t);
    // An edited photo's old thumbnail: drop it from its shard. Best effort; a
    // failure only leaves a few unused bytes behind.
    if (replacedThumbs.size > 0) {
      try {
        await dropThumbs(replacedThumbs, stillNamed);
      } catch {
        // the next prune of that shard gets it
      }
    }
  }

  async function pruneIndex(walk: SpaceTreeWalk): Promise<PruneResult> {
    requireWrite();
    if (walk.truncated) return { pruned: 0, refused: "truncated-walk" };
    const liveFileIds = new Set(walk.files.map((f) => f.fileId));
    let dropped = 0;
    const deadThumbs = new Set<string>();
    await withStaleRetry(async () => {
      dropped = 0;
      deadThumbs.clear();
      const groups = await shardGroups();
      const toWrite = new Map<number, PhotoIndexEntry[]>();
      for (const [n, g] of groups) {
        const keep = g.merged.entries.filter((e) => liveFileIds.has(e.fileId));
        const gone = g.merged.entries.length - keep.length;
        if (gone === 0) continue;
        dropped += gone;
        for (const e of g.merged.entries) if (!liveFileIds.has(e.fileId) && e.thumb) deadThumbs.add(e.thumb);
        toWrite.set(n, keep);
      }
      await writeShards(groups, toWrite);
    });
    if (deadThumbs.size === 0) return { pruned: dropped, refused: null };

    // Thumbnails of dead files leave their shards; so does any orphan in those
    // shards whose fileId is gone. A backfill on another device may have
    // indexed a file newer than `walk` (or re-added one) since the index was
    // written, so the index is read again and every thumb it names is spared.
    const named = new Set<string>();
    for (const e of await readIndex()) if (e.thumb) named.add(e.thumb);
    await dropThumbs(deadThumbs, named, liveFileIds);
    return { pruned: dropped, refused: null };
  }

  // ── thumbnails ──

  function thumbListing(maxAgeMs: number): Promise<VaultFolderEntry[]> {
    const now = Date.now();
    if (thumbList && now - thumbList.at <= maxAgeMs) return thumbList.entries;
    const entries = ops.list(ALBUM_SYS_THUMBS.id).then((list) => list.filter((e) => e.kind === "file" && thumbShardNumberOf(e.name) !== null));
    const mine = { at: now, entries };
    thumbList = mine;
    entries.then(
      (list) => {
        // Another device wrote or removed a shard since we last looked: what
        // we recorded as missing may be there now.
        const sig = list.map((e) => `${e.id}:${e.contentRef}`).sort().join(",");
        if (sig !== thumbListSig) missingThumbs.clear();
        thumbListSig = sig;
      },
      () => {
        if (thumbList === mine) thumbList = null;
      },
    );
    return entries;
  }

  function invalidateThumbListing(): void {
    thumbList = null;
  }

  /** Copies of each shard, smallest entry id first. */
  function byShard(entries: VaultFolderEntry[]): Map<number, VaultFolderEntry[]> {
    const out = new Map<number, VaultFolderEntry[]>();
    for (const e of entries) {
      const n = thumbShardNumberOf(e.name)!;
      out.set(n, [...(out.get(n) ?? []), e]);
    }
    for (const list of out.values()) list.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    return out;
  }

  /** Download, parse and merge the copies of shard `n`; null when none of them reads. Cached by contentRef. */
  async function loadThumbCopies(n: number, entries: VaultFolderEntry[]): Promise<{ merged: ThumbShard; copies: Copy<ThumbShard>[] } | null> {
    const copies: Copy<ThumbShard>[] = [];
    for (const entry of entries) {
      let bytes: Uint8Array;
      try {
        bytes = await ops.download(ALBUM_SYS_THUMBS.id, entry.id);
      } catch {
        continue;
      }
      const doc = parseThumbShard(bytes);
      if (doc && doc.shard === n) copies.push({ entry, doc });
    }
    if (copies.length === 0) return null;
    return { merged: mergeThumbShardCopies(copies.map((c) => c.doc)), copies };
  }

  /** The merged shard for the readers, one download per copy however many tiles ask at once. */
  function loadThumbShard(n: number, entries: VaultFolderEntry[]): Promise<ThumbShard | null> {
    const key = `${n}|${entries.map((e) => `${e.id}:${e.contentRef}`).join(",")}`;
    const hit = thumbCache.get(key);
    if (hit) {
      thumbCache.delete(key);
      thumbCache.set(key, hit);
      return Promise.resolve(hit);
    }
    const inflight = thumbLoads.get(key);
    if (inflight) return inflight;
    const p = (async () => {
      const got = await loadThumbCopies(n, entries);
      if (!got) return null;
      for (const k of thumbCache.keys()) if (k.startsWith(`${n}|`)) thumbCache.delete(k);
      thumbCache.set(key, got.merged);
      while (thumbCache.size > THUMB_SHARD_CACHE) thumbCache.delete(thumbCache.keys().next().value!);
      if (got.copies.length > 1 && ops.canWrite()) {
        // Heal concurrent copies into one file; never fatal.
        try {
          await writeGroup(ALBUM_SYS_THUMBS.id, got.copies, encodeThumbShard(got.merged));
          invalidateThumbListing();
        } catch {
          // the next reader heals
        }
      }
      return got.merged;
    })().finally(() => thumbLoads.delete(key));
    thumbLoads.set(key, p);
    return p;
  }

  async function readThumb(ref: string): Promise<Uint8Array | null> {
    const p = parseThumbRef(ref);
    if (!p) return null;
    const lookup = async (maxAgeMs: number): Promise<Uint8Array | null> => {
      const copies = byShard(await thumbListing(maxAgeMs)).get(p.shard);
      if (!copies) return null;
      const shard = await loadThumbShard(p.shard, copies);
      return shard?.items.get(p.key) ?? null;
    };
    try {
      const first = await lookup(Infinity);
      if (first) return first;
      // Another device may have written the shard since this listing.
      const again = await lookup(THUMB_MISS_RELIST_MS);
      if (again) {
        missingThumbs.delete(ref);
        return again;
      }
    } catch {
      return null;
    }
    missingThumbs.add(ref);
    return null;
  }

  async function thumbNames(index?: PhotoIndexEntry[]): Promise<Set<string>> {
    const idx = index ?? (await readIndex());
    const present = byShard(await thumbListing(0));
    const out = new Set<string>();
    for (const e of idx) {
      if (!e.thumb || missingThumbs.has(e.thumb)) continue;
      const p = parseThumbRef(e.thumb);
      if (p && present.has(p.shard)) out.add(e.thumb);
    }
    return out;
  }

  function serialThumbWrite<R>(fn: () => Promise<R>): Promise<R> {
    const run = thumbWrites.then(fn, fn);
    thumbWrites = run.catch(() => undefined);
    return run;
  }

  async function putThumbs(input: ThumbInput[]): Promise<Map<string, string>> {
    requireWrite();
    const items = new Map<string, ThumbInput>();
    for (const it of input) items.set(it.fileId, it);
    if (items.size === 0) return new Map();
    await ensureSystem();
    return serialThumbWrite(() =>
      withStaleRetry(async () => {
        const out = new Map<string, string>();
        const groups = byShard(await thumbListing(0));
        let pending = [...items.values()];
        const top = groups.size === 0 ? -1 : Math.max(...groups.keys());
        let next = top + 1;
        if (top >= 0) {
          const got = await loadThumbCopies(top, groups.get(top)!);
          // An unreadable top shard is left alone: new thumbnails open the next one.
          if (got) {
            const merged = new Map(got.merged.items);
            let bytes = thumbShardBytes(got.merged);
            let added = false;
            const rest: ThumbInput[] = [];
            for (const it of pending) {
              const key = thumbKey(it.fileId, it.ref, it.ext);
              if (merged.has(key)) {
                out.set(it.fileId, thumbRef(top, key));
              } else if (rest.length === 0 && merged.size < THUMB_SHARD_MAX_ITEMS && bytes + it.bytes.length <= THUMB_SHARD_MAX_BYTES) {
                merged.set(key, it.bytes);
                bytes += it.bytes.length;
                added = true;
                out.set(it.fileId, thumbRef(top, key));
              } else {
                rest.push(it);
              }
            }
            if (added || got.copies.length > 1) {
              await writeGroup(ALBUM_SYS_THUMBS.id, got.copies, encodeThumbShard({ v: 1, shard: top, items: merged }));
              invalidateThumbListing();
            }
            pending = rest;
          }
        }
        while (pending.length > 0) {
          const shard: ThumbShard = { v: 1, shard: next, items: new Map() };
          let bytes = 0;
          while (pending.length > 0) {
            const it = pending[0]!;
            if (shard.items.size > 0 && (shard.items.size >= THUMB_SHARD_MAX_ITEMS || bytes + it.bytes.length > THUMB_SHARD_MAX_BYTES)) break;
            pending.shift();
            const key = thumbKey(it.fileId, it.ref, it.ext);
            shard.items.set(key, it.bytes);
            bytes += it.bytes.length;
            out.set(it.fileId, thumbRef(next, key));
          }
          await ops.upload(ALBUM_SYS_THUMBS.id, thumbShardFileName(next), encodeThumbShard(shard));
          invalidateThumbListing();
          next += 1;
        }
        for (const r of out.values()) missingThumbs.delete(r);
        return out;
      }),
    );
  }

  async function putThumb(fileId: string, ref: string, bytes: Uint8Array, ext: "webp" | "jpg"): Promise<string> {
    return (await putThumbs([{ fileId, ref, bytes, ext }])).get(fileId)!;
  }

  /**
   * Rewrites the shards holding `refs`, without them, sparing anything in
   * `spare`. With `liveFileIds`, an orphan key in a touched shard whose fileId
   * is not live goes too. A shard left empty is removed.
   */
  async function dropThumbs(refs: Set<string>, spare: Set<string>, liveFileIds?: Set<string>): Promise<void> {
    const byN = new Map<number, Set<string>>();
    for (const r of refs) {
      if (spare.has(r)) continue;
      const p = parseThumbRef(r);
      if (p) byN.set(p.shard, (byN.get(p.shard) ?? new Set()).add(p.key));
    }
    if (byN.size === 0) return;
    await serialThumbWrite(async () => {
      for (const [n, keys] of byN) {
        await withStaleRetry(async () => {
          const copies = byShard(await thumbListing(0)).get(n);
          if (!copies) return;
          const got = await loadThumbCopies(n, copies);
          if (!got) return;
          const items = new Map<string, Uint8Array>();
          for (const [k, b] of got.merged.items) {
            const ref = thumbRef(n, k);
            const fid = thumbKeyFileId(k);
            const orphan = liveFileIds !== undefined && fid !== null && !liveFileIds.has(fid);
            if (!spare.has(ref) && (keys.has(k) || orphan)) continue;
            items.set(k, b);
          }
          if (items.size === got.merged.items.size && got.copies.length === 1) return;
          if (items.size === 0) {
            // Empty the first copy conditionally (expectRef), and only then
            // remove: a plain remove would delete what another device wrote
            // after we read the shard. A mismatch means skip, not retry.
            try {
              await writeGroup(ALBUM_SYS_THUMBS.id, got.copies, encodeThumbShard({ v: 1, shard: n, items }));
            } catch (err) {
              if (err instanceof StaleWriteError) {
                invalidateThumbListing();
                return;
              }
              throw err;
            }
            await removeIfThere(ALBUM_SYS_THUMBS.id, got.copies[0]!.entry.id);
          } else {
            await writeGroup(ALBUM_SYS_THUMBS.id, got.copies, encodeThumbShard({ v: 1, shard: n, items }));
          }
          invalidateThumbListing();
        });
      }
    });
  }

  return {
    listAlbums,
    getAlbum,
    createAlbum,
    mutateAlbum,
    deleteAlbum,
    readIndex,
    addIndexEntries,
    pruneIndex,
    putThumbs,
    putThumb,
    readThumb,
    thumbNames,
  };
}

export interface TreeFile {
  fileId: string;
  folderId: string;
  name: string;
  /** first 16 hex of contentRef */
  ref: string;
  timestamp: number;
}

export interface SpaceTreeWalk {
  files: TreeFile[];
  /** True when the walk stopped at `maxFolders` or a folder could not be read: `files` is then incomplete. */
  truncated: boolean;
  /** Folders whose `list` rejected (their subtrees are missing from `files`). */
  failedFolders: string[];
}

/**
 * Every file in the Space, breadth first from both roots (web uses `""`,
 * mobile `"root"`). Never enters the `.album` system folder. Stops after
 * `maxFolders` folder listings. A folder whose `list` rejects is skipped and
 * recorded; either way the result says `truncated`, so nothing destructive
 * (`pruneIndex`) runs on a partial view, while the backfill can still use
 * what was found.
 */
export async function walkSpaceTree(ops: VaultFileOps, opts?: { roots?: string[]; maxFolders?: number }): Promise<SpaceTreeWalk> {
  const roots = opts?.roots ?? [VAULT_ROOT_FOLDER_ID, ""];
  const maxFolders = opts?.maxFolders ?? 5000;
  const queue: string[] = [];
  const seen = new Set<string>();
  for (const r of roots) {
    if (seen.has(r)) continue;
    seen.add(r);
    queue.push(r);
  }
  const files: TreeFile[] = [];
  const seenFiles = new Set<string>();
  const failedFolders: string[] = [];
  let listed = 0;
  while (queue.length > 0 && listed < maxFolders) {
    const folderId = queue.shift()!;
    listed += 1;
    let entries: VaultFolderEntry[];
    try {
      entries = await ops.list(folderId);
    } catch {
      failedFolders.push(folderId);
      continue;
    }
    for (const e of entries) {
      if (isAlbumSystemEntry(folderId, e.id)) continue;
      if (e.kind === "folder") {
        if (!seen.has(e.id)) {
          seen.add(e.id);
          queue.push(e.id);
        }
      } else if (!seenFiles.has(`${folderId}\u0000${e.id}`)) {
        seenFiles.add(`${folderId}\u0000${e.id}`);
        files.push({ fileId: e.id, folderId, name: e.name, ref: e.contentRef.slice(0, 16), timestamp: e.timestamp });
      }
    }
  }
  return { files, truncated: queue.length > 0 || failedFolders.length > 0, failedFolders };
}

/**
 * Images with no index entry or a changed ref, newest first, at most `limit`.
 * Given `thumbNames` (from `store.thumbNames()`), an entry whose `thumb` file
 * is gone is picked again too, so a thumb lost to a prune racing a backfill
 * heals itself.
 */
export function planBackfill(tree: TreeFile[], index: PhotoIndexEntry[], limit: number, thumbNames?: ReadonlySet<string>): TreeFile[] {
  if (!(limit > 0)) return [];
  const byId = new Map<string, PhotoIndexEntry>();
  for (const e of index) byId.set(e.fileId, e);
  const needs = (f: TreeFile): boolean => {
    const e = byId.get(f.fileId);
    if (!e || e.ref !== f.ref) return true;
    return thumbNames !== undefined && e.thumb !== null && !thumbNames.has(e.thumb);
  };
  return tree
    .filter((f) => isIndexableImage(f.name) && needs(f))
    .sort((x, y) => y.timestamp - x.timestamp || (x.fileId < y.fileId ? -1 : x.fileId > y.fileId ? 1 : 0))
    .slice(0, Math.floor(limit));
}

