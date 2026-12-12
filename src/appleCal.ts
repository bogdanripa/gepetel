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
//   - A repeating event can be read, renamed, deleted, and one occurrence of
//     it cancelled. Moving one is done on the phone.
//
// The app-specific password never reaches the model or OpenAI: the connector
// carries a random token of ours, and the Apple login is looked up by it here
// (appleStore.ts). Pure but for the transport, which is handed in (appleDav.ts).

import ICAL from "ical.js";
import crypto from "crypto";

export type DavCalendar = { url: string; name: string; components?: string[] };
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
/** The wall-clock reading of an instant in a zone. */
export function utcToWall(ms: number, tz: string): Wall {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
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
type Occurrence = EventView & { startMs: number; endMs: number };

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
 * The occurrences of one event file inside [from, to). A plain event is one;
 * a repeating one is each time it happens in the window, minus the cancelled
 * ones, with the moved ones where they were moved to.
 */
export function occurrencesIn(object: DavObject, calendar: DavCalendar, fromMs: number, toMs: number, displayZone = ""): Occurrence[] {
    let root: any;
    try { root = new ICAL.Component(ICAL.parse(object.data)); } catch { return []; }
    const vevents: any[] = root.getAllSubcomponents("vevent");
    const master = vevents.find(v => !v.hasProperty("recurrence-id"));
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
            startMs, endMs,
        };
    };
    if (!master) {
        // Only a moved occurrence was sent (the series lives elsewhere): show what there is.
        for (const v of vevents) { const e = new ICAL.Event(v); const o = view(e, e.startDate, e.endDate, "", false); if (o) out.push(o); }
        return out;
    }
    const event = new ICAL.Event(master, { exceptions: vevents.filter(v => v !== master), strictExceptions: false });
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

type NewEvent = { summary: string; start: { date: string } | { ms: number }; end: { date: string } | { ms: number }; description?: string; location?: string };

const utcTime = (ms: number) => ICAL.Time.fromJSDate(new Date(ms), true);
const dayTime = (date: string) => ICAL.Time.fromData({ year: +date.slice(0, 4), month: +date.slice(5, 7), day: +date.slice(8, 10), isDate: true });

/** A new single event as an iCalendar file, and the uid it was given. */
export function buildEvent(e: NewEvent, now: Date = new Date(), uid: string = crypto.randomUUID().toUpperCase()): { uid: string; ics: string } {
    const allDay = "date" in e.start;
    if (allDay !== ("date" in e.end)) throw new AppleError(400, "start and end must both be dates (an all-day event) or both be times");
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
        const end = e.end.date > e.start.date ? e.end.date : dateOf(Date.parse(`${e.start.date}T00:00:00Z`) + DAY);
        vevent.updatePropertyWithValue("dtstart", dayTime(e.start.date));
        vevent.updatePropertyWithValue("dtend", dayTime(end));
    } else if ("ms" in e.start && "ms" in e.end) {
        if (e.end.ms < e.start.ms) throw new AppleError(400, "the event ends before it starts");
        vevent.updatePropertyWithValue("dtstart", utcTime(e.start.ms));
        vevent.updatePropertyWithValue("dtend", utcTime(e.end.ms));
    }
    vevent.updatePropertyWithValue("summary", e.summary);
    if (e.location) vevent.updatePropertyWithValue("location", e.location);
    if (e.description) vevent.updatePropertyWithValue("description", e.description);
    vcal.addSubcomponent(vevent);
    return { uid, ics: vcal.toString() };
}

/** Set a start or end on an event, keeping the zone it was written in. */
function setTime(vevent: any, name: "dtstart" | "dtend", when: { date: string } | { ms: number }) {
    const old = vevent.getFirstProperty(name) || vevent.getFirstProperty("dtstart");
    const tz = tzidOf(old);
    vevent.removeAllProperties(name);
    if (name === "dtend") vevent.removeAllProperties("duration");
    if ("date" in when) { vevent.addPropertyWithValue(name, dayTime(when.date)); return; }
    if (tz) {
        const p = vevent.addPropertyWithValue(name, ICAL.Time.fromData({ ...utcToWall(when.ms, tz), isDate: false }));
        p.setParameter("tzid", tz);
    } else vevent.addPropertyWithValue(name, utcTime(when.ms));
}

type Change = { summary?: string; description?: string; location?: string; start?: { date: string } | { ms: number }; end?: { date: string } | { ms: number } };

/** The event file with those fields changed. Throws for what can only be done on the phone. */
export function changeEvent(data: string, change: Change, now: Date = new Date()): string {
    const root = new ICAL.Component(ICAL.parse(data));
    const vevents: any[] = root.getAllSubcomponents("vevent");
    const master = vevents.find(v => !v.hasProperty("recurrence-id")) || vevents[0];
    if (!master) throw new AppleError(400, "that entry is not an event");
    const repeating = new ICAL.Event(master).isRecurring();
    const retimed = !!(change.start || change.end);
    if (repeating && retimed) throw new AppleError(400, "this is a repeating event, and moving it (one occurrence or all of them) is not something I can do yet — it has to be changed in the Calendar app. Its title, place and notes I can change.");
    for (const k of ["summary", "description", "location"] as const) {
        if (change[k] === undefined) continue;
        master.removeAllProperties(k);
        if (String(change[k]).trim()) master.addPropertyWithValue(k, String(change[k]));
    }
    if (retimed) {
        const startP = master.getFirstProperty("dtstart"), endP = master.getFirstProperty("dtend");
        const before = { start: instant(startP.getFirstValue(), startP, root), end: endP ? instant(endP.getFirstValue(), endP, root) : NaN };
        const wasAllDay = !!startP.getFirstValue().isDate;
        if (change.start) setTime(master, "dtstart", change.start);
        if (change.end) setTime(master, "dtend", change.end);
        // Moved with only a new start: it keeps its length.
        else if (change.start && Number.isFinite(before.end)) {
            if ("date" in change.start) setTime(master, "dtend", { date: dateOf(Date.parse(`${change.start.date}T00:00:00Z`) + Math.max(DAY, before.end - before.start)) });
            else if (!wasAllDay) setTime(master, "dtend", { ms: change.start.ms + (before.end - before.start) });
            else master.removeAllProperties("dtend");
        }
        const s = master.getFirstProperty("dtstart"), e = master.getFirstProperty("dtend");
        if (e && !!s.getFirstValue().isDate !== !!e.getFirstValue().isDate) throw new AppleError(400, "start and end must both be dates (an all-day event) or both be times");
        if (e && instant(e.getFirstValue(), e, root) < instant(s.getFirstValue(), s, root)) throw new AppleError(400, "the event would end before it starts");
    }
    master.updatePropertyWithValue("sequence", Number(master.getFirstPropertyValue("sequence") || 0) + 1);
    master.updatePropertyWithValue("last-modified", utcTime(now.getTime()));
    master.updatePropertyWithValue("dtstamp", utcTime(now.getTime()));
    return root.toString();
}

/** The event file with one occurrence of a repeating event cancelled. */
export function cancelOccurrence(data: string, occurrence: string, now: Date = new Date()): string {
    const root = new ICAL.Component(ICAL.parse(data));
    const vevents: any[] = root.getAllSubcomponents("vevent");
    const master = vevents.find(v => !v.hasProperty("recurrence-id"));
    if (!master || !new ICAL.Event(master).isRecurring()) throw new AppleError(400, "that event does not repeat, so there is no single occurrence to cancel — delete the event itself");
    const event = new ICAL.Event(master, { exceptions: vevents.filter(v => v !== master), strictExceptions: false });
    const it = event.iterator();
    let found: any = null;
    for (let steps = 0, next = it.next(); next && steps < MAX_STEPS; steps++, next = it.next()) {
        if (occKey(next) === occurrence) { found = next; break; }
        if (occKey(next) > occurrence && occKey(next).length === occurrence.length) break;
    }
    if (!found) throw new AppleError(404, "that occurrence is not (or no longer) in the series");
    // Written the way the series' own start is: same zone, or a plain date.
    const startP = master.getFirstProperty("dtstart");
    const ex = master.addPropertyWithValue("exdate", found.clone());
    const tz = String(startP.getParameter("tzid") || "");
    if (tz) ex.setParameter("tzid", tz);
    // An occurrence that had been moved or edited has an entry of its own: it goes too.
    for (const v of vevents) if (v !== master && occKey(v.getFirstPropertyValue("recurrence-id")) === occurrence) root.removeSubcomponent(v);
    master.updatePropertyWithValue("sequence", Number(master.getFirstPropertyValue("sequence") || 0) + 1);
    master.updatePropertyWithValue("last-modified", utcTime(now.getTime()));
    return root.toString();
}

// --- The tools ----------------------------------------------------------------

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const tool = (name: string, description: string, properties: Record<string, any>, required: string[], readOnly: boolean) =>
    ({ name, description, inputSchema: { type: "object", properties, required }, annotations: { readOnlyHint: readOnly, destructiveHint: false, title: description.split(".")[0] } });

export const TOOLS: any[] = [
    tool("list_calendars", "Returns this person's Apple (iCloud) calendars: Home, Work, Family and so on. There is no primary one.", {}, [], true),
    tool("list_events", "Returns events from their Apple calendars, soonest first — all calendars unless one is named. Times are RFC 3339 (2026-12-15T09:00:00+02:00). With no startTime, from now; with no endTime, the next 30 days. Each occurrence of a repeating event is listed where it falls.",
        { calendarId: str("One calendar's id; leave out for all of them"), startTime: str("From (RFC 3339)"), endTime: str("Until (RFC 3339)"), fullText: str("Only events whose title, place or notes contain this text"), pageSize: int("How many, 1-100 (default 25)"), timeZone: str("IANA zone for the times returned, like Europe/Bucharest") }, [], true),
    tool("get_event", "Returns one event.", { eventId: str("Event id, as list_events or search_events gave it") }, ["eventId"], true),
    tool("search_events", "Finds events in any of their Apple calendars whose title, place or notes match the query, from six months back to a year ahead.",
        { query: str("Words to look for"), pageSize: int("How many (default 25)"), timeZone: str("IANA zone for the times returned") }, ["query"], true),
    tool("create_event", "Creates an event in an Apple calendar. Times are RFC 3339 with an offset, or local times with timeZone; with allDay, only the dates count (endTime is the day after the last day). It goes into the first calendar unless calendarId names one, and the answer says which. No guests or invitations: this calendar sends none. Repeating events are made in the Calendar app.",
        { calendarId: str("Calendar id; default the first calendar"), summary: str("Title"), startTime: str("Start"), endTime: str("End"), allDay: { type: "boolean" }, timeZone: str("IANA zone, when the times carry no offset"), description: str("Notes"), location: str("Where") }, ["summary", "startTime", "endTime"], false),
    tool("update_event", "Updates an event: only the fields given change. A repeating event can have its title, place and notes changed (for the whole series); moving it is done in the Calendar app.",
        { eventId: str("Event id"), summary: str("Title"), startTime: str("Start"), endTime: str("End"), allDay: { type: "boolean" }, timeZone: str("IANA zone, when the times carry no offset"), description: str("Notes"), location: str("Where") }, ["eventId"], false),
    tool("delete_event", "Deletes an event. With the id of one occurrence of a repeating event (as list_events gave it), only that occurrence is cancelled; to delete the whole series pass wholeSeries.",
        { eventId: str("Event id"), wholeSeries: { type: "boolean", description: "Delete every occurrence of a repeating event" } }, ["eventId"], false),
];

const clamp = (v: any, lo: number, hi: number, dflt: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const strip = ({ startMs, endMs, ...rest }: Occurrence): EventView => rest;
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
    const zone = validZone(String(a?.timeZone || "")) ? String(a.timeZone) : "";
    const within = async (cals: DavCalendar[], fromMs: number, toMs: number) => {
        const range = { start: new Date(fromMs).toISOString(), end: new Date(toMs).toISOString() };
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
        case "list_calendars":
            return { calendars: (await calendars()).map(c => ({ id: calendarIdOf(c.url), summary: c.name })), note: "There is no primary calendar: reading covers all of them, and a new event goes into the first unless one is named." };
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
            const cal = a?.calendarId ? await pick(a.calendarId) : (await calendars())[0];
            if (!cal) throw new AppleError(404, "this account has no calendar to put an event in");
            const { uid, ics } = buildEvent({ summary: need("summary"), start, end, description: a?.description ? String(a.description) : undefined, location: a?.location ? String(a.location) : undefined }, now);
            const r = await dav.create(cal, `${uid}.ics`, ics);
            if (!r.ok) refused(r, "creating the event");
            const url = `${cal.url.replace(/\/?$/, "/")}${uid}.ics`;
            const made = occurrencesIn({ url, data: ics }, cal, -8.64e15, 8.64e15, zone)[0];
            return { created: true, ...strip(made), note: `It is in the "${cal.name}" calendar.` };
        }
        case "update_event": {
            const { ref, cal, object } = await find(need("eventId"));
            const allDay = !!a?.allDay;
            const change: Change = {};
            for (const k of ["summary", "description", "location"] as const) if (a?.[k] !== undefined) change[k] = String(a[k]);
            if (a?.startTime) change.start = parseWhen(a.startTime, allDay, zone);
            if (a?.endTime) change.end = parseWhen(a.endTime, allDay, zone);
            if (!Object.keys(change).length) throw new AppleError(400, "nothing to change: give a title, a time, a place or notes");
            const data = changeEvent(object.data, change, now);
            const r = await dav.update({ ...object, data });
            if (!r.ok) refused(r, "changing the event");
            const all = occurrencesIn({ ...object, data }, cal, ref.occurrence ? now.getTime() - 366 * DAY : -8.64e15, ref.occurrence ? now.getTime() + 2 * 366 * DAY : 8.64e15, zone);
            const one = (ref.occurrence && all.find(o => o.id === eventId(cal.url, object.url, ref.occurrence))) || all[0];
            return { updated: true, ...(one ? strip(one) : {}), ...(one?.repeats ? { note: "It repeats: the change applies to the whole series." } : {}) };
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

export default { TOOLS, PATH, SERVER_NAME, callTool, handle, isAppleCalendar, isAppleCalendarUrl, occurrencesIn, buildEvent, changeEvent, cancelOccurrence, parseWhen, rfc3339, wallToUtc, utcToWall, validZone, eventId, parseEventId, calendarIdOf, AppleError };
