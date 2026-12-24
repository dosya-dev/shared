import { describe, it, expect } from "vitest";
import {
    CITIES_BIN_MAGIC, createPlaceIndex, decodeCitiesBin, deviceTrips, encodeCitiesBin, haversineKm,
    type CityColumns, type DeviceTripItem,
} from "./core";

const tier = (t: number) => String.fromCharCode(48 + t);

/**
 * Five towns:
 *   0 Bigcity  (TR) 40.00, 30.00  a 1M+ city
 *   1 Üsküdar  (TR) 40.05, 30.00  ~5.6 km from Bigcity
 *   2 Oldtown  (JP) 10.00, 10.00  populous
 *   3 東京      (JP) 10.01, 10.00  small, 1.1 km north of Oldtown
 *   4 Farville (BR) -20.0, -50.0  alone
 */
function fixture(): CityColumns {
    return {
        count: 5,
        names: ["Bigcity", "Üsküdar", "Oldtown", "東京", "Farville"],
        coords: Int32Array.from([400000, 300000, 400500, 300000, 100000, 100000, 100100, 100000, -200000, -500000]),
        countryCodes: "TRTRJPJPBR",
        popTiers: tier(40) + tier(30) + tier(30) + tier(10) + tier(12),
        bigCities: [0],
        countries: { TR: "Turkey", JP: "Japan", BR: "Brazil" },
    };
}

describe("cities.bin", () => {
    it("round-trips the columns, non-ASCII names included", () => {
        const c = fixture();
        const bytes = encodeCitiesBin(c);
        expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe(CITIES_BIN_MAGIC);
        const back = decodeCitiesBin(bytes);
        expect(back.count).toBe(5);
        expect(back.names).toEqual(c.names);
        expect(Array.from(back.coords)).toEqual(Array.from(c.coords));
        expect(back.countryCodes).toBe(c.countryCodes);
        expect(back.popTiers).toBe(c.popTiers);
        expect(back.bigCities).toEqual([0]);
        expect(back.countries).toEqual(c.countries);
    });

    it("decodes from a view into a larger buffer", () => {
        const bytes = encodeCitiesBin(fixture());
        const padded = new Uint8Array(bytes.length + 7);
        padded.set(bytes, 3);
        expect(decodeCitiesBin(padded.subarray(3, 3 + bytes.length)).names[3]).toBe("東京");
    });

    it("keeps a name outside the BMP", () => {
        const c = { ...fixture(), names: ["Bigcity", "𠮷野家", "Oldtown", "東京", "Farville"] };
        expect(decodeCitiesBin(encodeCitiesBin(c)).names[1]).toBe("𠮷野家");
    });

    it("throws on a wrong magic", () => {
        const bytes = encodeCitiesBin(fixture());
        bytes[0] = 0x58;
        expect(() => decodeCitiesBin(bytes)).toThrow("cities.bin: bad magic");
    });

    it("throws on a cut buffer", () => {
        const bytes = encodeCitiesBin(fixture());
        expect(() => decodeCitiesBin(bytes.subarray(0, bytes.length - 1))).toThrow("cities.bin: truncated");
        expect(() => decodeCitiesBin(bytes.subarray(0, 10))).toThrow("cities.bin: truncated");
        expect(() => decodeCitiesBin(bytes.subarray(0, 2))).toThrow("cities.bin: truncated");
    });

    it("throws when the names do not match the count", () => {
        const short = encodeCitiesBin({ ...fixture(), names: ["Bigcity", "Üsküdar", "Oldtown", "東京"] });
        expect(() => decodeCitiesBin(short)).toThrow("cities.bin: truncated");
        const long = encodeCitiesBin({ ...fixture(), names: ["a", "b", "c", "d", "e", "f"] });
        expect(() => decodeCitiesBin(long)).toThrow("cities.bin: truncated");
    });

    it("throws when a big-city index is out of range", () => {
        expect(() => decodeCitiesBin(encodeCitiesBin({ ...fixture(), bigCities: [0, 5] }))).toThrow("cities.bin: truncated");
        expect(decodeCitiesBin(encodeCitiesBin({ ...fixture(), bigCities: [0, 4] })).bigCities).toEqual([0, 4]);
    });
});

describe("createPlaceIndex", () => {
    const idx = createPlaceIndex(decodeCitiesBin(encodeCitiesBin(fixture())));

    it("rule 0: a big city within 20 km wins over a nearer district", () => {
        expect(idx.nearestPlace(40.05, 30.0)).toEqual({ name: "Bigcity", countryCode: "TR", country: "Turkey" });
    });

    it("rule 1: the most populous town within 3 km wins over a nearer small one", () => {
        expect(idx.nearestPlace(10.012, 10.0)?.name).toBe("Oldtown");
    });

    it("rule 2: otherwise the nearest town within 25 km", () => {
        expect(idx.nearestPlace(-20.1, -50.0)?.name).toBe("Farville");
        // 東京 alone is nearest when Oldtown is beyond 3 km and no rule-1 town exists.
        expect(idx.nearestPlace(10.05, 10.0)?.name).toBe("東京");
    });

    it("rule 3: no town beyond 25 km, but the country within 150 km", () => {
        expect(idx.nearestPlace(-20.5, -50.0)).toBeNull();
        expect(idx.countryAt(-20.5, -50.0)).toEqual({ countryCode: "BR", country: "Brazil" });
        expect(idx.nearestPlace(0, 0)).toBeNull();
        expect(idx.countryAt(0, 0)).toBeNull();
    });

    it("finds a place at the edge of the distance, where the circle is widest", () => {
        const one = (lat: number, lon: number) => createPlaceIndex({
            ...fixture(), count: 1, coords: Int32Array.from([Math.round(lat * 1e4), Math.round(lon * 1e4)]),
            popTiers: "4", countryCodes: "NO", names: ["Edge"], bigCities: [],
        } as CityColumns);
        // 149.9 km away, a little north of the parallel, and just past a whole degree.
        expect(haversineKm(60, 0.304, 60.0275, 3.0005)).toBeLessThan(150);
        expect(one(60.0275, 3.0005).countryAt(60, 0.304)?.countryCode).toBe("NO");
        // Across the pole.
        expect(one(89.7, 179.5).countryAt(89.7, 0)?.countryCode).toBe("NO");
        expect(one(-89.5, 100).countryAt(-89.5, -80)?.countryCode).toBe("NO");
    });

    it("ignores impossible coordinates", () => {
        expect(idx.nearestPlace(Number.NaN, 0)).toBeNull();
        expect(idx.nearestPlace(91, 0)).toBeNull();
        expect(idx.countryAt(0, 181)).toBeNull();
        expect(idx.nearestTownIndex(91, 0)).toBe(-1);
    });

    it("answers townAt, townCount and townTier", () => {
        expect(idx.townCount()).toBe(5);
        expect(idx.townAt(3)).toEqual({ name: "東京", countryCode: "JP", country: "Japan", lat: 10.01, lon: 10 });
        expect(idx.townAt(5)).toBeNull();
        expect(idx.townAt(-1)).toBeNull();
        expect(idx.townAt(1.5)).toBeNull();
        expect(idx.townTier(0)).toBe(40);
    });

    it("haversineKm measures Istanbul to Ankara at about 350 km", () => {
        const d = haversineKm(41.0082, 28.9784, 39.9334, 32.8597);
        expect(d).toBeGreaterThan(340);
        expect(d).toBeLessThan(360);
    });
});

/**
 * A border along the 20th degree of longitude, AA to the west and BB to the
 * east (0.01 degrees are about 1.1 km):
 *   0 Metropolis   (BB)   0, 20.08  a 1M+ city
 *   1 Riverside    (AA)   0, 19.95  a town 14 km west of it
 *   2 Enclave      (CC)   0, 20.10  a tiny state inside Metropolis
 *   3 Greatbridge  (BB)  10, 20.01  larger than its twin town
 *   4 Littlebridge (AA)  10, 19.99  2.2 km west of it
 *   5 Hamlet       (AA) -10, 19.95  a few hundred people
 *   6 Market       (BB) -10, 20.05  11 km east of it
 */
function borderFixture(): CityColumns {
    return {
        count: 7,
        names: ["Metropolis", "Riverside", "Enclave", "Greatbridge", "Littlebridge", "Hamlet", "Market"],
        coords: Int32Array.from([
            0, 200800, 0, 199500, 0, 201000, 100000, 200100, 100000, 199900, -100000, 199500, -100000, 200500,
        ]),
        countryCodes: "BBAACCBBAAAABB",
        popTiers: tier(44) + tier(20) + tier(0) + tier(26) + tier(18) + tier(0) + tier(18),
        bigCities: [0],
        countries: { AA: "Aland", BB: "Bland", CC: "Cland" },
    };
}

describe("createPlaceIndex near a border", () => {
    const idx = createPlaceIndex(decodeCitiesBin(encodeCitiesBin(borderFixture())));
    const at = (lat: number, lon: number) => idx.nearestPlace(lat, lon)?.name;

    it("a photo in a town is not in the 1M+ city across the border", () => {
        expect(idx.nearestPlace(0, 19.95)).toEqual({ name: "Riverside", countryCode: "AA", country: "Aland" });
        expect(at(0, 19.99)).toBe("Riverside");
    });

    it("the 1M+ city reaches further than its centre: the suburb facing the border is still its own", () => {
        // 6.7 km from Riverside's centre, 7.8 km from Metropolis's.
        expect(at(0, 20.01)).toBe("Metropolis");
    });

    it("a tiny state inside a 1M+ city does not take the city's photos", () => {
        expect(at(0, 20.1)).toBe("Metropolis");
        expect(at(0, 20.12)).toBe("Metropolis");
    });

    it("the smaller of two twin towns keeps its photos, and so does the larger", () => {
        expect(at(10, 19.99)).toBe("Littlebridge");
        expect(at(10, 19.998)).toBe("Littlebridge");
        expect(at(10, 20.002)).toBe("Greatbridge");
        expect(at(10, 20.01)).toBe("Greatbridge");
    });

    it("a hamlet far from any 1M+ city keeps its photos although the next town is abroad", () => {
        expect(at(-10, 19.95)).toBe("Hamlet");
        expect(at(-10, 19.97)).toBe("Hamlet");
        expect(at(-10, 20.04)).toBe("Market");
    });

    it("the town is picked inside the country by the same rules as before", () => {
        const c = borderFixture();
        // Two more towns on the AA side of the bridge: Oldbridge is larger than
        // Littlebridge, and Farbridge larger still but more than 3 km away.
        const more: CityColumns = {
            ...c,
            count: 9,
            names: [...c.names, "Oldbridge", "Farbridge"],
            coords: Int32Array.from([...c.coords, 100000, 199750, 100000, 199500]),
            countryCodes: `${c.countryCodes}AAAA`,
            popTiers: c.popTiers + tier(22) + tier(25),
        };
        const wide = createPlaceIndex(more);
        expect(wide.nearestPlace(10, 19.99)?.name).toBe("Oldbridge");
        expect(wide.nearestPlace(10, 20.01)?.name).toBe("Greatbridge");
    });

    it("a 1M+ city that the list gives no size is never skipped", () => {
        const c = borderFixture();
        const odd = createPlaceIndex({ ...c, popTiers: tier(0) + c.popTiers.slice(1) });
        expect(odd.nearestPlace(0, 20.08)?.name).toBe("Metropolis");
    });
});

describe("deviceTrips", () => {
    const idx = createPlaceIndex(fixture());
    const at = (y: number, m: number, d: number, h = 12) => Date.UTC(y, m - 1, d, h) / 1000;
    const BIG = { lat: 40.0, lng: 30.0 };
    const OLD = { lat: 10.0, lng: 10.0 };
    const FAR = { lat: -20.0, lng: -50.0 };
    const BR_COUNTRY = { lat: -20.5, lng: -50.0 };
    const SEA = { lat: 0, lng: 0 };
    const item = (id: string, taken_at: number, p: { lat: number; lng: number }): DeviceTripItem => ({ id, taken_at, ...p });

    it("12 Jul then 14 Jul is one trip; 12 Jul then 15 Jul is two, newest first", () => {
        const one = deviceTrips([item("a", at(2026, 7, 12, 1), BIG), item("b", at(2026, 7, 14, 23), BIG)], idx);
        expect(one).toHaveLength(1);
        expect(one[0]).toEqual({
            id: `${at(2026, 7, 12, 1)}-${at(2026, 7, 14, 23)}`,
            from: at(2026, 7, 12, 1), to: at(2026, 7, 14, 23), from_day: "2026-07-12", to_day: "2026-07-14",
            title_places: ["Bigcity"], extra_places: 0, count: 2, cover: "a", items: ["a", "b"],
        });
        const two = deviceTrips([item("a", at(2026, 7, 12), BIG), item("b", at(2026, 7, 15), BIG)], idx);
        expect(two.map((t) => t.items)).toEqual([["b"], ["a"]]);
    });

    it("a trip runs at most 31 days past its first day", () => {
        const daily: DeviceTripItem[] = [];
        for (let d = 0; d <= 32; d++) daily.push(item(`d${d}`, at(2026, 7, 1) + d * 86_400, BIG));
        const trips = deviceTrips(daily, idx);
        expect(trips).toHaveLength(2);
        expect(trips[1].from_day).toBe("2026-07-01");
        expect(trips[1].to_day).toBe("2026-08-01");
        expect(trips[0].from_day).toBe("2026-08-02");
    });

    it("titles the first 3 named places in order of first appearance", () => {
        const items = [
            item("1", at(2026, 3, 1, 1), FAR),
            item("2", at(2026, 3, 1, 2), SEA),
            item("3", at(2026, 3, 1, 3), BIG),
            item("4", at(2026, 3, 1, 4), BIG),
            item("5", at(2026, 3, 1, 5), BIG),
            item("6", at(2026, 3, 1, 6), OLD),
            item("7", at(2026, 3, 1, 7), BR_COUNTRY),
        ];
        const [t] = deviceTrips(items, idx);
        expect(t.title_places).toEqual(["Farville", "Bigcity", "Oldtown"]);
        // Brazil (country only) and the unnamed sea point are left out.
        expect(t.extra_places).toBe(2);
        expect(t.cover).toBe("1");
    });

    it("gives title_places [] when every place is unnamed", () => {
        const [t] = deviceTrips([item("x", at(2026, 1, 1), SEA), item("y", at(2026, 1, 1, 13), { lat: 0.01, lng: 0.01 })], idx);
        expect(t.title_places).toEqual([]);
        expect(t.extra_places).toBe(0);
        expect(t.count).toBe(2);
    });

    it("returns the same trips whatever the input order", () => {
        const items: DeviceTripItem[] = [];
        for (let i = 0; i < 40; i++) items.push(item(`p${i}`, at(2026, 5, 1) + i * 3600 * 17, [BIG, OLD, FAR, SEA][i % 4]));
        const expected = deviceTrips(items, idx);
        let seed = 7;
        const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
        for (let k = 0; k < 5; k++) {
            const shuffled = [...items];
            for (let i = shuffled.length - 1; i > 0; i--) {
                const j = Math.floor(rnd() * (i + 1));
                [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
            }
            expect(deviceTrips(shuffled, idx)).toEqual(expected);
        }
    });

    it("returns [] for no items", () => {
        expect(deviceTrips([], idx)).toEqual([]);
    });
});
