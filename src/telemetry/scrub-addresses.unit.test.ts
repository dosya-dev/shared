import { describe, expect, it } from "vitest";
import { scrubAddresses } from "./scrub-addresses";

/** One field of a report, and what is left of it. */
const field = (text: string, options?: Parameters<typeof scrubAddresses>[1]) =>
  scrubAddresses({ data: { url: text } }, options).data.url;
/** The same for a sentence, where the words after an address stay. */
const sentence = (text: string) => scrubAddresses({ message: text }).message;

describe("an address in a field of its own", () => {
  it.each([
    ["https://app.dosya.dev/search?q=passport%20scan", "https://app.dosya.dev/search"],
    ["https://app.dosya.dev/search?q=passport%20scan#results", "https://app.dosya.dev/search"],
    ["https://app.dosya.dev/vault/link#key=abc", "https://app.dosya.dev/vault/link"],
    ["https://app.dosya.dev/vault/link#/k3y+base64/", "https://app.dosya.dev/vault/link"],
    ["/api/search?workspace_id=ws1&q=passport", "/api/search"],
    ["/api/files?name=kaya's%20(old)%20passport!", "/api/files"],
    ["/api/search?q=passport scan from 2019", "/api/search"],
    ["GET /api/search?q=passport scan", "GET /api/search"],
    ["GET https://api.dosya.dev/api/search?q=passport", "GET https://api.dosya.dev/api/search"],
    ["search?q=passport", "search"],
    ["?q=passport&page=2", ""],
    ["#access_token=abc", ""],
    ["/search?ğ=1", "/search"],
    ["/search?%C4%9F=1", "/search"],
    ["/search?=passport", "/search"],
    ["https://bucket.example.com/a/b%3Fc.jpg?X-Amz-Signature=abc", "https://bucket.example.com/a/b%3Fc.jpg"],
    ["blob:https://app.dosya.dev/9f-1?x=1", "blob:https://app.dosya.dev/9f-1"],
    ["dosya://open?path=/secret", "dosya://open"],
  ])("%s", (before, after) => {
    expect(field(before)).toBe(after);
  });
});

describe("an address in a sentence", () => {
  it.each([
    ["Failed to fetch https://api.dosya.dev/api/search?q=passport%20scan", "Failed to fetch https://api.dosya.dev/api/search"],
    ["https://api.dosya.dev/api/search?q=passport answered 500", "https://api.dosya.dev/api/search answered 500"],
    ["GET /api/files?name=kaya's%20passport failed with 503", "GET /api/files failed with 503"],
    ['{"url":"https://api.dosya.dev/x?q=passport","status":500}', '{"url":"https://api.dosya.dev/x","status":500}'],
    ["two: /a?x=1 and /b#y=2, done", "two: /a and /b done"],
    ["<a href=\"/folder?name=passport\">", "<a href=\"/folder\">"],
    ["first line /a?x=passport\nsecond line /b?y=passport", "first line /a\nsecond line /b"],
    ["at url(/fonts/a.woff2?v=3) in", "at url(/fonts/a.woff2 in"],
  ])("%s", (before, after) => {
    expect(sentence(before)).toBe(after);
  });
});

describe("text that only looks a little like it", () => {
  it.each([
    "Are you sure? Yes or no?",
    "Is this and/or that?",
    "What?/why",
    "?",
    "#",
    "Invoice #12 of 3/4",
    "UPDATE files SET deleted_at = ? WHERE id = ? AND a/b > ?",
    "SELECT * FROM files WHERE id=?1,name=?2",
    "INSERT INTO files VALUES (?,?,?)",
    "Cannot read properties of undefined (evaluating 'e.data?.name')",
    "Invalid regular expression: /(?=a)b/",
    "C# and F#",
    "/api/files",
    "https://app.dosya.dev/folder/fld_1",
    "Object.<anonymous>",
    "",
  ])("%s", (text) => {
    expect(field(text)).toBe(text);
    expect(sentence(text)).toBe(text);
  });
});

describe("the address React writes into its production errors", () => {
  const REST = " for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";

  it.each([
    `Minified React error #31; visit https://react.dev/errors/31?args[]=object%20with%20keys%20%7Bid%2C%20name%7D&args[]=${REST}`,
    `Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]=${REST}`,
    `Uncaught Error: Minified React error #130; visit https://react.dev/errors/130?args[]=undefined&args[]=${REST}\n    at https://app.dosya.dev/assets/a.js:1:2`,
    "https://react.dev/errors/31?args[]=object%20with%20keys%20%7Bid%7D",
    "(https://react.dev/errors/31?args[]=it's%20(a)%20list!).",
  ])("keeps its arguments: %s", (text) => {
    expect(sentence(text)).toBe(text);
    expect(field(text)).toBe(text);
    expect(scrubAddresses({ message: text }, { hashRoutes: true }).message).toBe(text);
  });

  it.each([
    // Not React's address, or more in it than React writes.
    ["https://react.dev/search?q=passport", "https://react.dev/search"],
    ["https://react.dev/errors/31?q=passport", "https://react.dev/errors/31"],
    ["https://react.dev/errors/31?args[]=a&q=passport", "https://react.dev/errors/31"],
    ["https://react.dev/errors/31?args[]=a#passport", "https://react.dev/errors/31"],
    ["https://react.dev/errors/31?args[]=https://app.dosya.dev/search?q=passport", "https://react.dev/errors/31"],
    ["https://react.dev/errors/31?args[]=https%3A%2F%2Fapp.dosya.dev%2Fsearch%3Fq%3Dpassport", "https://react.dev/errors/31"],
    ["https://react.dev/errors/31?args[]=https%3A%2F%2Fapp.dosya.dev%2Fvault%23passport", "https://react.dev/errors/31"],
    ["https://react.dev.example.com/errors/31?args[]=passport", "https://react.dev.example.com/errors/31"],
    ["https://app.dosya.dev/r?to=https://react.dev/errors/31?args[]=passport", "https://app.dosya.dev/r"],
    ["https://app.dosya.dev/errors/31?args[]=passport", "https://app.dosya.dev/errors/31"],
  ])("lets nothing else through: %s", (before, after) => {
    expect(field(before)).toBe(after);
    expect(sentence(`visit ${before} now`)).toBe(`visit ${after} now`);
  });

  it("cleans another address in the same text", () => {
    const react = "https://react.dev/errors/31?args[]=x";
    expect(sentence(`${react} on /search?q=passport`)).toBe(`${react} on /search`);
    expect(field(`${react} on /search?q=passport`)).toBe(`${react} on /search`);
  });
});

describe("a whole report", () => {
  it("is cleaned at every depth and loses the fields that are only a query", () => {
    const report = {
      type: "transaction",
      transaction: "/search",
      request: { url: "https://app.dosya.dev/search?q=passport", query_string: "q=passport", headers: { Referer: "https://app.dosya.dev/?ref=passport" } },
      contexts: { trace: { data: { "url.full": "https://app.dosya.dev/search?q=passport", "url.query": "q=passport", "url.fragment": "passport" } } },
      spans: [{ description: "GET https://api.dosya.dev/api/search?q=passport", data: { "http.query": "?q=passport", "http.fragment": "#passport", "http.url": "https://api.dosya.dev/api/search?q=passport", "http.response.status_code": 200 } }],
      breadcrumbs: [{ category: "navigation", data: { from: "/search?q=passport", to: "/folder/fld_1#passport" } }, { category: "console", message: "x", data: { arguments: ["/a?b=passport", { deep: { url: "/c?d=passport" } }] } }],
    };
    const clean = scrubAddresses(report);
    expect(JSON.stringify(clean)).not.toContain("passport");
    expect(clean).toEqual({
      type: "transaction",
      transaction: "/search",
      request: { url: "https://app.dosya.dev/search", headers: { Referer: "https://app.dosya.dev/" } },
      contexts: { trace: { data: { "url.full": "https://app.dosya.dev/search" } } },
      spans: [{ description: "GET https://api.dosya.dev/api/search", data: { "http.url": "https://api.dosya.dev/api/search", "http.response.status_code": 200 } }],
      breadcrumbs: [{ category: "navigation", data: { from: "/search", to: "/folder/fld_1" } }, { category: "console", message: "x", data: { arguments: ["/a", { deep: { url: "/c" } }] } }],
    });
  });

  it("is not changed itself: the SDK still holds parts of it", () => {
    const crumb = { data: { url: "/a?b=1" } };
    const report = { breadcrumbs: [crumb], tags: { a: "b" } };
    const clean = scrubAddresses(report);
    expect(crumb.data.url).toBe("/a?b=1");
    expect(clean.breadcrumbs[0]!.data.url).toBe("/a");
    expect(clean.tags).toBe(report.tags);
  });

  it("comes back as it is when there is nothing to take out", () => {
    const report = { message: "boom", user: { id: "usr_1" }, exception: { values: [{ value: "x" }] }, level: "error" };
    expect(scrubAddresses(report)).toBe(report);
    expect(scrubAddresses(null)).toBe(null);
    expect(scrubAddresses(undefined)).toBe(undefined);
    expect(scrubAddresses(7)).toBe(7);
  });

  it("leaves our own source lines and the SDK's own notes alone", () => {
    const report = {
      sdkProcessingMetadata: { scope: { url: "/a?b=1" } },
      exception: { values: [{ stacktrace: { frames: [{ filename: "app:///main.js?v=2", context_line: "fetch(`/api/search?q=${q}`)", pre_context: ["a?b=c"], post_context: ["d#e=f"] }] } }] },
    };
    const clean = scrubAddresses(report);
    expect(clean.sdkProcessingMetadata).toBe(report.sdkProcessingMetadata);
    expect(clean.exception.values[0]!.stacktrace.frames[0]).toEqual({ filename: "app:///main.js", context_line: "fetch(`/api/search?q=${q}`)", pre_context: ["a?b=c"], post_context: ["d#e=f"] });
  });

  it("survives a report that contains itself, and leaves out what lies too deep", () => {
    const loop: Record<string, unknown> = { url: "/a?b=passport" };
    loop.self = loop;
    loop.list = [loop];
    expect(scrubAddresses(loop)).toEqual({ url: "/a", self: "[Object]", list: ["[Object]"] });

    const deep = { a: { b: { c: { url: "/a?b=passport" } }, d: ["/e?f=passport", ["/g?h=passport"]] } };
    expect(scrubAddresses(deep, { depth: 2 })).toEqual({ a: { b: { c: "[Object]" }, d: ["/e", "[Array]"] } });
  });

  it("keeps the same object in two places", () => {
    const shared = { url: "/a?b=1" };
    expect(scrubAddresses({ one: shared, two: shared })).toEqual({ one: { url: "/a" }, two: { url: "/a" } });
  });

  it("cleans an error that was logged, in the plain form it is sent in", () => {
    const error = Object.assign(new TypeError("GET /api/search?q=passport failed"), { url: "/api/search?q=passport", status: 500 });
    const clean = scrubAddresses({ arguments: ["could not load", error] }).arguments[1] as unknown as Record<string, unknown>;
    expect(clean).toMatchObject({ name: "TypeError", message: "GET /api/search failed", url: "/api/search", status: 500 });
    expect(clean.stack).toMatch(/^TypeError: GET \/api\/search failed\n\s+at /);
    expect(clean.stack).not.toContain("passport");
    expect(error.message).toBe("GET /api/search?q=passport failed");

    const harmless = new Error("boom");
    const report = { arguments: [harmless] };
    expect(scrubAddresses(report)).toBe(report);
  });

  it("leaves binary parts alone", () => {
    const bytes = new Uint8Array([63, 113, 61]);
    const date = new Date(0);
    expect(scrubAddresses({ bytes, date })).toEqual({ bytes, date });
  });

  it("is quick with long hostile text", () => {
    const started = Date.now();
    for (const text of ["a.".repeat(200_000) + "?", "/".repeat(400_000) + "?", "?#".repeat(200_000), "GET ".repeat(100_000) + "?", "/a?".repeat(130_000), "https://".repeat(50_000) + "#", "https://react.dev/errors/1?args[]=" + "&args[]=a".repeat(60_000) + "?"]) {
      field(text);
      sentence(text);
      field(text, { hashRoutes: true });
    }
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("screens that live after the number sign", () => {
  const desktop = { hashRoutes: true };

  it.each([
    ["app://bundle/index.html#/search?q=passport%20scan", "app://bundle/index.html#/search"],
    ["app:///index.html#/folder/fld_1", "app:///index.html#/folder/fld_1"],
    ["app://bundle/index.html?window=mini#/search?q=passport", "app://bundle/index.html#/search"],
    ["app://bundle/index.html#/search#passport", "app://bundle/index.html#/search"],
    ["http://localhost:5173/#/search?q=passport", "http://localhost:5173/#/search"],
    ["/index.html#/search?q=passport", "/index.html#/search"],
    ["#/search?q=passport", "#/search"],
    ["app://bundle/index.html#passport", "app://bundle/index.html"],
    // Somebody else's address: what follows the "#" is not one of our screens.
    ["https://app.dosya.dev/vault/link#/k3y", "https://app.dosya.dev/vault/link"],
    ["https://localhost.example.com/#/k3y", "https://localhost.example.com/"],
  ])("%s", (before, after) => {
    expect(field(before, desktop)).toBe(after);
    expect(scrubAddresses({ message: `Opened ${before} now` }, desktop).message).toBe(`Opened ${after} now`);
  });
});
