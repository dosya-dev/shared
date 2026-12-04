import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EU_REGIONS, REGION_CITIES, regionCity } from "./regions";
import * as web from "../../../apps/web/src/lib/region-cities";

const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

describe("REGION_CITIES", () => {
  it("names the same 46 cities as the regions table", () => {
    const sql = read("apps/api/migrations/0037_regions_table.sql");
    const rows = [...sql.matchAll(/VALUES \('([^']+)', '([^']+)'/g)].map((m) => [m[1], m[2]]);
    expect(rows).toHaveLength(46);
    expect(Object.fromEntries(rows)).toEqual(REGION_CITIES);
  });

  it("marks exactly the locations the API places in the EU jurisdiction", () => {
    const src = read("apps/api/src/lib/workspace-do/location.ts");
    const eu = [...src.matchAll(/row\("([^"]+)", "[^"]+", EU, "eu"\)/g)].map((m) => m[1]);
    expect(new Set(eu)).toEqual(EU_REGIONS);
    expect(EU_REGIONS.has("eu-west-1")).toBe(false);
    expect(EU_REGIONS.has("eu-central-1")).toBe(false);
  });

  it("matches the web app's copy", () => {
    expect(web.REGION_CITIES).toEqual(REGION_CITIES);
    expect(web.EU_REGIONS).toEqual(EU_REGIONS);
  });
});

describe("regionCity", () => {
  it("names a known code", () => {
    expect(regionCity("eu-central-2")).toBe("Frankfurt");
    expect(web.regionCity("eu-central-2")).toBe("Frankfurt");
  });

  it("reads Object.prototype names as unknown, not as inherited values", () => {
    for (const code of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
      expect(regionCity(code), code).toBeUndefined();
      expect(web.regionCity(code), `web ${code}`).toBeUndefined();
    }
  });
});
