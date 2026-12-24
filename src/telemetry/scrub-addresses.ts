/**
 * Takes the query and the fragment out of every address in an error report or
 * a performance trace before it leaves a client. A query is what somebody
 * typed into the search box, a share token or a signature; a fragment can be
 * the key of a Vault link. The path stays, it says which screen or endpoint it
 * was.
 *
 * Addresses sit in many fields (the page, requests, navigation steps, names of
 * spans, messages) and SDK updates add more, so the whole report is walked
 * instead of a list of fields.
 *
 * No imports and no platform APIs: the apps carry a copy of this file, see
 * scripts/gen-scrub-addresses.mjs.
 */

export interface ScrubOptions {
  /**
   * For the desktop app, whose screens live after the "#": the screen stays
   * ("#/search"), without its query.
   */
  hashRoutes?: boolean;
  /** How deep to look. What lies deeper is left out of the report. */
  depth?: number;
}

/** Fields that hold a query or a fragment and nothing else. */
const QUERY_FIELDS = new Set(["query_string", "http.query", "http.fragment", "url.query", "url.fragment"]);

/** Our own source lines around a stack frame, and what the SDK keeps for itself and never sends. */
const UNTOUCHED_FIELDS = new Set(["pre_context", "context_line", "post_context", "sdkProcessingMetadata"]);

/** Fields written as sentences: what follows the address is kept. */
const SENTENCE_FIELDS = new Set(["message", "value", "formatted", "stack"]);

/**
 * What React writes into its production errors, with the only useful detail in
 * the arguments: which object was rendered, what kind of mismatch it was.
 * Nobody visited it. Only what React's own encoding leaves is let through, and
 * no argument that holds an address with a query or a fragment itself.
 */
const REACT_ERROR =
  /^[(['"]*https:\/\/react\.dev\/errors\/\d+\?args\[\]=(?:(?!%3F|%23)[\w.!~*'()%-])*(?:&args\[\]=(?:(?!%3F|%23)[\w.!~*'()%-])*)*[\],;:]*$/i;

/**
 * `report` without the query and the fragment of any address in it. A copy
 * where something had to go, because the SDK still holds on to the parts of
 * the original; the same object when there was nothing.
 */
export function scrubAddresses<T>(report: T, { hashRoutes = false, depth = 20 }: ScrubOptions = {}): T {
  const open = new Set<object>();

  const walk = (value: unknown, field: string, left: number): unknown => {
    if (typeof value === "string") return scrubText(value, SENTENCE_FIELDS.has(field), hashRoutes);
    if (typeof value !== "object" || value === null) return value;
    const isList = Array.isArray(value);
    const isError = value instanceof Error;
    // Anything but plain data (the bytes of an attachment, a date) holds no address.
    if (!isList && !isError && Object.prototype.toString.call(value) !== "[object Object]") return value;
    if (left < 0 || open.has(value)) return isList ? "[Array]" : "[Object]";

    open.add(value);
    // An error that was logged: a copy would miss these three, they are not enumerable.
    const source = (
      isError ? { ...value, name: value.name, message: value.message, stack: value.stack } : value
    ) as Record<string, unknown>;
    let copy: Record<string, unknown> | null = null;
    const edit = (): Record<string, unknown> =>
      (copy ??= (isList ? [...(value as unknown[])] : { ...source }) as Record<string, unknown>);
    for (const key of Object.keys(source)) {
      if (UNTOUCHED_FIELDS.has(key)) continue;
      if (QUERY_FIELDS.has(key)) {
        delete edit()[key];
        continue;
      }
      const clean = walk(source[key], isList ? field : key, left - 1);
      if (clean !== source[key]) edit()[key] = clean;
    }
    open.delete(value);
    return copy ?? value;
  };

  return walk(report, "", depth) as T;
}

function scrubText(text: string, isSentence: boolean, hashRoutes: boolean): string {
  if (!/[?#]/.test(text)) return text;
  if (!isSentence) {
    // One address and nothing else, maybe after a method ("GET /api/search?q=a b"):
    // everything after the path goes, whatever is in it.
    const [, method = "", word = ""] = /^([A-Z]+ )?(\S*)/.exec(text) ?? [];
    const at = queryStart(word);
    if (at >= 0) {
      const path = word.slice(0, at);
      return method + path + screenIn(path, text.slice(method.length + at), hashRoutes);
    }
  }
  // An encoded address has no spaces, but it can hold an apostrophe or a bracket.
  return text.replace(/[^\s"<>`]+/g, (word) => {
    const at = queryStart(word);
    if (at < 0) return word;
    const path = word.slice(0, at);
    return path + screenIn(path, word.slice(at), hashRoutes);
  });
}

/**
 * Where the query or the fragment of an address begins in `word`, or -1. Not
 * every "?" and "#" is one: they also end a question, number an invoice and
 * stand for a value in SQL. So it takes a name and a "=" ("?q=..."), or a "/"
 * in front of it.
 */
function queryStart(word: string): number {
  if (REACT_ERROR.test(word)) return -1;
  const found = [word.search(/[?#][\w.~%[\]-]+=/)];
  const slash = word.indexOf("/");
  // The character in front must not be "(", which is a group in a pattern: "/(?=a)b/".
  const afterSlash = slash < 0 ? -1 : word.slice(slash).search(/[^(][?#][^.,;:!?)\]}'"]/);
  if (afterSlash >= 0) found.push(slash + afterSlash + 1);
  if (/^[(['"]*#\//.test(word)) found.push(word.indexOf("#"));
  return found.reduce((first, at) => (at >= 0 && (first < 0 || at < first) ? at : first), -1);
}

/** The desktop screen in what is cut off, as "#/search"; nothing for a site on the web. */
function screenIn(path: string, rest: string, hashRoutes: boolean): string {
  if (!hashRoutes || /https?:\/\/(?!(?:localhost|127\.0\.0\.1)[:/])/i.test(path)) return "";
  const at = rest.indexOf("#/");
  return at < 0 ? "" : `#${rest.slice(at + 1).split(/[?#]/, 1)[0]}`;
}
