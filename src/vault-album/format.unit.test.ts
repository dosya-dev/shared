import { describe, expect, it } from "vitest";
import {
  ALBUM_SYS,
  ALBUM_SYS_ALBUMS,
  ALBUM_SYS_PHOTOS,
  ALBUM_SYS_THUMBS,
  AlbumLimitError,
  MAX_ALBUM_ITEMS,
  MAX_TOMBSTONES,
  albumFileName,
  applyAlbumOp,
  dayKey,
  encodeAlbum,
  encodeShard,
  isAlbumSystemEntry,
  isIndexableImage,
  mergeAlbumCopies,
  mergeShardCopies,
  monthKey,
  newAlbum,
  parseAlbum,
  parseShard,
  shardFileName,
  thumbKey,
  thumbKeyFileId,
  thumbRef,
  parseThumbRef,
  thumbShardFileName,
  thumbShardNumberOf,
  encodeThumbShard,
  parseThumbShard,
  mergeThumbShardCopies,
  thumbShardBytes,
  THUMB_SHARD_MAX_ITEMS,
  THUMB_SHARD_MAX_BYTES,
  type ThumbShard,
  utf8Decode,
  utf8Encode,
  type PhotoIndexEntry,
  type VaultAlbum,
} from "./format";

/** An album made at t=1000; overriding `items` alone gives every item add time 1000. */
const base = (over: Partial<VaultAlbum> = {}): VaultAlbum => {
  const a = { ...newAlbum({ id: "al_1", title: "Trip", layout: "gallery", items: ["a", "b", "c"], me: "u1", now: 1000 }), ...over };
  if (over.items && !over.added_at) a.added_at = over.items.map(() => 1000);
  return a;
};

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

function expectCommutative(copies: VaultAlbum[]): VaultAlbum {
  const outs = permutations(copies).map((p) => encodeAlbum(mergeAlbumCopies(p)));
  for (const o of outs) expect(o).toEqual(outs[0]);
  return mergeAlbumCopies(copies);
}

describe("newAlbum", () => {
  it("starts empty of captions and tombstones, trims the title, dedupes items", () => {
    const a = newAlbum({ id: "al_x", title: "  Summer  ", layout: "story", items: ["a", "a", "b"], me: "u9", now: 5 });
    expect(a).toEqual({
      v: 2, id: "al_x", title: "Summer", layout: "story", cover: null, created_by: "u9",
      created_at: 5, updated_at: 5, items: ["a", "b"], added_at: [5, 5], captions: {}, removed: {},
    });
  });

  it("refuses more than 20,000 items", () => {
    const items = Array.from({ length: MAX_ALBUM_ITEMS + 1 }, (_, i) => `f${i}`);
    expect(() => newAlbum({ id: "al_x", title: "x", layout: "gallery", items, me: "u", now: 1 })).toThrow(AlbumLimitError);
  });
});

describe("applyAlbumOp", () => {
  it("rename trims and refuses empty or over-100 titles", () => {
    expect(applyAlbumOp(base(), { type: "rename", title: "  Rome " }, 2000).title).toBe("Rome");
    expect(() => applyAlbumOp(base(), { type: "rename", title: "   " }, 2000)).toThrow(RangeError);
    expect(() => applyAlbumOp(base(), { type: "rename", title: "x".repeat(101) }, 2000)).toThrow(RangeError);
    expect(applyAlbumOp(base(), { type: "rename", title: "x".repeat(100) }, 2000).title).toHaveLength(100);
  });

  it("is pure and bumps updated_at, strictly forward even when the clock stalls", () => {
    const a = base();
    const b = applyAlbumOp(a, { type: "layout", layout: "story" }, 2000);
    expect(a.layout).toBe("gallery");
    expect(b.layout).toBe("story");
    expect(b.updated_at).toBe(2000);
    expect(applyAlbumOp(b, { type: "cover", fileId: "a" }, 10).updated_at).toBe(2001);
  });

  it("add appends new ids in order, skips present ones, clears their tombstones", () => {
    let a = applyAlbumOp(base(), { type: "remove", fileIds: ["b"] }, 2000);
    expect(a.removed).toEqual({ b: 2000 });
    a = applyAlbumOp(a, { type: "add", fileIds: ["d", "a", "b", "d"] }, 3000);
    expect(a.items).toEqual(["a", "c", "d", "b"]);
    expect(a.added_at).toEqual([1000, 1000, 3000, 3000]);
    expect(a.removed).toEqual({});
  });

  it("add over 20,000 items throws AlbumLimitError", () => {
    const full = base({ items: Array.from({ length: MAX_ALBUM_ITEMS }, (_, i) => `f${i}`) });
    expect(() => applyAlbumOp(full, { type: "add", fileIds: ["one-more"] }, 2000)).toThrow(AlbumLimitError);
  });

  it("remove records tombstones, clears the cover, keeps the newest 2,000 tombstones", () => {
    let a = applyAlbumOp(base(), { type: "cover", fileId: "b" }, 1500);
    a = applyAlbumOp(a, { type: "remove", fileIds: ["b"] }, 2000);
    expect(a.items).toEqual(["a", "c"]);
    expect(a.added_at).toEqual([1000, 1000]);
    expect(a.removed).toEqual({ b: 2000 });
    expect(a.cover).toBeNull();

    const removed: Record<string, number> = {};
    for (let i = 0; i < MAX_TOMBSTONES; i++) removed[`old${i}`] = i;
    a = applyAlbumOp(base({ removed }), { type: "remove", fileIds: ["a"] }, 99_999);
    expect(Object.keys(a.removed)).toHaveLength(MAX_TOMBSTONES);
    expect(a.removed.a).toBe(99_999);
    expect(a.removed.old0).toBeUndefined();
    expect(a.removed.old1).toBe(1);
  });

  it("caption sets, deletes on empty text, and checks length and day shape", () => {
    let a = applyAlbumOp(base(), { type: "caption", day: "2026-07-12", text: "Beach" }, 2000);
    expect(a.captions).toEqual({ "2026-07-12": "Beach" });
    a = applyAlbumOp(a, { type: "caption", day: "2026-07-12", text: "" }, 2001);
    expect(a.captions).toEqual({});
    expect(() => applyAlbumOp(a, { type: "caption", day: "2026-07-12", text: "x".repeat(281) }, 2002)).toThrow(RangeError);
    expect(() => applyAlbumOp(a, { type: "caption", day: "12/07/2026", text: "x" }, 2002)).toThrow(RangeError);
    expect(applyAlbumOp(a, { type: "caption", day: "2026-07-12", text: "x".repeat(280) }, 2002).captions["2026-07-12"]).toHaveLength(280);
  });

  it("keeps a file id named __proto__ as a plain key", () => {
    const a = applyAlbumOp(base({ items: ["__proto__"] }), { type: "remove", fileIds: ["__proto__"] }, 2000);
    expect(Object.keys(a.removed)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(a.removed)).toBe(Object.prototype);
    expect(parseAlbum(encodeAlbum(a))!.removed).toEqual(a.removed);
  });
});

describe("mergeAlbumCopies", () => {
  it("A adds X while B removes Y: X in, Y out, in any order", () => {
    const start = base({ items: ["Y", "p"] });
    const a = applyAlbumOp(start, { type: "add", fileIds: ["X"] }, 2000);
    const b = applyAlbumOp(start, { type: "remove", fileIds: ["Y"] }, 2001);
    const m = expectCommutative([a, b]);
    expect(m.items).toEqual(["p", "X"]);
    expect(m.removed).toEqual({ Y: 2001 });
    expect(m.updated_at).toBe(2001);
  });

  it("A removes X, then B re-adds X later: X stays", () => {
    const start = base({ items: ["X", "p"] });
    const a = applyAlbumOp(start, { type: "remove", fileIds: ["X"] }, 2000);
    const b = applyAlbumOp(a, { type: "add", fileIds: ["X"] }, 3000);
    const m = expectCommutative([a, b, start]);
    expect(m.items).toContain("X");
    expect(m.removed).toEqual({});
  });

  it("B removes Y, A edits a stale copy later: Y stays removed", () => {
    const start = base({ items: ["Y", "p"] });
    const b = applyAlbumOp(start, { type: "remove", fileIds: ["Y"] }, 2000);
    const a1 = applyAlbumOp(start, { type: "caption", day: "2026-07-12", text: "Later" }, 5000);
    const a2 = applyAlbumOp(a1, { type: "add", fileIds: ["X"] }, 6000);
    const m = expectCommutative([b, a2]);
    expect(m.items).toEqual(["p", "X"]);
    expect(m.removed).toEqual({ Y: 2000 });
    expect(m.captions).toEqual({ "2026-07-12": "Later" });
    expect(m.updated_at).toBe(6000);
  });

  it("an explicit re-add on a copy that never saw the remove returns the photo when it is later", () => {
    const start = base({ items: ["Y", "p"] });
    const removedThenRe = applyAlbumOp(applyAlbumOp(start, { type: "remove", fileIds: ["Y"] }, 2000), { type: "add", fileIds: ["Y"] }, 2500);
    const stale = applyAlbumOp(start, { type: "rename", title: "x" }, 9000);
    const m = expectCommutative([removedThenRe, stale, applyAlbumOp(start, { type: "remove", fileIds: ["Y"] }, 2000)]);
    expect(m.items).toContain("Y");
    expect(m.added_at[m.items.indexOf("Y")]).toBe(2500);
    expect(m.removed).toEqual({});
  });

  it("a v1 file (no add times) loses to any tombstone", () => {
    const v1 = utf8Encode(JSON.stringify({
      v: 1, id: "al_1", title: "Old", layout: "gallery", cover: null, created_by: "u1",
      created_at: 1, updated_at: 99_999, items: ["Y", "p"], captions: {}, removed: {},
    }));
    const old = parseAlbum(v1)!;
    expect(old.v).toBe(2);
    expect(old.added_at).toEqual([0, 0]);
    const b = applyAlbumOp(base({ items: ["Y", "p"] }), { type: "remove", fileIds: ["Y"] }, 2000);
    expect(expectCommutative([old, b]).items).toEqual(["p"]);
  });

  it("a remove later than every copy holding the id wins", () => {
    const start = base({ items: ["X", "p"], updated_at: 1000 });
    const a = applyAlbumOp(start, { type: "remove", fileIds: ["X"] }, 2000);
    const m = expectCommutative([start, a]);
    expect(m.items).toEqual(["p"]);
  });

  it("A renames while B captions: both kept", () => {
    const start = base();
    const a = applyAlbumOp(start, { type: "rename", title: "Rome" }, 2000);
    const b = applyAlbumOp(start, { type: "caption", day: "2026-07-12", text: "Forum" }, 2001);
    const m = expectCommutative([a, b]);
    expect(m.captions).toEqual({ "2026-07-12": "Forum" });
    // Scalars come from the newest copy; b never renamed, so its title is the old one.
    expect(m.title).toBe("Trip");
    const a2 = applyAlbumOp(start, { type: "rename", title: "Rome" }, 3000);
    const m2 = expectCommutative([a2, b]);
    expect(m2.title).toBe("Rome");
    expect(m2.captions).toEqual({ "2026-07-12": "Forum" });
  });

  it("caption clash goes to the newer copy; created_* from the oldest copy", () => {
    const a = applyAlbumOp(base({ created_at: 500, created_by: "first" }), { type: "caption", day: "2026-01-01", text: "old" }, 2000);
    const b = applyAlbumOp(base({ created_at: 900, created_by: "second" }), { type: "caption", day: "2026-01-01", text: "new" }, 2500);
    const m = expectCommutative([a, b]);
    expect(m.captions["2026-01-01"]).toBe("new");
    expect(m.created_at).toBe(500);
    expect(m.created_by).toBe("first");
  });

  it("items keep the winner's order, then each other copy's new ids; cover drops when its item goes", () => {
    const start = base({ items: ["a", "b"] });
    const a = applyAlbumOp(applyAlbumOp(start, { type: "cover", fileId: "b" }, 1100), { type: "add", fileIds: ["x1", "x2"] }, 2000);
    const b = applyAlbumOp(start, { type: "remove", fileIds: ["b"] }, 2500);
    const b2 = applyAlbumOp(b, { type: "add", fileIds: ["y1"] }, 2600);
    const m = expectCommutative([a, b2]);
    expect(m.items).toEqual(["a", "y1", "x1", "x2"]);
    expect(m.cover).toBeNull();
  });

  it("a caption that was removed does not come back from an older copy", () => {
    const day = "2026-07-12";
    const start = applyAlbumOp(base(), { type: "caption", day, text: "Secret" }, 2000);
    const gone = applyAlbumOp(start, { type: "caption", day, text: "" }, 3000);
    expect(expectCommutative([start, gone]).captions).toEqual({});
    // Nor from a copy that was changed later in another way, and not after it was saved.
    const renamed = applyAlbumOp(start, { type: "rename", title: "New" }, 4000);
    const m = expectCommutative([gone, renamed]);
    expect(m.title).toBe("New");
    expect(m.captions).toEqual({});
    expect(expectCommutative([parseAlbum(encodeAlbum(m))!, start]).captions).toEqual({});
    // Nor from a file written before removals were kept.
    const { caption_at: _none, ...older } = renamed;
    expect(expectCommutative([gone, older]).captions).toEqual({});
    // Written again after that, it is there.
    const again = applyAlbumOp(m, { type: "caption", day, text: "Public" }, 5000);
    expect(expectCommutative([again, gone, start]).captions).toEqual({ [day]: "Public" });
  });

  it("files without caption times stay as they are, and a bad list of times does not cost the album", () => {
    const a = base();
    expect(new TextDecoder().decode(encodeAlbum(a))).not.toContain("caption_at");
    const raw = { ...a, captions: { "2026-07-12": "x" }, caption_at: { "2026-07-12": "soon", nonsense: 4 } };
    const back = parseAlbum(utf8Encode(JSON.stringify(raw)))!;
    expect(back.captions).toEqual({ "2026-07-12": "x" });
    expect(back.caption_at).toBeUndefined();
  });

  it("an equal updated_at is broken by the encoded bytes, deterministically", () => {
    const a = applyAlbumOp(base(), { type: "rename", title: "Alpha" }, 2000);
    const b = applyAlbumOp(base(), { type: "rename", title: "Beta" }, 2000);
    const m = expectCommutative([a, b]);
    expect(m.title).toBe("Beta");
  });

  it("refuses copies of different albums", () => {
    expect(() => mergeAlbumCopies([base(), base({ id: "al_2" })])).toThrow();
  });
});

describe("encode / parse", () => {
  it("round-trips", () => {
    const a = applyAlbumOp(base(), { type: "caption", day: "2026-07-12", text: "Üsküdar 東京 😀" }, 2000);
    expect(parseAlbum(encodeAlbum(a))).toEqual(a);
  });

  it("encode throws over 2 MiB", () => {
    const items = Array.from({ length: 19_000 }, (_, i) => `file-${"x".repeat(100)}-${i}`);
    expect(() => encodeAlbum(base({ items }))).toThrow(AlbumLimitError);
    // 20,000 uuid-sized ids with their add times fit.
    const full = Array.from({ length: MAX_ALBUM_ITEMS }, (_, i) => `${"0".repeat(28)}${String(i).padStart(8, "0")}`);
    expect(() => encodeAlbum(base({ items: full, added_at: full.map(() => 1_765_000_000_000) }))).not.toThrow();
    expect(() => encodeAlbum(base({ added_at: [1] }))).toThrow();
  });

  it("parse returns null on v:3, bad JSON, invalid UTF-8 and bad shapes", () => {
    const good = JSON.parse(utf8Decode(encodeAlbum(base())));
    const enc = (o: unknown) => utf8Encode(JSON.stringify(o));
    expect(parseAlbum(enc({ ...good, v: 3 }))).toBeNull();
    expect(parseAlbum(enc({ ...good, added_at: [1] }))).toBeNull();
    expect(parseAlbum(enc({ ...good, added_at: ["x", 1, 2] }))).toBeNull();
    expect(parseAlbum(utf8Encode("{nope"))).toBeNull();
    expect(parseAlbum(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]))).toBeNull();
    expect(parseAlbum(enc({ ...good, layout: "board" }))).toBeNull();
    expect(parseAlbum(enc({ ...good, items: [1] }))).toBeNull();
    expect(parseAlbum(enc({ ...good, captions: { tomorrow: "x" } }))).toBeNull();
    expect(parseAlbum(enc({ ...good, removed: { a: "x" } }))).toBeNull();
    expect(parseAlbum(enc([good]))).toBeNull();
    expect(parseAlbum(enc(null))).toBeNull();
    expect(parseAlbum(enc(good))).toEqual(base());
  });

  it("parse applies the 100-character title cap: trims, truncates, falls back to 'Album' when empty", () => {
    const good = JSON.parse(utf8Decode(encodeAlbum(base())));
    const enc = (o: unknown) => utf8Encode(JSON.stringify(o));
    expect(parseAlbum(enc({ ...good, title: `  ${"x".repeat(250)}  ` }))!.title).toBe("x".repeat(100));
    expect(parseAlbum(enc({ ...good, title: "  Trip  " }))!.title).toBe("Trip");
    expect(parseAlbum(enc({ ...good, title: "   " }))!.title).toBe("Album");
    expect(parseAlbum(enc({ ...good, title: "" }))!.title).toBe("Album");
    expect(parseAlbum(enc({ ...good, title: `${"x".repeat(99)}😀` }))!.title).toBe("x".repeat(99));
    // The parsed title is one applyAlbumOp and encodeAlbum accept again.
    const long = parseAlbum(enc({ ...good, title: "y".repeat(500) }))!;
    expect(() => applyAlbumOp(long, { type: "add", fileIds: ["z"] }, 2000)).not.toThrow();
  });
});

const entry = (over: Partial<PhotoIndexEntry> = {}): PhotoIndexEntry => ({
  fileId: "f1", folderId: "root", ref: "aaaaaaaaaaaaaaaa", taken_at: 100, w: 10, h: 20, kind: "image", thumb: null, ...over,
});

describe("shards", () => {
  it("merge keeps the entry with a thumb, then later taken_at, then smaller ref; sorted by fileId", () => {
    const a = { v: 1 as const, shard: 3, entries: [entry({ fileId: "z" }), entry({ fileId: "f1", thumb: "f1-x.webp", taken_at: 1 })] };
    const b = { v: 1 as const, shard: 3, entries: [entry({ fileId: "f1", taken_at: 999 }), entry({ fileId: "m", taken_at: 5, ref: "b" })] };
    const c = { v: 1 as const, shard: 3, entries: [entry({ fileId: "m", taken_at: 5, ref: "a" }), entry({ fileId: "q", taken_at: 9 })] };
    const d = { v: 1 as const, shard: 3, entries: [entry({ fileId: "q", taken_at: 7 })] };
    for (const order of permutations([a, b, c, d])) {
      const m = mergeShardCopies(order);
      expect(m.shard).toBe(3);
      expect(m.entries.map((e) => e.fileId)).toEqual(["f1", "m", "q", "z"]);
      expect(m.entries[0]!.thumb).toBe("f1-x.webp");
      expect(m.entries[1]!.ref).toBe("a");
      expect(m.entries[2]!.taken_at).toBe(9);
    }
    expect(() => mergeShardCopies([a, { ...b, shard: 4 }])).toThrow();
  });

  it("merge keeps the newest version of a photo, whatever thumbnail an older one has", () => {
    const old = entry({ ref: "a", at: 1000, thumb: "0/f1-a.webp", taken_at: 900 });
    const now = entry({ ref: "b", at: 2000, thumb: null, taken_at: 100 });
    const shard = (e: PhotoIndexEntry) => ({ v: 1 as const, shard: 0, entries: [e] });
    // Written by an app that does not note the time yet: same version as `now`, with its thumbnail.
    const same = entry({ ref: "b", thumb: "0/f1-b.webp", taken_at: 100 });
    for (const order of permutations([old, now])) expect(mergeShardCopies(order.map(shard)).entries).toEqual([now]);
    for (const order of permutations([old, now, same])) {
      expect(mergeShardCopies(order.map(shard)).entries).toEqual([{ ...same, at: 2000 }]);
    }
    expect(parseShard(encodeShard(shard(now)))!.entries).toEqual([now]);
  });

  it("round-trips, drops malformed entries and bad coordinates", () => {
    const s = { v: 1 as const, shard: 0, entries: [entry({ lat: -33.86, lng: 151.2 }), entry({ fileId: "f2" })] };
    expect(parseShard(encodeShard(s))).toEqual(s);
    const raw = utf8Encode(JSON.stringify({ v: 1, shard: 0, entries: [{ fileId: 1 }, { ...entry(), lat: 0, lng: 0 }] }));
    expect(parseShard(raw)).toEqual({ v: 1, shard: 0, entries: [entry()] });
    expect(parseShard(utf8Encode(JSON.stringify({ v: 1, shard: -1, entries: [] })))).toBeNull();
    expect(parseShard(utf8Encode("[]"))).toBeNull();
  });

  it("drops an entry whose taken_at is outside the Date range, so dayKey/monthKey never throw", () => {
    const raw = (taken_at: number) => utf8Encode(JSON.stringify({ v: 1, shard: 0, entries: [entry({ taken_at })] }));
    for (const t of [8.64e12 + 1, -8.64e12 - 1, 1e300, -1e300]) expect(parseShard(raw(t))!.entries).toEqual([]);
    for (const t of [8.64e12, -8.64e12, 0]) {
      const [e] = parseShard(raw(t))!.entries;
      expect(e!.taken_at).toBe(t);
      expect(() => dayKey(e!.taken_at)).not.toThrow();
      expect(() => monthKey(e!.taken_at)).not.toThrow();
    }
  });
});

describe("thumb shards", () => {
  const bytes = (...b: number[]) => new Uint8Array(b);

  it("round-trips a binary container: header, then the thumbnails back to back", () => {
    const s: ThumbShard = { v: 1, shard: 7, items: new Map([["a-aaaaaaaaaaaaaaaa.webp", bytes(1, 2, 3)], ["b-aaaaaaaaaaaaaaaa.jpg", bytes()], ["ü-aaaaaaaaaaaaaaaa.webp", bytes(9)]]) };
    const enc = encodeThumbShard(s);
    expect(Array.from(enc.slice(0, 4))).toEqual([0x44, 0x56, 0x54, 0x53]); // "DVTS"
    const back = parseThumbShard(enc)!;
    expect(back.shard).toBe(7);
    expect([...back.items.keys()]).toEqual([...s.items.keys()]);
    for (const [k, v] of s.items) expect(Array.from(back.items.get(k)!)).toEqual(Array.from(v));
    expect(thumbShardBytes(s)).toBe(4);
  });

  it("parse refuses bad magic, a short or lying header, and payload past the end", () => {
    const good = encodeThumbShard({ v: 1, shard: 0, items: new Map([["a-aaaaaaaaaaaaaaaa.webp", bytes(1, 2)]]) });
    expect(parseThumbShard(good.slice(0, good.length - 1))).toBeNull();
    const badMagic = good.slice();
    badMagic[0] = 0;
    expect(parseThumbShard(badMagic)).toBeNull();
    expect(parseThumbShard(bytes(0x44, 0x56, 0x54, 0x53, 1, 0, 0))).toBeNull();
    const lying = good.slice();
    lying[8] = 0xff; // header length far past the end
    expect(parseThumbShard(lying)).toBeNull();
    expect(parseThumbShard(new Uint8Array())).toBeNull();
  });

  it("merge is the union by key; the first copy wins a key both hold", () => {
    const a: ThumbShard = { v: 1, shard: 2, items: new Map([["x", bytes(1)], ["y", bytes(2)]]) };
    const b: ThumbShard = { v: 1, shard: 2, items: new Map([["y", bytes(9)], ["z", bytes(3)]]) };
    const m = mergeThumbShardCopies([a, b]);
    expect([...m.items.keys()].sort()).toEqual(["x", "y", "z"]);
    expect(Array.from(m.items.get("y")!)).toEqual([2]);
    expect(() => mergeThumbShardCopies([a, { ...b, shard: 3 }])).toThrow();
  });

  it("caps: 256 thumbnails or 8 MiB a shard", () => {
    expect(THUMB_SHARD_MAX_ITEMS).toBe(256);
    expect(THUMB_SHARD_MAX_BYTES).toBe(8 * 1_048_576);
  });
});

describe("system entries", () => {
  it("album-sys under '' and 'root' is system; a person's .album with another id is not", () => {
    expect(isAlbumSystemEntry("", ALBUM_SYS.id)).toBe(true);
    expect(isAlbumSystemEntry("root", ALBUM_SYS.id)).toBe(true);
    expect(isAlbumSystemEntry(ALBUM_SYS.id, ALBUM_SYS_ALBUMS.id)).toBe(true);
    expect(isAlbumSystemEntry(ALBUM_SYS.id, ALBUM_SYS_PHOTOS.id)).toBe(true);
    expect(isAlbumSystemEntry(ALBUM_SYS.id, ALBUM_SYS_THUMBS.id)).toBe(true);
    expect(isAlbumSystemEntry(ALBUM_SYS_ALBUMS.id, "any-file")).toBe(true);
    expect(isAlbumSystemEntry("root", "c0ffee-user-folder")).toBe(false);
    expect(isAlbumSystemEntry("", "my-own-dot-album")).toBe(false);
    expect(isAlbumSystemEntry("some-folder", ALBUM_SYS.id)).toBe(false);
  });
});

describe("names and keys", () => {
  it("file names", () => {
    expect(albumFileName("al_1")).toBe("al_1.json");
    expect(shardFileName(2)).toBe("index-2.json");
    expect(thumbKey("f-1", "aaaaaaaaaaaaaaaa", "webp")).toBe("f-1-aaaaaaaaaaaaaaaa.webp");
    expect(thumbShardFileName(3)).toBe("thumbs-3.bin");
    expect(thumbShardNumberOf("thumbs-3.bin")).toBe(3);
    // A rebase conflicted copy keeps the name as a prefix.
    expect(thumbShardNumberOf("thumbs-12.bin (conflict · self · 17)")).toBe(12);
    for (const n of ["thumbs-.bin", "thumbs-1.json", "x-thumbs-1.bin", "thumbs--1.bin"]) expect(thumbShardNumberOf(n)).toBeNull();
    expect(thumbRef(3, "f-1-aaaaaaaaaaaaaaaa.webp")).toBe("3/f-1-aaaaaaaaaaaaaaaa.webp");
    expect(parseThumbRef("3/f-1-aaaaaaaaaaaaaaaa.webp")).toEqual({ shard: 3, key: "f-1-aaaaaaaaaaaaaaaa.webp" });
    // The v0 flat-file names (one file per thumb) are not shard refs: planBackfill re-makes them.
    for (const r of ["f-1-aaaaaaaaaaaaaaaa.webp", "x/f.webp", "-1/f.webp", "3/"]) expect(parseThumbRef(r)).toBeNull();
    expect(thumbKeyFileId("f-1-aaaaaaaaaaaaaaaa.webp")).toBe("f-1");
    expect(thumbKeyFileId("junk")).toBeNull();
  });

  it("isIndexableImage takes the v1 image list, case-insensitive", () => {
    for (const n of ["a.jpg", "a.JPEG", "b.png", "c.HEIC", "d.heif", "e.webp", "f.gif", "g.avif"]) expect(isIndexableImage(n)).toBe(true);
    for (const n of ["a.mp4", "b.mov", "c.txt", "jpg", ".jpg", "raw.cr2"]) expect(isIndexableImage(n)).toBe(false);
  });

  it("dayKey and monthKey are UTC", () => {
    const t = Date.UTC(2026, 6, 12, 23, 30) / 1000;
    expect(dayKey(t)).toBe("2026-07-12");
    expect(monthKey(t)).toBe("2026-07");
  });
});

describe("utf8", () => {
  it("round-trips 'Üsküdar 東京 😀' and matches TextEncoder", () => {
    const s = "Üsküdar 東京 😀";
    const b = utf8Encode(s);
    expect(b).toEqual(new TextEncoder().encode(s));
    expect(utf8Decode(b)).toBe(s);
  });

  it("decodes long strings past the chunk size", () => {
    const s = "é😀".repeat(10_000);
    expect(utf8Decode(utf8Encode(s))).toBe(s);
  });

  it("throws on invalid UTF-8", () => {
    for (const bad of [[0xff], [0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe6, 0x9d]]) {
      expect(() => utf8Decode(new Uint8Array(bad))).toThrow();
    }
  });

  it("encodes a lone surrogate as U+FFFD", () => {
    expect(utf8Encode("\ud800")).toEqual(new Uint8Array([0xef, 0xbf, 0xbd]));
  });
});
