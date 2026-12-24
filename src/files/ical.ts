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
    /** BYWEEKNO, BYYEARDAY, a BYHOUR other than the start and friends: shapes this reader does not expand. */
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

/** Windows zone names Outlook writes as TZID, mapped to IANA. A Map: the name comes from the file, and "constructor" is no zone. */
const WINDOWS_ZONES = new Map(Object.entries({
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
    "utc-11": "Etc/GMT+11",
    "aleutian standard time": "America/Adak",
    "marquesas standard time": "Pacific/Marquesas",
    "utc-09": "Etc/GMT+9",
    "pacific standard time (mexico)": "America/Tijuana",
    "utc-08": "Etc/GMT+8",
    "mountain standard time (mexico)": "America/Mazatlan",
    "yukon standard time": "America/Whitehorse",
    "central america standard time": "America/Guatemala",
    "easter island standard time": "Pacific/Easter",
    "central standard time (mexico)": "America/Mexico_City",
    "canada central standard time": "America/Regina",
    "eastern standard time (mexico)": "America/Cancun",
    "haiti standard time": "America/Port-au-Prince",
    "cuba standard time": "America/Havana",
    "us eastern standard time": "America/Indianapolis",
    "turks and caicos standard time": "America/Grand_Turk",
    "paraguay standard time": "America/Asuncion",
    "venezuela standard time": "America/Caracas",
    "central brazilian standard time": "America/Cuiaba",
    "sa western standard time": "America/La_Paz",
    "pacific sa standard time": "America/Santiago",
    "newfoundland standard time": "America/St_Johns",
    "tocantins standard time": "America/Araguaina",
    "sa eastern standard time": "America/Cayenne",
    "greenland standard time": "America/Godthab",
    "montevideo standard time": "America/Montevideo",
    "magallanes standard time": "America/Punta_Arenas",
    "saint pierre standard time": "America/Miquelon",
    "bahia standard time": "America/Bahia",
    "utc-02": "Etc/GMT+2",
    "azores standard time": "Atlantic/Azores",
    "cape verde standard time": "Atlantic/Cape_Verde",
    "sao tome standard time": "Africa/Sao_Tome",
    "morocco standard time": "Africa/Casablanca",
    "w. central africa standard time": "Africa/Lagos",
    "jordan standard time": "Asia/Amman",
    "middle east standard time": "Asia/Beirut",
    "syria standard time": "Asia/Damascus",
    "west bank standard time": "Asia/Hebron",
    "south sudan standard time": "Africa/Juba",
    "kaliningrad standard time": "Europe/Kaliningrad",
    "sudan standard time": "Africa/Khartoum",
    "libya standard time": "Africa/Tripoli",
    "namibia standard time": "Africa/Windhoek",
    "arabic standard time": "Asia/Baghdad",
    "belarus standard time": "Europe/Minsk",
    "e. africa standard time": "Africa/Nairobi",
    "volgograd standard time": "Europe/Volgograd",
    "astrakhan standard time": "Europe/Astrakhan",
    "azerbaijan standard time": "Asia/Baku",
    "russia time zone 3": "Europe/Samara",
    "mauritius standard time": "Indian/Mauritius",
    "saratov standard time": "Europe/Saratov",
    "georgian standard time": "Asia/Tbilisi",
    "caucasus standard time": "Asia/Yerevan",
    "afghanistan standard time": "Asia/Kabul",
    "west asia standard time": "Asia/Tashkent",
    "qyzylorda standard time": "Asia/Qyzylorda",
    "ekaterinburg standard time": "Asia/Yekaterinburg",
    "sri lanka standard time": "Asia/Colombo",
    "nepal standard time": "Asia/Kathmandu",
    "central asia standard time": "Asia/Bishkek",
    "omsk standard time": "Asia/Omsk",
    "myanmar standard time": "Asia/Yangon",
    "altai standard time": "Asia/Barnaul",
    "w. mongolia standard time": "Asia/Hovd",
    "north asia standard time": "Asia/Krasnoyarsk",
    "n. central asia standard time": "Asia/Novosibirsk",
    "tomsk standard time": "Asia/Tomsk",
    "north asia east standard time": "Asia/Irkutsk",
    "ulaanbaatar standard time": "Asia/Ulaanbaatar",
    "aus central w. standard time": "Australia/Eucla",
    "transbaikal standard time": "Asia/Chita",
    "north korea standard time": "Asia/Pyongyang",
    "yakutsk standard time": "Asia/Yakutsk",
    "aus central standard time": "Australia/Darwin",
    "west pacific standard time": "Pacific/Port_Moresby",
    "vladivostok standard time": "Asia/Vladivostok",
    "lord howe standard time": "Australia/Lord_Howe",
    "bougainville standard time": "Pacific/Bougainville",
    "russia time zone 10": "Asia/Srednekolymsk",
    "magadan standard time": "Asia/Magadan",
    "norfolk standard time": "Pacific/Norfolk",
    "sakhalin standard time": "Asia/Sakhalin",
    "central pacific standard time": "Pacific/Guadalcanal",
    "russia time zone 11": "Asia/Kamchatka",
    "utc+12": "Etc/GMT-12",
    "fiji standard time": "Pacific/Fiji",
    "chatham islands standard time": "Pacific/Chatham",
    "utc+13": "Etc/GMT-13",
    "tonga standard time": "Pacific/Tongatapu",
    "samoa standard time": "Pacific/Apia",
    "line islands standard time": "Pacific/Kiritimati",
    "tzone://microsoft/utc": "UTC",
}));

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
    const win = WINDOWS_ZONES.get(id.toLowerCase());
    // An old device may not know the zone.
    if (win) return isZone(win) ? win : null;
    // Evolution, Mozilla and others put a text of their own before the IANA id. No id has
    // more than three parts, so the longest end of up to three that is one wins.
    const parts = id.split("/").filter(Boolean).slice(-3);
    for (; parts.length > 1; parts.shift()) {
        const zone = parts.join("/").replace(/^[^/]*[^\w+/-]/, "");
        if (isZone(zone)) return zone;
    }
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
 * Per zone and span of days: the offset when it holds for the whole span, or
 * null when a daylight-saving change falls inside it. A Takeout calendar has
 * tens of thousands of events but only a few hundred such spans, and
 * formatToParts is the slow part of reading one.
 */
/** Per zone, one map per span length: span index to offset, or null. */
const spanOffsets = new Map<string, Map<number, number | null>[]>();
/**
 * Span lengths tried in turn: six days, then one day, then 15 minutes. Only
 * the two ends of a span are looked at, so it has to be shorter than any zone
 * ever kept a change before it took it back: seven days, in Brazil in 2000.
 */
const SPANS = [6 * 86_400_000, 86_400_000, 900_000];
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

/**
 * A date or time as the file writes it, or null when there is no such moment
 * (30 February, 25 o'clock): read on into the next day or month it would put
 * the event on a date the file never named. 24:00 is the midnight that ends the
 * day, and a second 60 is a leap second. `lastDay`: a day past the end of its
 * month is the last one of it. That is for the end of a repeat, which would
 * otherwise have none.
 */
function parseTime(value: string, params: Record<string, string>, fallbackTz: string | null, lastDay = false): IcalTime | null {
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
    const last = daysIn(t.y, t.mo);
    if (t.d > last) {
        if (!lastDay) return null;
        t.d = last;
    }
    if (t.h === 24 && t.mi === 0 && t.s === 0) {
        const next = new Date(Date.UTC(t.y, t.mo - 1, t.d + 1));
        return { ...t, y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate(), h: 0 };
    }
    if (t.h > 23 || t.mi > 59 || t.s > 60) return null;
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

function parseRule(value: string, start: IcalTime, fallbackTz: string | null): IcalRule | null {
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
    const byMonth = ints(parts.BYMONTH, 12).filter((x) => x >= 1);
    const bySetPos = ints(parts.BYSETPOS, 366);
    const wkst = (parts.WKST?.toUpperCase() ?? "MO") as IcalWeekday;
    const interval = Math.max(1, parseInt(parts.INTERVAL ?? "1", 10) || 1);
    // Some programs write the start time into the rule as well. That adds
    // nothing, and neither does any time to a whole day.
    const repeatsStart = (s: string, of: number) => s.split(",").every((v) => /^\d+$/.test(v.trim()) && (start.date || +v === of));
    const otherTime = ([["BYHOUR", start.h], ["BYMINUTE", start.mi], ["BYSECOND", start.s]] as const)
        .some(([k, of]) => k in parts && !repeatsStart(parts[k], of));
    const count = parts.COUNT ? Math.max(0, parseInt(parts.COUNT, 10) || 0) : null;
    return {
        freq,
        interval,
        count,
        until: parts.UNTIL ? parseTime(parts.UNTIL, {}, fallbackTz, true) : null,
        byDay,
        byMonthDay,
        byMonth,
        bySetPos,
        wkst: WEEKDAYS.includes(wkst) ? wkst : "MO",
        unsupported: ["SECONDLY", "MINUTELY", "HOURLY"].includes(freq)
            || otherTime || "BYWEEKNO" in parts || "BYYEARDAY" in parts
            // A list that named values but kept none (BYDAY=99MO) selects
            // nothing; expanding it as if the list were absent would invent dates.
            || (byDay.length === 0 && /\d(MO|TU|WE|TH|FR|SA|SU)/i.test(parts.BYDAY ?? ""))
            || (byMonth.length === 0 && /[1-9]/.test(parts.BYMONTH ?? ""))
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
    /** How many of each are open, so an END without a BEGIN is known without a search. */
    const open = new Map<string, number>();
    let ev: Partial<IcalEvent> & { _start?: number; _dtstart?: Prop; _dtend?: Prop; _due?: Prop; _rdate?: Prop[]; _exdate?: Prop[] } | null = null;
    let calTz: string | null = null;
    let alarmTrigger: number | null = null;
    let alarmRelEnd = false;

    // DTSTART needs X-WR-TIMEZONE as its floating fallback, and that header can
    // in principle come after events, so times are read when the event closes.
    eachProp(text, (p) => {
        if (p.name === "BEGIN") {
            const comp = p.value.trim().toUpperCase();
            stack.push(comp);
            open.set(comp, (open.get(comp) ?? 0) + 1);
            if (comp === "VEVENT" && stack.length <= 2) {
                ev = { _start: p.at, _rdate: [], _exdate: [], rdates: [], exdates: [], attendees: [], alarms: [], organizer: null, conference: null };
            } else if (comp === "VTODO") cal.todoCount++;
            else if (comp === "VJOURNAL") cal.journalCount++;
            else if (comp === "VALARM") { alarmTrigger = null; alarmRelEnd = false; }
            return;
        }
        if (p.name === "END") {
            const comp = p.value.trim().toUpperCase();
            // Pop to the matching BEGIN; a missing END inside should not wedge the rest.
            if (open.get(comp)) {
                let top: string;
                do {
                    top = stack.pop()!;
                    open.set(top, open.get(top)! - 1);
                } while (top !== comp);
            }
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
            case "RDATE": ev._rdate!.push(p); break;
            case "EXDATE": ev._exdate!.push(p); break;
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
        rule: rrule ? parseRule(rrule, start, start.tz ?? calTz) : null,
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

const ALL_MONTHS: readonly number[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

function monthDays(y: number, mo: number, list: number[]): number[] {
    const last = daysIn(y, mo);
    return list.map((d) => (d > 0 ? d : last + d + 1)).filter((d) => d >= 1 && d <= last);
}

/** The entries BYSETPOS names. It is a set: "-1,1" keeps the order of the dates, and in a set of one both are the same. */
function applySetPos<T>(set: T[], pos: number[]): T[] {
    if (pos.length === 0) return set;
    const wanted = new Set(pos.map((p) => (p > 0 ? p - 1 : set.length + p)));
    return set.filter((_, i) => wanted.has(i));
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
            // Days of the month alone name the days: the weekday of the start is not asked for then.
            const wanted = byDay.length ? byDay.map((b) => wdIndex(b.wd)) : byMonthDay.length ? null : [weekdayOf(start.y, start.mo, start.d)];
            for (let k = 0; k < 7; k++) {
                const dt = new Date(Date.UTC(y, mo - 1, d + k));
                if (wanted && !wanted.includes(dt.getUTCDay())) continue;
                const cm = dt.getUTCMonth() + 1;
                if (byMonth.length && !byMonth.includes(cm)) continue;
                const cy = dt.getUTCFullYear();
                if (byMonthDay.length && !monthDays(cy, cm, byMonthDay).includes(dt.getUTCDate())) continue;
                dates.push(ymd(cy, cm, dt.getUTCDate()));
            }
            break;
        }
        case "MONTHLY": {
            if (byMonth.length && !byMonth.includes(mo)) return [];
            let days: number[];
            if (byMonthDay.length) {
                days = monthDays(y, mo, byMonthDay);
                // "The first Monday" stays the first one, also when it has to be the 7th.
                if (byDay.length) { const named = monthByDay(y, mo, byDay); days = days.filter((x) => named.includes(x)); }
            } else if (byDay.length) {
                days = monthByDay(y, mo, byDay);
            } else {
                days = start.d <= daysIn(y, mo) ? [start.d] : [];
            }
            dates = [...new Set(days)].sort((a, b) => a - b).map((x) => ymd(y, mo, x));
            break;
        }
        case "YEARLY": {
            // Without BYMONTH, ordinals of a weekday count within the year.
            const inYear: number[] = [];
            if (byDay.length && !byMonth.length) {
                const len = daysIn(y, 2) === 29 ? 366 : 365;
                for (const o of byDayOffsets(weekdayOf(y, 1, 1), len, byDay)) {
                    const a = new Date(Date.UTC(y, 0, 1 + o));
                    inYear.push(ymd(a.getUTCFullYear(), a.getUTCMonth() + 1, a.getUTCDate()));
                }
            }
            if (byMonthDay.length) {
                // A day of the month means that day in every month, unless the rule names the months.
                const named = byDay.length && !byMonth.length ? new Set(inYear) : null;
                for (const m of byMonth.length ? byMonth : ALL_MONTHS) {
                    let days = monthDays(y, m, byMonthDay);
                    if (byDay.length && !named) { const inMonth = monthByDay(y, m, byDay); days = days.filter((x) => inMonth.includes(x)); }
                    for (const x of days) if (!named || named.has(ymd(y, m, x))) dates.push(ymd(y, m, x));
                }
            } else if (byDay.length && !byMonth.length) {
                dates = inYear;
            } else {
                for (const m of byMonth.length ? byMonth : [start.mo]) {
                    const days = byDay.length ? monthByDay(y, m, byDay) : start.d <= daysIn(y, m) ? [start.d] : [];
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
    /**
     * List what ends by itself up to that end, also past `to`: a series with
     * COUNT or UNTIL, and the dates the file writes out. Then `to` is only for
     * the repeats without an end. They give the year after `pivot` like any
     * other date, and what lies further on takes the places that are left.
     */
    toTheEnd?: boolean;
    /**
     * Epoch ms the calendar is read from, normally now. When a cap below is
     * reached, the dates around this moment stay and the ones furthest from it
     * go. Defaults to `from`: the first ones stay.
     */
    pivot?: number;
    /**
     * Upper bound on the dates one repeat rule gives, DTSTART included. None by
     * default: `maxTotal` and `maxWork` bound the cost, and a daily reminder of
     * many years is ordinary.
     */
    maxPerEvent?: number;
    /**
     * Upper bound on the dates all repeating events give together. The ones
     * the file writes out come first: edited occurrences, the ones nearest to
     * `pivot` before others, then RDATEs in its order. The rules share what is
     * left. Events that do not repeat are not counted: a deadline must not go
     * missing because daily reminders stand above it.
     */
    maxTotal?: number;
    /**
     * Upper bound on the events that stand in the file once. When there are
     * more, the ones nearest to `pivot` stay. None by default: the size of the
     * file bounds them.
     */
    maxSingle?: number;
    /**
     * Upper bound on repeat-rule work for the whole calendar, in periods
     * walked weighted by the BY* entries each one evaluates. The occurrence
     * caps only count what a rule emits, so a rule that emits nothing would
     * otherwise cost as much as the window allows. Once spent, a repeating
     * event shows the dates it has by then, its first one and its RDATEs.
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

const YEAR_MS = 366 * DAY_MS;

/**
 * How far ahead a repeat is followed at most. An end beyond it is none: some
 * programs write 31 December 9999, the last day they can hold, for "no end".
 */
const FAR_MS = 100 * YEAR_MS;

/**
 * How many dates past the year ahead a repeat without an end gives at most, up
 * to a year after the last fixed event: thirteen years of a daily one. One
 * event in 2099 must not fill a small calendar with reminders.
 */
const MAX_FURTHER = 5_000;

/** The next date of a series in one direction, or null when none is left. */
type NextDate = () => IcalTime | null;

/**
 * The dates a repeat rule gives (same zone and time of day as DTSTART, which
 * is always one of them), read from the day of `pivot` outwards: `ahead` from
 * that day to the end of the window, `back` from the day before it to DTSTART.
 * Every period is worked out from its number, so the years in between cost
 * nothing, and a date is only looked for when it is asked for. The window may
 * grow in between: `ahead` then goes on where it had stopped. When a limit
 * ends a direction before the dates do, `stopped` hears the day it had come to.
 */
function ruleDates(
    ev: IcalEvent, rule: IcalRule, window: { to: number }, pivot: number,
    budget: { work: number }, stopped: (dir: 1 | -1, at: number) => void,
): { ahead: NextDate; back: NextDate } {
    const s = ev.start;
    const { until } = rule;
    // An end written as a plain date is the end of that day, where the event takes place.
    const untilMs = !until ? Infinity : toEpoch(until.date && !s.date ? { ...s, y: until.y, mo: until.mo, d: until.d, h: 23, mi: 59, s: 59 } : until);
    const startKey = ymd(s.y, s.mo, s.d);
    const at = (n: number): IcalTime => ({ ...s, y: Math.floor(n / 10_000), mo: Math.floor(n / 100) % 100, d: n % 100 });

    let y = s.y, mo = s.mo, d = s.d;
    if (rule.freq === "WEEKLY") {
        // Anchor each period on the week start (WKST) on or before DTSTART.
        const back = (weekdayOf(y, mo, d) - wdIndex(rule.wkst) + 7) % 7;
        const a = new Date(Date.UTC(y, mo - 1, d - back));
        y = a.getUTCFullYear(); mo = a.getUTCMonth() + 1; d = a.getUTCDate();
    }
    // What one period costs to evaluate, charged against the calendar's budget.
    const months = rule.byMonth.length || (rule.freq === "YEARLY" && rule.byMonthDay.length ? 12 : 1);
    const perPeriod = 1 + (rule.byDay.length + rule.byMonthDay.length) * months + rule.bySetPos.length;
    // Where COUNT ends: the number of that period, and the last of its dates that belongs.
    let last = { period: Infinity, date: Infinity };
    // The day the two directions part: the pivot's, or the last one of a series that is over by then.
    const near = Math.min(pivot, untilMs, window.to);
    const day = new Date(near);
    const split = ymd(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate());
    const begun = split > startKey;

    /**
     * Walks the periods from number `first` on, forwards (1) or backwards (-1).
     * Each call gives the next one with dates between `low` and `high` (both
     * left out), null at the end.
     */
    const walk = (first: number, dir: 1 | -1, low: number, high: number) => {
        let lastHit = first === 0 ? Date.UTC(s.y, s.mo - 1, s.d) : NaN;
        let seen = dir > 0 ? Date.UTC(s.y, s.mo - 1, s.d) : near;
        let k = 0;
        return (): { period: number; dates: number[] } | null => {
            for (;; k++) {
                const period = first + dir * k;
                if (period < 0 || period > last.period) return null;
                let py = y, pm = mo, pd = d;
                const step = rule.interval * period;
                if (rule.freq === "DAILY") { const a = new Date(Date.UTC(y, mo - 1, d + step)); py = a.getUTCFullYear(); pm = a.getUTCMonth() + 1; pd = a.getUTCDate(); }
                else if (rule.freq === "WEEKLY") { const a = new Date(Date.UTC(y, mo - 1, d + step * 7)); py = a.getUTCFullYear(); pm = a.getUTCMonth() + 1; pd = a.getUTCDate(); }
                else if (rule.freq === "MONTHLY") { const m0 = mo - 1 + step; py = y + Math.floor(m0 / 12); pm = (m0 % 12) + 1; pd = 1; }
                else if (rule.freq === "YEARLY") { py = y + step; pm = 1; pd = 1; }
                const periodMs = Date.UTC(py, pm - 1, pd);
                // Past the representable date range (a huge INTERVAL): NaN would
                // defeat the window check below, so stop here instead.
                if (!Number.isFinite(periodMs)) return null;
                // The whole period lies past the window: nothing later can be inside it.
                if (dir > 0 && periodMs - 2 * DAY_MS > Math.min(window.to, untilMs)) return null;
                // Periods walked, so a rule that never matches (BYMONTHDAY=31 in a
                // FEB-only rule) cannot spin forever.
                if (k >= 50_000 || budget.work <= 0) { stopped(dir, seen); return null; }
                seen = periodMs;
                if (Number.isNaN(lastHit)) lastHit = periodMs;
                const found = periodDates(rule, s, py, pm, pd);
                budget.work -= perPeriod + found.length;
                const dates = found.filter((n) => n > low && n < high && n <= last.date);
                if (dates.length > 0) { lastHit = periodMs; k++; return { period, dates }; }
                if (Math.abs(periodMs - lastHit) > MAX_IDLE_MS) return null;
            }
        };
    };

    const run = (first: number, dir: 1 | -1, low: number, high: number): NextDate => {
        const next = walk(first, dir, low, high);
        let dates: number[] = [], i = 0;
        // The end of the window this direction has no more dates in.
        let done = -Infinity;
        // DTSTART is the first date on the way ahead, the last one on the way back.
        let start = dir < 0 || !begun ? s : null;
        const takeStart = () => { const t = start; start = null; return t; };
        return () => {
            if (dir > 0 && start) return takeStart();
            while (done < window.to) {
                if (i === dates.length) {
                    const p = next();
                    if (!p) break;
                    dates = dir > 0 ? p.dates : p.dates.reverse();
                    i = 0;
                }
                const t = at(dates[i]);
                const ms = toEpoch(t);
                const inside = ms <= untilMs && ms < window.to;
                if (dir > 0 && !inside) break;
                i++;
                if (inside) return t;
            }
            done = dir > 0 ? window.to : Infinity;
            return takeStart();
        };
    };

    // COUNT is counted from DTSTART on, wherever the runs begin. When the walk
    // stops before the count is full, what lies further on may not belong to
    // the series, so it ends there as well.
    if (rule.count !== null) {
        const next = walk(0, 1, startKey, Infinity);
        let reached = { period: 0, date: startKey };
        for (let left = rule.count - 1; left > 0;) {
            const p = next();
            if (!p) break;
            const belong = Math.min(left, p.dates.length);
            reached = { period: p.period, date: p.dates[belong - 1] };
            left -= belong;
        }
        last = reached;
    }

    if (!begun) return { ahead: run(0, 1, startKey, Infinity), back: () => null };
    // Both directions begin in the period of the day they part at: a year of
    // lessons or a month of shifts lies on both sides of it.
    const days = (near - Date.UTC(y, mo - 1, d)) / DAY_MS;
    const years = day.getUTCFullYear() - y;
    const gone = rule.freq === "DAILY" ? days : rule.freq === "WEEKLY" ? days / 7 : rule.freq === "MONTHLY" ? years * 12 + day.getUTCMonth() + 1 - mo : years;
    const middle = Math.min(Math.max(0, Math.floor(gone / rule.interval)), last.period);
    // The way back is set up when it is first asked for: a file with very many
    // series may use up its limit before any of them gets there.
    let back: NextDate | null = null;
    return { ahead: run(middle, 1, split - 1, Infinity), back: () => (back ??= run(middle, -1, startKey, split))() };
}

/** A key that matches an EXDATE or RECURRENCE-ID to the occurrence it names. */
function instantKey(t: IcalTime): string {
    return t.date ? `d${ymd(t.y, t.mo, t.d)}` : `t${toEpoch(t)}`;
}

/** What a calendar shows, and whether that is all of it. */
export interface Expansion {
    occ: IcalOccurrence[];
    /**
     * Null when every date is there. When a limit left some out: the first and
     * the last day (UTC midnights) between which none is missing, whatever time
     * zone they are read in. Before and after them the list has gaps. What a
     * repeat without an end gives more than a year ahead is not missed.
     */
    cut: { from: number; to: number } | null;
}

/**
 * The events beyond the first `max`, counted from the ones nearest to `pivot`
 * outwards. One that is running then is the nearest there can be, and among
 * equals the order of the file decides.
 */
function beyond(events: IcalEvent[], max: number, pivot: number): Set<IcalEvent> {
    if (events.length <= max) return new Set();
    const far = Float64Array.from(events, (ev) => {
        const start = toEpoch(ev.start);
        return Math.max(start - pivot, pivot - start - eventLength(ev), 0);
    });
    const edge = far.slice().sort()[max];
    let places = max;
    for (const d of far) if (d < edge) places--;
    return new Set(events.filter((_, i) => far[i] > edge || (far[i] === edge && places-- <= 0)));
}

/**
 * Every occurrence that overlaps [from, to), sorted by start, and which days
 * can be relied on when a limit left some out.
 *
 * A repeating event yields one occurrence per date its rule, RDATEs and
 * DTSTART produce, minus its EXDATEs; an edited occurrence (an event with the
 * same UID and a RECURRENCE-ID) replaces the one it names. One that names no
 * date of a series, or whose series is not in the file, stands on its own.
 */
export function expandDates(cal: IcalCalendar, opts: ExpandOptions): Expansion {
    const maxPer = opts.maxPerEvent ?? Infinity;
    const maxSingle = opts.maxSingle ?? Infinity;
    let room = opts.maxTotal ?? 250_000;
    const pivot = opts.pivot ?? opts.from;
    const budget = { work: opts.maxWork ?? 4_000_000 };
    const to = opts.toTheEnd ? Infinity : opts.to;
    // How far a repeat is listed: one that has an end, and one that has none.
    const far = { to: opts.toTheEnd ? pivot + FAR_MS : opts.to };
    const endless = { to: opts.toTheEnd ? Math.min(pivot + YEAR_MS, opts.to) : opts.to };

    // What the limits leave out: the end of the last of it before the pivot,
    // and the start of the first of it after that.
    let before = -Infinity, after = Infinity;
    const leftOut = (start: number, end: number) => {
        if (end < opts.from || start >= to) return;
        if (end < pivot) before = Math.max(before, end);
        else after = Math.min(after, start);
    };
    const leftOutOnce = (ev: IcalEvent, t: IcalTime) => { const start = toEpoch(t); leftOut(start, start + eventLength(ev)); };

    const overrides = new Map<string, Map<string, IcalEvent>>();
    const masters = new Set<string>();
    for (const ev of cal.events) {
        if (ev.recurrenceId && ev.uid) {
            let m = overrides.get(ev.uid);
            if (!m) { m = new Map(); overrides.set(ev.uid, m); }
            m.set(instantKey(ev.recurrenceId), ev);
        } else if (ev.uid && (ev.rule || ev.rdates.length)) masters.add(ev.uid);
    }
    /** Without their series edited occurrences are single events. */
    const stray = (ev: IcalEvent) => !ev.uid || !masters.has(ev.uid);

    const dropped = cal.events.length <= maxSingle ? new Set<IcalEvent>()
        : beyond(cal.events.filter((ev) => (ev.recurrenceId ? stray(ev) : !ev.rule || ev.rule.unsupported)), maxSingle, pivot);
    for (const ev of dropped) { leftOutOnce(ev, ev.start); for (const t of ev.rdates) leftOutOnce(ev, t); }

    /**
     * The edited occurrences that are still to be placed. Their series places
     * them when it comes to the date they name. It may never do so: the edit can
     * name a date that is not in it any more, or one further on than it is
     * listed. So they have their room before any rule, and none is lost.
     */
    const edits: IcalEvent[] = [];
    for (const [uid, m] of overrides) {
        if (!masters.has(uid)) continue;
        for (const ev of m.values()) {
            const start = toEpoch(ev.start);
            if (start < to && start + eventLength(ev) >= opts.from) edits.push(ev);
        }
    }
    const unplaced = new Set(edits);
    const roomless = beyond(edits, room, pivot);
    room -= edits.length - roomless.size;

    /** The RDATEs of an event that are still to be placed, by key. They take their room before any rule does. */
    const listed = new Map<IcalEvent, Set<string>>();
    for (const ev of cal.events) {
        if (ev.recurrenceId || ev.rdates.length === 0 || dropped.has(ev)) continue;
        const keys = new Set<string>();
        for (const t of ev.rdates) {
            const k = instantKey(t);
            if (keys.size < room) keys.add(k);
            else if (!keys.has(k)) leftOutOnce(ev, t);
        }
        room -= keys.size;
        listed.set(ev, keys);
    }

    /** Adds one occurrence. False when it lies outside the window. */
    const push = (into: IcalOccurrence[], ev: IcalEvent, t: IcalTime, recurring: boolean, idx: number): boolean => {
        const start = toEpoch(t);
        const len = eventLength(ev);
        const end = start + len;
        if (end < opts.from || start >= to || (end === start && start < opts.from)) return false;
        // An edited occurrence can begin together with another date of its series.
        const edit = ev.recurrenceId ? `/${instantKey(ev.recurrenceId)}` : "";
        into.push({ event: ev, start, end: Math.max(end, start), allDay: t.date, recurring, key: `${ev.uid ?? `#${idx}`}@${start}${edit}` });
        return true;
    };

    // Repeat rules hand out their dates in turns, one each. When a cap is
    // reached, the short series are whole and the long ones equally far along,
    // whatever their order in the file.
    const series = new Map<number, { back: IcalOccurrence[]; ahead: IcalOccurrence[]; rest: (() => void) | null }>();
    interface OpenSeries { turn: () => boolean; stop: () => void }
    const open: OpenSeries[] = [];
    /** Those that can go on when `endless` is moved. */
    const later: OpenSeries[] = [];
    const seriesRoom = room;
    cal.events.forEach((ev, idx) => {
        if (ev.recurrenceId || (!ev.rule && ev.rdates.length === 0) || dropped.has(ev)) return;
        // A rule this reader does not expand adds nothing to what the file writes out.
        const rule = ev.rule?.unsupported ? null : ev.rule;
        const rdates = listed.get(ev);
        const own = ev.uid ? overrides.get(ev.uid) : undefined;
        const len = eventLength(ev);
        /** All its dates up to `back` and from `ahead` on are left out. */
        const missing = (back: number, ahead: number) => {
            if (back > -Infinity) leftOut(-Infinity, back + len);
            if (ahead < Infinity) leftOut(ahead, Infinity);
        };
        // Every open series takes a place for its next date. One more than
        // there are places could not be given any, and would only cost memory.
        const full = room <= 0 || open.length >= seriesRoom;
        if (rule && full) {
            const start = toEpoch(ev.start), end = rule.until ? toEpoch(rule.until) + DAY_MS : Infinity;
            if (end + len < pivot) missing(end, Infinity);
            else missing(-Infinity, start);
            if (!rdates) return;
        }
        const back: IcalOccurrence[] = [], ahead: IcalOccurrence[] = [];
        const ex = ev.exdates.length > 0 ? new Set(ev.exdates.map(instantKey)) : null;
        const place = (into: IcalOccurrence[], t: IcalTime): boolean => {
            const k = instantKey(t);
            // An RDATE its rule gives as well shows once, and gives its room back.
            if (rdates?.delete(k)) room++;
            if (ex?.has(k)) return false;
            let moved = own?.get(k);
            if (own && !moved && !t.date) {
                // Some programs name the day alone. That is one date, not all of that day.
                const byDay = own.get(instantKey({ ...t, date: true }));
                if (byDay && unplaced.has(byDay)) moved = byDay;
            }
            if (moved && unplaced.delete(moved) && !roomless.has(moved)) room++;
            return moved ? push(into, moved, moved.start, true, idx) : push(into, ev, t, true, idx);
        };
        const rest = rdates ? () => { for (const t of ev.rdates) if (rdates.has(instantKey(t))) place(ahead, t); } : null;
        series.set(idx, { back, ahead, rest });
        if (!rule) { place(ahead, ev.start); return; }
        if (full) return;

        const window = hasEnd(rule, pivot) ? far : endless;
        const dates = ruleDates(ev, rule, window, pivot, budget, (dir, at) => {
            // The day is that of the place itself; its evening can be the next day in UTC.
            if (dir > 0) missing(-Infinity, at);
            else missing(at + DAY_MS, Infinity);
        });
        /** No more turns: its next date on either side is the first one missing there. */
        const stop = () => {
            const a = dates.back(), b = dates.ahead();
            missing(a ? toEpoch(a) : -Infinity, b ? toEpoch(b) : Infinity);
        };
        let forward = false, given = 0;
        const turn = (): boolean => {
            // One date ahead, the next one back; a side that has run out is passed over.
            for (let side = 0; side < 2 && given < maxPer; side++) {
                forward = !forward;
                const t = forward ? dates.ahead() : dates.back();
                if (!t) continue;
                if (place(forward ? ahead : back, t)) room--;
                if (++given < maxPer) return true;
            }
            if (given >= maxPer) stop();
            return false;
        };
        const s = { turn, stop };
        if (window === endless && endless.to < opts.to) later.push(s);
        if (turn()) open.push(s);
    });
    /** Goes round until there is no place left or nobody has a date. Returns those who had more. */
    const deal = (waiting: OpenSeries[], rounds = Infinity) => {
        for (let n = 0; n < rounds && waiting.length > 0 && room > 0; n++) waiting = waiting.filter((s) => room <= 0 || s.turn());
        return waiting;
    };
    /** Asks them where they stop, as long as a day is left that can be whole. */
    const ask = (waiting: OpenSeries[]) => { while (waiting.length > 0 && after - before > 3 * DAY_MS) waiting.pop()!.stop(); };
    // Handed over, so that a series that has run out is let go.
    ask(deal(open.splice(0)));
    // Nobody led to these any more. The ones with room are added below.
    for (const ev of roomless) if (unplaced.delete(ev)) leftOutOnce(ev, ev.start);
    // Whether something is missed is settled here. How far the repeats without
    // an end get beyond the year ahead only matters when something is.
    const whole = before === -Infinity && after === Infinity;
    endless.to = opts.to;
    const short = deal(later, MAX_FURTHER);
    if (!whole) ask(short);

    const out: IcalOccurrence[] = [];
    cal.events.forEach((ev, idx) => {
        const s = series.get(idx);
        if (s) {
            s.rest?.();
            for (let i = s.back.length - 1; i >= 0; i--) out.push(s.back[i]);
            for (const o of s.ahead) out.push(o);
        } else if (!dropped.has(ev) && (ev.recurrenceId ? stray(ev) : !ev.rule)) push(out, ev, ev.start, false, idx);
    });
    // Last, because an RDATE placed just now can be the date an edit names.
    for (const ev of unplaced) push(out, ev, ev.start, true, 0);
    // The order of localeCompare, set up once: some engines build a collator for
    // every single call, and a file can put very many events at one time.
    const byTitle = typeof Intl.Collator === "function" ? new Intl.Collator().compare : (a: string, b: string) => a.localeCompare(b);
    out.sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay) || byTitle(a.event.summary, b.event.summary));

    if (whole) return { occ: out, cut: null };
    const midnight = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
    // A time can fall on the day before or after its UTC day, so one more day
    // is taken off on either side.
    let from = midnight(before > -Infinity ? before + 2 * DAY_MS : out[0]?.start ?? pivot);
    let until = midnight(after < Infinity ? after - 2 * DAY_MS : out[out.length - 1]?.start ?? pivot);
    // Nothing in between is sure to be whole: more is going on at once than the limits allow.
    if (!(from <= until)) from = until = midnight(pivot);
    return { occ: out, cut: { from, to: until } };
}

/** The dates of `expandDates` alone, for a caller that shows a part or sets no limit. */
export function expandOccurrences(cal: IcalCalendar, opts: ExpandOptions): IcalOccurrence[] {
    return expandDates(cal, opts).occ;
}

/**
 * What a viewer asks for that reads a calendar in the page itself (share page,
 * public tool, phone) and not in a worker. A hostile file stays small there,
 * and an honest one is whole: sixty weekly series over eleven years give
 * 38,000 dates for less than a tenth of the work.
 */
export const PAGE_LIMITS = { maxTotal: 50_000, maxSingle: 50_000, maxWork: 1_000_000 } as const;

/** Whether a repeat ends by itself, as far ahead of `pivot` as anybody looks. */
function hasEnd(rule: IcalRule, pivot: number): boolean {
    return rule.count !== null || (rule.until !== null && toEpoch(rule.until) <= pivot + FAR_MS);
}

/** The last date that is listed of a series that ends after a number of times, its first one when that is out of reach. */
function lastCounted(ev: IcalEvent, rule: IcalRule, now: number, budget: { work: number }): number {
    const far = now + FAR_MS;
    return toEpoch(ruleDates(ev, rule, { to: far }, far, budget, () => {}).back() ?? ev.start);
}

/**
 * The window a viewer expands a whole calendar into: from its first event to
 * a year past whichever is later, its last fixed event or today. Repeating
 * events with no end stop there instead of running forever; what has an end
 * is listed to it. A count or a listed date does not move `to`: its last day
 * can be decades away, and nobody misses a weekly meeting there.
 */
export function calendarWindow(cal: IcalCalendar, now = Date.now()): { from: number; to: number; toTheEnd: true; pivot: number } {
    let min = Infinity, max = -Infinity;
    for (const ev of cal.events) {
        const s = toEpoch(ev.start);
        if (s < min) min = s;
        for (const t of ev.rdates) min = Math.min(min, toEpoch(t));
        const last = ev.rule && !hasEnd(ev.rule, now) ? s : ev.rule?.until ? Math.max(s, toEpoch(ev.rule.until)) : s + eventLength(ev);
        if (last > max) max = last;
    }
    if (!Number.isFinite(min)) return { from: now, to: now, toTheEnd: true, pivot: now };
    return { from: min - DAY_MS, to: Math.min(Math.max(max, now), now + FAR_MS) + YEAR_MS, toTheEnd: true, pivot: now };
}

/**
 * The dates a calendar covers, as written: its first event to its last fixed
 * event or the end of its last bounded series. Endless repeats count from
 * where they start, so a yearly birthday does not stretch the span to however
 * far ahead a viewer happened to expand it.
 */
export function calendarSpan(cal: IcalCalendar, now = Date.now()): { first: number; last: number } {
    let first = Infinity, last = -Infinity;
    const budget = { work: 500_000 };
    for (const ev of cal.events) {
        const s = toEpoch(ev.start);
        const { rule } = ev;
        let end = s;
        if (rule && hasEnd(rule, now)) {
            // An end before the start leaves the first date.
            if (rule.until) end = Math.max(s, toEpoch(rule.until));
            else if (!rule.unsupported && budget.work > 0) end = lastCounted(ev, rule, now, budget);
        }
        first = Math.min(first, s);
        last = Math.max(last, end);
        for (const t of ev.rdates) {
            const ms = toEpoch(t);
            first = Math.min(first, ms);
            last = Math.max(last, ms);
        }
    }
    return Number.isFinite(first) ? { first, last } : { first: 0, last: 0 };
}

/** Whole-calendar expansion with the viewer defaults. */
export function expandCalendar(cal: IcalCalendar, now = Date.now()): IcalOccurrence[] {
    return expandOccurrences(cal, calendarWindow(cal, now));
}

// ── Helpers for viewers ────────────────────────────────────────────────────

/**
 * The VTIMEZONE blocks of the zones this event names. A program that does not
 * know such a name goes by the block. Moves through the text once.
 */
function zoneBlocks(text: string, event: string): string[] {
    const blocks: string[] = [];
    // A long line goes on in the next one, after a space.
    const used = new Set([...event.replace(/\r?\n[ \t]/g, "").matchAll(/;TZID=(?:"([^"\r\n]*)"|([^;:\r\n]*))/gi)].map((m) => m[1] ?? m[2]));
    if (used.size === 0) return blocks;
    const END = "END:VTIMEZONE";
    for (let at = text.indexOf("BEGIN:VTIMEZONE"); at !== -1;) {
        const end = text.indexOf(END, at);
        if (end === -1) break;
        const block = text.slice(at, end + END.length);
        const id = /^TZID(?:;[^:\r\n]*)?:(.*)$/im.exec(block.replace(/\r?\n[ \t]/g, ""))?.[1].trim();
        // Once each: a file can repeat a block as often as it likes.
        if (id !== undefined && used.delete(id)) blocks.push(block);
        if (used.size === 0) break;
        at = text.indexOf("BEGIN:VTIMEZONE", end);
    }
    return blocks;
}

/** The one VEVENT as its own .ics text, with the calendar header and the zones it names. */
export function singleEventIcs(text: string, ev: IcalEvent): string {
    const body = text.slice(ev.source[0], ev.source[1]).replace(/\r?\n$/, "");
    return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//dosya//calendar viewer//EN", ...zoneBlocks(text, body), body, "END:VCALENDAR", ""].join("\r\n");
}

/** Whether an occurrence's first and last day differ (all-day: more than one day). */
export function isMultiDay(o: IcalOccurrence, tz?: string): boolean {
    if (o.allDay) return o.end - o.start > DAY_MS;
    if (o.end <= o.start) return false;
    return dayKey(o.start, false, tz) !== dayKey(o.end - 1, false, tz);
}

const dayNames = new Map<number, string>();
/** yyyy-mm-dd of a day counted from 1970. Lists and month grids ask for the same few days once for every event on them. */
function dayName(day: number): string {
    let name = dayNames.get(day);
    if (name === undefined) {
        name = new Date(day * DAY_MS).toISOString().slice(0, 10);
        if (dayNames.size >= 1_000) dayNames.clear();
        dayNames.set(day, name);
    }
    return name;
}

/**
 * A day as yyyy-mm-dd: timed instants in `tz` (the viewer's zone when
 * omitted), all-day dates as written. It goes through the remembered offsets,
 * because a list names the day of every date it holds.
 */
export function dayKey(epoch: number, allDay: boolean, tz?: string): string {
    if (allDay) return dayName(Math.floor(epoch / DAY_MS));
    if (tz) return dayName(Math.floor((epoch + zoneOffset(epoch, tz)) / DAY_MS));
    const d = new Date(epoch);
    return dayName(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);
}

/**
 * Every day key an occurrence touches, capped at 62 days. A grid passes the
 * days it shows (UTC midnights, `to` left out): then the cap counts from there,
 * and an event that began a year ago is still found in this month. The list
 * may hold a day more on either side, for viewers behind or ahead of UTC.
 */
export function occurrenceDays(o: IcalOccurrence, tz?: string, shown?: { from: number; to: number }): string[] {
    const start = shown ? Math.max(o.start, shown.from - DAY_MS) : o.start;
    const lastMs = Math.min(o.end > o.start ? o.end - 1 : o.start, shown ? shown.to + DAY_MS : Infinity);
    if (lastMs < start) return [];
    const first = dayKey(start, o.allDay, tz);
    const last = dayKey(lastMs, o.allDay, tz);
    if (first === last) return [first];
    const out: string[] = [];
    const [y, m, d] = first.split("-").map(Number);
    const day = Date.UTC(y, m - 1, d) / DAY_MS;
    for (let i = 0; i < 62; i++) {
        const k = dayName(day + i);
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
