import { describe, expect, it } from "vitest";
import {
    calendarSpan, calendarWindow, dayKey, expandCalendar, expandDates, expandOccurrences, findConferenceLink, googleCalendarLink, isConferenceUrl,
    occurrenceDays, PAGE_LIMITS, parseDuration, parseIcal, resolveZone, singleEventIcs, toEpoch, unescapeText,
} from "./ical";

const ics = (...lines: string[]) => lines.join("\r\n") + "\r\n";

const TAKEOUT = ics(
    "BEGIN:VCALENDAR",
    "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Personal",
    "X-WR-TIMEZONE:Australia/Brisbane",
    "BEGIN:VEVENT",
    "DTSTART;TZID=Australia/Brisbane:20261102T090000",
    "DTEND;TZID=Australia/Brisbane:20261102T093000",
    "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;UNTIL=20261218T235959Z",
    "EXDATE;TZID=Australia/Brisbane:20261104T090000",
    "UID:standup@google.com",
    "SUMMARY:Team standup",
    "ORGANIZER;CN=Priya Shah:mailto:priya@example.com",
    "ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Alex M",
    " organ;X-NUM-GUESTS=0:mailto:alex@example.com",
    "ATTENDEE;PARTSTAT=DECLINED;CN=\"Lee, Hannah\":mailto:hannah@example.com",
    "DESCRIPTION:Join: https://meet.google.com/xpq-rmtd-bkw\\nAgenda\\, notes",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "DESCRIPTION:This is an event reminder",
    "TRIGGER:-P0DT0H10M0S",
    "END:VALARM",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "DTSTART;TZID=Australia/Brisbane:20261106T100000",
    "DTEND;TZID=Australia/Brisbane:20261106T103000",
    "RECURRENCE-ID;TZID=Australia/Brisbane:20261106T090000",
    "UID:standup@google.com",
    "SUMMARY:Team standup (moved)",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "DTSTART;VALUE=DATE:20191103",
    "DTEND;VALUE=DATE:20191104",
    "RRULE:FREQ=YEARLY",
    "UID:bday@google.com",
    "SUMMARY:Mum's birthday",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "DTSTART:20261106T204000Z",
    "DTEND:20261106T221500Z",
    "UID:flight@google.com",
    "SUMMARY:Flight QF 512",
    "LOCATION:Brisbane Airport (BNE)\\, T3",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "DTSTART;VALUE=DATE:20261107",
    "DTEND;VALUE=DATE:20261110",
    "UID:trip@google.com",
    "SUMMARY:Sydney weekend",
    "END:VEVENT",
    "BEGIN:VTODO",
    "SUMMARY:not an event",
    "END:VTODO",
    "END:VCALENDAR",
);

describe("parseIcal", () => {
    const cal = parseIcal(TAKEOUT);

    it("reads the calendar header", () => {
        expect(cal.name).toBe("Personal");
        expect(cal.timeZone).toBe("Australia/Brisbane");
        expect(cal.method).toBe("PUBLISH");
        expect(cal.events).toHaveLength(5);
        expect(cal.todoCount).toBe(1);
    });

    it("unfolds lines, unescapes text and keeps alarm text off the event", () => {
        const ev = cal.events[0];
        expect(ev.summary).toBe("Team standup");
        expect(ev.description).toBe("Join: https://meet.google.com/xpq-rmtd-bkw\nAgenda, notes");
        expect(ev.attendees.map((a) => a.name)).toEqual(["Alex Morgan", "Lee, Hannah"]);
        expect(ev.attendees.map((a) => a.status)).toEqual(["accepted", "declined"]);
        expect(ev.attendees[0].email).toBe("alex@example.com");
        expect(ev.organizer).toMatchObject({ name: "Priya Shah", email: "priya@example.com" });
        expect(ev.alarms).toEqual([10]);
        expect(ev.conference).toBe("https://meet.google.com/xpq-rmtd-bkw");
    });

    it("reads repeat rules", () => {
        const rule = cal.events[0].rule!;
        expect(rule.freq).toBe("WEEKLY");
        expect(rule.byDay.map((b) => b.wd)).toEqual(["MO", "TU", "WE", "TH", "FR"]);
        expect(rule.until && toEpoch(rule.until)).toBe(Date.UTC(2026, 11, 18, 23, 59, 59));
    });

    it("converts zoned, UTC and all-day times", () => {
        // Brisbane is UTC+10 with no daylight saving.
        expect(toEpoch(cal.events[0].start)).toBe(Date.UTC(2026, 10, 1, 23, 0));
        expect(toEpoch(cal.events[3].start)).toBe(Date.UTC(2026, 10, 6, 20, 40));
        expect(cal.events[2].start.date).toBe(true);
        expect(toEpoch(cal.events[2].start)).toBe(Date.UTC(2019, 10, 3));
    });

    it("cuts one event back out as its own file", () => {
        const one = singleEventIcs(TAKEOUT, cal.events[3]);
        expect(one.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
        expect(one).toContain("SUMMARY:Flight QF 512\r\n");
        expect(one).toContain("END:VEVENT\r\nEND:VCALENDAR\r\n");
        expect(one).not.toContain("Sydney weekend");
        expect(parseIcal(one).events).toHaveLength(1);
    });

    it("never throws on junk and accepts bare LF files", () => {
        expect(parseIcal("").events).toEqual([]);
        expect(parseIcal("hello\nworld").events).toEqual([]);
        expect(parseIcal("BEGIN:VEVENT\nSUMMARY:no start\nEND:VEVENT").events).toEqual([]);
        const lf = parseIcal("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20260101T100000Z\nSUMMARY:x\nEND:VEVENT\nEND:VCALENDAR\n");
        expect(lf.events[0].summary).toBe("x");
    });
});

describe("expandOccurrences", () => {
    const cal = parseIcal(TAKEOUT);
    const nov = (d: number, h = 0) => Date.UTC(2026, 10, d, h);

    it("expands weekdays, drops the EXDATE and swaps in the moved occurrence", () => {
        const occ = expandOccurrences(cal, { from: nov(1), to: nov(8) }).filter((o) => o.event.uid === "standup@google.com");
        // Mon 2, Tue 3, (Wed 4 excluded), Thu 5, Fri 6 moved to 10:00.
        expect(occ.map((o) => new Date(o.start).toISOString())).toEqual([
            "2026-11-01T23:00:00.000Z",
            "2026-11-02T23:00:00.000Z",
            "2026-11-04T23:00:00.000Z",
            "2026-11-06T00:00:00.000Z",
        ]);
        expect(occ[3].event.summary).toBe("Team standup (moved)");
        expect(occ.every((o) => o.recurring)).toBe(true);
    });

    it("stops a series at UNTIL", () => {
        const occ = expandOccurrences(cal, { from: nov(1), to: Date.UTC(2027, 5, 1) }).filter((o) => o.event.uid === "standup@google.com");
        expect(new Date(occ[occ.length - 1].start).toISOString()).toBe("2026-12-17T23:00:00.000Z");
    });

    it("repeats a yearly all-day event every year from its first date", () => {
        const occ = expandOccurrences(cal, { from: Date.UTC(2019, 0, 1), to: Date.UTC(2027, 0, 1) }).filter((o) => o.event.uid === "bday@google.com");
        expect(occ).toHaveLength(8);
        expect(occ.every((o) => o.allDay && new Date(o.start).getUTCDate() === 3)).toBe(true);
    });

    it("keeps a multi-day all-day event on every day it covers", () => {
        const trip = expandOccurrences(cal, { from: nov(1), to: nov(30) }).find((o) => o.event.uid === "trip@google.com")!;
        expect(occurrenceDays(trip)).toEqual(["2026-11-07", "2026-11-08", "2026-11-09"]);
    });

    it("finds the days of a long event that a grid shows, however long ago it began", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR",
            "BEGIN:VEVENT", "UID:fair", "SUMMARY:fair", "DTSTART;VALUE=DATE:20250105", "DTEND;VALUE=DATE:20261113", "END:VEVENT",
            "BEGIN:VEVENT", "UID:endless", "SUMMARY:endless", "DTSTART:20250105T230000Z", "DURATION:P900000W", "END:VEVENT", "END:VCALENDAR"));
        const [fair, endless] = expandOccurrences(c, { from: 0, to: nov(30) });
        // The grid of November 2026: six weeks at most, Monday first.
        const shown = { from: Date.UTC(2026, 9, 26), to: Date.UTC(2026, 11, 7) };
        const inGrid = (days: string[]) => days.filter((k) => k >= "2026-10-26" && k < "2026-12-07");
        expect(inGrid(occurrenceDays(fair))).toEqual([]);
        expect(inGrid(occurrenceDays(fair, undefined, shown))).toHaveLength(18);
        expect(inGrid(occurrenceDays(fair, undefined, shown)).at(-1)).toBe("2026-11-12");
        for (const tz of ["Pacific/Pago_Pago", "UTC", "Pacific/Kiritimati"]) expect(inGrid(occurrenceDays(endless, tz, shown))).toHaveLength(42);
        // Over before the grid begins.
        expect(occurrenceDays(fair, undefined, { from: Date.UTC(2027, 0, 4), to: Date.UTC(2027, 1, 1) })).toEqual([]);
    });

    it("handles monthly by weekday ordinal, last weekday and BYSETPOS", () => {
        const c = parseIcal(ics(
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT", "UID:a", "SUMMARY:2nd Tue", "DTSTART:20260113T090000Z", "RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=4", "END:VEVENT",
            "BEGIN:VEVENT", "UID:b", "SUMMARY:last Fri", "DTSTART:20260130T090000Z", "RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3", "END:VEVENT",
            "BEGIN:VEVENT", "UID:c", "SUMMARY:last weekday", "DTSTART:20260130T090000Z", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3", "END:VEVENT",
            "BEGIN:VEVENT", "UID:d", "SUMMARY:31st", "DTSTART:20260131T090000Z", "RRULE:FREQ=MONTHLY;COUNT=3", "END:VEVENT",
            "BEGIN:VEVENT", "UID:e", "SUMMARY:every 2 days", "DTSTART:20260101T090000Z", "RRULE:FREQ=DAILY;INTERVAL=2;COUNT=3", "END:VEVENT",
            "END:VCALENDAR",
        ));
        const days = (uid: string) => expandOccurrences(c, { from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1) })
            .filter((o) => o.event.uid === uid).map((o) => new Date(o.start).toISOString().slice(0, 10));
        expect(days("a")).toEqual(["2026-01-13", "2026-02-10", "2026-03-10", "2026-04-14"]);
        expect(days("b")).toEqual(["2026-01-30", "2026-02-27", "2026-03-27"]);
        expect(days("c")).toEqual(["2026-01-30", "2026-02-27", "2026-03-31"]);
        // Months without a 31st are skipped, as RFC 5545 says.
        expect(days("d")).toEqual(["2026-01-31", "2026-03-31", "2026-05-31"]);
        expect(days("e")).toEqual(["2026-01-01", "2026-01-03", "2026-01-05"]);
    });

    it("keeps wall-clock time across a daylight-saving change", () => {
        const c = parseIcal(ics(
            "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:Gym",
            "DTSTART;TZID=Europe/London:20260323T180000", "DTEND;TZID=Europe/London:20260323T190000",
            "RRULE:FREQ=WEEKLY;COUNT=2", "END:VEVENT", "END:VCALENDAR",
        ));
        const occ = expandCalendar(c, Date.UTC(2026, 2, 1));
        expect(occ.map((o) => new Date(o.start).toISOString())).toEqual(["2026-03-23T18:00:00.000Z", "2026-03-30T17:00:00.000Z"]);
    });

    it("bounds endless repeats to the calendar window", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:Daily", "DTSTART:20260101T090000Z", "RRULE:FREQ=DAILY", "END:VEVENT", "END:VCALENDAR"));
        const now = Date.UTC(2026, 0, 1);
        const w = calendarWindow(c, now);
        expect(w.to).toBeGreaterThan(now);
        const occ = expandCalendar(c, now);
        expect(occ.length).toBeGreaterThan(360);
        expect(occ.length).toBeLessThan(370);
    });

    it("shows an edited occurrence whose series is missing", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:orphan", "RECURRENCE-ID:20260105T090000Z", "DTSTART:20260105T100000Z", "SUMMARY:Lone", "END:VEVENT", "END:VCALENDAR"));
        expect(expandCalendar(c, Date.UTC(2026, 0, 1)).map((o) => o.event.summary)).toEqual(["Lone"]);
    });

    describe("an edited occurrence that its series does not lead to", () => {
        const now = Date.UTC(2026, 11, 23);
        const series = (...more: string[]) => ["BEGIN:VEVENT", "UID:a", "SUMMARY:weekly", "DTSTART;TZID=Europe/Berlin:20260105T100000", ...more, "END:VEVENT"];
        const edited = (recurrenceId: string, start = "20260113T100000") => ["BEGIN:VEVENT", "UID:a", "SUMMARY:edited", `RECURRENCE-ID${recurrenceId}`, `DTSTART;TZID=Europe/Berlin:${start}`, "END:VEVENT"];
        const read = (...events: string[][]) => {
            const c = parseIcal(ics("BEGIN:VCALENDAR", ...events.flat(), "END:VCALENDAR"));
            const { occ, cut } = expandDates(c, calendarWindow(c, now));
            expect(cut).toBeNull();
            expect(new Set(occ.map((o) => o.key)).size).toBe(occ.length);
            return occ;
        };
        const days = (occ: { start: number; event: { summary: string } }[], summary: string) =>
            occ.filter((o) => o.event.summary === summary).map((o) => new Date(o.start).toISOString().slice(5, 10));

        it.each([
            ["the series was moved to another time later", ["RRULE:FREQ=WEEKLY;COUNT=5"], ";TZID=Europe/Berlin:20260112T093000", ["01-05", "01-12", "01-19", "01-26", "02-02"]],
            ["it names a day after the end", ["RRULE:FREQ=WEEKLY;UNTIL=20260111T230000Z"], ";TZID=Europe/Berlin:20260112T100000", ["01-05"]],
            ["its date is deleted as well", ["RRULE:FREQ=WEEKLY;COUNT=3", "EXDATE;TZID=Europe/Berlin:20260112T100000"], ";TZID=Europe/Berlin:20260112T100000", ["01-05", "01-19"]],
            ["the rule is one this reader does not expand", ["RRULE:FREQ=YEARLY;BYWEEKNO=2,3"], ";TZID=Europe/Berlin:20260112T100000", ["01-05"]],
        ])("is shown at its own start: %s", (_, rule, recurrenceId, rest) => {
            const occ = read(series(...rule), edited(recurrenceId));
            expect(days(occ, "edited")).toEqual(["01-13"]);
            expect(days(occ, "weekly")).toEqual(rest);
            expect(occ.every((o) => o.recurring)).toBe(true);
        });

        it("replaces the date of a plain day it names, once", () => {
            const occ = read(series("RRULE:FREQ=WEEKLY;COUNT=3", "RDATE;TZID=Europe/Berlin:20260112T180000"), edited(";VALUE=DATE:20260112"));
            expect(days(occ, "edited")).toEqual(["01-13"]);
            expect(days(occ, "weekly")).toEqual(["01-05", "01-12", "01-19"]);
        });

        it("is there once when it names a date the file lists", () => {
            const occ = read(series("RRULE:FREQ=WEEKLY;COUNT=2", "RDATE;TZID=Europe/Berlin:20260301T100000"), edited(";TZID=Europe/Berlin:20260301T100000", "20260302T100000"));
            expect(days(occ, "edited")).toEqual(["03-02"]);
            expect(days(occ, "weekly")).toEqual(["01-05", "01-12"]);
        });

        it("has a key of its own when it begins together with a date of the series", () => {
            expect(read(series("RRULE:FREQ=WEEKLY;COUNT=3"), edited(";TZID=Europe/Berlin:20260112T100000", "20260119T100000"))).toHaveLength(3);
        });

        it("counts only when it lies in the part asked for, and an older version of the same edit never does", () => {
            const c = parseIcal(ics("BEGIN:VCALENDAR", ...series("RRULE:FREQ=WEEKLY"), ...edited(":20270104T090000Z", "20270105T100000"), ...edited(":20270104T090000Z", "20260114T100000"), "END:VCALENDAR"));
            const summaries = (from: number, to: number) => expandOccurrences(c, { from, to }).map((o) => o.event.summary);
            expect(summaries(Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 16))).toEqual(["weekly", "weekly", "edited"]);
            expect(summaries(Date.UTC(2026, 1, 1), Date.UTC(2026, 1, 8))).toEqual(["weekly"]);
            expect(summaries(Date.UTC(2027, 0, 3), Date.UTC(2027, 0, 6))).toEqual([]);
        });
    });

    it("reads BYHOUR, BYMINUTE and BYSECOND that only repeat the start time", () => {
        const count = (start: string, rule: string) => {
            const c = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", `DTSTART${start}`, `RRULE:${rule}`, "END:VEVENT", "END:VCALENDAR"));
            return [expandCalendar(c, Date.UTC(2026, 0, 1)).length, c.events[0].rule!.unsupported];
        };
        expect(count(";TZID=Europe/Berlin:20260105T100000", "FREQ=DAILY;COUNT=20;BYHOUR=10;BYMINUTE=0")).toEqual([20, false]);
        expect(count(":20260105T093015Z", "FREQ=WEEKLY;COUNT=4;BYDAY=MO;BYHOUR=09,9;BYMINUTE=30;BYSECOND=15")).toEqual([4, false]);
        // On a whole day they mean nothing, as RFC 5545 says.
        expect(count(";VALUE=DATE:20260105", "FREQ=MONTHLY;COUNT=3;BYHOUR=9")).toEqual([3, false]);
        // Another time, a second one or no value: not a repeat of the start.
        for (const by of ["BYHOUR=11", "BYHOUR=10,14", "BYHOUR=", "BYHOUR=x", "BYMINUTE=30", "BYWEEKNO=2", "BYYEARDAY=5"]) {
            expect(count(":20260105T100000Z", `FREQ=DAILY;COUNT=20;${by}`), by).toEqual([1, true]);
        }
        expect(count(":20260105T100000Z", "FREQ=HOURLY;COUNT=20;BYHOUR=10")).toEqual([1, true]);
    });
});

describe("what stays when a calendar repeats more often than the caps allow", () => {
    const now = Date.UTC(2026, 11, 22);
    const DAY = 86_400_000;
    const event = (uid: string, start: string, ...more: string[]) => [
        "BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${uid}`, `DTSTART:${start}T080000Z`, `DTEND:${start}T083000Z`, ...more, "END:VEVENT",
    ];
    const cal = (...events: string[][]) => parseIcal(ics("BEGIN:VCALENDAR", ...events.flat(), "END:VCALENDAR"));
    const two = (n: number) => String(n).padStart(2, "0");
    type Cal = ReturnType<typeof parseIcal>;
    /** What the phone asks for (calendarRead.ts). */
    const phone = (c: Cal) => expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 20_000 });
    /** Every date in the window, with the caps out of the way. */
    const whole = (c: Cal) => expandOccurrences(c, { ...calendarWindow(c, now), maxPerEvent: 1_000_000, maxTotal: 1_000_000, maxWork: Infinity });
    const uids = (occ: { event: { uid: string | null } }[]) => new Set(occ.map((o) => o.event.uid));
    const starts = (occ: { start: number }[]) => occ.map((o) => o.start);

    /** At most 5,000 dates of each repeat. */
    const five = (c: Cal) => expandOccurrences(c, { ...calendarWindow(c, now), maxPerEvent: 5_000 });

    it("a daily event keeps every date since it began", () => {
        const c = cal(event("pill", "20100101", "RRULE:FREQ=DAILY"), event("lunch", "20120304"), event("party", "20130601"));
        const occ = expandCalendar(c, now);
        expect(occ.filter((o) => o.event.uid === "pill")).toHaveLength((Date.UTC(2027, 11, 22) - Date.UTC(2010, 0, 1)) / DAY + 1);
        expect(new Date(occ[0].start).getUTCFullYear()).toBe(2010);
    });

    it("a daily event that started long ago still has its dates around today", () => {
        const occ = five(cal(event("pill", "20100101", "RRULE:FREQ=DAILY")));
        expect(occ).toHaveLength(5_000);
        expect(occ.filter((o) => o.start >= now)).toHaveLength(366);
        // Without a gap: every date from the first one kept to the last.
        expect(occ[occ.length - 1].start - occ[0].start).toBe(4_999 * DAY);
    });

    it.each([
        ["every weekday since 2005", "20050103", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"],
        ["several days of a month", "19600101", "FREQ=MONTHLY;BYMONTHDAY=1,5,9,13,17,21,25,-1"],
        ["many days of a year", "20050101", "FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA"],
        ["a series that ended years ago", "20000101", "FREQ=DAILY;UNTIL=20200101T000000Z"],
        ["a series with an end far ahead", "20160101", "FREQ=DAILY;UNTIL=20991231T000000Z"],
        ["a counted series", "20050101", "FREQ=DAILY;COUNT=9000"],
        ["a zone with daylight saving", "20050101", "FREQ=DAILY"],
    ])("keeps one unbroken run of dates around today: %s", (name, start, rule) => {
        const c = name.includes("zone")
            ? parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", `DTSTART;TZID=Europe/Berlin:${start}T013000`, `RRULE:${rule}`, "END:VEVENT", "END:VCALENDAR"))
            : cal(event("x", start, `RRULE:${rule}`));
        const all = starts(whole(c));
        const kept = starts(five(c));
        expect(all.length).toBeGreaterThan(5_000);
        expect(kept).toHaveLength(5_000);
        const from = all.indexOf(kept[0]);
        expect(kept).toEqual(all.slice(from, from + 5_000));
        // The date nearest to today is among them, and the oldest are the ones that went.
        const nearest = all.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a));
        expect(kept).toContain(nearest);
        expect(kept).not.toContain(all[0]);
    });

    it("COUNT is still counted from the first date", () => {
        const occ = expandCalendar(cal(event("course", "20260105", "RRULE:FREQ=WEEKLY;COUNT=10")), now);
        expect(occ).toHaveLength(10);
        expect(new Date(occ[9].start).toISOString().slice(0, 10)).toBe("2026-03-09");
        for (const [count, last] of [[0, "2026-01-05"], [1, "2026-01-05"], [2, "2026-01-12"]] as const) {
            const few = expandCalendar(cal(event("course", "20260105", `RRULE:FREQ=WEEKLY;COUNT=${count}`)), now);
            expect(few).toHaveLength(Math.max(1, count));
            expect(new Date(few[few.length - 1].start).toISOString().slice(0, 10)).toBe(last);
        }
    });

    it("never shows a date behind the end of a counted series, even when that end is out of reach", () => {
        // More days than one walk takes: whether a date still belongs to the
        // series is only known for the part that was counted.
        const c = cal(event("old", "18800101", "RRULE:FREQ=DAILY;COUNT=50500"));
        const occ = expandCalendar(c, now);
        expect(occ).toHaveLength(50_000);
        expect(occ[occ.length - 1].start).toBeLessThanOrEqual(Date.UTC(1880, 0, 1, 8) + 50_499 * DAY);
    });

    it.each([
        ["a school year written as a yearly rule", "2015", "FREQ=YEARLY;BYMONTH=9,10,11,12,1,2,3,4,5,6;BYDAY=MO,TU"],
        ["a yearly rule that began this January", "2026", "FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR"],
        ["a monthly rule", "2024", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR"],
        ["a weekly rule", "2015", "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"],
    ])("the dates around today stay when the total is used up, wherever today lies in the period: %s", (_, year, rule) => {
        const c = cal(...Array.from({ length: 30 }, (_, i) => event(`lesson${i}`, `${year}010${(i % 5) + 1}`, `RRULE:${rule}`)));
        const near = (occ: { start: number }[]) => occ.filter((o) => Math.abs(o.start - now) < 25 * DAY).length;
        const kept = expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 1_300 });
        expect(kept).toHaveLength(1_300);
        expect(near(kept)).toBe(near(whole(c)));
    });

    it("events that do not repeat are all shown, wherever they stand in the file", () => {
        const c = cal(
            ...Array.from({ length: 6 }, (_, i) => event(`daily${i}`, `2016010${i + 1}`, "RRULE:FREQ=DAILY")),
            ...Array.from({ length: 40 }, (_, i) => event(`deadline${i}`, `202701${two((i % 28) + 1)}`)),
        );
        expect(uids(phone(c)).size).toBe(46);
    });

    it("dates the file lists one by one are all shown too", () => {
        const listed = Array.from({ length: 6_000 }, (_, i) => new Date(Date.UTC(2010, 0, 2 + i, 12)).toISOString().replace(/[-:]|\.\d+/g, ""));
        const timetable = event("timetable", "20100101", `RDATE:${listed.join(",")}`);
        expect(expandCalendar(cal(timetable), now)).toHaveLength(6_001);
        const crowded = phone(cal(
            ...Array.from({ length: 6 }, (_, i) => event(`daily${i}`, `2010010${i + 1}`, "RRULE:FREQ=DAILY")),
            timetable,
        ));
        expect(crowded.filter((o) => o.event.uid === "timetable")).toHaveLength(6_001);
    });

    it.each(["FREQ=WEEKLY", "FREQ=WEEKLY;COUNT=700"])("every series still has its next date when the total is used up: %s", (rule) => {
        const c = cal(...Array.from({ length: 45 }, (_, i) => event(`weekly${i}`, `2016${two((i % 12) + 1)}05`, `RRULE:${rule}`)));
        const soon = phone(c).filter((o) => o.start >= now && o.start < now + 8 * DAY);
        expect(uids(soon).size).toBe(45);
    });

    it("a long series gets what the small ones leave", () => {
        const c = cal(
            event("daily", "20100101", "RRULE:FREQ=DAILY"),
            ...Array.from({ length: 399 }, (_, i) => event(`birthday${i}`, "20170310", "RRULE:FREQ=YEARLY")),
        );
        const occ = expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 6_000 });
        expect(occ.filter((o) => o.event.uid === "daily")).toHaveLength(6_000 - 399 * 11);
        expect(occ.filter((o) => o.event.uid !== "daily")).toHaveLength(399 * 11);
    });

    it("long series share a small total evenly, on both sides of today", () => {
        const c = cal(...Array.from({ length: 10 }, (_, i) => event(`daily${i}`, "20000101", "RRULE:FREQ=DAILY")));
        const occ = expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 2_000 });
        expect(occ).toHaveLength(2_000);
        for (let i = 0; i < 10; i++) {
            const own = occ.filter((o) => o.event.uid === `daily${i}`);
            expect(own).toHaveLength(200);
            expect(own[0].start).toBeLessThan(now - 90 * DAY);
            expect(own[199].start).toBeGreaterThan(now + 90 * DAY);
        }
    });

    it("the total cap holds even with more series than it allows dates, and never touches single events", () => {
        const c = cal(
            ...Array.from({ length: 50 }, (_, i) => event(`daily${i}`, "20200101", "RRULE:FREQ=DAILY")),
            event("deadline", "20270115"),
        );
        const occ = expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 10 });
        const daily = occ.filter((o) => o.event.uid !== "deadline");
        // The first ten of the file, each with the date nearest to today.
        expect([...uids(daily)]).toEqual(Array.from({ length: 10 }, (_, i) => `daily${i}`));
        expect(daily).toHaveLength(10);
        expect(daily.every((o) => Math.abs(o.start - now) < 2 * DAY)).toBe(true);
        expect(occ).toHaveLength(11);
        expect(expandOccurrences(c, { ...calendarWindow(c, now), maxTotal: 0 }).map((o) => o.event.uid)).toEqual(["deadline"]);
    });

    it("listed dates come before repeats, but count towards the total as well", () => {
        // Nine bytes of file per date: left out of the count, one long list would be a million dates.
        const list = (from: number, n: number) => Array.from({ length: n }, (_, i) => new Date(from + i * DAY).toISOString().slice(0, 10).replace(/-/g, "") + "T080000Z").join(",");
        const c = cal(
            event("daily", "20200101", "RRULE:FREQ=DAILY"),
            event("shifts", "20260101", `RDATE:${list(Date.UTC(2026, 0, 2), 60)}`),
            event("weekly", "20260101", "RRULE:FREQ=WEEKLY", `RDATE:${list(Date.UTC(2026, 0, 2), 20)}`),
        );
        const count = (maxTotal: number) => {
            const occ = expandOccurrences(c, { ...calendarWindow(c, now), maxTotal });
            return ["daily", "shifts", "weekly"].map((uid) => occ.filter((o) => o.event.uid === uid).length);
        };
        // 60 and 20 listed dates, the start of the event that has no rule, and what is left in turns.
        expect(count(100)).toEqual([10, 61, 30]);
        // Too small for the lists alone: never more than the total, next to that start.
        expect(count(50)).toEqual([0, 51, 0]);
        // With room for all, a listed date that its rule gives as well still shows once.
        const days = (Math.floor((calendarWindow(c, now).to - Date.UTC(2020, 0, 1, 8)) / DAY)) + 1;
        const weeks = (Math.floor((calendarWindow(c, now).to - Date.UTC(2026, 0, 1, 8)) / (7 * DAY))) + 1;
        expect(count(days + 60 + weeks + 18)).toEqual([days, 61, weeks + 18]);
    });

    it("leaves a calendar that fits alone, whatever its rules look like", () => {
        // Every day, said the long way round: a rule that names seven weekdays
        // and gives 365 dates a year must not be taken for a small one.
        const c = cal(
            event("odd", "20160101", "RRULE:FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU"),
            ...Array.from({ length: 10 }, (_, i) => event(`daily${i}`, "20250801", "RRULE:FREQ=DAILY")),
        );
        const all = whole(c);
        expect(all.length).toBeLessThan(20_000);
        expect(phone(c)).toEqual(all);
    });

    it("keeps the order of the file between events at the same time with the same title", () => {
        const same = (uid: string, ...more: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, "SUMMARY:Standup", "DTSTART:20261224T080000Z", ...more, "END:VEVENT"];
        const occ = expandCalendar(cal(
            same("a", "RRULE:FREQ=DAILY;COUNT=400"), same("b"), same("c", "RRULE:FREQ=WEEKLY;COUNT=2"),
            same("d", "RDATE:20261225T080000Z"), same("e", "RRULE:FREQ=DAILY;COUNT=3"),
        ), now);
        const on = (day: number) => occ.filter((o) => o.start === Date.UTC(2026, 11, day, 8)).map((o) => o.event.uid).join("");
        expect(on(24)).toBe("abcde");
        expect(on(25)).toBe("ade");
        expect(on(31)).toBe("ac");
    });

    it("a deleted date and an edited one are found on both sides of today", () => {
        const c = cal(
            event("gym", "20260101", "RRULE:FREQ=DAILY", "EXDATE:20260301T080000Z,20261225T080000Z"),
            ["BEGIN:VEVENT", "UID:gym", "SUMMARY:early", "RECURRENCE-ID:20260302T080000Z", "DTSTART:20260302T060000Z", "END:VEVENT"],
            ["BEGIN:VEVENT", "UID:gym", "SUMMARY:late", "RECURRENCE-ID:20261226T080000Z", "DTSTART:20261226T200000Z", "END:VEVENT"],
        );
        const occ = expandCalendar(c, now);
        const on = (day: string) => occ.filter((o) => new Date(o.start).toISOString().startsWith(day)).map((o) => o.event.summary);
        expect(on("2026-03-01")).toEqual([]);
        expect(on("2026-03-02")).toEqual(["early"]);
        expect(on("2026-12-25")).toEqual([]);
        expect(on("2026-12-26")).toEqual(["late"]);
        expect(on("2026-12-27")).toEqual(["gym"]);
    });
});

describe("a repeat that has an end is listed to that end", () => {
    const now = Date.UTC(2026, 11, 22);
    const event = (...lines: string[]) => ["BEGIN:VEVENT", "SUMMARY:x", ...lines, "END:VEVENT"];
    const cal = (...events: string[][]) => parseIcal(ics("BEGIN:VCALENDAR", ...events.flat(), "END:VCALENDAR"));
    const day = (o: { start: number }) => new Date(o.start).toISOString().slice(0, 10);

    it.each([
        ["a loan paid back in 60 months", ["DTSTART;VALUE=DATE:20261201", "RRULE:FREQ=MONTHLY;COUNT=60"], 60, "2031-11-01"],
        ["a course of 120 weekly lessons", ["DTSTART;TZID=Europe/Berlin:20261005T090000", "RRULE:FREQ=WEEKLY;COUNT=120"], 120, "2029-01-15"],
        ["five leap days", ["DTSTART;VALUE=DATE:20240229", "RRULE:FREQ=YEARLY;COUNT=5"], 5, "2040-02-29"],
        ["the 31st, twenty times", ["DTSTART;VALUE=DATE:20261231", "RRULE:FREQ=MONTHLY;COUNT=20"], 20, "2029-08-31"],
        ["the year of the rat, every sixty years", ["DTSTART;VALUE=DATE:19840202", "RRULE:FREQ=YEARLY;INTERVAL=60;COUNT=3"], 3, "2104-02-02"],
        ["dates listed one by one", ["DTSTART;VALUE=DATE:20270301", "RDATE;VALUE=DATE:20280301,20290301", "RDATE;VALUE=DATE:20310301,20300301"], 5, "2031-03-01"],
        ["listed dates next to a counted repeat", ["DTSTART;VALUE=DATE:20270301", "RRULE:FREQ=DAILY;COUNT=3", "RDATE;VALUE=DATE:20350301"], 4, "2035-03-01"],
    ])("%s", (_, lines, count, last) => {
        const c = cal(event(...lines));
        const occ = expandCalendar(c, now);
        expect(occ).toHaveLength(count);
        expect(day(occ[occ.length - 1])).toBe(last);
        expect(day({ start: calendarSpan(c, now).last })).toBe(last);
    });

    it("the same loan is the same list, whether its end is a number of payments or a date", () => {
        const list = (end: string) => expandCalendar(cal(event("DTSTART;VALUE=DATE:20261201", `RRULE:FREQ=MONTHLY;${end}`)), now).map((o) => [day(o), o.recurring]);
        expect(list("COUNT=60")).toEqual(list("UNTIL=20311101"));
    });

    it("a listed date before the first event is there too", () => {
        const c = cal(event("DTSTART;VALUE=DATE:20270301", "RDATE;VALUE=DATE:20250301"));
        expect(expandCalendar(c, now).map(day)).toEqual(["2025-03-01", "2027-03-01"]);
        expect(day({ start: calendarSpan(c, now).first })).toBe("2025-03-01");
    });

    it("a count or a listed date far ahead does not take the repeats without an end along", () => {
        const weekly = event("UID:weekly", "DTSTART;VALUE=DATE:20260105", "RRULE:FREQ=WEEKLY");
        const c = cal(event("UID:birthday", "DTSTART;VALUE=DATE:20200301", "RRULE:FREQ=YEARLY;COUNT=999"), event("UID:list", "DTSTART;VALUE=DATE:20200301", "RDATE;VALUE=DATE:25000101"), weekly);
        const of = (uid: string) => expandCalendar(c, now).filter((o) => o.event.uid === uid).map(day);
        // A hundred years ahead is as far as anybody looks.
        expect(of("birthday").at(-1)).toBe("2127-03-01");
        expect(of("list")).toEqual(["2020-03-01", "2500-01-01"]);
        expect(of("weekly")).toEqual(expandCalendar(cal(weekly), now).map(day));
        expect(of("weekly").at(-1)).toBe("2027-12-20");
        expect(day({ start: calendarSpan(c, now).last })).toBe("2500-01-01");
    });

    it("the last day a program can write stands for no end", () => {
        const weekly = event("UID:weekly", "DTSTART;VALUE=DATE:20260105", "RRULE:FREQ=WEEKLY");
        const list = (end: string) => expandDates(cal(event("UID:pills", "DTSTART:20200105T080000Z", `RRULE:FREQ=DAILY${end}`), weekly), calendarWindow(cal(weekly), now));
        const c = cal(event("UID:pills", "DTSTART:20200105T080000Z", "RRULE:FREQ=DAILY;UNTIL=99991231T235959Z"), weekly);
        expect(calendarWindow(c, now).to).toBe(calendarWindow(cal(weekly), now).to);
        expect(list(";UNTIL=99991231T235959Z").occ.map((o) => o.key)).toEqual(list("").occ.map((o) => o.key));
        expect(list(";UNTIL=99991231T235959Z").cut).toBeNull();
        // The dates a file covers do not run to that day either.
        expect(day({ start: calendarSpan(c, now).last })).toBe("2026-01-05");
        const counted = cal(event("DTSTART;VALUE=DATE:20260301", "RRULE:FREQ=YEARLY;COUNT=99999"));
        expect(calendarSpan(counted, now).last).toBe(expandCalendar(counted, now).at(-1)!.start);
    });

    it("only looks as far as it was asked to, when it was asked for a part", () => {
        const c = cal(event("DTSTART;VALUE=DATE:20261201", "RRULE:FREQ=MONTHLY;COUNT=60", "RDATE;VALUE=DATE:20330101"));
        expect(expandOccurrences(c, { from: Date.UTC(2027, 0, 1), to: Date.UTC(2027, 3, 1) }).map(day)).toEqual(["2027-01-01", "2027-02-01", "2027-03-01"]);
    });

    it.each([
        ["a zone behind UTC, in the evening", "DTSTART;TZID=America/New_York:20261002T193000", "2026-12-18T19:30"],
        ["a zone ahead of UTC, in the morning", "DTSTART;TZID=Australia/Sydney:20261002T080000", "2026-12-18T08:00"],
        ["UTC", "DTSTART:20261002T233000Z", "2026-12-18T23:30"],
        ["a date without a time", "DTSTART;VALUE=DATE:20261002", "2026-12-18T00:00"],
    ])("an end written as a plain date includes that day: %s", (_, start, last) => {
        // Fridays, from the 2nd of October to the 18th of December.
        const c = cal(event(start, "RRULE:FREQ=WEEKLY;UNTIL=20261218"));
        const occ = expandCalendar(c, now);
        expect(occ).toHaveLength(12);
        const wall = new Intl.DateTimeFormat("sv-SE", { timeZone: c.events[0].start.tz ?? "UTC", dateStyle: "short", timeStyle: "short" });
        expect(wall.format(occ[11].start).replace(" ", "T")).toBe(last);
        // One written with a time still means that moment.
        if (start.endsWith("Z")) expect(expandCalendar(cal(event(start, "RRULE:FREQ=WEEKLY;UNTIL=20261218T120000Z")), now)).toHaveLength(11);
    });

    it("reads BYSETPOS as a set: in the order of the calendar, each day once", () => {
        const days = (rule: string) => expandCalendar(cal(event("DTSTART;VALUE=DATE:20260401", `RRULE:FREQ=MONTHLY;${rule}`)), now).map(day);
        // The first and the last weekday of a month, last one named first.
        expect(days("BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1,1;UNTIL=20260703")).toEqual(["2026-04-01", "2026-04-30", "2026-05-01", "2026-05-29", "2026-06-01", "2026-06-30", "2026-07-01"]);
        // One Monday in the set is the first and the last of it.
        expect(days("BYDAY=1MO;BYSETPOS=1,-1;COUNT=4")).toEqual(["2026-04-01", "2026-04-06", "2026-05-04", "2026-06-01"]);
    });
});

describe("expandDates says what a limit left out", { timeout: 60_000 }, () => {
    const now = Date.UTC(2026, 11, 22, 9);
    const DAY = 86_400_000;
    const event = (uid: string, start: string, ...more: string[]) => ["BEGIN:VEVENT", `UID:${uid}`, `SUMMARY:${uid}`, `DTSTART:${start}`, ...more, "END:VEVENT"];
    const cal = (...events: string[][]) => parseIcal(ics("BEGIN:VCALENDAR", ...events.flat(), "END:VCALENDAR"));
    type Cal = ReturnType<typeof parseIcal>;
    const two = (n: number) => String(n).padStart(2, "0");
    const read = (c: Cal, limits: object = {}, at = now) => expandDates(c, { ...calendarWindow(c, at), ...limits });
    const none = { maxPerEvent: 1e9, maxTotal: 1e9, maxWork: Infinity };
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    /** What somebody in `tz` sees from the first to the last day of `cut`. */
    const between = (occ: { start: number; end: number; allDay: boolean; key: string }[], cut: { from: number; to: number }, tz: string) => {
        const from = iso(cut.from), to = iso(cut.to);
        return occ.filter((o) => {
            // Two days clear of the ends no time zone matters.
            if (o.end < cut.from - 2 * DAY || o.start > cut.to + 3 * DAY) return false;
            if (o.start > cut.from + 2 * DAY && o.start < cut.to - 2 * DAY) return true;
            return dayKey(Math.max(o.start, o.end - 1), o.allDay, tz) >= from && dayKey(o.start, o.allDay, tz) <= to;
        }).map((o) => o.key);
    };

    it("nothing, when every date is there", () => {
        const c = cal(event("a", "20260105", "RRULE:FREQ=WEEKLY"), event("b", "20260301", "RRULE:FREQ=DAILY;COUNT=20"), event("c", "20261101"), event("d", "20200101", "RDATE:20200301"));
        const { occ, cut } = read(c);
        expect(cut).toBeNull();
        expect(occ).toEqual(expandCalendar(c, now));
        // Also when they fill the limits to the last place.
        const repeats = occ.filter((o) => o.recurring).length - 1;
        expect(read(c, { maxTotal: repeats, maxSingle: 2 })).toEqual({ occ, cut: null });
        expect(read(c, { maxTotal: repeats - 1, maxSingle: 2 }).cut).not.toBeNull();
        expect(read(c, { maxTotal: repeats, maxSingle: 1 }).cut).not.toBeNull();
    });

    it("the days without a gap, when the total is used up", () => {
        const c = cal(...Array.from({ length: 45 }, (_, i) => event(`w${i}`, `2016${two((i % 12) + 1)}05T${two(i % 24)}0000Z`, "RRULE:FREQ=WEEKLY")));
        const { occ, cut } = read(c, { maxTotal: 9_000 });
        const all = read(c, none).occ;
        expect(occ).toHaveLength(9_000);
        // 200 dates of each, and a year ahead is all there is on that side.
        expect(iso(cut!.from) > "2023-11-01" && iso(cut!.from) < "2024-03-01").toBe(true);
        expect(cut!.to).toBe(Math.floor(all[all.length - 1].start / DAY) * DAY);
        // Without a gap means every date, and the week before has one.
        for (const tz of ["Pacific/Pago_Pago", "UTC", "Pacific/Kiritimati"]) expect(between(occ, cut!, tz)).toEqual(between(all, cut!, tz));
        const wider = { from: cut!.from - 9 * DAY, to: cut!.to };
        expect(between(occ, wider, "UTC").length).toBeLessThan(between(all, wider, "UTC").length);
    });

    it.each([
        ["many years of single events", 40, { maxTotal: 1_000, maxSingle: 8 }],
        ["a small total", 25, { maxTotal: 300 }],
        ["a small limit for each repeat", 25, { maxPerEvent: 20 }],
        ["a limit for each repeat that is reached on the way back", 25, { maxPerEvent: 1_000 }],
        ["little work", 25, { maxWork: 4_000 }],
    ])("the days it names are complete in every time zone: %s", (_, series, limits) => {
        let seed = 11, cuts = 0;
        const rnd = (n: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
        const zones = ["America/New_York", "Asia/Kolkata", "Pacific/Auckland"];
        for (let run = 0; run < 12; run++) {
            const c = cal(...Array.from({ length: series }, (_, i) => {
                const date = `${1995 + rnd(35)}${two(rnd(12) + 1)}${two(rnd(28) + 1)}`;
                const start = rnd(3) ? `${date}T${two(rnd(24))}3000Z` : date;
                const rule = [
                    "RRULE:FREQ=DAILY", "RRULE:FREQ=WEEKLY;BYDAY=MO,TH", "RRULE:FREQ=YEARLY;BYDAY=TU,FR", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15,-1", "RRULE:FREQ=YEARLY",
                    `RRULE:FREQ=DAILY;COUNT=${rnd(900) + 1}`, `RRULE:FREQ=WEEKLY;UNTIL=${1996 + rnd(40)}0701`, `RDATE:${1995 + rnd(35)}0401,${1995 + rnd(35)}0402`,
                ][rnd("maxSingle" in limits ? 14 : 9)] ?? `DURATION:P${rnd(200) + 1}D`;
                return event(`e${i}`, start, rule);
            }), ...(run % 2 ? [event("far", "20410101")] : []));
            const { occ, cut } = read(c, limits);
            const all = read(c, none).occ;
            if (!cut) { expect(occ).toEqual(all); continue; }
            expect(cut.from).toBeLessThanOrEqual(cut.to);
            // One day alone is what it names when it cannot vouch for any.
            if (cut.from === cut.to) continue;
            cuts++;
            for (const tz of zones) expect(between(occ, cut, tz)).toEqual(between(all, cut, tz));
        }
        expect(cuts).toBeGreaterThan(5);
    });

    it("a last day too when only the past is cut, and repeats without an end stop before the last event", () => {
        // Over since 2020 or without an end since 2024, and one event in 2041 that the endless ones do not reach.
        const c = cal(
            ...Array.from({ length: 6 }, (_, i) => event(`old${i}`, `199001${two(i + 1)}`, "RRULE:FREQ=DAILY;UNTIL=20200101")),
            ...Array.from({ length: 4 }, (_, i) => event(`new${i}`, `202401${two(i + 1)}`, "RRULE:FREQ=DAILY")),
            event("far", "20410101"),
        );
        const { occ, cut } = read(c, { maxTotal: 40_000 });
        const all = read(c, none).occ;
        expect(cut).not.toBeNull();
        expect(between(occ, cut!, "UTC")).toEqual(between(all, cut!, "UTC"));
        expect(iso(cut!.to) >= "2027-12-20" && iso(cut!.to) < "2041-01-01").toBe(true);
    });

    it("the part of a very long repeat that it could not reach", () => {
        // Its beginning lies further back than one walk goes.
        const old = read(cal(event("old", "18800101", "RRULE:FREQ=DAILY")));
        expect(old.occ.length).toBeLessThan((Date.UTC(2027, 11, 22) - Date.UTC(1880, 0, 1)) / DAY);
        expect(iso(old.cut!.from) > "1889-01-01" && iso(old.cut!.from) < "1891-01-01").toBe(true);
        // Its end lies further on than it counts.
        const long = read(cal(event("long", "18800101", "RRULE:FREQ=DAILY;COUNT=50500")));
        expect(iso(long.cut!.from)).toBe("1880-01-01");
        expect(iso(long.cut!.to) > "2016-10-01" && iso(long.cut!.to) < "2016-11-22").toBe(true);
    });

    it("not what a repeat without an end gives after a year, and that takes no place from the years before", () => {
        // Twenty weekly and three daily repeats of ten years, and one event far ahead that they run up to.
        const c = cal(
            ...Array.from({ length: 20 }, (_, i) => event(`w${i}`, `201601${two(i + 4)}`, "RRULE:FREQ=WEEKLY")),
            ...Array.from({ length: 3 }, (_, i) => event(`d${i}`, `201601${two(i + 4)}`, "RRULE:FREQ=DAILY")),
            event("far", "20990101"),
        );
        const { occ, cut } = read(c, PAGE_LIMITS);
        const all = read(c, none).occ;
        expect(all.length).toBeGreaterThan(100_000);
        // Even without a limit a daily one goes no further than thirteen years or so.
        expect(iso(all.filter((o) => o.event.uid === "d0").at(-1)!.start).slice(0, 4)).toBe("2041");
        expect(occ.filter((o) => o.recurring)).toHaveLength(PAGE_LIMITS.maxTotal);
        expect(cut).toBeNull();
        const near = (l: typeof occ) => l.filter((o) => o.start < Date.UTC(2027, 11, 22)).map((o) => o.key);
        expect(near(occ)).toEqual(near(all));
        // The rest of the places go to the time after that, evenly.
        const last = (uid: string) => occ.filter((o) => o.event.uid === uid).at(-1)!.start;
        expect(iso(last("d0")) > "2029-06-01" && iso(last("w0")) > "2040-01-01").toBe(true);
        // One that has an end is missed when it does not reach it.
        const loan = cal(event("w", "20160104", "RRULE:FREQ=WEEKLY"), event("loan", "20260101", "RRULE:FREQ=WEEKLY;COUNT=600"));
        expect(iso(read(loan, { maxTotal: 1_000 }).cut!.to) < "2036-01-01").toBe(true);
        expect(read(loan, { maxTotal: 1_300 }).cut).toBeNull();
    });

    it.each([
        ["when repeats fill the total", 60, PAGE_LIMITS],
        ["when repeats go no further ahead", 1, {}],
    ])("no edited date, however far ahead, %s", (_, series, limits) => {
        const c = cal(
            ...Array.from({ length: series }, (_, i) => event(`u${i}`, `201201${two(2 + (i % 28))}T090000Z`, series > 1 ? "RRULE:FREQ=WEEKLY" : "RRULE:FREQ=DAILY")),
            event("u0", "20280205T140000Z", "RECURRENCE-ID:20280205T090000Z"), event("u0", "20600205T140000Z", "RECURRENCE-ID:20600204T090000Z"),
        );
        const { occ, cut } = read(c, limits);
        expect(cut).toBeNull();
        expect(occ.filter((o) => o.event.recurrenceId).map((o) => iso(o.start))).toEqual(["2028-02-05", "2060-02-05"]);
        expect(occ.length).toBeLessThanOrEqual(PAGE_LIMITS.maxTotal);
    });

    it("edited dates when there are more of them than places: the nearest stay", () => {
        const c = cal(event("a", "20260101", "RRULE:FREQ=DAILY;UNTIL=20260102"), ...Array.from({ length: 40 }, (_, i) => event("a", iso(Date.UTC(2026, 11, 3 + i)).replace(/-/g, ""), `RECURRENCE-ID:2025${two(1 + (i % 12))}${two(1 + (i % 28))}T01${two(i)}00Z`)));
        const { occ, cut } = read(c, { maxTotal: 11 });
        expect(occ.map((o) => iso(o.start))).toEqual(Array.from({ length: 11 }, (_, i) => iso(Date.UTC(2026, 11, 17 + i))));
        expect(cut).toEqual({ from: Date.UTC(2026, 11, 19), to: Date.UTC(2026, 11, 26) });
    });

    it("not a date that was moved out of the part it leaves out", () => {
        // Weekly since 2016. One Tuesday of 2017 was moved to last month, one of 2025 by a day.
        const moved = (at: string, from: string) => event("w0", at, `RECURRENCE-ID:${from}`);
        const c = cal(
            moved("20261118T090000Z", "20170103T090000Z"), moved("20250311T090000Z", "20250310T090000Z"),
            ...Array.from({ length: 10 }, (_, i) => event(`w${i}`, i ? "20160104" : "20160104T090000Z", i ? "RRULE:FREQ=WEEKLY" : "RRULE:FREQ=WEEKLY;BYDAY=MO,TU")),
        );
        const { occ, cut } = read(c, { maxTotal: 3_000 });
        expect(occ.some((o) => o.start === Date.UTC(2026, 10, 18, 9) && o.event.recurrenceId)).toBe(true);
        expect(occ.some((o) => o.start === Date.UTC(2025, 2, 11, 9) && o.event.recurrenceId)).toBe(true);
        expect(occ).toHaveLength(3_000);
        // The moved one is there, so only the end of the listed part of "w0" counts.
        expect(iso(cut!.from) > "2024-12-01" && iso(cut!.from) < "2025-03-10").toBe(true);
        expect(between(occ, cut!, "UTC")).toEqual(between(read(c, none).occ, cut!, "UTC"));
    });

    it("listed dates and whole repeats that found no place", () => {
        const list = Array.from({ length: 40 }, (_, i) => iso(Date.UTC(2026, 11, 1 + i)).replace(/-/g, "")).join(",");
        expect(read(cal(event("a", "20261130", `RDATE:${list}`)), { maxTotal: 30 }).cut).toEqual({ from: Date.UTC(2026, 10, 30), to: Date.UTC(2026, 11, 29) });
        // Two series after the total was spent: one begins next year, one is over since 2020.
        const c = cal(event("a", "20261222", "RRULE:FREQ=DAILY;COUNT=5"), event("later", "20270301", "RRULE:FREQ=DAILY;COUNT=5"), event("over", "20200101", "RRULE:FREQ=DAILY;UNTIL=20200201"));
        const { occ, cut } = read(c, { maxTotal: 5 });
        expect(occ.map((o) => o.event.uid)).toEqual(["over", "a", "a", "later", "later"]);
        for (const tz of ["Pacific/Pago_Pago", "Pacific/Kiritimati"]) expect(between(occ, cut!, tz)).toEqual(between(read(c, none).occ, cut!, tz));
    });

    it("one day, when more repeats than the total are running and no day is sure to be complete", () => {
        const c = cal(...Array.from({ length: 50 }, (_, i) => event(`daily${i}`, "20200101", "RRULE:FREQ=DAILY")));
        expect(read(c, { maxTotal: 10 }).cut).toEqual({ from: Date.UTC(2026, 11, 22), to: Date.UTC(2026, 11, 22) });
    });

    it("of single events, the ones nearest to today stay, and one that is still running counts as today", () => {
        const c = cal(
            event("2001", "20010101"), event("fair", "20150101", "DTEND:20270201"), event("2024", "20240101"), event("2026", "20261201"),
            event("2027", "20270110"), event("2031", "20310101"), event("moved", "20261220", "RECURRENCE-ID:20261219"),
            event("weekly", "20260101", "RRULE:FREQ=WEEKLY"), event("twice", "20050101", "RDATE:20050201"),
        );
        const kept = (maxSingle: number) => [...new Set(read(c, { maxSingle }).occ.map((o) => o.event.uid))].filter((uid) => uid !== "weekly");
        expect(kept(8)).toHaveLength(8);
        expect(kept(4).sort()).toEqual(["2026", "2027", "fair", "moved"]);
        // The first of the file among those that are equally near.
        const same = cal(...Array.from({ length: 5 }, (_, i) => event(`s${i}`, "20261224")));
        expect(read(same, { maxSingle: 2 }).occ.map((o) => o.event.uid)).toEqual(["s0", "s1"]);
        // What went: 2024 on one side, 2031 on the other.
        expect(read(c, { maxSingle: 4 }).cut).toEqual({ from: Date.UTC(2024, 0, 4), to: Date.UTC(2030, 11, 30) });
    });
});

describe("repeat expansion cost (CWE-407)", { timeout: 60_000 }, () => {
    // The PoC shape: one ordinary-looking event whose rule never produces an
    // occurrence but used to cost a full day-by-day year scan per period.
    const dead = (byday: string, until = "99991231T000000Z") => ics(
        "BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:dos@example.test", "SUMMARY:Quarterly review",
        "DTSTART:19000101T000000Z", `RRULE:FREQ=YEARLY;BYDAY=${byday};UNTIL=${until}`, "END:VEVENT", "END:VCALENDAR",
    );
    /** CPU time in ms. The clock on the wall also counts whatever else keeps the machine busy. */
    const timed = (fn: () => unknown) => { const from = process.cpuUsage(); fn(); const used = process.cpuUsage(from); return (used.user + used.system) / 1_000; };

    it("a 246-byte calendar with an impossible ordinal expands in well under 200 ms", () => {
        const text = dead("99MO,99MO,99MO");
        expect(text.length).toBeLessThan(300);
        let occ: ReturnType<typeof expandCalendar> = [];
        expect(timed(() => { occ = expandCalendar(parseIcal(text), Date.UTC(2026, 0, 5)); })).toBeLessThan(200);
        // The event still shows, once, at its DTSTART.
        expect(occ).toHaveLength(1);
        expect(parseIcal(text).events[0].rule).toMatchObject({ byDay: [], unsupported: true });
    });

    it("dedupes BYDAY and keeps in-range ordinals, so a long list costs one entry per distinct value", () => {
        const rule = parseIcal(dead(Array(200).fill("53MO").join(","))).events[0].rule!;
        expect(rule.byDay).toEqual([{ n: 53, wd: "MO" }]);
        expect(rule.unsupported).toBe(false);
    });

    it("abandons a rule that stops producing occurrences instead of walking to year 9999", () => {
        // Valid-looking but dead: the 53rd Monday of a year in a FEB-only rule.
        const text = ics(
            "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", "DTSTART:19000101T000000Z",
            "RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30;UNTIL=99991231T000000Z", "END:VEVENT", "END:VCALENDAR",
        );
        expect(timed(() => expandCalendar(parseIcal(text), Date.UTC(2026, 0, 5)))).toBeLessThan(200);
    });

    it("drops ordinals a month cannot have when they count within a month", () => {
        const rule = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", "DTSTART:20260101T000000Z",
            "RRULE:FREQ=MONTHLY;BYDAY=2TU,6TU,-1FR,-9FR", "END:VEVENT", "END:VCALENDAR")).events[0].rule!;
        expect(rule.byDay).toEqual([{ n: 2, wd: "TU" }, { n: -1, wd: "FR" }]);
    });

    it.each([
        ["RDATE lines", (n: number) => ["DTSTART:20260101", ...Array.from({ length: n }, () => "RDATE:20260102"), "END:VEVENT"]],
        ["EXDATE lines", (n: number) => ["DTSTART:20260101", ...Array.from({ length: n }, () => "EXDATE:20260102"), "END:VEVENT"]],
        ["blocks that never close", (n: number) => ["DTSTART:20260101", "END:VEVENT", ...Array.from({ length: n }, () => "BEGIN:A"), ...Array.from({ length: n }, () => "END:B")]],
    ])("reading takes time with the size of the file, not with its square: %s", (_, body) => {
        const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", ...body(60_000), "END:VCALENDAR"].join("\r\n");
        let c: ReturnType<typeof parseIcal> | null = null;
        expect(timed(() => { c = parseIcal(text); })).toBeLessThan(3_000);
        expect(c!.events).toHaveLength(1);
    });

    it("a 200 KiB calendar of maximal-cost rules expands within a fixed time budget", () => {
        // Every distinct ordinal the parser keeps, as many events as fit in the inline cap.
        const all: string[] = [];
        for (const wd of ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]) for (let n = 1; n <= 53; n++) all.push(`${n}${wd}`, `-${n}${wd}`);
        const lines = ["BEGIN:VCALENDAR"];
        for (let i = 0; lines.join("\r\n").length < 200 * 1024; i++) {
            lines.push("BEGIN:VEVENT", `UID:e${i}`, "SUMMARY:x", "DTSTART:19000101T000000Z",
                `RRULE:FREQ=YEARLY;BYDAY=${all.join(",")};UNTIL=99991231T000000Z`, "END:VEVENT");
        }
        lines.push("END:VCALENDAR");
        const cal = parseIcal(lines.join("\r\n"));
        expect(cal.events.length).toBeGreaterThan(20);
        // What the mobile reader asks for (calendarRead.ts): the window, capped occurrences.
        expect(timed(() => expandOccurrences(cal, { ...calendarWindow(cal, Date.UTC(2026, 0, 5)), maxTotal: 20_000 }))).toBeLessThan(1_000);
    });

    it("does not open more series than there is room for dates", () => {
        // Each one leaves out the two days around today, so none takes a place at first.
        const c = parseIcal(ics("BEGIN:VCALENDAR", ...Array.from({ length: 500 }, (_, i) => [
            "BEGIN:VEVENT", `UID:e${i}`, "DTSTART:20200101", "RRULE:FREQ=DAILY", "EXDATE:20261221,20261222,20261223", "END:VEVENT",
        ]).flat(), "END:VCALENDAR"));
        let opened = 0;
        for (const ev of c.events) { const { exdates } = ev; Object.defineProperty(ev, "exdates", { get: () => { opened++; return exdates; } }); }
        const occ = expandOccurrences(c, { ...calendarWindow(c, Date.UTC(2026, 11, 22)), maxTotal: 20 });
        expect(occ).toHaveLength(20);
        // Looked at twice each: whether there are any, and which.
        expect(opened).toBeLessThanOrEqual(2 * 20);
    });

    it("a month of events that run for years costs little for each of them", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR", ...Array.from({ length: 20_000 }, () => ["BEGIN:VEVENT", "DTSTART:20261110", "DTEND:20991231", "END:VEVENT"]).flat(), "END:VCALENDAR"));
        const occ = expandCalendar(c, Date.UTC(2026, 11, 22));
        const shown = { from: Date.UTC(2026, 10, 30), to: Date.UTC(2027, 0, 11) };
        let days = 0;
        expect(timed(() => { for (const o of occ) days += occurrenceDays(o, "Europe/Berlin", shown).length; })).toBeLessThan(400);
        // Six weeks, and the day more on either side for other time zones.
        expect(days).toBe(20_000 * 45);
    });

    it("stops expanding repeats once the calendar's work budget is spent", () => {
        const lines = ["BEGIN:VCALENDAR"];
        for (let i = 0; i < 50; i++) lines.push("BEGIN:VEVENT", `UID:e${i}`, "SUMMARY:x", "DTSTART:20000101T000000Z", "RRULE:FREQ=DAILY", "END:VEVENT");
        lines.push("END:VCALENDAR");
        const cal = parseIcal(lines.join("\r\n"));
        const w = { from: Date.UTC(2000, 0, 1), to: Date.UTC(2001, 0, 1) };
        expect(expandOccurrences(cal, w)).toHaveLength(50 * 366);
        const capped = expandOccurrences(cal, { ...w, maxWork: 2_000 });
        // The first events expand until the budget runs out; the rest keep their first occurrence.
        expect(capped.length).toBeLessThan(2_000);
        expect(new Set(capped.map((o) => o.event.uid)).size).toBe(50);
    });

    it("charges the dates a period was searched for, not only the ones it shows", () => {
        // All 365 dates of the first year lie before DTSTART, on its last day.
        const one = (uid: string, start: string, rule: string) => ["BEGIN:VEVENT", `UID:${uid}`, "SUMMARY:x", `DTSTART:${start}T000000Z`, `RRULE:${rule}`, "END:VEVENT"];
        const c = parseIcal(ics("BEGIN:VCALENDAR",
            ...Array.from({ length: 50 }, (_, i) => one(`year${i}`, "20261231", "FREQ=YEARLY;BYDAY=MO,TU,WE,TH,FR,SA,SU")).flat(),
            ...one("daily", "20260101", "FREQ=DAILY"), "END:VCALENDAR"));
        const w = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1) };
        const daily = (maxWork: number) => expandOccurrences(c, { ...w, maxWork }).filter((o) => o.event.uid === "daily").length;
        // Each of the fifty rules searches two years, at 365 dates and 8 for its weekdays.
        expect(daily(50 * 2 * 373 + 800)).toBe(365);
        expect(daily(50 * 1.5 * 373)).toBe(1);
    });

    it("stops at the edge of the representable date range", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "SUMMARY:x", "DTSTART:20260101T090000Z",
            "RRULE:FREQ=YEARLY;INTERVAL=999999999", "END:VEVENT", "END:VCALENDAR"));
        expect(timed(() => expandCalendar(c, Date.UTC(2026, 0, 1)))).toBeLessThan(200);
    });

    it("still expands yearly ordinal rules exactly (arithmetic, not a scan)", () => {
        const c = parseIcal(ics(
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT", "UID:a", "SUMMARY:first Mon", "DTSTART;VALUE=DATE:20260105", "RRULE:FREQ=YEARLY;BYDAY=1MO;COUNT=3", "END:VEVENT",
            "BEGIN:VEVENT", "UID:b", "SUMMARY:last Fri", "DTSTART;VALUE=DATE:20261225", "RRULE:FREQ=YEARLY;BYDAY=-1FR;COUNT=3", "END:VEVENT",
            "BEGIN:VEVENT", "UID:c", "SUMMARY:53rd Thu", "DTSTART;VALUE=DATE:20261231", "RRULE:FREQ=YEARLY;BYDAY=53TH;COUNT=2", "END:VEVENT",
            "BEGIN:VEVENT", "UID:d", "SUMMARY:leap day", "DTSTART;VALUE=DATE:20240229", "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=3", "END:VEVENT",
            "END:VCALENDAR",
        ));
        const days = (uid: string) => expandOccurrences(c, { from: Date.UTC(2020, 0, 1), to: Date.UTC(2040, 0, 1) })
            .filter((o) => o.event.uid === uid).map((o) => new Date(o.start).toISOString().slice(0, 10));
        expect(days("a")).toEqual(["2026-01-05", "2027-01-04", "2028-01-03"]);
        expect(days("b")).toEqual(["2026-12-25", "2027-12-31", "2028-12-29"]);
        // 2026 and 2037 are the next years with 53 Thursdays.
        expect(days("c")).toEqual(["2026-12-31", "2032-12-30"]);
        expect(days("d")).toEqual(["2024-02-29", "2028-02-29", "2032-02-29"]);
    });
});

describe("helpers", () => {
    it("spans the dates a calendar covers, not how far its repeats were expanded", () => {
        const { first, last } = calendarSpan(parseIcal(TAKEOUT));
        expect(new Date(first).toISOString().slice(0, 10)).toBe("2019-11-03");
        expect(new Date(last).toISOString().slice(0, 10)).toBe("2026-12-18");
        // An end before the beginning is none: the first date is still there.
        for (const until of ["20251201T000000Z", "20260105"]) {
            const c = parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "DTSTART:20260105T100000Z", `RRULE:FREQ=DAILY;UNTIL=${until}`, "END:VEVENT", "END:VCALENDAR"));
            expect(calendarSpan(c), until).toEqual({ first: Date.UTC(2026, 0, 5, 10), last: Date.UTC(2026, 0, 5, 10) });
        }
    });

    it("resolves IANA, Windows and prefixed zone names", () => {
        expect(resolveZone("Europe/Berlin")).toBe("Europe/Berlin");
        expect(resolveZone("W. Europe Standard Time")).toBe("Europe/Berlin");
        expect(resolveZone("/mozilla.org/20050126_1/America/New_York")).toBe("America/New_York");
        expect(resolveZone("Custom Zone 7")).toBeNull();
    });

    it("resolves the zone names Evolution writes", () => {
        expect(resolveZone("/freeassociation.sourceforge.net/Europe/Berlin")).toBe("Europe/Berlin");
        expect(resolveZone("/freeassociation.sourceforge.net/Tzfile/America/Argentina/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
        expect(resolveZone("/citadel.org/20210210_1/America/Indiana/Indianapolis")).toBe("America/Indiana/Indianapolis");
        expect(resolveZone("(UTC+01:00) Europe/Berlin")).toBe("Europe/Berlin");
        expect(resolveZone("/a/b/c")).toBeNull();
        expect(resolveZone("/".repeat(100_000) + "x/".repeat(100_000))).toBeNull();
    });

    it("resolves the less common Windows names", () => {
        for (const [name, zone] of [
            ["W. Central Africa Standard Time", "Africa/Lagos"], ["Central Standard Time (Mexico)", "America/Mexico_City"],
            ["Pacific SA Standard Time", "America/Santiago"], ["Nepal Standard Time", "Asia/Kathmandu"], ["Arabic Standard Time", "Asia/Baghdad"],
            ["tzone://Microsoft/Utc", "UTC"],
        ]) expect(resolveZone(name), name).toBe(zone);
    });

    it.each(["constructor", "__proto__", "toString"])("a zone called %s is only an unknown one", (id) => {
        expect(resolveZone(id)).toBeNull();
        const cal = parseIcal(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART;TZID=${id}:20260105T100000\r\nSUMMARY:Lunch\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
        expect(cal.events[0].summary).toBe("Lunch");
        expect(Number.isFinite(toEpoch(cal.events[0].start))).toBe(true);
    });

    it("an event saved on its own takes along the zones it names, once, and no others", () => {
        const zone = (id: string, name: string) => ["BEGIN:VTIMEZONE", `TZID:${id}`, "BEGIN:STANDARD", "DTSTART:19701025T030000", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", `TZNAME:${name}`, "END:STANDARD", "END:VTIMEZONE"];
        const text = ["BEGIN:VCALENDAR", ...zone("Office", "one"), ...zone("Elsewhere", "two"),
            "BEGIN:VEVENT", "UID:1", "DTSTART;TZID=Office:20260105T100000", "DTEND;TZID=\"Customized Time", "  Zone\":20260105T110000", "END:VEVENT",
            "BEGIN:VEVENT", "UID:2", "DTSTART:20260105T100000Z", "END:VEVENT",
            // The zones may follow the events.
            ...zone("Office", "again"), ...zone("Customized Time Zone", "three"), "BEGIN:VTIMEZONE", "TZID:Office", "END:VCALENDAR", ""].join("\r\n");
        const { events } = parseIcal(text);
        const names = (one: string) => [...one.matchAll(/TZNAME:(\w+)/g)].map((m) => m[1]);
        expect(names(singleEventIcs(text, events[0]))).toEqual(["one", "three"]);
        expect(singleEventIcs(text, events[0]).match(/END:VTIMEZONE\r\nBEGIN:VEVENT/)).not.toBeNull();
        expect(singleEventIcs(text, events[1])).not.toContain("VTIMEZONE");
        expect(parseIcal(singleEventIcs(text, events[0])).events).toHaveLength(1);
    });

    it("parses durations", () => {
        expect(parseDuration("-PT15M")).toBe(-15 * 60_000);
        expect(parseDuration("P1D")).toBe(86_400_000);
        expect(parseDuration("P1W")).toBe(7 * 86_400_000);
        expect(parseDuration("nonsense")).toBeNull();
    });

    it("unescapes TEXT", () => {
        expect(unescapeText("a\\, b\\; c\\\\d\\Ne")).toBe("a, b; c\\d\ne");
    });

    it("finds a call link", () => {
        expect(findConferenceLink("Zoom: https://us02web.zoom.us/j/8123456789?pwd=abc).")).toBe("https://us02web.zoom.us/j/8123456789?pwd=abc");
        expect(findConferenceLink("no link here")).toBeNull();
    });

    it("never hands Join call a look-alike provider domain (Strix #40)", () => {
        expect(findConferenceLink("Join: https://evil-webex.com/login?next=dosya")).toBeNull();
        expect(findConferenceLink("Join: https://attacker-zoom.us/j/1")).toBeNull();
        expect(findConferenceLink("https://zoom.us.evil.test/j/1")).toBeNull();
        expect(findConferenceLink("https://zoom.us@evil.test/j/1")).toBeNull();
        expect(findConferenceLink("http://meet.google.com/abc-defg-hij")).toBeNull();
        // Real providers and their subdomains still work.
        expect(findConferenceLink("https://zoom.us/j/1")).toBe("https://zoom.us/j/1");
        expect(findConferenceLink("https://acme.webex.com/meet/bob")).toBe("https://acme.webex.com/meet/bob");
        expect(isConferenceUrl("https://acme.my.webex.com/x")).toBe(true);
        expect(isConferenceUrl("https://evil-webex.com/x")).toBe(false);
        expect(isConferenceUrl("https://meet.google.com:444/x")).toBe(false);
    });

    it("drops an X-GOOGLE-CONFERENCE that is not a known provider (Strix #40)", () => {
        const ics = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20261201T100000Z", "SUMMARY:x",
            "X-GOOGLE-CONFERENCE:https://evil-webex.com/login", "LOCATION:https://meet.google.com/abc-defg-hij",
            "END:VEVENT", "END:VCALENDAR"].join("\r\n");
        expect(parseIcal(ics).events[0].conference).toBe("https://meet.google.com/abc-defg-hij");
        const only = ics.replace("LOCATION:https://meet.google.com/abc-defg-hij\r\n", "");
        expect(parseIcal(only).events[0].conference).toBeNull();
    });

    it("puts timed instants on the viewer's day and all-day dates on their own", () => {
        expect(dayKey(Date.UTC(2026, 10, 1, 23), false, "Australia/Brisbane")).toBe("2026-11-02");
        expect(dayKey(Date.UTC(2026, 10, 1, 23), false, "Europe/London")).toBe("2026-11-01");
        expect(dayKey(Date.UTC(2026, 10, 3), true, "America/Los_Angeles")).toBe("2026-11-03");
    });

    it("puts them on that day around a change of the clock, and before zones were set by law", () => {
        const byIntl = (ms: number, tz?: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
        // Clocks that change at midnight, by half an hour, for a day that never was, and forth and back within a month, a week, twelve days.
        const changes: [string, number][] = [
            ["America/Sao_Paulo", Date.UTC(2018, 10, 4)], ["Australia/Lord_Howe", Date.UTC(2026, 3, 4)], ["Pacific/Apia", Date.UTC(2011, 11, 30)],
            ["Africa/Casablanca", Date.UTC(2026, 1, 15)], ["America/Recife", Date.UTC(2000, 9, 11)], ["America/Argentina/Tucuman", Date.UTC(2004, 5, 5)],
            ["Europe/Berlin", Date.UTC(1893, 3, 1)],
        ];
        const at = [-1, 0, 1].flatMap((ms) => Array.from({ length: 120 }, (_, i) => (i - 60) * 3_600_000 + ms));
        for (const [tz, change] of changes) for (const ms of at) expect(dayKey(change + ms, false, tz)).toBe(byIntl(change + ms, tz));
        for (const ms of at) expect(dayKey(Date.UTC(2026, 2, 29) + ms, false)).toBe(byIntl(Date.UTC(2026, 2, 29) + ms));
    });

    it("does not ask for the time zone again for every date of a long list", () => {
        // A phone names the day of every row before it shows the list, and there each question is slow.
        const proto = Intl.DateTimeFormat.prototype;
        const format = Object.getOwnPropertyDescriptor(proto, "format")!, toParts = proto.formatToParts;
        let asked = 0;
        Object.defineProperty(proto, "format", { ...format, get(this: Intl.DateTimeFormat) { asked++; return format.get!.call(this); } });
        proto.formatToParts = function (this: Intl.DateTimeFormat, ...a: Parameters<typeof toParts>) { asked++; return toParts.apply(this, a); };
        try {
            const first = Date.UTC(2014, 0, 1), days = new Set<string>();
            for (let i = 0; i < 50_000; i++) days.add(dayKey(first + i * 2 * 3_600_000, false, "America/Toronto"));
            expect(days.size).toBe(4_168);
            expect(asked).toBeLessThan(5_000);
        } finally {
            Object.defineProperty(proto, "format", format);
            proto.formatToParts = toParts;
        }
    });

    it("builds a Google Calendar link", () => {
        const c = parseIcal(TAKEOUT);
        const o = expandOccurrences(c, { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 30) }).find((x) => x.event.uid === "flight@google.com")!;
        const url = new URL(googleCalendarLink(o));
        expect(url.searchParams.get("dates")).toBe("20261106T204000Z/20261106T221500Z");
        expect(url.searchParams.get("location")).toBe("Brisbane Airport (BNE), T3");
    });
});

describe("rules and dates read as the standard means them", () => {
    const at = (y: number, mo: number, d: number) => Date.UTC(y, mo - 1, d);
    const cal = (start: string, rule: string, ...more: string[]) => parseIcal(ics(
        "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:r", `DTSTART:${start}`, `RRULE:${rule}`, ...more, "END:VEVENT", "END:VCALENDAR"));
    const days = (c: ReturnType<typeof parseIcal>, from: number, to: number) =>
        expandOccurrences(c, { from, to }).map((o) => new Date(o.start).toISOString().slice(0, 10));

    it("a month that does not exist never repeats the event in another one", () => {
        const c = cal("20260115T090000Z", "FREQ=YEARLY;BYMONTH=13");
        expect(c.events[0].rule?.unsupported).toBe(true);
        expect(days(c, at(2026, 1, 1), at(2029, 1, 1))).toEqual(["2026-01-15"]);
    });

    it("a weekly rule keeps to its days of the month", () => {
        expect(days(cal("20260105T090000Z", "FREQ=WEEKLY;BYDAY=MO;BYMONTHDAY=1,2,3,4,5,6,7"), at(2026, 1, 1), at(2026, 5, 1)))
            .toEqual(["2026-01-05", "2026-02-02", "2026-03-02", "2026-04-06"]);
        expect(days(cal("20260115T090000Z", "FREQ=WEEKLY;BYMONTHDAY=15"), at(2026, 1, 1), at(2026, 5, 1)))
            .toEqual(["2026-01-15", "2026-02-15", "2026-03-15", "2026-04-15"]);
    });

    it("the first Monday stays the first one when a day of the month is named as well", () => {
        expect(days(cal("20260907T090000Z", "FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=7,14"), at(2026, 9, 1), at(2027, 8, 1)))
            .toEqual(["2026-09-07", "2026-12-07", "2027-06-07"]);
        // The first Monday of the year, only when it is a 4th.
        expect(days(cal("20270104T090000Z", "FREQ=YEARLY;BYDAY=1MO;BYMONTHDAY=4"), at(2027, 1, 1), at(2034, 1, 1)))
            .toEqual(["2027-01-04"]);
        expect(days(cal("20260907T090000Z", "FREQ=YEARLY;BYMONTH=9,12;BYDAY=1MO;BYMONTHDAY=7,14"), at(2026, 9, 1), at(2027, 9, 1)))
            .toEqual(["2026-09-07", "2026-12-07"]);
    });

    it("a yearly rule with only a day of the month is on that day in every month", () => {
        expect(days(cal("20260115T090000Z", "FREQ=YEARLY;BYMONTHDAY=15"), at(2026, 1, 1), at(2027, 1, 1)))
            .toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-15`));
        expect(days(cal("20260213T090000Z", "FREQ=YEARLY;BYDAY=FR;BYMONTHDAY=13"), at(2026, 1, 1), at(2027, 9, 1)))
            .toEqual(["2026-02-13", "2026-03-13", "2026-11-13", "2027-08-13"]);
    });

    it("a date or time that does not exist is not moved to another one", () => {
        const one = (v: string) => parseIcal(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", `DTSTART:${v}`, "END:VEVENT", "END:VCALENDAR")).events;
        for (const bad of ["20260230T090000Z", "20260431", "20270229T000000Z", "20260110T250000Z", "20260110T096000Z", "20260110T090061Z", "20260110T240100Z"]) {
            expect(one(bad), bad).toEqual([]);
        }
        const time = (v: string) => new Date(toEpoch(one(v)[0].start)).toISOString();
        expect(time("20280229T090000Z")).toBe("2028-02-29T09:00:00.000Z");
        expect(time("20261231T240000Z")).toBe("2027-01-01T00:00:00.000Z");
        expect(time("20261231T235960Z")).toBe("2027-01-01T00:00:00.000Z");
        // A skipped date that is none skips nothing.
        expect(days(cal("20260301T090000Z", "FREQ=DAILY;COUNT=3", "EXDATE:20260230T090000Z"), at(2026, 1, 1), at(2027, 1, 1))).toHaveLength(3);
    });

    it("a repeat that ends on a day its month does not have ends with that month", () => {
        const got = days(cal("20260225T090000Z", "FREQ=DAILY;UNTIL=20260231T235959Z"), at(2026, 1, 1), at(2027, 1, 1));
        expect(got).toEqual(["2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28"]);
    });

    it("a counted repeat shows the rest of its dates when only a later part is asked for", () => {
        const c = cal("20260101T090000Z", "FREQ=DAILY;COUNT=10");
        expect(days(c, at(2026, 1, 6), at(2026, 2, 1))).toEqual(["2026-01-06", "2026-01-07", "2026-01-08", "2026-01-09", "2026-01-10"]);
    });

    it("an edited date that was moved into the part asked for is there, and not on its old day", () => {
        const c = parseIcal(ics("BEGIN:VCALENDAR",
            "BEGIN:VEVENT", "UID:m", "DTSTART:20260105T090000Z", "RRULE:FREQ=WEEKLY;COUNT=4", "END:VEVENT",
            "BEGIN:VEVENT", "UID:m", "RECURRENCE-ID:20260119T090000Z", "DTSTART:20260107T100000Z", "END:VEVENT", "END:VCALENDAR"));
        expect(days(c, at(2026, 1, 4), at(2026, 1, 11))).toEqual(["2026-01-05", "2026-01-07"]);
        expect(days(c, at(2026, 1, 18), at(2026, 1, 25))).toEqual([]);
    });
});
