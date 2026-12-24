import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALBUM_SYS,
  ALBUM_SYS_ALBUMS,
  ALBUM_SYS_PHOTOS,
  ALBUM_SYS_THUMBS,
  applyAlbumOp,
  encodeAlbum,
  encodeShard,
  encodeThumbShard,
  newAlbum,
  parseAlbum,
  parseShard,
  parseThumbShard,
  type PhotoIndexEntry,
} from "./format";
import {
  ReadOnlySpaceError,
  StaleWriteError,
  createVaultAlbumStore,
  planBackfill,
  walkSpaceTree,
  type SpaceTreeWalk,
  type TreeFile,
  type VaultFileOps,
  type VaultFolderEntry,
} from "./store";

// ── the fake Space ──

type Node = { entry: VaultFolderEntry; bytes: Uint8Array };
type Call = { op: keyof VaultFileOps; args: unknown[] };
const MUTATING: (keyof VaultFileOps)[] = ["ensureFolder", "upload", "update", "remove"];

/**
 * An in-memory Space. A write against a moved contentRef either throws
 * StaleWriteError or, in "conflict" mode, behaves like the e2ee rebase: the
 * write lands as a new conflicted-copy entry next to the original.
 */
function fakeSpace(opts: { writable?: boolean; onStale?: "throw" | "conflict" } = {}) {
  const folders = new Map<string, Map<string, Node>>([["root", new Map()], ["", new Map()]]);
  const calls: Call[] = [];
  let seq = 0;
  let writable = opts.writable ?? true;
  let staleFailures = 0;
  const onStale = opts.onStale ?? "throw";
  const ref = () => (++seq).toString(16).padStart(64, "0");
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  function folder(id: string): Map<string, Node> {
    const f = folders.get(id);
    if (!f) throw new Error(`fake: no folder ${JSON.stringify(id)}`);
    return f;
  }

  function addFile(folderId: string, name: string, bytes: Uint8Array, id = `e${String(++seq).padStart(6, "0")}`, timestamp = seq): string {
    folder(folderId).set(id, { entry: { id, name, kind: "file", contentRef: ref(), timestamp }, bytes });
    return id;
  }

  function addFolder(parentId: string, id: string, name: string): void {
    folder(parentId).set(id, { entry: { id, name, kind: "folder", contentRef: "", timestamp: ++seq }, bytes: new Uint8Array() });
    if (!folders.has(id)) folders.set(id, new Map());
  }

  const ops: VaultFileOps = {
    async list(folderId) {
      calls.push({ op: "list", args: [folderId] });
      await tick();
      return [...(folders.get(folderId)?.values() ?? [])].map((n) => ({ ...n.entry }));
    },
    async ensureFolder(parentId, folderId, name) {
      calls.push({ op: "ensureFolder", args: [parentId, folderId, name] });
      await tick();
      if (!folder(parentId).has(folderId)) addFolder(parentId, folderId, name);
    },
    async upload(folderId, name, bytes) {
      calls.push({ op: "upload", args: [folderId, name] });
      await tick();
      return addFile(folderId, name, bytes);
    },
    async update(folderId, entryId, bytes, expectRef) {
      calls.push({ op: "update", args: [folderId, entryId, expectRef] });
      await tick();
      const node = folder(folderId).get(entryId);
      if (!node) throw new Error("fake: no such entry");
      if (staleFailures > 0) {
        staleFailures -= 1;
        throw new StaleWriteError();
      }
      if (node.entry.contentRef !== expectRef) {
        if (onStale === "throw") throw new StaleWriteError();
        addFile(folderId, `${node.entry.name} (conflicted copy)`, bytes, `conflict-${++seq}`);
        return;
      }
      node.bytes = bytes;
      node.entry.contentRef = ref();
    },
    async download(folderId, entryId) {
      calls.push({ op: "download", args: [folderId, entryId] });
      await tick();
      const node = folder(folderId).get(entryId);
      if (!node) throw new Error("fake: no such entry");
      return node.bytes;
    },
    async remove(folderId, entryId) {
      calls.push({ op: "remove", args: [folderId, entryId] });
      await tick();
      folder(folderId).delete(entryId);
    },
    canWrite: () => writable,
    me: () => "user-a",
  };

  return {
    ops,
    calls,
    folders,
    addFile,
    addFolder,
    files: (folderId: string) => [...(folders.get(folderId)?.values() ?? [])].filter((n) => n.entry.kind === "file"),
    failNextUpdates(n: number) {
      staleFailures = n;
    },
    setWritable(w: boolean) {
      writable = w;
    },
    mutations: () => calls.filter((c) => MUTATING.includes(c.op)),
    withMe(me: string): VaultFileOps {
      return { ...ops, me: () => me };
    },
  };
}

function clock(start = 1_000_000) {
  let t = start;
  let id = 0;
  return { now: () => (t += 1000), newId: () => `id${++id}` };
}

const entry = (fileId: string, over: Partial<PhotoIndexEntry> = {}): PhotoIndexEntry => ({
  fileId, folderId: "root", ref: "aaaaaaaaaaaaaaaa", taken_at: 100, w: 1, h: 1, kind: "image", thumb: null, ...over,
});

/** Seed the system folders directly (as another device would have made them). */
function seedSystem(space: ReturnType<typeof fakeSpace>) {
  space.addFolder("root", ALBUM_SYS.id, ALBUM_SYS.name);
  space.addFolder(ALBUM_SYS.id, ALBUM_SYS_ALBUMS.id, ALBUM_SYS_ALBUMS.name);
  space.addFolder(ALBUM_SYS.id, ALBUM_SYS_PHOTOS.id, ALBUM_SYS_PHOTOS.name);
  space.addFolder(ALBUM_SYS.id, ALBUM_SYS_THUMBS.id, ALBUM_SYS_THUMBS.name);
}

afterEach(() => vi.unstubAllGlobals());

/** A complete walk naming these live files. */
const liveWalk = (...ids: string[]): SpaceTreeWalk => ({
  files: ids.map((fileId) => ({ fileId, folderId: "root", name: `${fileId}.jpg`, ref: "aaaaaaaaaaaaaaaa", timestamp: 1 })),
  truncated: false,
  failedFolders: [],
});

describe("albums", () => {
  it("create then list round-trips, and the first write makes the four system folders", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const made = await store.createAlbum({ title: " Rome ", layout: "story", items: ["f1", "f2"] });
    expect(made.id).toBe("al_id1");
    expect(made.title).toBe("Rome");
    expect(made.created_by).toBe("user-a");
    expect(await store.listAlbums()).toEqual([made]);
    expect(await store.getAlbum(made.id)).toEqual(made);
    expect(await store.getAlbum("al_nope")).toBeNull();

    expect(space.calls.filter((c) => c.op === "ensureFolder").map((c) => c.args)).toEqual([
      ["root", "album-sys", ".album"],
      ["album-sys", "album-sys-albums", "albums"],
      ["album-sys", "album-sys-photos", "photos"],
      ["album-sys", "album-sys-thumbs", "thumbs"],
    ]);
    expect(space.files(ALBUM_SYS_ALBUMS.id).map((n) => n.entry.name)).toEqual(["al_id1.json"]);
  });

  it("lists newest first and skips files that do not parse", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const a = await store.createAlbum({ title: "A", layout: "gallery" });
    const b = await store.createAlbum({ title: "B", layout: "gallery" });
    space.addFile(ALBUM_SYS_ALBUMS.id, "junk.json", new Uint8Array([1, 2, 3]));
    expect((await store.listAlbums()).map((x) => x.id)).toEqual([b.id, a.id]);
    // The junk file is never healed away.
    expect(space.files(ALBUM_SYS_ALBUMS.id)).toHaveLength(3);
  });

  it("two stores at once: add X vs remove Y both survive, and the next list heals to one file", async () => {
    const space = fakeSpace({ onStale: "conflict" });
    const seed = createVaultAlbumStore(space.ops, clock(1_000_000));
    const album = await seed.createAlbum({ title: "Trip", layout: "gallery", items: ["Y", "p"] });

    const storeA = createVaultAlbumStore(space.withMe("user-a"), clock(2_000_000));
    const storeB = createVaultAlbumStore(space.withMe("user-b"), clock(2_000_500));
    await Promise.all([
      storeA.mutateAlbum(album.id, { type: "add", fileIds: ["X"] }),
      storeB.mutateAlbum(album.id, { type: "remove", fileIds: ["Y"] }),
    ]);
    // The rebase kept both writes: the original file plus a conflicted copy.
    const ids = space.files(ALBUM_SYS_ALBUMS.id).map((n) => n.entry.id).sort();
    expect(ids).toHaveLength(2);

    const [merged] = await storeA.listAlbums();
    expect(merged!.items).toEqual(["p", "X"]);
    const files = space.files(ALBUM_SYS_ALBUMS.id);
    expect(files).toHaveLength(1);
    expect(parseAlbum(files[0]!.bytes)).toEqual(merged);
    // Healing kept the copy with the smallest entry id.
    expect(files[0]!.entry.id).toBe(ids[0]);
  });

  it("rename vs caption at once: both kept", async () => {
    const space = fakeSpace({ onStale: "conflict" });
    const album = await createVaultAlbumStore(space.ops, clock(1_000_000)).createAlbum({ title: "Trip", layout: "story" });
    const storeA = createVaultAlbumStore(space.ops, clock(2_000_000));
    const storeB = createVaultAlbumStore(space.ops, clock(1_900_000));
    await Promise.all([
      storeA.mutateAlbum(album.id, { type: "rename", title: "Rome" }),
      storeB.mutateAlbum(album.id, { type: "caption", day: "2026-07-12", text: "Forum" }),
    ]);
    const got = await storeA.getAlbum(album.id);
    expect(got!.title).toBe("Rome");
    expect(got!.captions).toEqual({ "2026-07-12": "Forum" });
    expect(space.files(ALBUM_SYS_ALBUMS.id)).toHaveLength(1);
  });

  it("StaleWriteError twice then success gives one write; a 6th stale attempt rejects", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const album = await store.createAlbum({ title: "T", layout: "gallery" });

    space.failNextUpdates(2);
    const before = space.calls.length;
    const out = await store.mutateAlbum(album.id, { type: "add", fileIds: ["x"] });
    expect(out.items).toEqual(["x"]);
    const updates = space.calls.slice(before).filter((c) => c.op === "update");
    expect(updates).toHaveLength(3); // two refused, one landed
    expect(parseAlbum(space.files(ALBUM_SYS_ALBUMS.id)[0]!.bytes)!.items).toEqual(["x"]);

    space.failNextUpdates(6);
    const before2 = space.calls.length;
    await expect(store.mutateAlbum(album.id, { type: "add", fileIds: ["y"] })).rejects.toBeInstanceOf(StaleWriteError);
    expect(space.calls.slice(before2).filter((c) => c.op === "update")).toHaveLength(6);
    expect(parseAlbum(space.files(ALBUM_SYS_ALBUMS.id)[0]!.bytes)!.items).toEqual(["x"]);
  });

  it("mutateAlbum on a missing album throws; deleteAlbum removes every copy", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await expect(store.mutateAlbum("al_missing", { type: "rename", title: "x" })).rejects.toThrow("album not found");

    const album = await store.createAlbum({ title: "T", layout: "gallery" });
    const copy = applyAlbumOp(album, { type: "add", fileIds: ["z"] }, 9_999_999);
    space.addFile(ALBUM_SYS_ALBUMS.id, "al_id1 (conflicted copy).json", encodeAlbum(copy));
    const other = await store.createAlbum({ title: "Keep", layout: "gallery" });
    await store.deleteAlbum(album.id);
    expect(space.files(ALBUM_SYS_ALBUMS.id).map((n) => parseAlbum(n.bytes)!.id)).toEqual([other.id]);
  });
});

describe("a member who cannot write", () => {
  it("reads albums, the index and thumbs; every write throws; no mutating call even when copies need healing", async () => {
    const space = fakeSpace({ writable: false });
    seedSystem(space);
    const album = newAlbum({ id: "al_1", title: "T", layout: "gallery", items: ["a"], me: "u", now: 1 });
    space.addFile(ALBUM_SYS_ALBUMS.id, "al_1.json", encodeAlbum(album));
    space.addFile(ALBUM_SYS_ALBUMS.id, "al_1 (conflicted copy).json", encodeAlbum(applyAlbumOp(album, { type: "add", fileIds: ["b"] }, 5)));
    space.addFile(ALBUM_SYS_PHOTOS.id, "index-0.json", encodeShard({ v: 1, shard: 0, entries: [entry("a")] }));
    space.addFile(ALBUM_SYS_PHOTOS.id, "index-0 (conflicted copy).json", encodeShard({ v: 1, shard: 0, entries: [entry("b")] }));
    space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin", encodeThumbShard({ v: 1, shard: 0, items: new Map([["a-aaaaaaaaaaaaaaaa.webp", new Uint8Array([9, 9])]]) }));
    space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin (conflict · x · 1)", encodeThumbShard({ v: 1, shard: 0, items: new Map([["b-aaaaaaaaaaaaaaaa.webp", new Uint8Array([8])]]) }));
    const store = createVaultAlbumStore(space.ops, clock());

    expect((await store.listAlbums())[0]!.items).toEqual(["a", "b"]);
    expect((await store.getAlbum("al_1"))!.items).toEqual(["a", "b"]);
    expect((await store.readIndex()).map((e) => e.fileId).sort()).toEqual(["a", "b"]);
    expect(await store.readThumb("0/a-aaaaaaaaaaaaaaaa.webp")).toEqual(new Uint8Array([9, 9]));
    expect(await store.readThumb("0/b-aaaaaaaaaaaaaaaa.webp")).toEqual(new Uint8Array([8]));
    expect(await store.readThumb("0/missing.webp")).toBeNull();
    expect(await store.readThumb("a-aaaaaaaaaaaaaaaa.webp")).toBeNull();

    const writes: Promise<unknown>[] = [
      store.createAlbum({ title: "x", layout: "gallery" }),
      store.mutateAlbum("al_1", { type: "rename", title: "x" }),
      store.deleteAlbum("al_1"),
      store.addIndexEntries([entry("c")]),
      store.pruneIndex(liveWalk()),
      store.putThumb("c", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp"),
      store.putThumbs([{ fileId: "c", ref: "aaaaaaaaaaaaaaaa", bytes: new Uint8Array([1]), ext: "webp" }]),
    ];
    for (const w of writes) await expect(w).rejects.toBeInstanceOf(ReadOnlySpaceError);
    expect(space.mutations()).toEqual([]);
    expect(space.files(ALBUM_SYS_ALBUMS.id)).toHaveLength(2);
    expect(space.files(ALBUM_SYS_THUMBS.id)).toHaveLength(2);
  });
});

describe("the photo index", () => {
  it("4,500 entries make shards 0, 1, 2 (2,000/2,000/500); 10 more go into shard 2", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries(Array.from({ length: 4500 }, (_, i) => entry(`f${String(i).padStart(5, "0")}`)));
    const sizes = () =>
      Object.fromEntries(space.files(ALBUM_SYS_PHOTOS.id).map((n) => {
        const s = parseShard(n.bytes)!;
        return [s.shard, s.entries.length];
      }));
    expect(sizes()).toEqual({ 0: 2000, 1: 2000, 2: 500 });
    expect(space.files(ALBUM_SYS_PHOTOS.id).map((n) => n.entry.name).sort()).toEqual(["index-0.json", "index-1.json", "index-2.json"]);

    await store.addIndexEntries(Array.from({ length: 10 }, (_, i) => entry(`g${i}`)));
    expect(sizes()).toEqual({ 0: 2000, 1: 2000, 2: 510 });
    expect(await store.readIndex()).toHaveLength(4510);
  });

  it("replaces an entry with the same fileId in place", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries([entry("a"), entry("b")]);
    await store.addIndexEntries([entry("a", { ref: "ffffffffffffffff", thumb: "a-ffffffffffffffff.webp" })]);
    const idx = await store.readIndex();
    expect(idx).toHaveLength(2);
    expect(idx.find((e) => e.fileId === "a")!.ref).toBe("ffffffffffffffff");
    expect(space.files(ALBUM_SYS_PHOTOS.id)).toHaveLength(1);
  });

  it("retries a stale shard write", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries([entry("a")]);
    space.failNextUpdates(2);
    await store.addIndexEntries([entry("b")]);
    expect((await store.readIndex()).map((e) => e.fileId).sort()).toEqual(["a", "b"]);
  });

  it("readIndex merges shard copies and heals them", async () => {
    const space = fakeSpace();
    seedSystem(space);
    space.addFile(ALBUM_SYS_PHOTOS.id, "index-0.json", encodeShard({ v: 1, shard: 0, entries: [entry("a")] }));
    space.addFile(ALBUM_SYS_PHOTOS.id, "index-0 (conflicted copy).json", encodeShard({ v: 1, shard: 0, entries: [entry("a", { thumb: "t" }), entry("b")] }));
    const store = createVaultAlbumStore(space.ops, clock());
    const idx = await store.readIndex();
    expect(idx.map((e) => [e.fileId, e.thumb])).toEqual([["a", "t"], ["b", null]]);
    expect(space.files(ALBUM_SYS_PHOTOS.id)).toHaveLength(1);
  });

  it("pruneIndex removes dead entries and drops their thumbnails from the shard", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const ta = await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    const tb = await store.putThumb("b-with-dash", "aaaaaaaaaaaaaaaa", new Uint8Array([2]), "jpg");
    expect(await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp")).toBe(ta);
    expect(ta).toBe("0/a-aaaaaaaaaaaaaaaa.webp");
    expect(space.files(ALBUM_SYS_THUMBS.id).map((n) => n.entry.name)).toEqual(["thumbs-0.bin"]);
    await store.addIndexEntries([entry("a", { thumb: ta }), entry("b-with-dash", { thumb: tb }), entry("c")]);

    expect(await store.pruneIndex(liveWalk("a"))).toEqual({ pruned: 2, refused: null });
    expect((await store.readIndex()).map((e) => e.fileId)).toEqual(["a"]);
    const [shard] = space.files(ALBUM_SYS_THUMBS.id);
    expect([...parseThumbShard(shard!.bytes)!.items.keys()]).toEqual(["a-aaaaaaaaaaaaaaaa.webp"]);
    expect(await store.readThumb(tb)).toBeNull();
    expect(await store.readThumb(ta)).toEqual(new Uint8Array([1]));
    expect(await store.pruneIndex(liveWalk("a"))).toEqual({ pruned: 0, refused: null });

    // The last thumbnail of a shard going removes the shard file.
    expect(await store.pruneIndex(liveWalk())).toEqual({ pruned: 1, refused: null });
    expect(space.files(ALBUM_SYS_THUMBS.id)).toEqual([]);
  });

  it("dropping the last thumbnail of a shard another device just changed leaves the shard alone", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const ta = await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    await store.addIndexEntries([entry("a", { thumb: ta })]);
    // Another device rewrites the shard right after we read it.
    const origDownload = space.ops.download;
    let bumped = false;
    space.ops.download = async (folderId, entryId) => {
      const bytes = await origDownload(folderId, entryId);
      if (folderId === ALBUM_SYS_THUMBS.id && !bumped) {
        bumped = true;
        const node = space.folders.get(folderId)!.get(entryId)!;
        node.bytes = encodeThumbShard({ v: 1, shard: 0, items: new Map([["a-aaaaaaaaaaaaaaaa.webp", new Uint8Array([1])], ["z-aaaaaaaaaaaaaaaa.webp", new Uint8Array([7])]]) });
        node.entry.contentRef = "f".repeat(64);
      }
      return bytes;
    };
    await store.pruneIndex(liveWalk());
    expect(bumped).toBe(true);
    const [shard] = space.files(ALBUM_SYS_THUMBS.id);
    expect(shard).toBeDefined();
    expect(parseThumbShard(shard!.bytes)!.items.has("z-aaaaaaaaaaaaaaaa.webp")).toBe(true);
  });

  it("a thumbnail miss is forgotten once the thumbs listing shows another device wrote the shard", async () => {
    const space = fakeSpace();
    seedSystem(space);
    const store = createVaultAlbumStore(space.ops, clock());
    const ref = "0/b-aaaaaaaaaaaaaaaa.webp";
    expect(await store.readThumb(ref)).toBeNull();
    expect(await store.thumbNames([entry("b", { thumb: ref })])).toEqual(new Set());
    space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin", encodeThumbShard({ v: 1, shard: 0, items: new Map([["b-aaaaaaaaaaaaaaaa.webp", new Uint8Array([5])]]) }));
    expect(await store.thumbNames([entry("b", { thumb: ref })])).toEqual(new Set([ref]));
    expect(await store.readThumb(ref)).toEqual(new Uint8Array([5]));
  });

  it("thumbNames asks for the listing again even when both calls fall into the same millisecond", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const space = fakeSpace();
      seedSystem(space);
      const store = createVaultAlbumStore(space.ops, clock());
      const ref = "0/b-aaaaaaaaaaaaaaaa.webp";
      expect(await store.thumbNames([entry("b", { thumb: ref })])).toEqual(new Set());
      space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin", encodeThumbShard({ v: 1, shard: 0, items: new Map([["b-aaaaaaaaaaaaaaaa.webp", new Uint8Array([5])]]) }));
      expect(await store.thumbNames([entry("b", { thumb: ref })])).toEqual(new Set([ref]));
    } finally {
      now.mockRestore();
    }
  });

  it("pruneIndex spares a thumb a live index entry names, even when a concurrent backfill added it after the walk", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const other = createVaultAlbumStore(space.ops, clock(5_000_000));
    const tc = await store.putThumb("c", "aaaaaaaaaaaaaaaa", new Uint8Array([3]), "webp");
    const td = await store.putThumb("d", "aaaaaaaaaaaaaaaa", new Uint8Array([4]), "webp");
    await store.addIndexEntries([entry("a"), entry("c", { thumb: tc }), entry("d", { thumb: td })]);

    // Another device's backfill lands right after the prune wrote its shard:
    // "n" is new (not in the prune's walk), "c" was re-added (moved back).
    let tn = "";
    const origUpdate = space.ops.update;
    let fired = false;
    space.ops.update = async (folderId, entryId, bytes, expectRef) => {
      await origUpdate(folderId, entryId, bytes, expectRef);
      if (fired || folderId !== ALBUM_SYS_PHOTOS.id) return;
      fired = true;
      tn = await other.putThumb("n", "aaaaaaaaaaaaaaaa", new Uint8Array([9]), "jpg");
      await other.addIndexEntries([entry("n", { thumb: tn }), entry("c", { thumb: tc })]);
    };

    expect(await store.pruneIndex(liveWalk("a"))).toEqual({ pruned: 2, refused: null });
    expect(fired).toBe(true);
    expect((await store.readIndex()).map((e) => e.fileId).sort()).toEqual(["a", "c", "n"]);
    expect(await store.readThumb(tn)).toEqual(new Uint8Array([9]));
    expect(await store.readThumb(tc)).toEqual(new Uint8Array([3]));
    expect(await store.readThumb(td)).toBeNull();
  });

  it("thumbNames: the index's thumb refs whose shard is there and, once read, holds them", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    expect(await store.thumbNames()).toEqual(new Set());
    const ta = await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    await store.addIndexEntries([entry("a", { thumb: ta }), entry("b", { thumb: "0/b-aaaaaaaaaaaaaaaa.webp" }), entry("c", { thumb: "7/c-aaaaaaaaaaaaaaaa.webp" }), entry("d", { thumb: "d-aaaaaaaaaaaaaaaa.webp" })]);
    // b's shard exists but nobody has read it yet: assumed there.
    expect(await store.thumbNames()).toEqual(new Set([ta, "0/b-aaaaaaaaaaaaaaaa.webp"]));
    expect(await store.readThumb("0/b-aaaaaaaaaaaaaaaa.webp")).toBeNull();
    expect(await store.thumbNames()).toEqual(new Set([ta]));
    // The index can be handed in instead of read again.
    const before = space.calls.filter((c) => c.op === "download").length;
    expect(await store.thumbNames([entry("a", { thumb: ta })])).toEqual(new Set([ta]));
    expect(space.calls.filter((c) => c.op === "download").length).toBe(before);
  });

  it("pruneIndex refuses a truncated walk without a single call", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries([entry("a"), entry("b")]);
    const before = space.calls.length;
    expect(await store.pruneIndex({ ...liveWalk("a"), truncated: true })).toEqual({ pruned: 0, refused: "truncated-walk" });
    expect(space.calls.length).toBe(before);
    expect(await store.readIndex()).toHaveLength(2);
  });
});

describe("thumb shards", () => {
  const thumb = (fileId: string, size = 1) => ({ fileId, ref: "aaaaaaaaaaaaaaaa", bytes: new Uint8Array(size).fill(7), ext: "webp" as const });

  it("putThumbs packs a batch into shards of 256: one write per shard, not per photo", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const refs = await store.putThumbs(Array.from({ length: 300 }, (_, i) => thumb(`p${i}`)));
    expect(refs.size).toBe(300);
    expect(refs.get("p0")).toBe("0/p0-aaaaaaaaaaaaaaaa.webp");
    expect(refs.get("p299")).toBe("1/p299-aaaaaaaaaaaaaaaa.webp");
    expect(space.calls.filter((c) => c.op === "upload" && c.args[0] === ALBUM_SYS_THUMBS.id)).toHaveLength(2);
    expect(space.files(ALBUM_SYS_THUMBS.id).map((n) => [n.entry.name, parseThumbShard(n.bytes)!.items.size])).toEqual([["thumbs-0.bin", 256], ["thumbs-1.bin", 44]]);

    // The next batch tops up shard 1 with one update, then opens shard 2.
    const before = space.calls.length;
    const more = await store.putThumbs(Array.from({ length: 220 }, (_, i) => thumb(`q${i}`)));
    const calls = space.calls.slice(before).filter((c) => c.args[0] === ALBUM_SYS_THUMBS.id && (c.op === "upload" || c.op === "update"));
    expect(calls.map((c) => c.op)).toEqual(["update", "upload"]);
    expect(more.get("q0")!.startsWith("1/")).toBe(true);
    expect(more.get("q219")!.startsWith("2/")).toBe(true);
    expect(space.files(ALBUM_SYS_THUMBS.id).map((n) => parseThumbShard(n.bytes)!.items.size)).toEqual([256, 256, 8]);
  });

  it("a shard closes at 8 MiB of thumbnails", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const mib = 1_048_576;
    const refs = await store.putThumbs(Array.from({ length: 10 }, (_, i) => thumb(`big${i}`, mib)));
    expect([...refs.values()].map((r) => r.split("/")[0])).toEqual(["0", "0", "0", "0", "0", "0", "0", "0", "1", "1"]);
  });

  it("readThumb downloads each shard once for a whole grid, sharing one listing", async () => {
    const space = fakeSpace();
    const writer = createVaultAlbumStore(space.ops, clock());
    const refs = await writer.putThumbs(Array.from({ length: 600 }, (_, i) => thumb(`p${i}`)));
    const reader = createVaultAlbumStore(space.ops, clock());
    space.calls.length = 0;
    const got = await Promise.all([...refs.values()].map((r) => reader.readThumb(r)));
    expect(got.every((b) => b !== null && b[0] === 7)).toBe(true);
    expect(space.calls.filter((c) => c.op === "list")).toHaveLength(1);
    expect(space.calls.filter((c) => c.op === "download")).toHaveLength(3);
    // And again from the cache: no call at all.
    space.calls.length = 0;
    await reader.readThumb(refs.get("p5")!);
    expect(space.calls).toEqual([]);
  });

  it("concurrent copies of a shard: readers see the union and a writer heals them into one file", async () => {
    const space = fakeSpace();
    seedSystem(space);
    space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin", encodeThumbShard({ v: 1, shard: 0, items: new Map([["a-aaaaaaaaaaaaaaaa.webp", new Uint8Array([1])]]) }));
    space.addFile(ALBUM_SYS_THUMBS.id, "thumbs-0.bin", encodeThumbShard({ v: 1, shard: 0, items: new Map([["b-aaaaaaaaaaaaaaaa.webp", new Uint8Array([2])]]) }));
    const store = createVaultAlbumStore(space.ops, clock());
    expect(await store.readThumb("0/a-aaaaaaaaaaaaaaaa.webp")).toEqual(new Uint8Array([1]));
    expect(await store.readThumb("0/b-aaaaaaaaaaaaaaaa.webp")).toEqual(new Uint8Array([2]));
    const files = space.files(ALBUM_SYS_THUMBS.id);
    expect(files).toHaveLength(1);
    expect([...parseThumbShard(files[0]!.bytes)!.items.keys()].sort()).toEqual(["a-aaaaaaaaaaaaaaaa.webp", "b-aaaaaaaaaaaaaaaa.webp"]);
  });

  it("a stale top-shard write is retried against the new copy", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    space.failNextUpdates(2);
    const rb = await store.putThumb("b", "aaaaaaaaaaaaaaaa", new Uint8Array([2]), "webp");
    expect(rb).toBe("0/b-aaaaaaaaaaaaaaaa.webp");
    expect([...parseThumbShard(space.files(ALBUM_SYS_THUMBS.id)[0]!.bytes)!.items.keys()]).toEqual(["a-aaaaaaaaaaaaaaaa.webp", "b-aaaaaaaaaaaaaaaa.webp"]);
  });

  it("an edited photo's old thumbnail leaves its shard when the index entry is replaced", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    const old = await store.putThumb("a", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    await store.addIndexEntries([entry("a", { thumb: old })]);
    const neu = await store.putThumb("a", "fedcba9876543210", new Uint8Array([2]), "webp");
    await store.addIndexEntries([entry("a", { ref: "fedcba9876543210", thumb: neu })]);
    expect([...parseThumbShard(space.files(ALBUM_SYS_THUMBS.id)[0]!.bytes)!.items.keys()]).toEqual(["a-fedcba9876543210.webp"]);
  });

  it("healing treats a copy another device already removed as done", async () => {
    const space = fakeSpace();
    seedSystem(space);
    space.addFile(ALBUM_SYS_PHOTOS.id, "index-0.json", encodeShard({ v: 1, shard: 0, entries: [entry("a")] }));
    const dup = space.addFile(ALBUM_SYS_PHOTOS.id, "index-0 (c).json", encodeShard({ v: 1, shard: 0, entries: [entry("b")] }));
    const ops: VaultFileOps = {
      ...space.ops,
      async remove(folderId, entryId) {
        if (entryId === dup) {
          await space.ops.remove(folderId, entryId);
          throw new Error(`e2ee: deleteEntry: no such entry "${entryId}" in folder "${folderId}"`);
        }
        return space.ops.remove(folderId, entryId);
      },
    };
    const store = createVaultAlbumStore(ops, clock());
    await store.addIndexEntries([entry("c")]);
    expect((await store.readIndex()).map((e) => e.fileId).sort()).toEqual(["a", "b", "c"]);
    expect(space.files(ALBUM_SYS_PHOTOS.id)).toHaveLength(1);
  });

  it("re-reading the index downloads only the shards that moved", async () => {
    const space = fakeSpace();
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries(Array.from({ length: 2500 }, (_, i) => entry(`f${i}`)));
    await store.readIndex();
    space.calls.length = 0;
    await store.readIndex();
    expect(space.calls.filter((c) => c.op === "download")).toHaveLength(0);
    await store.addIndexEntries([entry("new")]);
    space.calls.length = 0;
    await store.readIndex();
    expect(space.calls.filter((c) => c.op === "download")).toHaveLength(1);
  });
});

describe("walkSpaceTree", () => {
  it("lists files under both 'root' and '', never enters album-sys, stops at maxFolders", async () => {
    const space = fakeSpace();
    seedSystem(space);
    space.addFile(ALBUM_SYS_ALBUMS.id, "al_1.json", new Uint8Array());
    space.addFile("root", "mobile.jpg", new Uint8Array(), "m1");
    space.addFile("", "web.png", new Uint8Array(), "w1");
    space.addFolder("root", "fold-1", ".album"); // a person's own folder named .album
    space.addFile("fold-1", "inside.jpg", new Uint8Array(), "i1");
    space.addFolder("", "fold-2", "trips");
    space.addFolder("fold-2", "fold-3", "deep");
    space.addFile("fold-3", "deep.heic", new Uint8Array(), "d1");

    const walk = await walkSpaceTree(space.ops);
    expect(walk.truncated).toBe(false);
    expect(walk.failedFolders).toEqual([]);
    const files = walk.files;
    expect(files.map((f) => f.fileId).sort()).toEqual(["d1", "i1", "m1", "w1"]);
    expect(files.find((f) => f.fileId === "w1")).toMatchObject({ folderId: "", name: "web.png" });
    expect(files.every((f) => f.ref.length === 16)).toBe(true);
    const listed = space.calls.filter((c) => c.op === "list").map((c) => c.args[0]);
    for (const sys of [ALBUM_SYS.id, ALBUM_SYS_ALBUMS.id, ALBUM_SYS_PHOTOS.id, ALBUM_SYS_THUMBS.id]) expect(listed).not.toContain(sys);

    space.calls.length = 0;
    const capped = await walkSpaceTree(space.ops, { maxFolders: 3 });
    expect(space.calls.filter((c) => c.op === "list")).toHaveLength(3);
    expect(capped.files.map((f) => f.fileId)).not.toContain("d1");
    expect(capped.truncated).toBe(true);
    // Exactly enough folders is not truncated.
    expect((await walkSpaceTree(space.ops, { maxFolders: 5 })).truncated).toBe(false);
  });
});

describe("an adapter whose list rejects", () => {
  /** Breaks `list` for the named folders, the way a decrypt or network failure would. */
  function breakList(space: ReturnType<typeof fakeSpace>, broken: string[]): VaultFileOps {
    return {
      ...space.ops,
      async list(folderId) {
        if (broken.includes(folderId)) throw new Error(`cannot read ${folderId}`);
        return space.ops.list(folderId);
      },
    };
  }

  it("a failed root read marks the walk truncated, and the prune refuses instead of deleting", async () => {
    const space = fakeSpace();
    space.addFile("root", "mobile.jpg", new Uint8Array(), "m1");
    space.addFile("", "web.jpg", new Uint8Array(), "w1");
    const store = createVaultAlbumStore(space.ops, clock());
    await store.addIndexEntries([entry("m1"), entry("w1")]);
    await store.putThumb("w1", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");

    const walk = await walkSpaceTree(breakList(space, [""]));
    expect(walk.files.map((f) => f.fileId)).toEqual(["m1"]);
    expect(walk.truncated).toBe(true);
    expect(walk.failedFolders).toEqual([""]);

    const before = space.mutations().length;
    expect(await store.pruneIndex(walk)).toEqual({ pruned: 0, refused: "truncated-walk" });
    expect(space.mutations().length).toBe(before);
    expect((await store.readIndex()).map((e) => e.fileId).sort()).toEqual(["m1", "w1"]);
    expect(space.files(ALBUM_SYS_THUMBS.id)).toHaveLength(1);
  });

  it("a failed index read rejects readIndex, addIndexEntries and pruneIndex, with no write", async () => {
    const space = fakeSpace();
    const seeded = createVaultAlbumStore(space.ops, clock());
    await seeded.addIndexEntries([entry("a")]);
    const store = createVaultAlbumStore(breakList(space, [ALBUM_SYS_PHOTOS.id]), clock());
    const before = space.mutations().length;
    await expect(store.readIndex()).rejects.toThrow("cannot read album-sys-photos");
    await expect(store.pruneIndex(liveWalk())).rejects.toThrow("cannot read album-sys-photos");
    await expect(store.addIndexEntries([entry("b")])).rejects.toThrow("cannot read album-sys-photos");
    expect(space.mutations().slice(before).filter((c) => c.op !== "ensureFolder")).toEqual([]);
    expect(space.files(ALBUM_SYS_PHOTOS.id).map((n) => parseShard(n.bytes)!.entries.length)).toEqual([1]);
  });
});

describe("planBackfill", () => {
  const tf = (fileId: string, name: string, ref: string, timestamp: number): TreeFile => ({ fileId, folderId: "root", name, ref, timestamp });

  it("skips non-images and equal refs, re-picks changed refs, newest first, honours limit", () => {
    const tree = [
      tf("v", "clip.mp4", "1111111111111111", 50),
      tf("same", "a.jpg", "1111111111111111", 40),
      tf("changed", "b.JPG", "2222222222222222", 30),
      tf("new1", "c.heic", "3333333333333333", 60),
      tf("new2", "d.png", "4444444444444444", 10),
    ];
    const index = [entry("same", { ref: "1111111111111111" }), entry("changed", { ref: "9999999999999999" })];
    expect(planBackfill(tree, index, 10).map((f) => f.fileId)).toEqual(["new1", "changed", "new2"]);
    expect(planBackfill(tree, index, 2).map((f) => f.fileId)).toEqual(["new1", "changed"]);
    expect(planBackfill(tree, index, 0)).toEqual([]);
  });

  it("re-picks an entry whose thumb file is missing, when the thumb names are given", () => {
    const r = "1111111111111111";
    const tree = [tf("lost", "a.jpg", r, 30), tf("kept", "b.jpg", r, 20), tf("none", "c.jpg", r, 10)];
    const index = [entry("lost", { ref: r, thumb: "lost-x.webp" }), entry("kept", { ref: r, thumb: "kept-x.webp" }), entry("none", { ref: r })];
    expect(planBackfill(tree, index, 10, new Set(["kept-x.webp"])).map((f) => f.fileId)).toEqual(["lost"]);
    // Without the thumb names it only looks at refs, as before.
    expect(planBackfill(tree, index, 10)).toEqual([]);
  });
});

describe("isolation", () => {
  it("the store only ever calls the injected ops", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("no network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const space = fakeSpace({ onStale: "conflict" });
    const store = createVaultAlbumStore(space.ops, clock());
    const a = await store.createAlbum({ title: "T", layout: "gallery" });
    await store.mutateAlbum(a.id, { type: "add", fileIds: ["x"] });
    await store.addIndexEntries([entry("x")]);
    await store.putThumb("x", "aaaaaaaaaaaaaaaa", new Uint8Array([1]), "webp");
    await store.readIndex();
    await store.readThumb("0/x-aaaaaaaaaaaaaaaa.webp");
    await store.pruneIndex(liveWalk());
    await store.deleteAlbum(a.id);
    await walkSpaceTree(space.ops);

    expect(fetchSpy).not.toHaveBeenCalled();
    const allowed = new Set(Object.keys(space.ops));
    expect(space.calls.length).toBeGreaterThan(0);
    for (const c of space.calls) expect(allowed.has(c.op)).toBe(true);

    // And the sources import nothing but each other.
    const imports = (file: string) =>
      [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(imports("./store.ts"))).toEqual(new Set(["./format"]));
    expect(imports("./format.ts")).toEqual([]);
    expect(imports("./exif.ts")).toEqual([]);
  });
});
