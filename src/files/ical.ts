/**
 * Read an iCalendar (.ics) file into events a viewer can lay out.
 *
 * One reader for every surface that shows a calendar: the web app's file
 * viewer gets a generated copy (scripts/gen-preview-formats.mjs) and the share
 * page imports this file directly, so a Takeout calendar reads the same in
 * both places.
 *
 * It reads what a person looks at in a calendar app: VEVENTs with their
 * times, repeats (RRULE, RDATE, EXDATE and moved occurrences), place, notes,
 * organiser, guests and reminders. VTODO and VJOURNAL are only counted.
 * Custom VTIMEZONE blocks are not evaluated: a TZID is resolved as an IANA
 * zone (or a Windows zone name), which is what Google, Apple and Outlook
 * write in practice, and anything else is read as floating local time.
 *
 * Nothing here touches the DOM, so it runs the same in a page and in tests.
 */

// ── Types ──────────────────────────────────────────────────────────────────

/** A DATE or DATE-TIME as written, before any zone is applied. */
export interface IcalTime {
    y: number;
    /** 1-12 */
    mo: number;
    d: number;
    h: number;
    mi: number;
    s: number;
    /** VALUE=DATE: an all-day date with no time of day. */
    date: boolean;
    /** Written with a trailing Z. */
    utc: boolean;
    /** The resolved IANA zone, or null for UTC and floating times. */
    tz: string | null;
    /** The TZID exactly as the file wrote it, for display when it is not IANA. */
    tzRaw: string | null;
}

export type IcalWeekday = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";

export interface IcalRule {
    freq: "SECONDLY" | "MINUTELY" | "HOURLY" | "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
    interval: number;
    count: number | null;
    until: IcalTime | null;
    /** n is the ordinal (1 = first, -1 = last), 0 for "every". */
    byDay: { n: number; wd: IcalWeekday }[];
    byMonthDay: number[];
    /** 1-12 */
    byMonth: number[];
    bySetPos: number[];
    wkst: IcalWeekday;
    /** BYHOUR, BYWEEKNO, BYYEARDAY and friends: shapes this reader does not expand. */
    unsupported: boolean;
}

export type IcalPartStat = "accepted" | "declined" | "tentative" | "needs-action" | "delegated";

export interface IcalPerson {
    name: string | null;
    email: string | null;
    status: IcalPartStat | null;
    /** CHAIR, REQ-PARTICIPANT, OPT-PARTICIPANT, NON-PARTICIPANT */
    role: string | null;
}

export interface IcalEvent {
    uid: string | null;
    summary: string;
    description: string | null;
    location: string | null;
    url: string | null;
    status: "confirmed" | "tentative" | "cancelled" | null;
    start: IcalTime;
    end: IcalTime | null;
    /** DURATION in milliseconds, used when there is no DTEND. */
    durationMs: number | null;
    rule: IcalRule | null;
    rdates: IcalTime[];
    exdates: IcalTime[];
    /** Set on a moved or edited single occurrence of a repeating event. */
    recurrenceId: IcalTime | null;
    organizer: IcalPerson | null;
    attendees: IcalPerson[];
    /** Reminders as minutes before the start (0 = at the start). */
    alarms: number[];
    /** A video call link from X-GOOGLE-CONFERENCE or the event's text. */
    conference: string | null;
    /** [start, end) offsets of this VEVENT's lines in the source text. */
    source: [number, number];
}

export interface IcalCalendar {
    name: string | null;
    /** X-WR-TIMEZONE, the zone the calendar's owner works in. */
    timeZone: string | null;
    method: string | null;
    events: IcalEvent[];
    todoCount: number;
    journalCount: number;
}

/** One time an event happens, after repeats are expanded. */
export interface IcalOccurrence {
    event: IcalEvent;
    /**
     * Epoch ms. For an all-day occurrence this is UTC midnight of its first
     * day (all-day dates belong to no zone); read it with getUTC*.
     */
    start: number;
    /** Epoch ms, exclusive. All-day: UTC midnight after the last day. */
    end: number;
    allDay: boolean;
    /** Part of a repeating series (including an edited occurrence of one). */
    recurring: boolean;
    /** Stable within one expansion: uid (or index) plus the start. */
    key: string;
}

// ── Lines and properties ───────────────────────────────────────────────────

interface Prop {
    name: string;
    params: Record<string, string>;
    value: string;
    /** Offset of the line's first character in the source. */
    at: number;
}

/**
 * Split the source into properties, joining folded lines (a line that starts
 * with a space or tab continues the previous one). Offsets point into the
 * original text so a VEVENT's own lines can be cut out again.
 */
function eachProp(text: string, visit: (p: Prop) => void): void {
    const n = text.length;
    let i = 0;
    let cur = "";
    let curAt = -1;
    while (i <= n) {
        let j = text.indexOf("\n", i);
        if (j === -1) j = n;
        const end = j > i && text.charCodeAt(j - 1) === 13 ? j - 1 : j;
        const first = text.charCodeAt(i);
        if ((first === 32 || first === 9) && curAt !== -1) {
            cur += text.slice(i + 1, end);
        } else {
            if (curAt !== -1 && cur) {
                const p = parseProp(cur, curAt);
                if (p) visit(p);
            }
            cur = text.slice(i, end);
            curAt = i;
        }
        i = j + 1;
    }
    if (curAt !== -1 && cur) {
        const p = parseProp(cur, curAt);
        if (p) visit(p);
    }
}

const NO_PARAMS: Record<string, string> = Object.freeze({}) as Record<string, string>;

function parseProp(line: string, at: number): Prop | null {
    // The name and parameters end at the first colon outside double quotes.
    // Most lines have no parameters and no quotes, so look for that first.
    const colon0 = line.indexOf(":");
    if (colon0 <= 0) return null;
    const semi0 = line.indexOf(";");
    if (semi0 === -1 || semi0 > colon0) {
        return { name: line.slice(0, colon0).trim().toUpperCase(), params: NO_PARAMS, value: line.slice(colon0 + 1), at };
    }
    let quoted = false;
    let colon = -1;
    for (let k = 0; k < line.length; k++) {
        const c = line.charCodeAt(k);
        if (c === 34) quoted = !quoted;
        else if (c === 58 && !quoted) { colon = k; break; }
    }
    if (colon <= 0) return null;
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const parts: string[] = [];
    let from = 0;
    let buf = "";
    quoted = false;
    for (let k = 0; k < head.length; k++) {
        const c = head.charCodeAt(k);
        if (c === 34) { buf += head.slice(from, k); from = k + 1; quoted = !quoted; continue; }
        if (c === 59 && !quoted) { parts.push(buf + head.slice(from, k)); buf = ""; from = k + 1; }
    }
    parts.push(buf + head.slice(from));
    const name = parts[0].trim().toUpperCase();
    if (!name) return null;
    const params: Record<string, string> = {};
    for (let k = 1; k < parts.length; k++) {
        const p = parts[k];
        const eq = p.indexOf("=");
        if (eq > 0) params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1);
    }
    return { name, params, value, at };
}

/** TEXT values escape newlines, commas, semicolons and backslashes. */
export function unescapeText(v: string): string {
    return v.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

// ── Time zones ─────────────────────────────────────────────────────────────

/** Windows zone names Outlook writes as TZID, mapped to IANA. The common ones. */
const WINDOWS_ZONES: Record<string, string> = {
    "dateline standard time": "Etc/GMT+12",
    "hawaiian standard time": "Pacific/Honolulu",
    "alaskan standard time": "America/Anchorage",
    "pacific standard time": "America/Los_Angeles",
    "mountain standard time": "America/Denver",
    "us mountain standard time": "America/Phoenix",
    "central standard time": "America/Chicago",
    "eastern standard time": "America/New_York",
    "atlantic standard time": "America/Halifax",
    "e. south america standard time": "America/Sao_Paulo",
    "sa pacific standard time": "America/Bogota",
    "argentina standard time": "America/Buenos_Aires",
    "utc": "UTC",
    "gmt standard time": "Europe/London",
    "greenwich standard time": "Atlantic/Reykjavik",
    "w. europe standard time": "Europe/Berlin",
    "romance standard time": "Europe/Paris",
    "central europe standard time": "Europe/Budapest",
    "central european standard time": "Europe/Warsaw",
    "gtb standard time": "Europe/Bucharest",
    "fle standard time": "Europe/Kiev",
    "e. europe standard time": "Europe/Chisinau",
    "turkey standard time": "Europe/Istanbul",
    "israel standard time": "Asia/Jerusalem",
    "egypt standard time": "Africa/Cairo",
    "south africa standard time": "Africa/Johannesburg",
    "russian standard time": "Europe/Moscow",
    "arabian standard time": "Asia/Dubai",
    "arab standard time": "Asia/Riyadh",
    "iran standard time": "Asia/Tehran",
    "pakistan standard time": "Asia/Karachi",
    "india standard time": "Asia/Kolkata",
    "bangladesh standard time": "Asia/Dhaka",
    "se asia standard time": "Asia/Bangkok",
    "china standard time": "Asia/Shanghai",
    "singapore standard time": "Asia/Singapore",
    "taipei standard time": "Asia/Taipei",
    "tokyo standard time": "Asia/Tokyo",
    "korea standard time": "Asia/Seoul",
    "w. australia standard time": "Australia/Perth",
    "cen. australia standard time": "Australia/Adelaide",
    "e. australia standard time": "Australia/Brisbane",
    "aus eastern standard time": "Australia/Sydney",
    "tasmania standard time": "Australia/Hobart",
    "new zealand standard time": "Pacific/Auckland",
};

const zoneOk = new Map<string, boolean>();
function isZone(tz: string): boolean {
    let ok = zoneOk.get(tz);
    if (ok === undefined) {
        try {
            new Intl.DateTimeFormat("en-US", { timeZone: tz });
            ok = true;
        } catch {
            ok = false;
        }
        zoneOk.set(tz, ok);
    }
    return ok;
}

/** A TZID as an IANA zone, or null when nothing usable can be made of it. */
export function resolveZone(tzid: string | null | undefined): string | null {
    if (!tzid) return null;
    let id = tzid.trim().replace(/^"|"$/g, "");
    if (!id) return null;
    if (isZone(id)) return id;
    const win = WINDOWS_ZONES[id.toLowerCase()];
    if (win) return win;
    // Mozilla and some exporters prefix the IANA id with a path.
    const m = /([A-Za-z]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(id);
    if (m && isZone(m[1])) return m[1];
    id = id.replace(/^\/+/, "");
    return isZone(id) ? id : null;
}

const dtf = new Map<string, Intl.DateTimeFormat>();
function zoneFormatter(tz: string): Intl.DateTimeFormat {
    let f = dtf.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone: tz, hourCycle: "h23",
            year: "numeric", month: "numeric", day: "numeric",
            hour: "numeric", minute: "numeric", second: "numeric",
        });
        dtf.set(tz, f);
    }
    return f;
}

/** The zone's offset from UTC (ms) at an instant, straight from Intl. */
function exactOffset(epoch: number, tz: string): number {
    const parts = zoneFormatter(tz).formatToParts(new Date(epoch));
    let y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
    for (const p of parts) {
        switch (p.type) {
            case "year": y = +p.value; break;
            case "month": mo = +p.value; break;
            case "day": d = +p.value; break;
            case "hour": h = +p.value % 24; break;
            case "minute": mi = +p.value; break;
            case "second": s = +p.value; break;
        }
    }
    return Date.UTC(y, mo - 1, d, h, mi, s) - Math.floor(epoch / 1000) * 1000;
}

/**
 * Per zone and 30-day span: the offset when it holds for the whole span, or
 * null when a daylight-saving change falls inside it. A Takeout calendar has
 * tens of thousands of events but only a few hundred such spans, and
 * formatToParts is the slow part of reading one.
 */
/** Per zone, one map per span length: span index to offset, or null. */
const spanOffsets = new Map<string, Map<number, number | null>[]>();
/** Span lengths tried in turn: 30 days, then one day, then 15 minutes. */
const SPANS = [30 * 86_400_000, 86_400_000, 900_000];
function zoneOffset(epoch: number, tz: string): number {
    let levels = spanOffsets.get(tz);
    if (!levels) {
        levels = SPANS.map(() => new Map());
        spanOffsets.set(tz, levels);
    }
    // A span that holds a change is split into the next smaller one, so only
    // the day of the change pays for exact lookups, and those are cached too.
    for (let level = 0; level < SPANS.length; level++) {
        const size = SPANS[level];
        const span = Math.floor(epoch / size);
        const map = levels[level];
        let hit = map.get(span);
        if (hit === undefined) {
            const a = exactOffset(span * size, tz);
            const b = exactOffset((span + 1) * size - 1000, tz);
            hit = a === b ? a : null;
            if (map.size > 20_000) map.clear();
            map.set(span, hit);
        }
        if (hit !== null) return hit;
    }
    return exactOffset(epoch, tz);
}

/** Wall-clock time in a zone to epoch ms. */
function zonedToEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): number {
    const guess = Date.UTC(y, mo - 1, d, h, mi, s);
    let epoch = guess - zoneOffset(guess, tz);
    const second = zoneOffset(epoch, tz);
    if (guess - second !== epoch) epoch = guess - second;
    return epoch;
}

/** An IcalTime as epoch ms. All-day dates come back as UTC midnight. */
export function toEpoch(t: IcalTime): number {
    if (t.date) return Date.UTC(t.y, t.mo - 1, t.d);
    if (t.utc) return Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi, t.s);
    if (t.tz) return zonedToEpoch(t.y, t.mo, t.d, t.h, t.mi, t.s, t.tz);
    return new Date(t.y, t.mo - 1, t.d, t.h, t.mi, t.s).getTime();
}

// ── Values ─────────────────────────────────────────────────────────────────

const DT_RE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/;

function parseTime(value: string, params: Record<string, string>, fallbackTz: string | null): IcalTime | null {
    const m = DT_RE.exec(value.trim());
    if (!m) return null;
    const isDate = params.VALUE?.toUpperCase() === "DATE" || m[4] === undefined;
    const utc = !isDate && m[7] === "Z";
    const tzRaw = !isDate && !utc ? (params.TZID ?? null) : null;
    const tz = isDate || utc ? null : (resolveZone(tzRaw) ?? (tzRaw ? null : fallbackTz));
    const t: IcalTime = {
        y: +m[1], mo: +m[2], d: +m[3],
        h: isDate ? 0 : +m[4], mi: isDate ? 0 : +m[5], s: isDate ? 0 : +(m[6] ?? 0),
        date: isDate, utc, tz, tzRaw,
    };
    if (t.mo < 1 || t.mo > 12 || t.d < 1 || t.d > 31) return null;
    return t;
}

function parseTimeList(value: string, params: Record<string, string>, fallbackTz: string | null): IcalTime[] {
    // RDATE;VALUE=PERIOD keeps only the start of each period.
    return value.split(",").map((v) => parseTime(v.split("/")[0], params, fallbackTz)).filter((t): t is IcalTime => t !== null);
}

const DUR_RE = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
/** An ISO 8601 duration as signed ms, or null. */
export function parseDuration(v: string): number | null {
    const m = DUR_RE.exec(v.trim());
    if (!m || v.trim() === "P" || v.trim() === "PT") return null;
    const ms = (((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 24 + +(m[4] ?? 0)) * 60 + +(m[5] ?? 0)) * 60_000 + +(m[6] ?? 0) * 1000;
    return m[1] === "-" ? -ms : ms;
}

const WEEKDAYS: readonly IcalWeekday[] = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function parseRule(value: string, fallbackTz: string | null): IcalRule | null {
    const parts: Record<string, string> = {};
    for (const kv of value.split(";")) {
        const eq = kv.indexOf("=");
        if (eq > 0) parts[kv.slice(0, eq).trim().toUpperCase()] = kv.slice(eq + 1).trim();
    }
    const freq = parts.FREQ?.toUpperCase() as IcalRule["freq"] | undefined;
    if (!freq || !["SECONDLY", "MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return null;
    // Each list keeps one copy of each value inside its RFC 5545 range. A
    // repeated or impossible entry (BYDAY=99MO,99MO,...) can never select a
    // date, but it still costs a scan for every period the rule walks, so it
    // is dropped here rather than left to fail later.
    const ints = (s: string | undefined, max: number) => {
        const out: number[] = [];
        for (const x of s ? s.split(",").map((v) => parseInt(v, 10)) : []) {
            if (Number.isFinite(x) && x !== 0 && Math.abs(x) <= max && !out.includes(x)) out.push(x);
        }
        return out;
    };
    // Ordinals count within the year only in a YEARLY rule without BYMONTH
    // (up to 53 of a weekday); otherwise within a month (up to 5). DAILY and
    // WEEKLY rules read the weekday alone, so one entry per weekday is enough.
    const maxNth = freq === "YEARLY" && !parts.BYMONTH ? 53 : 5;
    const weekdayOnly = freq === "DAILY" || freq === "WEEKLY";
    const byDay: IcalRule["byDay"] = [];
    for (const raw of (parts.BYDAY ?? "").split(",")) {
        const m = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/i.exec(raw.trim());
        if (!m) continue;
        const n = m[1] ? parseInt(m[1], 10) : 0;
        const wd = m[2].toUpperCase() as IcalWeekday;
        if (!weekdayOnly && Math.abs(n) > maxNth) continue;
        if (!byDay.some((x) => x.wd === wd && (weekdayOnly || x.n === n))) byDay.push({ n, wd });
    }
    const byMonthDay = ints(parts.BYMONTHDAY, 31);
    const bySetPos = ints(parts.BYSETPOS, 366);
    const wkst = (parts.WKST?.toUpperCase() ?? "MO") as IcalWeekday;
    const interval = Math.max(1, parseInt(parts.INTERVAL ?? "1", 10) || 1);
    const count = parts.COUNT ? Math.max(0, parseInt(parts.COUNT, 10) || 0) : null;
    return {
        freq,
        interval,
        count,
        until: parts.UNTIL ? parseTime(parts.UNTIL, {}, fallbackTz) : null,
        byDay,
        byMonthDay,
        byMonth: ints(parts.BYMONTH, 12).filter((x) => x >= 1),
        bySetPos,
        wkst: WEEKDAYS.includes(wkst) ? wkst : "MO",
        unsupported: ["SECONDLY", "MINUTELY", "HOURLY"].includes(freq)
            || ["BYHOUR", "BYMINUTE", "BYSECOND", "BYWEEKNO", "BYYEARDAY"].some((k) => k in parts)
            // A list that named values but kept none (BYDAY=99MO) selects
            // nothing; expanding it as if the list were absent would invent dates.
            || (byDay.length === 0 && /\d(MO|TU|WE|TH|FR|SA|SU)/i.test(parts.BYDAY ?? ""))
            || (byMonthDay.length === 0 && /[1-9]/.test(parts.BYMONTHDAY ?? ""))
            || (bySetPos.length === 0 && /[1-9]/.test(parts.BYSETPOS ?? "")),
    };
}

function parsePerson(p: Prop): IcalPerson {
    const v = p.value.trim();
    const email = /^mailto:/i.test(v) ? v.slice(7).trim() || null : (v.includes("@") ? v : null);
    const cn = p.params.CN?.trim();
    const ps = p.params.PARTSTAT?.toLowerCase();
    return {
        name: cn ? unescapeText(cn) : null,
        email,
        status: ps === "accepted" || ps === "declined" || ps === "tentative" || ps === "needs-action" || ps === "delegated" ? ps : null,
        role: p.params.ROLE?.toUpperCase() ?? null,
    };
}

/**
 * Providers whose links get the "Join call" treatment. A host matches only when
 * it IS one of these or a real subdomain of one (`us02web.zoom.us`), never when
 * it merely ends in the same letters (`evil-webex.com`, `attacker-zoom.us`).
 */
const CONFERENCE_HOSTS = ["meet.google.com", "zoom.us", "teams.microsoft.com", "webex.com", "whereby.com", "meet.jit.si"];

// Every alternative is anchored on the host right after `https://`, and the
// subdomain wildcards need a dot boundary before the provider's domain.
const CONFERENCE_RE = /https:\/\/(?:meet\.google\.com\/[a-z0-9-]+|(?:[a-z0-9-]+\.)*zoom\.us\/(?:j|my|s|w)\/[\w?=.&/-]+|teams\.microsoft\.com\/l\/meetup-join\/[^\s<>"]+|(?:[a-z0-9-]+\.)*webex\.com\/[^\s<>"]+|whereby\.com\/[\w-]+|meet\.jit\.si\/[\w-]+)/i;

/**
 * Whether a URL is an https link to one of the known video-call providers.
 * Parsed by hand (no `URL`, which React Native only half implements): the host
 * runs from after `https://` to the first `/`, `?` or `#`, so user-info (`@`)
 * and ports (`:`) are refused outright.
 */
export function isConferenceUrl(url: string | null): boolean {
    if (!url) return false;
    const m = /^https:\/\/([a-z0-9.-]+)(?:[/?#]|$)/i.exec(url.trim());
    if (!m) return false;
    const host = m[1].toLowerCase().replace(/\.$/, "");
    return CONFERENCE_HOSTS.some((d) => host === d || host.endsWith("." + d));
}

/** A video-call link in a block of text, if there is one. */
export function findConferenceLink(text: string | null): string | null {
    if (!text) return null;
    const m = CONFERENCE_RE.exec(text);
    if (!m) return null;
    const link = m[0].replace(/[).,;]+$/, "");
    return isConferenceUrl(link) ? link : null;
}

// ── Parse ──────────────────────────────────────────────────────────────────

/** Read an iCalendar text. Never throws; a file with no events has `events: []`. */
export function parseIcal(text: string): IcalCalendar {
    const cal: IcalCalendar = { name: null, timeZone: null, method: null, events: [], todoCount: 0, journalCount: 0 };
    // BEGIN/END nesting, so a VALARM's DESCRIPTION never lands on its event.
    const stack: string[] = [];
    let ev: Partial<IcalEvent> & { _start?: number; _dtstart?: Prop; _dtend?: Prop; _due?: Prop } | null = null;
    let calTz: string | null = null;
    let alarmTrigger: number | null = null;
    let alarmRelEnd = false;

    // DTSTART needs X-WR-TIMEZONE as its floating fallback, and that header can
    // in principle come after events, so times are read when the event closes.
    eachProp(text, (p) => {
        if (p.name === "BEGIN") {
            const comp = p.value.trim().toUpperCase();
            stack.push(comp);
            if (comp === "VEVENT" && stack.length <= 2) {
                ev = { _start: p.at, rdates: [], exdates: [], attendees: [], alarms: [], organizer: null, conference: null };
            } else if (comp === "VTODO") cal.todoCount++;
            else if (comp === "VJOURNAL") cal.journalCount++;
            else if (comp === "VALARM") { alarmTrigger = null; alarmRelEnd = false; }
            return;
        }
        if (p.name === "END") {
            const comp = p.value.trim().toUpperCase();
            // Pop to the matching BEGIN; a missing END inside should not wedge the rest.
            const idx = stack.lastIndexOf(comp);
            if (idx !== -1) stack.length = idx;
            if (comp === "VALARM" && ev && alarmTrigger !== null && !alarmRelEnd) {
                ev.alarms!.push(Math.round(-alarmTrigger / 60_000));
            }
            if (comp === "VEVENT" && ev) {
                const end = p.at + p.value.length + 4;
                const built = finishEvent(ev, calTz ?? cal.timeZone, [ev._start!, Math.min(text.length, end + (text[end] === "\r" ? 2 : text[end] === "\n" ? 1 : 0))]);
                if (built) cal.events.push(built);
                ev = null;
            }
            return;
        }
        const top = stack[stack.length - 1];
        if (top === "VCALENDAR") {
            if (p.name === "X-WR-CALNAME") cal.name = unescapeText(p.value).trim() || null;
            else if (p.name === "X-WR-TIMEZONE") { cal.timeZone = resolveZone(p.value); calTz = cal.timeZone; }
            else if (p.name === "METHOD") cal.method = p.value.trim().toUpperCase();
            return;
        }
        if (top === "VALARM" && ev) {
            if (p.name === "TRIGGER") {
                const d = parseDuration(p.value);
                if (d !== null) { alarmTrigger = d; alarmRelEnd = p.params.RELATED?.toUpperCase() === "END"; }
            }
            return;
        }
        if (top !== "VEVENT" || !ev) return;
        switch (p.name) {
            case "UID": ev.uid = p.value.trim() || null; break;
            case "SUMMARY": ev.summary = unescapeText(p.value).trim(); break;
            case "DESCRIPTION": ev.description = unescapeText(p.value).trim() || null; break;
            case "LOCATION": ev.location = unescapeText(p.value).trim() || null; break;
            case "URL": ev.url = p.value.trim() || null; break;
            case "STATUS": {
                const s = p.value.trim().toLowerCase();
                ev.status = s === "confirmed" || s === "tentative" || s === "cancelled" ? s : null;
                break;
            }
            case "DTSTART": ev._dtstart = p; break;
            case "DTEND": ev._dtend = p; break;
            case "DURATION": ev.durationMs = parseDuration(p.value); break;
            case "RRULE": (ev as { _rrule?: string })._rrule = p.value; break;
            case "RDATE": (ev as { _rdate?: Prop[] })._rdate = [...((ev as { _rdate?: Prop[] })._rdate ?? []), p]; break;
            case "EXDATE": (ev as { _exdate?: Prop[] })._exdate = [...((ev as { _exdate?: Prop[] })._exdate ?? []), p]; break;
            case "RECURRENCE-ID": (ev as { _recid?: Prop })._recid = p; break;
            case "ORGANIZER": ev.organizer = parsePerson(p); break;
            case "ATTENDEE": ev.attendees!.push(parsePerson(p)); break;
            case "X-GOOGLE-CONFERENCE": ev.conference = isConferenceUrl(p.value) ? p.value.trim() : null; break;
        }
    });
    return cal;
}

function finishEvent(raw: Record<string, unknown>, calTz: string | null, source: [number, number]): IcalEvent | null {
    const dtstart = raw._dtstart as Prop | undefined;
    if (!dtstart) return null;
    const start = parseTime(dtstart.value, dtstart.params, calTz);
    if (!start) return null;
    const dtend = raw._dtend as Prop | undefined;
    let end = dtend ? parseTime(dtend.value, dtend.params, calTz) : null;
    // An end before the start (or a DATE end on a DATE-TIME start) is noise.
    if (end && (end.date !== start.date || toEpoch(end) < toEpoch(start))) end = null;
    const rrule = raw._rrule as string | undefined;
    const rdate = (raw._rdate as Prop[] | undefined) ?? [];
    const exdate = (raw._exdate as Prop[] | undefined) ?? [];
    const recid = raw._recid as Prop | undefined;
    const description = (raw.description as string | null | undefined) ?? null;
    const location = (raw.location as string | null | undefined) ?? null;
    const conference = (raw.conference as string | null) ?? findConferenceLink(location) ?? findConferenceLink(description);
    return {
        uid: (raw.uid as string | null | undefined) ?? null,
        summary: (raw.summary as string | undefined) ?? "",
        description,
        location,
        url: (raw.url as string | null | undefined) ?? null,
        status: (raw.status as IcalEvent["status"] | undefined) ?? null,
        start,
        end,
        durationMs: (raw.durationMs as number | null | undefined) ?? null,
        rule: rrule ? parseRule(rrule, start.tz ?? calTz) : null,
        rdates: rdate.flatMap((p) => parseTimeList(p.value, p.params, calTz)),
        exdates: exdate.flatMap((p) => parseTimeList(p.value, p.params, calTz)),
        recurrenceId: recid ? parseTime(recid.value, recid.params, calTz) : null,
        organizer: (raw.organizer as IcalPerson | null) ?? null,
        attendees: (raw.attendees as IcalPerson[]) ?? [],
        alarms: [...new Set((raw.alarms as number[]) ?? [])].sort((a, b) => a - b),
        conference,
        source,
    };
}

// ── Repeats ────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

/** How long one occurrence lasts, in ms (all-day: whole days). */
export function eventLength(ev: IcalEvent): number {
    if (ev.end) return Math.max(0, toEpoch(ev.end) - toEpoch(ev.start));
    if (ev.durationMs !== null && ev.durationMs >= 0) return ev.durationMs;
    return ev.start.date ? DAY_MS : 0;
}

const wdIndex = (wd: IcalWeekday) => WEEKDAYS.indexOf(wd);
const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
/** Weekday (0 = Sunday) of a civil date. */
const weekdayOf = (y: number, mo: number, d: number) => new Date(Date.UTC(y, mo - 1, d)).getUTCDay();

/** A civil date as a sortable number, yyyymmdd. */
const ymd = (y: number, mo: number, d: number) => y * 10_000 + mo * 100 + d;

/**
 * The 0-based day offsets, within a run of `len` days whose first day is
 * weekday `firstWd`, that a BYDAY list selects (n = 0: every such weekday,
 * otherwise the nth from the start or, negative, from the end). Arithmetic
 * rather than a day-by-day scan, so a period costs the same whatever its length.
 */
function byDayOffsets(firstWd: number, len: number, byDay: IcalRule["byDay"]): number[] {
    const out: number[] = [];
    for (const { n, wd } of byDay) {
        const first = (wdIndex(wd) - firstWd + 7) % 7;
        if (first >= len) continue;
        const count = Math.floor((len - 1 - first) / 7) + 1;
        if (n === 0) for (let o = first; o < len; o += 7) out.push(o);
        else if (n > 0) { if (n <= count) out.push(first + 7 * (n - 1)); }
        else if (-n <= count) out.push(first + 7 * (count + n));
    }
    return out;
}

/** The days of month `mo` a BYDAY list selects (ordinals count within the month). */
function monthByDay(y: number, mo: number, byDay: IcalRule["byDay"]): number[] {
    return byDayOffsets(weekdayOf(y, mo, 1), daysIn(y, mo), byDay).map((o) => o + 1);
}

function monthDays(y: number, mo: number, list: number[]): number[] {
    const last = daysIn(y, mo);
    return list.map((d) => (d > 0 ? d : last + d + 1)).filter((d) => d >= 1 && d <= last);
}

function applySetPos<T>(set: T[], pos: number[]): T[] {
    if (pos.length === 0) return set;
    const out: T[] = [];
    for (const p of pos) {
        const v = p > 0 ? set[p - 1] : set[set.length + p];
        if (v !== undefined) out.push(v);
    }
    return out;
}

/**
 * The civil dates (yyyymmdd numbers, ascending) a rule produces for one
 * period. `y`/`mo`/`d` is the period's anchor: the day for DAILY, the first
 * day of the week for WEEKLY, the month for MONTHLY, the year for YEARLY.
 */
function periodDates(rule: IcalRule, start: IcalTime, y: number, mo: number, d: number): number[] {
    const { byDay, byMonthDay, byMonth } = rule;
    let dates: number[] = [];
    switch (rule.freq) {
        case "DAILY": {
            if (byMonth.length && !byMonth.includes(mo)) return [];
            if (byMonthDay.length && !monthDays(y, mo, byMonthDay).includes(d)) return [];
            if (byDay.length && !byDay.some((b) => wdIndex(b.wd) === weekdayOf(y, mo, d))) return [];
            dates = [ymd(y, mo, d)];
            break;
        }
        case "WEEKLY": {
            const wanted = byDay.length ? byDay.map((b) => wdIndex(b.wd)) : [weekdayOf(start.y, start.mo, start.d)];
            for (let k = 0; k < 7; k++) {
                const dt = new Date(Date.UTC(y, mo - 1, d + k));
                if (!wanted.includes(dt.getUTCDay())) continue;
                const cm = dt.getUTCMonth() + 1;
                if (byMonth.length && !byMonth.includes(cm)) continue;
                dates.push(ymd(dt.getUTCFullYear(), cm, dt.getUTCDate()));
            }
            break;
        }
        case "MONTHLY": {
            if (byMonth.length && !byMonth.includes(mo)) return [];
            let days: number[];
            if (byMonthDay.length) {
                days = monthDays(y, mo, byMonthDay);
                if (byDay.length) days = days.filter((x) => byDay.some((b) => wdIndex(b.wd) === weekdayOf(y, mo, x)));
            } else if (byDay.length) {
                days = monthByDay(y, mo, byDay);
            } else {
                days = start.d <= daysIn(y, mo) ? [start.d] : [];
            }
            dates = [...new Set(days)].sort((a, b) => a - b).map((x) => ymd(y, mo, x));
            break;
        }
        case "YEARLY": {
            const months = byMonth.length ? byMonth : (byDay.length && !byMonthDay.length ? [] : [start.mo]);
            if (months.length === 0) {
                // BYDAY without BYMONTH in a YEARLY rule: ordinals count within the year.
                const len = daysIn(y, 2) === 29 ? 366 : 365;
                for (const o of byDayOffsets(weekdayOf(y, 1, 1), len, byDay)) {
                    const a = new Date(Date.UTC(y, 0, 1 + o));
                    dates.push(ymd(a.getUTCFullYear(), a.getUTCMonth() + 1, a.getUTCDate()));
                }
            } else {
                for (const m of months) {
                    let days: number[];
                    if (byMonthDay.length) {
                        days = monthDays(y, m, byMonthDay);
                        if (byDay.length) days = days.filter((x) => byDay.some((b) => wdIndex(b.wd) === weekdayOf(y, m, x)));
                    } else if (byDay.length) days = monthByDay(y, m, byDay);
                    else days = start.d <= daysIn(y, m) ? [start.d] : [];
                    dates.push(...days.map((x) => ymd(y, m, x)));
                }
            }
            dates = [...new Set(dates)].sort((a, b) => a - b);
            break;
        }
        default:
            return [];
    }
    return applySetPos(dates, rule.bySetPos);
}

export interface ExpandOptions {
    /** Epoch ms; occurrences ending before this are skipped. */
    from: number;
    /** Epoch ms; occurrences starting at or after this are skipped. */
    to: number;
    /** Upper bound on occurrences per repeating event. */
    maxPerEvent?: number;
    /** Upper bound on occurrences overall. */
    maxTotal?: number;
    /**
     * Upper bound on repeat-rule work for the whole calendar, in periods
     * walked weighted by the BY* entries each one evaluates. The occurrence
     * caps only count what a rule emits, so a rule that emits nothing would
     * otherwise cost as much as the window allows. Once spent, the remaining
     * repeating events show their first occurrence and RDATEs only.
     */
    maxWork?: number;
}

/**
 * A rule that has gone this long (calendar time) without producing an
 * occurrence is abandoned. Real shapes recover well inside it (a leap-day
 * rule skips at most eight years); a dead one (an ordinal no year has) would
 * otherwise walk every period to the end of its window.
 */
const MAX_IDLE_MS = 50 * 366 * DAY_MS;

/** Starts (as IcalTime, same zone and time of day as DTSTART) a repeating event produces. */
function ruleStarts(ev: IcalEvent, rule: IcalRule, toEpochMs: number, max: number, budget: { work: number } = { work: Infinity }): IcalTime[] {
    const s = ev.start;
    const out: IcalTime[] = [s];
    if (rule.unsupported) return out;
    const untilMs = rule.until ? toEpoch(rule.until.date && !s.date ? { ...rule.until, h: 23, mi: 59, s: 59 } : rule.until) : Infinity;
    const limit = rule.count ?? Infinity;
    const startKey = ymd(s.y, s.mo, s.d);
    const at = (n: number): IcalTime => ({ ...s, y: Math.floor(n / 10_000), mo: Math.floor(n / 100) % 100, d: n % 100 });

    let y = s.y, mo = s.mo, d = s.d;
    if (rule.freq === "WEEKLY") {
        // Anchor each period on the week start (WKST) on or before DTSTART.
        const back = (weekdayOf(y, mo, d) - wdIndex(rule.wkst) + 7) % 7;
        const a = new Date(Date.UTC(y, mo - 1, d - back));
        y = a.getUTCFullYear(); mo = a.getUTCMonth() + 1; d = a.getUTCDate();
    }
    let produced = 1;
    // What one period costs to evaluate, charged against the calendar's budget.
    const perPeriod = 1 + rule.byDay.length * Math.max(1, rule.byMonth.length) + rule.byMonthDay.length + rule.bySetPos.length;
    let lastHit = Date.UTC(s.y, s.mo - 1, s.d);
    // Periods walked, so a rule that never matches (BYMONTHDAY=31 in a
    // FEB-only rule) cannot spin forever.
    for (let period = 0; period < 50_000 && produced < limit && out.length < max; period++) {
        let py = y, pm = mo, pd = d;
        const step = rule.interval * period;
        if (rule.freq === "DAILY") { const a = new Date(Date.UTC(y, mo - 1, d + step)); py = a.getUTCFullYear(); pm = a.getUTCMonth() + 1; pd = a.getUTCDate(); }
        else if (rule.freq === "WEEKLY") { const a = new Date(Date.UTC(y, mo - 1, d + step * 7)); py = a.getUTCFullYear(); pm = a.getUTCMonth() + 1; pd = a.getUTCDate(); }
        else if (rule.freq === "MONTHLY") { const m0 = mo - 1 + step; py = y + Math.floor(m0 / 12); pm = (m0 % 12) + 1; pd = 1; }
        else if (rule.freq === "YEARLY") { py = y + step; pm = 1; pd = 1; }
        const periodMs = Date.UTC(py, pm - 1, pd);
        // Past the representable date range (a huge INTERVAL): NaN would
        // defeat the window check below, so stop here instead.
        if (!Number.isFinite(periodMs)) break;
        // The whole period lies past the window: nothing later can be inside it.
        if (periodMs - 2 * DAY_MS > Math.min(toEpochMs, untilMs)) break;
        if (periodMs - lastHit > MAX_IDLE_MS) break;
        const dates = periodDates(rule, s, py, pm, pd);
        budget.work -= perPeriod + dates.length;
        let stop = false;
        for (const n of dates) {
            if (n <= startKey) continue;
            const t = at(n);
            const ms = toEpoch(t);
            if (ms > untilMs) { stop = true; break; }
            if (ms >= toEpochMs) { stop = true; break; }
            out.push(t);
            lastHit = periodMs;
            produced++;
            if (produced >= limit || out.length >= max) { stop = true; break; }
        }
        if (stop || budget.work <= 0) break;
    }
    return out;
}

/** A key that matches an EXDATE or RECURRENCE-ID to the occurrence it names. */
function instantKey(t: IcalTime): string {
    return t.date ? `d${ymd(t.y, t.mo, t.d)}` : `t${toEpoch(t)}`;
}

/**
 * Every occurrence that overlaps [from, to), sorted by start.
 *
 * A repeating event yields one occurrence per date its rule, RDATEs and
 * DTSTART produce, minus its EXDATEs; an edited occurrence (an event with the
 * same UID and a RECURRENCE-ID) replaces the one it names. An edited
 * occurrence whose series is not in the file stands on its own.
 */
export function expandOccurrences(cal: IcalCalendar, opts: ExpandOptions): IcalOccurrence[] {
    const maxPer = opts.maxPerEvent ?? 5_000;
    const maxTotal = opts.maxTotal ?? 250_000;
    const budget = { work: opts.maxWork ?? 4_000_000 };
    const overrides = new Map<string, Map<string, IcalEvent>>();
    const masters = new Set<string>();
    for (const ev of cal.events) {
        if (ev.recurrenceId && ev.uid) {
            let m = overrides.get(ev.uid);
            if (!m) { m = new Map(); overrides.set(ev.uid, m); }
            m.set(instantKey(ev.recurrenceId), ev);
        } else if (ev.uid && (ev.rule || ev.rdates.length)) masters.add(ev.uid);
    }

    const out: IcalOccurrence[] = [];
    const push = (ev: IcalEvent, t: IcalTime, recurring: boolean, idx: number) => {
        const start = toEpoch(t);
        const len = eventLength(ev);
        const end = start + len;
        if (end < opts.from || start >= opts.to || (end === start && start < opts.from)) return;
        out.push({ event: ev, start, end: Math.max(end, start), allDay: t.date, recurring, key: `${ev.uid ?? `#${idx}`}@${start}` });
    };

    cal.events.forEach((ev, idx) => {
        if (out.length >= maxTotal) return;
        if (ev.recurrenceId) {
            // Placed through its series below, unless the series is missing.
            if (!ev.uid || !masters.has(ev.uid)) push(ev, ev.start, false, idx);
            return;
        }
        if (!ev.rule && ev.rdates.length === 0) { push(ev, ev.start, false, idx); return; }
        const starts = ev.rule && budget.work > 0 ? ruleStarts(ev, ev.rule, opts.to, maxPer, budget) : [ev.start];
        const seen = new Set(starts.map(instantKey));
        for (const r of ev.rdates) {
            const k = instantKey(r);
            if (!seen.has(k)) { seen.add(k); starts.push(r); }
        }
        const ex = new Set(ev.exdates.map(instantKey));
        const own = ev.uid ? overrides.get(ev.uid) : undefined;
        for (const t of starts) {
            const k = instantKey(t);
            if (ex.has(k)) continue;
            const moved = own?.get(k);
            if (moved) push(moved, moved.start, true, idx);
            else push(ev, t, true, idx);
            if (out.length >= maxTotal) break;
        }
    });
    out.sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay) || a.event.summary.localeCompare(b.event.summary));
    return out;
}

/**
 * The window a viewer expands a whole calendar into: from its first event to
 * a year past whichever is later, its last fixed event or today. Repeating
 * events with no end stop there instead of running forever.
 */
export function calendarWindow(cal: IcalCalendar, now = Date.now()): { from: number; to: number } {
    let min = Infinity, max = -Infinity;
    for (const ev of cal.events) {
        const s = toEpoch(ev.start);
        if (s < min) min = s;
        const last = ev.rule?.until ? toEpoch(ev.rule.until) : (ev.rule && ev.rule.count === null ? s : s + eventLength(ev));
        if (last > max) max = last;
    }
    if (!Number.isFinite(min)) return { from: now, to: now };
    const year = 366 * DAY_MS;
    return { from: min - DAY_MS, to: Math.max(max, now) + year };
}

/**
 * The dates a calendar covers, as written: its first event to its last fixed
 * event or the end of its last bounded series. Endless repeats count from
 * where they start, so a yearly birthday does not stretch the span to however
 * far ahead a viewer happened to expand it.
 */
export function calendarSpan(cal: IcalCalendar): { first: number; last: number } {
    let first = Infinity, last = -Infinity;
    for (const ev of cal.events) {
        const s = toEpoch(ev.start);
        if (s < first) first = s;
        const end = ev.rule?.until ? toEpoch(ev.rule.until) : s;
        if (end > last) last = end;
    }
    return Number.isFinite(first) ? { first, last } : { first: 0, last: 0 };
}

/** Whole-calendar expansion with the viewer defaults. */
export function expandCalendar(cal: IcalCalendar, now = Date.now()): IcalOccurrence[] {
    return expandOccurrences(cal, calendarWindow(cal, now));
}

// ── Helpers for viewers ────────────────────────────────────────────────────

/** The one VEVENT (plus the calendar header) as its own .ics text. */
export function singleEventIcs(text: string, ev: IcalEvent): string {
    const body = text.slice(ev.source[0], ev.source[1]).replace(/\r?\n$/, "");
    return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//dosya//calendar viewer//EN", body, "END:VCALENDAR", ""].join("\r\n");
}

/** Whether an occurrence's first and last day differ (all-day: more than one day). */
export function isMultiDay(o: IcalOccurrence, tz?: string): boolean {
    if (o.allDay) return o.end - o.start > DAY_MS;
    if (o.end <= o.start) return false;
    return dayKey(o.start, false, tz) !== dayKey(o.end - 1, false, tz);
}

const dayFmt = new Map<string, Intl.DateTimeFormat>();
/**
 * A day as yyyy-mm-dd: timed instants in `tz` (the viewer's zone when
 * omitted), all-day dates as written.
 */
export function dayKey(epoch: number, allDay: boolean, tz?: string): string {
    if (allDay) return new Date(epoch).toISOString().slice(0, 10);
    const k = tz ?? "";
    let f = dayFmt.get(k);
    if (!f) {
        f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
        dayFmt.set(k, f);
    }
    return f.format(new Date(epoch));
}

/** Every day key an occurrence touches, capped at 62 days. */
export function occurrenceDays(o: IcalOccurrence, tz?: string): string[] {
    const first = dayKey(o.start, o.allDay, tz);
    const lastMs = o.end > o.start ? o.end - 1 : o.start;
    const last = dayKey(lastMs, o.allDay, tz);
    if (first === last) return [first];
    const out: string[] = [];
    const [y, m, d] = first.split("-").map(Number);
    for (let i = 0; i < 62; i++) {
        const k = new Date(Date.UTC(y, m - 1, d + i)).toISOString().slice(0, 10);
        out.push(k);
        if (k >= last) break;
    }
    return out;
}

/** A Google Calendar "add event" link for one occurrence. */
export function googleCalendarLink(o: IcalOccurrence): string {
    const fmt = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const dates = o.allDay
        ? `${fmt(o.start).slice(0, 8)}/${fmt(Math.max(o.end, o.start + DAY_MS)).slice(0, 8)}`
        : `${fmt(o.start)}/${fmt(Math.max(o.end, o.start))}`;
    const q = new URLSearchParams({ action: "TEMPLATE", text: o.event.summary, dates });
    if (o.event.location) q.set("location", o.event.location);
    if (o.event.description) q.set("details", o.event.description.slice(0, 1500));
    return `https://calendar.google.com/calendar/render?${q.toString()}`;
}
