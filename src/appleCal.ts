// The calendar on an iPhone: iCloud Calendar, served as an MCP server of our
// own at POST /icloud-mcp/calendar.
//
// Someone offered him their calendar, said it was "the one on the phone, on
// iPhone", and was told there was no connection he could use (2026-12-11). True
// then: Apple runs no MCP server and offers no OAuth for calendars. What it has
// is CalDAV, signed in with the Apple ID and an "app-specific password" — one
// the person makes at account.apple.com for a single app and can revoke there.
//
// So this is the same thing googleRest.ts is for Google: a small MCP server in
// front of the service's plain protocol, with the SAME tool names as Google's
// calendar server, so the prompts, the playbooks and Pulse's read-only lists
// work for an Apple calendar without knowing it is one.
//
// What differs from a Google calendar, and is said in the tool descriptions
// rather than discovered by failing:
//   - There are several calendars (Home, Work, Family…) and no "primary":
//     reading covers all of them, a new event goes into the first one unless a
//     calendar is named, and the answer says which.
//   - No guests, no invitations, no Meet: CalDAV scheduling is another
//     protocol, and nothing here sends mail in someone's name.
//   - A repeating event is one file with a rule in it. One occurrence is
//     changed by adding an entry for that day to the file, the series by
//     changing the rule's own start — so every tool that takes an event id
//     takes an occurrence's id, and says which of the two it means.
//
// The app-specific password never reaches the model or OpenAI: the connector
// carries a random token of ours, and the Apple login is looked up by it here
// (appleStore.ts). Pure but for the transport, which is handed in (appleDav.ts).

import ICAL from "ical.js";
import crypto from "crypto";

/**
 * `timeZone`: the zone the calendar itself is kept in, when the server says.
 * `isDefault`: the one their own phone puts a new event in. `shared`: one other
 * people see too (a family calendar).
 */
export type DavCalendar = { url: string; name: string; components?: string[]; timeZone?: string; isDefault?: boolean; shared?: boolean };
export type DavObject = { url: string; etag?: string; data: string };
export type DavResult = { ok: boolean; status: number };
/** What a calendar server has to do for the tools below. */
export type Dav = {
    calendars(): Promise<DavCalendar[]>;
    objects(calendar: DavCalendar, range: { start: string; end: string }): Promise<DavObject[]>;
    object(calendar: DavCalendar, url: string): Promise<DavObject | null>;
    create(calendar: DavCalendar, filename: string, ics: string): Promise<DavResult>;
    update(object: DavObject): Promise<DavResult>;
    remove(object: DavObject): Promise<DavResult>;
};

export class AppleError extends Error {
    constructor(public status: number, message: string) { super(message); }
}

// --- Time ---------------------------------------------------------------------
// ical.js leaves a time "floating" unless the file brings its own VTIMEZONE, so
// the zone arithmetic is done here, on the TZID the property names.

type Wall = { year: number; month: number; day: number; hour: number; minute: number; second: number };
const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function validZone(tz: string): boolean {
    if (!tz) return false;
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}
const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (tz: string) => {
    let f = formatters.get(tz);
    if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }); formatters.set(tz, f); }
    return f;
};
/** The wall-clock reading of an instant in a zone. */
export function utcToWall(ms: number, tz: string): Wall {
    const parts = formatter(tz).formatToParts(new Date(ms));
    const v = (t: string) => Number(parts.find(p => p.type === t)?.value);
    return { year: v("year"), month: v("month"), day: v("day"), hour: v("hour") % 24, minute: v("minute"), second: v("second") };
}
const wallAsUtc = (w: Wall) => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
/** The instant a wall-clock reading in a zone names. */
export function wallToUtc(w: Wall, tz: string): number {
    const guess = wallAsUtc(w);
    const offset = (at: number) => wallAsUtc(utcToWall(at, tz)) - at;
    const first = guess - offset(guess);
    // Across a clock change the offset at the guess is not the offset at the answer.
    return guess - offset(first);
}
/** A zone's offset from UTC at an instant, in seconds. */
export const offsetAt = (ms: number, tz: string) => Math.round((wallAsUtc(utcToWall(ms, tz)) - ms) / 1000);
const utcWall = (ms: number): Wall => { const d = new Date(ms); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() }; };

/** When a zone's clocks change between two instants: the instant, and the offsets either side. */
export function transitions(tz: string, fromMs: number, toMs: number): { at: number; from: number; to: number }[] {
    const out: { at: number; from: number; to: number }[] = [];
    let prev = fromMs, off = offsetAt(prev, tz);
    for (let t = fromMs + DAY_MS; t <= toMs; t += DAY_MS) {
        const o = offsetAt(t, tz);
        if (o !== off) {
            let lo = prev, hi = t;                 // the change is in (lo, hi]
            while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2000) * 1000; if (offsetAt(mid, tz) === off) lo = mid; else hi = mid; }
            out.push({ at: hi, from: off, to: o });
            off = o;
        }
        prev = t;
    }
    return out;
}
const DAY_MS = 24 * 3600_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * A VTIMEZONE for a zone, as an iCalendar file has to carry for every TZID it
 * uses. Built from the clock changes around the event: when they follow a
 * yearly pattern (the last Sunday of March…) that is the rule written; when
 * they don't, each change is written out.
 */
export function vtimezone(tzid: string, aroundMs: number): any {
    const year = new Date(aroundMs).getUTCFullYear();
    const changes = transitions(tzid, Date.UTC(year - 1, 0, 1), Date.UTC(year + 5, 0, 1));
    const comp = new ICAL.Component("vtimezone");
    comp.addPropertyWithValue("tzid", tzid);
    const observance = (kind: string, from: number, to: number, start: Wall, rule = "") => {
        const c = new ICAL.Component(kind);
        c.addPropertyWithValue("tzoffsetfrom", ICAL.UtcOffset.fromSeconds(from));
        c.addPropertyWithValue("tzoffsetto", ICAL.UtcOffset.fromSeconds(to));
        c.addPropertyWithValue("dtstart", ICAL.Time.fromData({ ...start, isDate: false }));
        if (rule) c.addPropertyWithValue("rrule", ICAL.Recur.fromString(rule));
        comp.addSubcomponent(c);
    };
    if (!changes.length) {
        const off = offsetAt(aroundMs, tzid);
        observance("standard", off, off, { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 });
        return comp;
    }
    for (const kind of ["daylight", "standard"]) {
        const list = changes.filter(c => kind === "daylight" ? c.to > c.from : c.to < c.from);
        if (!list.length) continue;
        // The moment of a change is written on the clock that was running before it.
        const walls = list.map(c => utcWall(c.at + c.from * 1000));
        const weekday = (w: Wall) => new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
        const daysIn = (w: Wall) => new Date(Date.UTC(w.year, w.month, 0)).getUTCDate();
        const same = <T,>(f: (w: Wall, i: number) => T) => walls.every((w, i) => f(w, i) === f(walls[0], 0));
        const yearly = list.length >= 3 && same(w => w.month) && same(w => weekday(w)) && same(w => `${w.hour}:${w.minute}`) && same((_w, i) => `${list[i].from}>${list[i].to}`)
            && walls.every((w, i) => i === 0 || w.year === walls[i - 1].year + 1);
        const last = yearly && walls.every(w => w.day + 7 > daysIn(w));
        const nth = yearly && same(w => Math.ceil(w.day / 7));
        if (last || nth) {
            const pos = last ? -1 : Math.ceil(walls[0].day / 7);
            observance(kind, list[0].from, list[0].to, walls[0], `FREQ=YEARLY;BYMONTH=${walls[0].month};BYDAY=${pos}${WEEKDAYS[weekday(walls[0])]}`);
        } else list.forEach((c, i) => observance(kind, c.from, c.to, walls[i]));
    }
    return comp;
}

/** RFC 3339 in a zone: 2026-12-15T12:00:00+02:00. */
export function rfc3339(ms: number, tz: string): string {
    if (!validZone(tz) || tz === "UTC") return new Date(ms).toISOString().replace(".000Z", "Z");
    const w = utcToWall(ms, tz);
    const off = Math.round((wallAsUtc(w) - ms) / 60000);
    const sign = off < 0 ? "-" : "+", a = Math.abs(off);
    return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** A time the model wrote: an instant, or a whole day. */
export function parseWhen(value: string, allDay: boolean, timeZone: string): { date: string } | { ms: number } {
    const s = String(value || "").trim();
    if (!s) throw new AppleError(400, "a time is required");
    if (allDay || /^\d{4}-\d{2}-\d{2}$/.test(s)) {
        if (!/^\d{4}-\d{2}-\d{2}/.test(s)) throw new AppleError(400, `not a date: ${s}`);
        return { date: s.slice(0, 10) };
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
    if (!m) throw new AppleError(400, `not a time I can read: ${s} — use RFC 3339, like 2026-12-15T10:00:00+02:00`);
    if (m[7]) {
        const ms = Date.parse(s.replace(" ", "T"));
        if (!Number.isFinite(ms)) throw new AppleError(400, `not a time I can read: ${s}`);
        return { ms };
    }
    if (!validZone(timeZone)) throw new AppleError(400, `${s} has no UTC offset: add one (+02:00) or pass timeZone (an IANA name, like Europe/Bucharest)`);
    return { ms: wallToUtc({ year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: +(m[6] || 0) }, timeZone) };
}

// --- Reading an event file ----------------------------------------------------

export type EventView = {
    id: string; calendar: string; summary: string;
    start: { date?: string; dateTime?: string }; end: { date?: string; dateTime?: string };
    location?: string; description?: string; repeats?: boolean; allDay?: boolean;
};
/** `own`: an occurrence with an entry of its own in the file (moved, or edited by itself). */
type Occurrence = EventView & { startMs: number; endMs: number; own?: boolean };

const DAY = 24 * 3600_000;
const MAX_STEPS = 20_000;

/** The instant an ical.js time names, given the property it came from and the file around it. */
function instant(time: any, prop: any, root: any): number {
    const w: Wall = { year: time.year, month: time.month, day: time.day, hour: time.hour || 0, minute: time.minute || 0, second: time.second || 0 };
    if (time.isDate) return Date.UTC(w.year, w.month - 1, w.day);
    if (time.zone?.tzid === "UTC" || time.timezone === "Z") return wallAsUtc(w);
    const tzid = String(prop?.getParameter?.("tzid") || "");
    if (validZone(tzid)) return wallToUtc(w, tzid);
    // A zone only the file itself defines (an invitation from Outlook: "Romance
    // Standard Time"): its own VTIMEZONE says what the offset is.
    if (tzid) {
        try {
            const vtz = (root?.getAllSubcomponents?.("vtimezone") || []).find((z: any) => z.getFirstPropertyValue("tzid") === tzid);
            if (vtz) return wallAsUtc(w) - new ICAL.Timezone({ component: vtz, tzid }).utcOffset(time) * 1000;
        } catch { /* below */ }
    }
    return wallAsUtc(w);
}
const tzidOf = (prop: any) => { const t = String(prop?.getParameter?.("tzid") || ""); return validZone(t) ? t : ""; };
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The key of one occurrence: its original start, as written in the file. */
const occKey = (t: any) => t.isDate ? `${t.year}${pad(t.month)}${pad(t.day)}` : `${t.year}${pad(t.month)}${pad(t.day)}T${pad(t.hour)}${pad(t.minute)}${pad(t.second)}`;

export function calendarIdOf(url: string): string {
    const parts = String(url || "").split("?")[0].split("/").filter(Boolean);
    try { return decodeURIComponent(parts[parts.length - 1] || ""); } catch { return parts[parts.length - 1] || ""; }
}
const objectNameOf = (url: string) => calendarIdOf(url).replace(/\.ics$/i, "");
export function eventId(calendarUrl: string, objectUrl: string, occurrence = ""): string {
    return `${calendarIdOf(calendarUrl)}/${objectNameOf(objectUrl)}${occurrence ? `@${occurrence}` : ""}`;
}
export function parseEventId(id: string): { calendarId: string; object: string; occurrence: string } {
    const m = /^(.+?)\/(.+?)(?:@(\d{8}(?:T\d{6})?))?$/.exec(String(id || "").trim());
    if (!m) throw new AppleError(400, "that is not an event id from this calendar — list or search the events first and use the id given there");
    return { calendarId: m[1], object: m[2], occurrence: m[3] || "" };
}

/**
 * A series' last day ("until") is written as an instant, while the series
 * itself runs on a zone's clock. Where the file does not describe that zone,
 * the two are compared as if they were on the same clock — and east of
 * Greenwich the last occurrence drops off. So the end is put on the series'
 * own clock first: in a copy, for working out the occurrences; the file keeps
 * what it had.
 */
function untilOnTheirClock(master: any): any {
    const sp = master.getFirstProperty("dtstart"), start = sp?.getFirstValue();
    const tz = tzidOf(sp);
    if (!start || start.isDate || !tz) return master;
    if (start.zone?.tzid && start.zone.tzid !== "floating") return master;   // the file described the zone: already right
    const inUtc = (u: any) => u && !u.isDate && u.zone?.tzid === "UTC";
    if (!master.getAllProperties("rrule").some((p: any) => inUtc(p.getFirstValue()?.until))) return master;
    const copy = new ICAL.Component(JSON.parse(JSON.stringify(master.toJSON())));
    for (const p of copy.getAllProperties("rrule")) {
        const rule: any = p.getFirstValue();
        if (!inUtc(rule?.until)) continue;
        rule.until = ICAL.Time.fromData({ ...utcToWall(rule.until.toUnixTime() * 1000, tz), isDate: false });
        p.setValue(rule);
    }
    return copy;
}

/**
 * The occurrences of one event file inside [from, to). A plain event is one;
 * a repeating one is each time it happens in the window, minus the cancelled
 * ones, with the moved ones where they were moved to.
 */
export function occurrencesIn(object: DavObject, calendar: DavCalendar, fromMs: number, toMs: number, displayZone = ""): Occurrence[] {
    let root: any;
    try { root = new ICAL.Component(ICAL.parse(object.data)); } catch { return []; }
    const vevents: any[] = root.getAllSubcomponents("vevent");
    const master = vevents.find(v => !v.hasProperty("recurrence-id"));
    const expanded = master ? untilOnTheirClock(master) : null;
    const out: Occurrence[] = [];
    const view = (item: any, start: any, end: any, key: string, repeats: boolean): Occurrence | null => {
        const sp = item.component.getFirstProperty("dtstart"), ep = item.component.getFirstProperty("dtend") || sp;
        const allDay = !!start.isDate;
        const startMs = instant(start, sp, root);
        let endMs = end ? instant(end, ep, root) : startMs;
        if (endMs < startMs) endMs = startMs;
        if (!(startMs < toMs && (endMs > fromMs || (endMs === startMs && startMs >= fromMs)))) return null;
        const zone = displayZone || tzidOf(sp) || "UTC";
        const description = String(item.description || "").trim();
        return {
            id: eventId(calendar.url, object.url, repeats ? key : ""), calendar: calendar.name, summary: String(item.summary || "").trim() || "(no title)",
            start: allDay ? { date: dateOf(startMs) } : { dateTime: rfc3339(startMs, zone) },
            end: allDay ? { date: dateOf(endMs) } : { dateTime: rfc3339(endMs, zone) },
            ...(item.location ? { location: String(item.location) } : {}),
            ...(description ? { description: description.slice(0, 2000) } : {}),
            ...(allDay ? { allDay: true } : {}), ...(repeats ? { repeats: true } : {}),
            startMs, endMs, ...(repeats && item.component !== expanded ? { own: true } : {}),
        };
    };
    if (!master) {
        // Only a moved occurrence was sent (the series lives elsewhere): show what there is.
        for (const v of vevents) { const e = new ICAL.Event(v); const o = view(e, e.startDate, e.endDate, "", false); if (o) out.push(o); }
        return out;
    }
    const event = new ICAL.Event(expanded, { exceptions: vevents.filter(v => v !== master), strictExceptions: false });
    if (!event.isRecurring()) {
        const o = view(event, event.startDate, event.endDate, "", false);
        return o ? [o] : [];
    }
    const it = event.iterator();
    for (let steps = 0, next = it.next(); next && steps < MAX_STEPS; steps++, next = it.next()) {
        const d = event.getOccurrenceDetails(next);
        const o = view(d.item, d.startDate, d.endDate, occKey(next), true);
        if (o) out.push(o);
        // Past the window, by the series' own clock (a moved one can't be days away).
        if (instant(next, master.getFirstProperty("dtstart"), root) > toMs + 2 * DAY) break;
    }
    return out;
}

// --- Writing an event file ----------------------------------------------------

type When = { date: string } | { ms: number };
type NewEvent = { summary: string; start: When; end: When; description?: string; location?: string; zone?: string; recurrence?: string[] };

const utcTime = (ms: number) => ICAL.Time.fromJSDate(new Date(ms), true);
const dayTime = (date: string) => ICAL.Time.fromData({ year: +date.slice(0, 4), month: +date.slice(5, 7), day: +date.slice(8, 10), isDate: true });
const wallTime = (w: Wall) => ICAL.Time.fromData({ ...w, isDate: false });
const dayAfter = (date: string, days = 1) => dateOf(Date.parse(`${date}T00:00:00Z`) + days * DAY);
const rawTzid = (prop: any) => String(prop?.getParameter?.("tzid") || "");

/** Put a timed value on a component: on the wall clock of a zone when there is one, else in UTC. */
function putTime(vevent: any, name: string, ms: number, zone: string) {
    vevent.removeAllProperties(name);
    if (zone) vevent.addPropertyWithValue(name, wallTime(utcToWall(ms, zone))).setParameter("tzid", zone);
    else vevent.addPropertyWithValue(name, utcTime(ms));
}

const FREQS = new Set(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
/** The one repeat rule a new event may carry, from the lines the model wrote. */
export function parseRecurrence(lines: string[] | undefined): any | null {
    const list = (lines || []).map(l => String(l || "").trim()).filter(Boolean);
    if (!list.length) return null;
    if (list.length > 1) throw new AppleError(400, "one RRULE line only: combine the days into it (FREQ=WEEKLY;BYDAY=MO,WE), and leave single exceptions for later");
    const line = list[0];
    if (/^(EXDATE|RDATE|EXRULE)\b/i.test(line)) throw new AppleError(400, "only an RRULE line is taken here (RRULE:FREQ=WEEKLY;BYDAY=TU)");
    const body = line.replace(/^RRULE\s*:/i, "").trim();
    let rule: any;
    try { rule = ICAL.Recur.fromString(body); } catch { throw new AppleError(400, `not a repeat rule I can read: ${line} — like RRULE:FREQ=WEEKLY;BYDAY=TU`); }
    if (!FREQS.has(String(rule.freq || "").toUpperCase())) throw new AppleError(400, `not a repeat rule I can read: ${line} — FREQ must be DAILY, WEEKLY, MONTHLY or YEARLY`);
    return rule;
}

/** A new event as an iCalendar file, and the uid it was given. */
export function buildEvent(e: NewEvent, now: Date = new Date(), uid: string = crypto.randomUUID().toUpperCase()): { uid: string; ics: string } {
    const allDay = "date" in e.start;
    if (allDay !== ("date" in e.end)) throw new AppleError(400, "start and end must both be dates (an all-day event) or both be times");
    const rule = parseRecurrence(e.recurrence);
    const zone = !allDay && validZone(e.zone || "") && e.zone !== "UTC" ? String(e.zone) : "";
    // A weekly 18:00 is 18:00 on the wall all year, through the clock changes:
    // that can only be written on a zone's clock, never as an instant.
    if (rule && !allDay && !zone) throw new AppleError(400, "a repeating event needs timeZone (an IANA name, like Europe/Bucharest), so it keeps its hour when the clocks change");
    const vcal = new ICAL.Component(["vcalendar", [], []]);
    vcal.updatePropertyWithValue("version", "2.0");
    vcal.updatePropertyWithValue("prodid", "-//Gepetel//Calendar//EN");
    vcal.updatePropertyWithValue("calscale", "GREGORIAN");
    const vevent = new ICAL.Component("vevent");
    vevent.updatePropertyWithValue("uid", uid);
    vevent.updatePropertyWithValue("dtstamp", utcTime(now.getTime()));
    vevent.updatePropertyWithValue("created", utcTime(now.getTime()));
    if ("date" in e.start && "date" in e.end) {
        // An all-day event ends on the day after its last day; one given as a single day still does.
        vevent.updatePropertyWithValue("dtstart", dayTime(e.start.date));
        vevent.updatePropertyWithValue("dtend", dayTime(e.end.date > e.start.date ? e.end.date : dayAfter(e.start.date)));
    } else if ("ms" in e.start && "ms" in e.end) {
        if (e.end.ms < e.start.ms) throw new AppleError(400, "the event ends before it starts");
        if (zone) vcal.addSubcomponent(vtimezone(zone, e.start.ms));
        putTime(vevent, "dtstart", e.start.ms, zone);
        putTime(vevent, "dtend", e.end.ms, zone);
    }
    if (rule) vevent.addPropertyWithValue("rrule", rule);
    vevent.updatePropertyWithValue("summary", e.summary);
    if (e.location) vevent.updatePropertyWithValue("location", e.location);
    if (e.description) vevent.updatePropertyWithValue("description", e.description);
    vcal.addSubcomponent(vevent);
    return { uid, ics: vcal.toString() };
}

/** Set a start or end on an event, keeping the zone it was written in. */
function setTime(vevent: any, name: "dtstart" | "dtend", when: When) {
    const old = vevent.getFirstProperty(name) || vevent.getFirstProperty("dtstart");
    const tz = tzidOf(old);
    if (name === "dtend") vevent.removeAllProperties("duration");
    if ("date" in when) { vevent.removeAllProperties(name); vevent.addPropertyWithValue(name, dayTime(when.date)); return; }
    putTime(vevent, name, when.ms, tz);
}

export type Change = { summary?: string; description?: string; location?: string; start?: When; end?: When };
const TEXTS = ["summary", "description", "location"] as const;

function setTexts(vevent: any, change: Change) {
    for (const k of TEXTS) {
        if (change[k] === undefined) continue;
        vevent.removeAllProperties(k);
        if (String(change[k]).trim()) vevent.addPropertyWithValue(k, String(change[k]));
    }
}
/** New times on one entry (a plain event, or one occurrence's own entry). With only a new start it keeps its length. */
function setTimes(vevent: any, change: Change, root: any) {
    if (!change.start && !change.end) return;
    const startP = vevent.getFirstProperty("dtstart"), endP = vevent.getFirstProperty("dtend");
    const before = { start: instant(startP.getFirstValue(), startP, root), end: endP ? instant(endP.getFirstValue(), endP, root) : NaN };
    const wasAllDay = !!startP.getFirstValue().isDate;
    if (change.start) setTime(vevent, "dtstart", change.start);
    if (change.end) setTime(vevent, "dtend", change.end);
    else if (change.start && Number.isFinite(before.end)) {
        if ("date" in change.start) setTime(vevent, "dtend", { date: dayAfter(change.start.date, Math.max(1, Math.round((before.end - before.start) / DAY))) });
        else if (!wasAllDay) setTime(vevent, "dtend", { ms: change.start.ms + (before.end - before.start) });
        else vevent.removeAllProperties("dtend");
    }
    const s = vevent.getFirstProperty("dtstart"), e = vevent.getFirstProperty("dtend");
    if (e && !!s.getFirstValue().isDate !== !!e.getFirstValue().isDate) throw new AppleError(400, "start and end must both be dates (an all-day event) or both be times");
    if (e && instant(e.getFirstValue(), e, root) < instant(s.getFirstValue(), s, root)) throw new AppleError(400, "the event would end before it starts");
}
function touched(vevent: any, now: Date) {
    vevent.updatePropertyWithValue("sequence", Number(vevent.getFirstPropertyValue("sequence") || 0) + 1);
    vevent.updatePropertyWithValue("last-modified", utcTime(now.getTime()));
    vevent.updatePropertyWithValue("dtstamp", utcTime(now.getTime()));
}

type Series = { root: any; master: any; exceptions: any[]; event: any };
function seriesOf(data: string): Series | { root: any; master: any; exceptions: any[]; event: null } {
    const root = new ICAL.Component(ICAL.parse(data));
    const vevents: any[] = root.getAllSubcomponents("vevent");
    const master = vevents.find(v => !v.hasProperty("recurrence-id")) || vevents[0];
    if (!master) throw new AppleError(400, "that entry is not an event");
    const exceptions = vevents.filter(v => v !== master);
    const repeating = !master.hasProperty("recurrence-id") && new ICAL.Event(master).isRecurring();
    return { root, master, exceptions, event: repeating ? new ICAL.Event(untilOnTheirClock(master), { exceptions, strictExceptions: false }) : null };
}
/** One occurrence of a series by its key: its original start, and where it actually is. */
function occurrenceOf(s: Series, key: string): { next: any; details: any } {
    const it = s.event.iterator();
    for (let steps = 0, next = it.next(); next && steps < MAX_STEPS; steps++, next = it.next()) {
        if (occKey(next) === key) return { next, details: s.event.getOccurrenceDetails(next) };
        if (occKey(next) > key && occKey(next).length === key.length) break;
    }
    throw new AppleError(404, "that occurrence is not (or no longer) in the series");
}
const stamp = (prop: any, tz: string) => { if (tz) prop.setParameter("tzid", tz); return prop; };

/** The entry that makes one occurrence differ from its series: made from the series on first use. */
function entryFor(s: Series, key: string): any {
    const { next, details } = occurrenceOf(s, key);
    const have = s.exceptions.find(v => occKey(v.getFirstPropertyValue("recurrence-id")) === key);
    if (have) return have;
    const tz = rawTzid(s.master.getFirstProperty("dtstart"));
    const entry = new ICAL.Component(JSON.parse(JSON.stringify(s.master.toJSON())));
    for (const p of ["rrule", "exdate", "rdate", "exrule", "recurrence-id", "dtstart", "dtend", "duration", "sequence", "created", "last-modified"]) entry.removeAllProperties(p);
    stamp(entry.addPropertyWithValue("recurrence-id", next.clone()), tz);
    stamp(entry.addPropertyWithValue("dtstart", details.startDate.clone()), next.isDate ? "" : tz);
    stamp(entry.addPropertyWithValue("dtend", details.endDate.clone()), next.isDate ? "" : tz);
    s.root.addSubcomponent(entry);
    s.exceptions.push(entry);
    return entry;
}

const wallMs = (t: any) => Date.UTC(t.year, t.month - 1, t.day, t.hour || 0, t.minute || 0, t.second || 0);
/** Move a time by a span measured on the wall clock. */
function shifted(t: any, deltaMs: number): any {
    const c = t.clone();
    if (c.isDate) c.adjust(Math.round(deltaMs / DAY), 0, 0, 0); else c.adjust(0, 0, 0, Math.round(deltaMs / 1000));
    return c;
}

/**
 * Move a whole series: every occurrence shifts by the same span on the wall
 * clock. The cancelled days and the moved ones are named in the file by the
 * hour the series HAD, so they are shifted with it — otherwise a cancelled
 * week would come back.
 */
function shiftSeries(s: Series, change: Change, key: string, now: Date) {
    const startP = s.master.getFirstProperty("dtstart"), start = startP.getFirstValue();
    const allDay = !!start.isDate, tz = tzidOf(startP), rawTz = rawTzid(startP);
    if (rawTz && !tz) throw new AppleError(400, "this series is written in a time zone I can't work out, so moving all of it has to be done in the Calendar app. One occurrence I can move.");
    if ((change.start && ("date" in change.start) !== allDay) || (change.end && ("date" in change.end) !== allDay)) throw new AppleError(400, allDay ? "this series is all-day: give dates, not times" : "this series has a time of day: give times, not dates");
    // On the clock the series is written on, where does an instant fall?
    const toWall = (w: When) => "date" in w ? Date.parse(`${w.date}T00:00:00Z`) : tz ? wallAsUtc(utcToWall(w.ms, tz)) : w.ms;
    // The occurrence they are talking about: the one named, else the one on that day, else the next one.
    const wanted = change.start ? toWall(change.start) : NaN;
    let base: any = key ? occurrenceOf(s, key).next : null;
    if (!base) {
        const it = s.event.iterator();
        let upcoming: any = null;
        for (let steps = 0, next = it.next(); next && steps < MAX_STEPS; steps++, next = it.next()) {
            if (Number.isFinite(wanted) && dateOf(wallMs(next)) === dateOf(wanted)) { base = next; break; }
            if (!upcoming && instant(next, startP, s.root) >= now.getTime()) upcoming = next;
            if (upcoming && (!Number.isFinite(wanted) || wallMs(next) > wanted + DAY)) break;
        }
        base = base || upcoming || start;
    }
    const delta = Number.isFinite(wanted) ? wanted - wallMs(base) : 0;
    const endP = s.master.getFirstProperty("dtend");
    const length = endP ? wallMs(endP.getFirstValue()) - wallMs(start) : allDay ? DAY : 0;
    const newLength = change.end ? toWall(change.end) - (wallMs(base) + delta) : length;
    if (newLength < 0) throw new AppleError(400, "the event would end before it starts");
    const rule = s.master.getFirstPropertyValue("rrule");
    if (delta && dateOf(wallMs(start) + delta) !== dateOf(wallMs(start))) {
        const parts = rule?.parts || {};
        if (["BYDAY", "BYMONTHDAY", "BYYEARDAY", "BYWEEKNO", "BYSETPOS", "BYMONTH"].some(k => (parts[k] || []).length))
            throw new AppleError(400, "that would move the series to another day, and its rule names the days it repeats on — changing those is done in the Calendar app. Its hour I can change, and one occurrence I can move to any day.");
    }
    if (delta) {
        const moved = shifted(start, delta);
        s.master.removeAllProperties("dtstart");
        stamp(s.master.addPropertyWithValue("dtstart", moved), allDay ? "" : rawTz);
        for (const prop of s.master.getAllProperties("exdate")) prop.setValues(prop.getValues().map((v: any) => shifted(v, delta)));
        for (const ex of s.exceptions) {
            const rid = ex.getFirstProperty("recurrence-id");
            rid.setValue(shifted(rid.getFirstValue(), delta));
        }
        // "Until" is an instant: the last occurrence must still fall inside it.
        if (rule?.until && delta > 0) { rule.until = shifted(rule.until, delta); s.master.updatePropertyWithValue("rrule", rule); }
    }
    if (delta || change.end) {
        const newStart = s.master.getFirstProperty("dtstart").getFirstValue();
        s.master.removeAllProperties("dtend");
        s.master.removeAllProperties("duration");
        stamp(s.master.addPropertyWithValue("dtend", shifted(newStart, newLength)), allDay ? "" : rawTz);
    }
}

/**
 * The event file with those fields changed. For a repeating event: one
 * occurrence (given by its key) unless `wholeSeries`, then every one of them.
 */
export function changeEvent(data: string, change: Change, opts: { occurrence?: string; wholeSeries?: boolean } = {}, now: Date = new Date()): string {
    const s = seriesOf(data);
    const retimed = !!(change.start || change.end);
    if (!s.event) {
        setTexts(s.master, change);
        setTimes(s.master, change, s.root);
        touched(s.master, now);
        return s.root.toString();
    }
    const series = s as Series;
    if (opts.occurrence && !opts.wholeSeries) {
        const entry = entryFor(series, opts.occurrence);
        setTexts(entry, change);
        setTimes(entry, change, series.root);
        touched(entry, now);
        return series.root.toString();
    }
    // The whole series. Occurrences with an entry of their own carried a copy
    // of the title, place and notes: where it is still the series', it follows.
    for (const k of TEXTS) {
        if (change[k] === undefined) continue;
        const was = String(series.master.getFirstPropertyValue(k) ?? "");
        for (const ex of series.exceptions) if (String(ex.getFirstPropertyValue(k) ?? "") === was) setTexts(ex, { [k]: change[k] });
    }
    setTexts(series.master, change);
    if (retimed) shiftSeries(series, change, opts.occurrence || "", now);
    touched(series.master, now);
    return series.root.toString();
}

/** The event file with one occurrence of a repeating event cancelled. */
export function cancelOccurrence(data: string, occurrence: string, now: Date = new Date()): string {
    const s = seriesOf(data);
    if (!s.event) throw new AppleError(400, "that event does not repeat, so there is no single occurrence to cancel — delete the event itself");
    const { next } = occurrenceOf(s as Series, occurrence);
    // Written the way the series' own start is: same zone, or a plain date.
    stamp(s.master.addPropertyWithValue("exdate", next.clone()), next.isDate ? "" : rawTzid(s.master.getFirstProperty("dtstart")));
    // An occurrence that had been moved or edited has an entry of its own: it goes too.
    for (const v of s.exceptions) if (occKey(v.getFirstPropertyValue("recurrence-id")) === occurrence) s.root.removeSubcomponent(v);
    touched(s.master, now);
    return s.root.toString();
}

// --- The tools ----------------------------------------------------------------

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const tool = (name: string, description: string, properties: Record<string, any>, required: string[], readOnly: boolean) =>
    ({ name, description, inputSchema: { type: "object", properties, required }, annotations: { readOnlyHint: readOnly, destructiveHint: false, title: description.split(".")[0] } });

export const TOOLS: any[] = [
    tool("list_calendars", "Returns this person's Apple (iCloud) calendars: Home, Work, Family and so on. `primary` marks the one new events go into; `shared` marks one other people see too (a family calendar).", {}, [], true),
    tool("list_events", "Returns events from their Apple calendars, soonest first — all calendars unless one is named. Times are RFC 3339 (2026-12-15T09:00:00+02:00). With no startTime, from now; with no endTime, the next 30 days. Each occurrence of a repeating event is listed where it falls.",
        { calendarId: str("One calendar's id; leave out for all of them"), startTime: str("From (RFC 3339)"), endTime: str("Until (RFC 3339)"), fullText: str("Only events whose title, place or notes contain this text"), pageSize: int("How many, 1-100 (default 25)"), timeZone: str("IANA zone for the times returned, like Europe/Bucharest") }, [], true),
    tool("get_event", "Returns one event.", { eventId: str("Event id, as list_events or search_events gave it") }, ["eventId"], true),
    tool("search_events", "Finds events in any of their Apple calendars whose title, place or notes match the query, from six months back to a year ahead.",
        { query: str("Words to look for"), pageSize: int("How many (default 25)"), timeZone: str("IANA zone for the times returned") }, ["query"], true),
    tool("create_event", "Creates an event in an Apple calendar. Times are RFC 3339 with an offset, or local times with timeZone; with allDay, only the dates count (endTime is the day after the last day). For one that repeats, add recurrenceData and timeZone. It goes into their own default calendar unless calendarId names one, and the answer says which; a shared one (Family) only when they ask for it. No guests or invitations: this calendar sends none.",
        { calendarId: str("Calendar id; leave out for their default calendar"), summary: str("Title"), startTime: str("Start (of the first occurrence, when it repeats)"), endTime: str("End"), allDay: { type: "boolean" }, timeZone: str("IANA zone, like Europe/Bucharest: for times with no offset, and always for an event that repeats"), description: str("Notes"), location: str("Where"), recurrenceData: { type: "array", items: { type: "string" }, description: "One RRULE line when it repeats: RRULE:FREQ=WEEKLY;BYDAY=TU,TH or RRULE:FREQ=MONTHLY;COUNT=6" } }, ["summary", "startTime", "endTime"], false),
    tool("update_event", "Updates an event: only the fields given change. For a repeating event, the id of one occurrence (as list_events gave it) changes THAT occurrence only — move this week's class, rename one of them; pass wholeSeries to change every occurrence instead (a new startTime then moves them all by the same amount, the one named going to that time).",
        { eventId: str("Event id"), summary: str("Title"), startTime: str("Start"), endTime: str("End"), allDay: { type: "boolean" }, timeZone: str("IANA zone, when the times carry no offset"), description: str("Notes"), location: str("Where"), wholeSeries: { type: "boolean", description: "Change every occurrence of a repeating event, not just the one named" } }, ["eventId"], false),
    tool("delete_event", "Deletes an event. With the id of one occurrence of a repeating event (as list_events gave it), only that occurrence is cancelled; to delete the whole series pass wholeSeries.",
        { eventId: str("Event id"), wholeSeries: { type: "boolean", description: "Delete every occurrence of a repeating event" } }, ["eventId"], false),
];

const clamp = (v: any, lo: number, hi: number, dflt: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
/**
 * Where a new event goes when no calendar is named: where their own phone
 * would put it. The first real account connected had a shared family calendar
 * first in the list, and a private note landed in front of the whole family.
 * So: the account's default; failing that, one that is theirs alone.
 */
export function defaultOf(all: DavCalendar[]): DavCalendar | undefined {
    return all.find(c => c.isDefault) || all.find(c => !c.shared) || all[0];
}
const strip = ({ startMs, endMs, own, ...rest }: Occurrence): EventView => rest;
const isEventCalendar = (c: DavCalendar) => !c.components?.length || c.components.map(x => x.toUpperCase()).includes("VEVENT");
const MAX_RANGE_MS = 400 * DAY;

function refused(r: DavResult, what: string): never {
    if (r.status === 401) throw new AppleError(401, "Apple refused the sign-in");
    if (r.status === 403) throw new AppleError(403, `Apple did not allow ${what}: that calendar is read-only for this account (a shared or subscribed one). Try another calendar.`);
    if (r.status === 412) throw new AppleError(409, `the event was changed on another device just now, so ${what} was not done — look it up again and retry`);
    throw new AppleError(r.status || 502, `Apple's calendar server answered ${r.status} to ${what}`);
}

export async function callTool(name: string, a: any, dav: Dav, now: Date = new Date()): Promise<any> {
    if (!TOOLS.some(t => t.name === name)) throw new AppleError(400, `unknown tool: ${name}`);
    const need = (k: string) => { const v = String(a?.[k] ?? "").trim(); if (!v) throw new AppleError(400, `${k} is required`); return v; };
    const calendars = async () => (await dav.calendars()).filter(isEventCalendar);
    const pick = async (id: string) => {
        const all = await calendars();
        const want = String(id || "").trim().toLowerCase();
        const c = all.find(x => calendarIdOf(x.url).toLowerCase() === want) || all.find(x => x.name.toLowerCase() === want);
        if (!c) throw new AppleError(404, `no calendar "${id}" — they have: ${all.map(x => x.name).join(", ") || "none"}`);
        return c;
    };
    // Their zone: the one asked for, else the one their calendars are kept in.
    // Without either, times are shown in UTC and a time with no offset is refused.
    const zone = validZone(String(a?.timeZone || "")) ? String(a.timeZone)
        : name === "list_calendars" ? "" : (await calendars()).map(c => c.timeZone || "").find(validZone) || "";
    const within = async (cals: DavCalendar[], fromMs: number, toMs: number) => {
        // Asked a week wider than wanted, and cut to size here: some servers, filtering by
        // date, go by where a moved occurrence WAS, and one moved into the range would be missed.
        const range = { start: new Date(fromMs - 7 * DAY).toISOString(), end: new Date(toMs + 7 * DAY).toISOString() };
        const lists = await Promise.all(cals.map(async c => (await dav.objects(c, range)).flatMap(o => occurrencesIn(o, c, fromMs, toMs, zone))));
        return lists.flat().sort((x, y) => x.startMs - y.startMs || x.summary.localeCompare(y.summary));
    };
    // A bare date in a range means that day's midnight where they are.
    const msOf = (v: string) => {
        const w = parseWhen(v, false, zone);
        if ("ms" in w) return w.ms;
        const [year, month, day] = w.date.split("-").map(Number);
        return zone ? wallToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, zone) : Date.UTC(year, month - 1, day);
    };
    const matches = (o: Occurrence, q: string) => { const t = `${o.summary}\n${o.location || ""}\n${o.description || ""}`.toLowerCase(); return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => t.includes(w)); };
    const find = async (id: string) => {
        const ref = parseEventId(id);
        const cal = await pick(ref.calendarId);
        const url = `${cal.url.replace(/\/?$/, "/")}${encodeURIComponent(ref.object)}.ics`;
        const object = await dav.object(cal, url);
        if (!object) throw new AppleError(404, "that event is no longer in the calendar");
        return { ref, cal, object };
    };

    switch (name) {
        case "list_calendars": {
            const all = await calendars(), own = defaultOf(all);
            return {
                calendars: all.map(c => ({ id: calendarIdOf(c.url), summary: c.name, ...(c === own ? { primary: true } : {}), ...(c.shared ? { shared: true } : {}) })),
                note: `Reading covers all of them. A new event goes into "${own?.name || "the first"}" unless another is named.`,
            };
        }
        case "list_events": {
            const fromMs = a?.startTime ? msOf(a.startTime) : now.getTime();
            let toMs = a?.endTime ? msOf(a.endTime) : fromMs + 30 * DAY;
            if (!(toMs > fromMs)) throw new AppleError(400, "endTime must be after startTime");
            const capped = toMs - fromMs > MAX_RANGE_MS;
            if (capped) toMs = fromMs + MAX_RANGE_MS;
            const cals = a?.calendarId ? [await pick(a.calendarId)] : await calendars();
            let events = await within(cals, fromMs, toMs);
            if (a?.fullText) events = events.filter(o => matches(o, String(a.fullText)));
            const size = clamp(a?.pageSize, 1, 100, 25);
            return { events: events.slice(0, size).map(strip), ...(events.length > size ? { more: `${events.length - size} more in this range — ask with a later startTime or a larger pageSize` } : {}), ...(capped ? { note: "the range was cut to 400 days" } : {}) };
        }
        case "search_events": {
            const q = need("query");
            const events = (await within(await calendars(), now.getTime() - 183 * DAY, now.getTime() + 366 * DAY)).filter(o => matches(o, q));
            // What is coming first, soonest first; then what has been, latest first.
            const ahead = events.filter(o => o.endMs >= now.getTime()), past = events.filter(o => o.endMs < now.getTime()).reverse();
            return { events: [...ahead, ...past].slice(0, clamp(a?.pageSize, 1, 100, 25)).map(strip) };
        }
        case "get_event": {
            const { ref, cal, object } = await find(need("eventId"));
            const all = occurrencesIn(object, cal, ref.occurrence ? now.getTime() - 3 * 366 * DAY : -8.64e15, ref.occurrence ? now.getTime() + 3 * 366 * DAY : 8.64e15, zone);
            const one = ref.occurrence ? all.find(o => o.id === eventId(cal.url, object.url, ref.occurrence)) : all[0];
            if (!one) throw new AppleError(404, "that occurrence is not in the series");
            return strip(one);
        }
        case "create_event": {
            const allDay = !!a?.allDay;
            const start = parseWhen(need("startTime"), allDay, zone), end = parseWhen(need("endTime"), allDay, zone);
            const cal = a?.calendarId ? await pick(a.calendarId) : defaultOf(await calendars());
            if (!cal) throw new AppleError(404, "this account has no calendar to put an event in");
            const recurrence = Array.isArray(a?.recurrenceData) ? a.recurrenceData.map(String) : a?.recurrenceData ? [String(a.recurrenceData)] : [];
            const { uid, ics } = buildEvent({ summary: need("summary"), start, end, zone, recurrence, description: a?.description ? String(a.description) : undefined, location: a?.location ? String(a.location) : undefined }, now);
            const r = await dav.create(cal, `${uid}.ics`, ics);
            if (!r.ok) refused(r, "creating the event");
            const url = `${cal.url.replace(/\/?$/, "/")}${uid}.ics`;
            // What was made, as it will be listed: for a series, its first occurrence.
            const from = "ms" in start ? start.ms : Date.parse(`${start.date}T00:00:00Z`);
            const made = occurrencesIn({ url, data: ics }, cal, from - DAY, from + 2 * DAY, zone)[0];
            return { created: true, ...(made ? strip(made) : { id: eventId(cal.url, url) }), note: `It is in the "${cal.name}" calendar${cal.shared ? ", which other people see too" : ""}.${recurrence.length ? " It repeats; this is its first occurrence." : ""}` };
        }
        case "update_event": {
            const { ref, cal, object } = await find(need("eventId"));
            const allDay = !!a?.allDay;
            const change: Change = {};
            for (const k of ["summary", "description", "location"] as const) if (a?.[k] !== undefined) change[k] = String(a[k]);
            if (a?.startTime) change.start = parseWhen(a.startTime, allDay, zone);
            if (a?.endTime) change.end = parseWhen(a.endTime, allDay, zone);
            if (!Object.keys(change).length) throw new AppleError(400, "nothing to change: give a title, a time, a place or notes");
            const whole = !!a?.wholeSeries;
            const data = changeEvent(object.data, change, { occurrence: ref.occurrence, wholeSeries: whole }, now);
            const r = await dav.update({ ...object, data });
            if (!r.ok) refused(r, "changing the event");
            // What it looks like now. A series that moved has new ids for its
            // occurrences, so the one they meant is found by where it went.
            const anchor = change.start ? ("ms" in change.start ? change.start.ms : Date.parse(`${change.start.date}T00:00:00Z`)) : NaN;
            const repeating = /\nRRULE[:;]/.test(data);
            const all = repeating
                ? occurrencesIn({ ...object, data }, cal, (Number.isFinite(anchor) ? anchor : now.getTime()) - 366 * DAY, (Number.isFinite(anchor) ? anchor : now.getTime()) + 2 * 366 * DAY, zone)
                : occurrencesIn({ ...object, data }, cal, -8.64e15, 8.64e15, zone);
            const one = (ref.occurrence && !whole && all.find(o => o.id === eventId(cal.url, object.url, ref.occurrence)))
                || (Number.isFinite(anchor) && all.find(o => o.startMs === anchor))
                || (ref.occurrence && all.find(o => o.id === eventId(cal.url, object.url, ref.occurrence)))
                || all.find(o => o.endMs >= now.getTime() && !o.own) || all.find(o => o.endMs >= now.getTime()) || all[0];
            const note = !repeating ? "" : ref.occurrence && !whole ? "Only this occurrence changed; the rest of the series is as it was."
                : "It repeats: the change applies to every occurrence." + (ref.occurrence || whole ? "" : " To change one occurrence only, use that occurrence's id.");
            return { updated: true, ...(one ? strip(one) : {}), ...(note ? { note } : {}) };
        }
        case "delete_event": {
            const { ref, object } = await find(need("eventId"));
            if (ref.occurrence && !a?.wholeSeries) {
                const r = await dav.update({ ...object, data: cancelOccurrence(object.data, ref.occurrence, now) });
                if (!r.ok) refused(r, "cancelling that occurrence");
                return { ok: true, cancelled: "that one occurrence; the rest of the series stays" };
            }
            const r = await dav.remove(object);
            if (!r.ok) refused(r, "deleting the event");
            return { ok: true, deleted: a.eventId };
        }
    }
    throw new AppleError(400, `unknown tool: ${name}`);
}

// --- The MCP endpoint ---------------------------------------------------------

export const PATH = "/icloud-mcp/calendar";
export const SERVER_NAME = "gepetel-apple-calendar";
const PROTOCOL_VERSION = "2025-06-18";
const rpc = (id: any, result: any) => ({ jsonrpc: "2.0", id, result });
const denied = (id: any, message: string): [number, any] => [401, { jsonrpc: "2.0", id, error: { code: -32001, message } }];

export function isAppleCalendarUrl(serverUrl: string): boolean {
    try { return new URL(String(serverUrl || "")).pathname === PATH; } catch { return false; }
}
/** "Apple Calendar", "iCloud", "calendarul de pe iPhone": is this the calendar they mean? */
export function isAppleCalendar(label: string): boolean {
    const q = String(label || "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");
    if (/\b(mail|email|drive|photos?|poze|notes?|reminders?|contacts?|music|tv)\b/.test(q)) return false;
    return /\bicloud\b/.test(q) || (/\b(apple|iphone|ipad|ios|mac|macos)\b/.test(q) && /calend/.test(q));
}

/**
 * One JSON-RPC request. `davFor` turns the connector's token into the person's
 * calendar account, or null when the token is not one of ours. Returns
 * [HTTP status, body] — body null for a notification.
 */
export async function handle(authorization: string, body: any, davFor: (token: string) => Promise<Dav | null>, now: Date = new Date()): Promise<[number, any]> {
    const id = body?.id ?? null;
    const method = String(body?.method || "");
    const token = /^Bearer\s+/i.test(authorization) ? authorization.replace(/^Bearer\s+/i, "").trim() : "";
    if (!token) return denied(id, "this calendar connection's token is required");
    const dav = await davFor(token);
    if (!dav) return denied(id, "this calendar connection is no longer set up — it has to be connected again");
    if (method === "initialize") return [200, rpc(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVER_NAME, version: "1" } })];
    if (method.startsWith("notifications/")) return [202, null];
    if (method === "ping") return [200, rpc(id, {})];
    if (method === "tools/list") {
        // Listing is when a connection is checked, by OpenAI before every reply
        // and by us when one keeps failing: an app-specific password that was
        // revoked has to fail HERE, as the connection's failure (401), for the
        // person to be asked to connect again (reauth.ts) — not later, as a
        // tool error nobody acts on.
        try { await dav.calendars(); }
        catch (e: any) { if (e?.status === 401) return denied(id, "Apple refused the sign-in: the app-specific password was revoked or changed"); /* an outage is not a refusal: the list still stands */ }
        return [200, rpc(id, { tools: TOOLS })];
    }
    if (method === "tools/call") {
        const name = String(body?.params?.name || "");
        try {
            return [200, rpc(id, { content: [{ type: "text", text: JSON.stringify(await callTool(name, body?.params?.arguments || {}, dav, now)) }] })];
        } catch (e: any) {
            if (e?.status === 401) return denied(id, "Apple refused the sign-in: the app-specific password was revoked or changed");
            if (!(e instanceof AppleError)) console.error(`[apple-calendar] ${name}: ${String(e?.message || e).slice(0, 300)}`);
            return [200, rpc(id, { content: [{ type: "text", text: e instanceof AppleError ? e.message : `Apple's calendar could not be reached just now (${String(e?.message || e).slice(0, 160)}). Say so, and that you will try again.` }], isError: true })];
        }
    }
    return [200, { jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${method}` } }];
}

export default { TOOLS, PATH, SERVER_NAME, defaultOf, callTool, handle, isAppleCalendar, isAppleCalendarUrl, occurrencesIn, buildEvent, changeEvent, cancelOccurrence, parseRecurrence, vtimezone, transitions, offsetAt, parseWhen, rfc3339, wallToUtc, utcToWall, validZone, eventId, parseEventId, calendarIdOf, AppleError };
