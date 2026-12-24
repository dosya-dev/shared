/**
 * The GeoNames town lookup and device-side trip grouping, shared by the API and
 * the clients (Album in Vault Spaces, B3). Pure and Hermes-safe: no imports, no
 * TextEncoder/TextDecoder, no Intl. Copied into apps/api, apps/web and
 * apps/mobile by scripts/gen-places-core.mjs.
 *
 * The town list travels as `cities.bin` (GET /api/places/cities.bin), every
 * number little-endian:
 *   1. magic "DCB1" (4 ASCII bytes)
 *   2. five u32: count, namesBytes, countriesBytes, bigCount, reserved (0)
 *   3. coords: count x Int32 pairs (lat*1e4, lon*1e4)
 *   4. popTiers: count bytes (tier + 48, as in cities.data.ts)
 *   5. countryCodes: count x 2 ASCII bytes
 *   6. bigCities: bigCount x u32 (indexes of towns of 1,000,000+)
 *   7. names: UTF-8, joined by "\n"
 *   8. countries: JSON object code -> name, UTF-8
 *
 * Which town, when several are close (kept deliberately simple):
 *   First the country: that of the nearest town within 25 km. Only towns of
 *   that country are looked at below, so a photo in El Paso does not read as
 *   Ciudad Juárez. A city of 1,000,000 people or more reaches well past its
 *   centre: within 20 km it counts as 3 km nearer, and there the smallest towns
 *   of the list (about 5,000 people or fewer) do not decide, so central Rome is
 *   not in the Vatican. The list has no border lines: close to one, this is the
 *   best guess, not a survey.
 *   0. If a city of 1,000,000 people or more lies within 20 km, the nearest
 *      such city wins (a photo in Üsküdar or a Bursa suburb reads as
 *      Istanbul or Bursa, not the district).
 *   1. Otherwise, if any town lies within 3 km of the point, the most populous
 *      of those wins (a photo in a city's old town reads as the city, not the
 *      suburb whose centre happens to be 400 m nearer).
 *   2. Otherwise the nearest town within 25 km wins, whatever its size.
 *   3. Otherwise there is no town (null).
 * Population is compared by a coarse log tier (quarter powers of two), so two
 * towns of similar size count as equal and the nearer one wins.
 *
 * The index buckets the towns into a 1-degree grid (counting sort, two typed
 * arrays), so a lookup only measures the towns in the handful of cells its
 * radius touches.
 */

export interface CityColumns {
    count: number;
    names: string[];
    /** [lat*1e4, lon*1e4] pairs. */
    coords: Int32Array;
    /** Two ASCII chars per town. */
    countryCodes: string;
    /** charCodeAt(i) - 48 is town i's population tier. */
    popTiers: string;
    /** Indexes of the towns of BIG_CITY_POPULATION or more. */
    bigCities: number[];
    countries: Record<string, string>;
}

export const CITIES_BIN_MAGIC = "DCB1";

export const TOWN_RADIUS_KM = 25;
export const PREFER_LARGER_KM = 3;
/** A city of BIG_CITY_POPULATION or more within this radius always wins. */
export const BIG_CITY_KM = 20;
/** Applied at build time: bigCities holds these towns. */
export const BIG_CITY_POPULATION = 1_000_000;
/** How much nearer than its centre such a city counts when the country is decided. */
const BIG_CITY_LEAD_KM = 3;
/** The population tier of about 5,000 people: the smallest towns of the list. */
const SMALLEST_TIER = 9;
/** How far out a photo still gets its country when no town is near. */
export const COUNTRY_RADIUS_KM = 150;

export const TRIP_GAP_DAYS = 2;
/** A trip never runs more than this many calendar days past its first day. */
export const TRIP_MAX_DAYS = 31;
export const TITLE_PLACES = 3;

// ── UTF-8 by hand (Hermes has no TextEncoder/TextDecoder everywhere) ──

function utf8Encode(s: string): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            const d = s.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) {
                c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
                i++;
            }
        }
        if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd; // lone surrogate
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return Uint8Array.from(out);
}

function utf8Decode(b: Uint8Array, start: number, end: number): string {
    let out = "";
    let chunk: number[] = [];
    const flush = () => {
        out += String.fromCharCode.apply(null, chunk);
        chunk = [];
    };
    let i = start;
    while (i < end) {
        const x = b[i];
        let c: number;
        if (x < 0x80) { c = x; i += 1; }
        else if (x >= 0xc0 && x < 0xe0 && i + 1 < end) { c = ((x & 31) << 6) | (b[i + 1] & 63); i += 2; }
        else if (x >= 0xe0 && x < 0xf0 && i + 2 < end) { c = ((x & 15) << 12) | ((b[i + 1] & 63) << 6) | (b[i + 2] & 63); i += 3; }
        else if (x >= 0xf0 && x < 0xf8 && i + 3 < end) {
            c = ((x & 7) << 18) | ((b[i + 1] & 63) << 12) | ((b[i + 2] & 63) << 6) | (b[i + 3] & 63);
            i += 4;
        } else { c = 0xfffd; i += 1; }
        if (c >= 0x10000) {
            c -= 0x10000;
            chunk.push(0xd800 + (c >> 10), 0xdc00 + (c & 1023));
        } else chunk.push(c);
        if (chunk.length >= 8192) flush();
    }
    flush();
    return out;
}

// ── cities.bin ──

const HEADER_BYTES = 4 + 5 * 4;

export function encodeCitiesBin(c: CityColumns): Uint8Array {
    const names = utf8Encode(c.names.join("\n"));
    const countries = utf8Encode(JSON.stringify(c.countries));
    const n = c.count;
    const total = HEADER_BYTES + n * 8 + n + n * 2 + c.bigCities.length * 4 + names.length + countries.length;
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) out[i] = CITIES_BIN_MAGIC.charCodeAt(i);
    view.setUint32(4, n, true);
    view.setUint32(8, names.length, true);
    view.setUint32(12, countries.length, true);
    view.setUint32(16, c.bigCities.length, true);
    view.setUint32(20, 0, true);
    let o = HEADER_BYTES;
    for (let i = 0; i < n * 2; i++, o += 4) view.setInt32(o, c.coords[i], true);
    for (let i = 0; i < n; i++) out[o++] = c.popTiers.charCodeAt(i);
    for (let i = 0; i < n * 2; i++) out[o++] = c.countryCodes.charCodeAt(i);
    for (const b of c.bigCities) { view.setUint32(o, b, true); o += 4; }
    out.set(names, o);
    o += names.length;
    out.set(countries, o);
    return out;
}

export function decodeCitiesBin(bytes: Uint8Array): CityColumns {
    if (bytes.length < 4) throw new Error("cities.bin: truncated");
    for (let i = 0; i < 4; i++) {
        if (bytes[i] !== CITIES_BIN_MAGIC.charCodeAt(i)) throw new Error("cities.bin: bad magic");
    }
    if (bytes.length < HEADER_BYTES) throw new Error("cities.bin: truncated");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(4, true);
    const namesBytes = view.getUint32(8, true);
    const countriesBytes = view.getUint32(12, true);
    const bigCount = view.getUint32(16, true);
    const need = HEADER_BYTES + count * 8 + count + count * 2 + bigCount * 4 + namesBytes + countriesBytes;
    if (bytes.length < need) throw new Error("cities.bin: truncated");
    let o = HEADER_BYTES;
    const coords = new Int32Array(count * 2);
    for (let i = 0; i < count * 2; i++, o += 4) coords[i] = view.getInt32(o, true);
    let popTiers = "";
    for (let i = 0; i < count; i += 8192) {
        popTiers += String.fromCharCode.apply(null, Array.from(bytes.subarray(o + i, o + Math.min(count, i + 8192))));
    }
    o += count;
    let countryCodes = "";
    for (let i = 0; i < count * 2; i += 8192) {
        countryCodes += String.fromCharCode.apply(null, Array.from(bytes.subarray(o + i, o + Math.min(count * 2, i + 8192))));
    }
    o += count * 2;
    const bigCities: number[] = [];
    for (let i = 0; i < bigCount; i++, o += 4) bigCities.push(view.getUint32(o, true));
    const names = count === 0 ? [] : utf8Decode(bytes, o, o + namesBytes).split("\n");
    o += namesBytes;
    const countries = JSON.parse(utf8Decode(bytes, o, o + countriesBytes)) as Record<string, string>;
    if (names.length !== count || bigCities.some((b) => b >= count)) throw new Error("cities.bin: truncated");
    return { count, names, coords, countryCodes, popTiers, bigCities, countries };
}

// ── The lookup ──

export interface Place { name: string; countryCode: string; country: string }

export interface PlaceIndex {
    /** Index of the town a photo taken here belongs to (rules in the header), or -1. */
    nearestTownIndex(lat: number, lon: number): number;
    /** The town a photo taken here belongs to (rules in the header), or null. */
    nearestPlace(lat: number, lon: number): Place | null;
    /** The country of the nearest town within 150 km, for a photo out of town. */
    countryAt(lat: number, lon: number): { countryCode: string; country: string } | null;
    /** Town `i` of the list, or null out of range. */
    townAt(i: number): { name: string; countryCode: string; country: string; lat: number; lon: number } | null;
    townCount(): number;
    /** Coarse population tier of town `i` (larger = more people). */
    townTier(i: number): number;
}

const LON_CELLS = 360;
const LAT_CELLS = 180;
const RAD = Math.PI / 180;
const EARTH_KM = 6371.0088;

const cellOf = (latCell: number, lonCell: number): number => latCell * LON_CELLS + lonCell;
const latCellOf = (lat: number): number => Math.min(LAT_CELLS - 1, Math.max(0, Math.floor(lat) + 90));
const lonCellOf = (lon: number): number => ((Math.floor(lon) + 180) % LON_CELLS + LON_CELLS) % LON_CELLS;

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const dLat = (lat2 - lat1) * RAD;
    const dLon = (lon2 - lon1) * RAD;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

const valid = (lat: number, lon: number): boolean =>
    Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

export function createPlaceIndex(c: CityColumns): PlaceIndex {
    const n = c.count;
    const lat = new Float64Array(n);
    const lon = new Float64Array(n);
    const cells = new Int32Array(n);
    const cellStart = new Int32Array(LAT_CELLS * LON_CELLS + 1);
    for (let i = 0; i < n; i++) {
        lat[i] = c.coords[i * 2] / 1e4;
        lon[i] = c.coords[i * 2 + 1] / 1e4;
        const cell = cellOf(latCellOf(lat[i]), lonCellOf(lon[i]));
        cells[i] = cell;
        cellStart[cell + 1]++;
    }
    for (let k = 0; k < LAT_CELLS * LON_CELLS; k++) cellStart[k + 1] += cellStart[k];
    const fill = cellStart.slice(0, LAT_CELLS * LON_CELLS);
    const cellItems = new Int32Array(n);
    for (let i = 0; i < n; i++) cellItems[fill[cells[i]]++] = i;
    const big = new Uint8Array(n);
    for (const i of c.bigCities) big[i] = 1;
    // The two letters as one number, so a lookup compares numbers, not strings.
    const country = new Uint16Array(n);
    for (let i = 0; i < n; i++) country[i] = (c.countryCodes.charCodeAt(i * 2) << 8) | c.countryCodes.charCodeAt(i * 2 + 1);
    const names = c.names;

    /** Every town within `radiusKm`, as [townIndex, km] pairs. */
    function within(qLat: number, qLon: number, radiusKm: number): Array<[number, number]> {
        const dLat = radiusKm / 110.574;
        // A circle on the globe is widest a little nearer the pole than its
        // centre, so its reach east and west is more than the radius along the
        // parallel. Close to a pole it goes all the way round.
        const reach = Math.sin(Math.min(Math.PI / 2, radiusKm / EARTH_KM)) / Math.cos(qLat * RAD);
        const dLon = Math.abs(qLat) + dLat >= 90 || !(reach < 1) ? 180 : Math.asin(reach) / RAD + 1e-6;
        const latLo = latCellOf(qLat - dLat);
        const latHi = latCellOf(qLat + dLat);
        const lonCells: number[] = [];
        if (dLon >= 180) {
            for (let k = 0; k < LON_CELLS; k++) lonCells.push(k);
        } else {
            const lo = Math.floor(qLon - dLon);
            const hi = Math.floor(qLon + dLon);
            const seen = new Set<number>();
            for (let d = lo; d <= hi; d++) {
                const k = lonCellOf(d);
                if (!seen.has(k)) { seen.add(k); lonCells.push(k); }
            }
        }
        const out: Array<[number, number]> = [];
        for (let la = latLo; la <= latHi; la++) {
            for (const lo of lonCells) {
                const cell = cellOf(la, lo);
                for (let k = cellStart[cell]; k < cellStart[cell + 1]; k++) {
                    const i = cellItems[k];
                    if (Math.abs(lat[i] - qLat) > dLat) continue;
                    const km = haversineKm(qLat, qLon, lat[i], lon[i]);
                    if (km <= radiusKm) out.push([i, km]);
                }
            }
        }
        return out;
    }

    const tierOf = (i: number): number => c.popTiers.charCodeAt(i) - 48;
    const countryCodeOf = (i: number): string => c.countryCodes.slice(i * 2, i * 2 + 2);
    const countryName = (cc: string): string => c.countries[cc] ?? cc;

    /** The country the towns around a point put it in (header, "First the country"). */
    function countryOf(near: Array<[number, number]>): number {
        let nearest = -1;
        let nearestKm = Infinity;
        // The answer when a 1M+ city is in reach: with its lead, without the smallest towns.
        let leading = -1;
        let leadingKm = Infinity;
        let bigInReach = false;
        for (const [i, km] of near) {
            const isBig = big[i] === 1 && km <= BIG_CITY_KM;
            if (isBig) bigInReach = true;
            if (km < nearestKm) { nearest = i; nearestKm = km; }
            const d = isBig ? km - BIG_CITY_LEAD_KM : km;
            if (d < leadingKm && (isBig || tierOf(i) > SMALLEST_TIER)) { leading = i; leadingKm = d; }
        }
        return country[bigInReach ? leading : nearest];
    }

    function nearestTownIndex(qLat: number, qLon: number): number {
        if (!valid(qLat, qLon)) return -1;
        const near = within(qLat, qLon, TOWN_RADIUS_KM);
        if (near.length === 0) return -1;
        // Every rule below looks at the towns of this country only.
        const home = countryOf(near);
        let best = -1;
        let bestKm = Infinity;
        let bestTier = -1;
        // Rule 0: the nearest city of 1M+ within 20 km.
        for (const [i, km] of near) {
            if (country[i] === home && big[i] && km <= BIG_CITY_KM && km < bestKm) { best = i; bestKm = km; }
        }
        if (best >= 0) return best;
        // Rule 1: the most populous town within 3 km (nearer on a tie).
        for (const [i, km] of near) {
            if (country[i] !== home || km > PREFER_LARGER_KM) continue;
            const t = tierOf(i);
            if (t > bestTier || (t === bestTier && km < bestKm)) { best = i; bestKm = km; bestTier = t; }
        }
        if (best < 0) {
            // Rule 2: the nearest within 25 km.
            for (const [i, km] of near) if (country[i] === home && km < bestKm) { best = i; bestKm = km; }
        }
        return best;
    }

    return {
        nearestTownIndex,
        nearestPlace(qLat, qLon) {
            const i = nearestTownIndex(qLat, qLon);
            if (i < 0) return null;
            const cc = countryCodeOf(i);
            return { name: names[i], countryCode: cc, country: countryName(cc) };
        },
        countryAt(qLat, qLon) {
            if (!valid(qLat, qLon)) return null;
            let best = -1;
            let bestKm = Infinity;
            for (const [i, km] of within(qLat, qLon, COUNTRY_RADIUS_KM)) if (km < bestKm) { best = i; bestKm = km; }
            if (best < 0) return null;
            const cc = countryCodeOf(best);
            return { countryCode: cc, country: countryName(cc) };
        },
        townAt(i) {
            if (!Number.isInteger(i) || i < 0 || i >= n) return null;
            const cc = countryCodeOf(i);
            return { name: names[i], countryCode: cc, country: countryName(cc), lat: lat[i], lon: lon[i] };
        },
        townCount: () => n,
        townTier: tierOf,
    };
}

// ── Trips on the device ──

export interface DeviceTripItem {
    id: string;
    /** Unix seconds, the photo's wall clock read as UTC. */
    taken_at: number;
    lat: number;
    lng: number;
}

export interface DeviceTrip {
    /** `${first taken_at}-${last taken_at}`. */
    id: string;
    from: number;
    to: number;
    /** UTC calendar days of from/to, YYYY-MM-DD. */
    from_day: string;
    to_day: string;
    /** The first 3 named places in route order; [] when every place is unnamed. */
    title_places: string[];
    /** How many of the trip's places the title leaves out. */
    extra_places: number;
    count: number;
    /** The first item's id. */
    cover: string;
    /** Item ids in taken order. */
    items: string[];
}

const UNNAMED_KEY = "unknown";
const DAY = 86_400;
const dayIndex = (t: number): number => Math.floor(t / DAY);
const pad2 = (v: number): string => (v < 10 ? `0${v}` : String(v));

/** YYYY-MM-DD of a UTC day number, without Date string formatting quirks. */
function dayString(t: number): string {
    const d = new Date(dayIndex(t) * DAY * 1000);
    return `${String(d.getUTCFullYear()).padStart(4, "0")}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * The server's Album Places rules (apps/api/src/lib/places/trips.ts) on the
 * device, with days taken as UTC days of `taken_at`:
 *   - A new trip starts after a gap of more than 2 calendar days, or more than
 *     31 days past the trip's first day.
 *   - A place is the nearest town (nearestPlace), else countryAt's country,
 *     else unnamed.
 *   - title_places: the first 3 named places in order of first appearance.
 * Newest trip first. The input order does not matter.
 */
export function deviceTrips(items: DeviceTripItem[], idx: PlaceIndex): DeviceTrip[] {
    const sorted = [...items].sort((a, b) => a.taken_at - b.taken_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    // Answers per ~100 m square for this call, the same key trips.ts memoises by.
    const memo = new Map<string, { key: string; name: string }>();
    const resolve = (lat: number, lng: number): { key: string; name: string } => {
        const k = `${Math.round(lat * 1e3)},${Math.round(lng * 1e3)}`;
        const hit = memo.get(k);
        if (hit) return hit;
        let p: { key: string; name: string };
        const town = idx.nearestPlace(lat, lng);
        if (town) p = { key: `${town.countryCode}:${town.name}`, name: town.name };
        else {
            const c = idx.countryAt(lat, lng);
            p = c ? { key: c.countryCode, name: c.country } : { key: UNNAMED_KEY, name: "" };
        }
        memo.set(k, p);
        return p;
    };

    const build = (run: DeviceTripItem[]): DeviceTrip => {
        const seen = new Map<string, string>();
        for (const it of run) {
            const p = resolve(it.lat, it.lng);
            if (!seen.has(p.key)) seen.set(p.key, p.name);
        }
        const named: string[] = [];
        for (const [key, name] of seen) if (key !== UNNAMED_KEY) named.push(name);
        const title = named.slice(0, TITLE_PLACES);
        // The server titles an all-unnamed trip with the unnamed place itself,
        // so that place counts as shown and extra_places matches its count.
        const shown = named.length > 0 ? title.length : Math.min(seen.size, TITLE_PLACES);
        const first = run[0];
        const last = run[run.length - 1];
        return {
            id: `${first.taken_at}-${last.taken_at}`,
            from: first.taken_at,
            to: last.taken_at,
            from_day: dayString(first.taken_at),
            to_day: dayString(last.taken_at),
            title_places: title,
            extra_places: seen.size - shown,
            count: run.length,
            cover: first.id,
            items: run.map((i) => i.id),
        };
    };

    const trips: DeviceTrip[] = [];
    let run: DeviceTripItem[] = [];
    for (const it of sorted) {
        const prev = run[run.length - 1];
        const day = dayIndex(it.taken_at);
        if (prev && (day - dayIndex(prev.taken_at) > TRIP_GAP_DAYS || day - dayIndex(run[0].taken_at) > TRIP_MAX_DAYS)) {
            trips.push(build(run));
            run = [];
        }
        run.push(it);
    }
    if (run.length) trips.push(build(run));
    return trips.reverse();
}
