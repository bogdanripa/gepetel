// An Apple (iCloud) calendar as a connection (appleCal.ts): the calendar on an
// iPhone, read and written through CalDAV, offered as an MCP server of ours
// with the same tool names as Google's. Here against an in-memory calendar
// server; no network.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import cal from "../dist/appleCal.js";
import { normalizePassword, looksLikeAppPassword } from "../dist/appleDav.js";

const NOW = new Date("2026-12-12T08:00:00Z");
const TZ = "Europe/Bucharest";

/** A calendar account that lives in a Map and answers the way a CalDAV server does. */
function memoryDav(calendars = [{ url: "https://dav.example/1/calendars/home/", name: "Home", components: ["VEVENT"] }]) {
  const files = new Map();     // url → { etag, data }
  let n = 0;
  const x = { files, calendars, refuse: false, down: false, writes: 0 };
  const guard = () => { if (x.refuse) throw new cal.AppleError(401, "Apple refused the sign-in"); if (x.down) throw new Error("ETIMEDOUT"); };
  const dav = {
    calendars: async () => { guard(); return x.calendars; },
    objects: async (c) => { guard(); return [...files].filter(([u]) => u.startsWith(c.url)).map(([url, f]) => ({ url, ...f })); },
    object: async (_c, url) => { guard(); return files.has(url) ? { url, ...files.get(url) } : null; },
    create: async (c, name, data) => { guard(); const url = c.url + name; if (c.readOnly) return { ok: false, status: 403 }; if (files.has(url)) return { ok: false, status: 412 }; files.set(url, { etag: `e${++n}`, data }); x.writes++; return { ok: true, status: 201 }; },
    update: async (o) => { guard(); const f = files.get(o.url); if (!f) return { ok: false, status: 404 }; if (f.etag !== o.etag) return { ok: false, status: 412 }; files.set(o.url, { etag: `e${++n}`, data: o.data }); x.writes++; return { ok: true, status: 204 }; },
    remove: async (o) => { guard(); if (!files.delete(o.url)) return { ok: false, status: 404 }; x.writes++; return { ok: true, status: 204 }; },
  };
  const call = (name, args = {}) => cal.callTool(name, args, dav, NOW);
  return { x, dav, call };
}
// What an iPhone writes for a weekly class: a zone, a cancelled week, a moved week.
const YOGA = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Apple Inc.//iPhone OS//EN",
  "BEGIN:VEVENT", "UID:YOGA-1", "DTSTAMP:20261001T080000Z", "DTSTART;TZID=Europe/Bucharest:20261019T180000", "DTEND;TZID=Europe/Bucharest:20261019T190000", "RRULE:FREQ=WEEKLY", "EXDATE;TZID=Europe/Bucharest:20261214T180000", "SUMMARY:Yoga", "LOCATION:Sala Mare", "END:VEVENT",
  "BEGIN:VEVENT", "UID:YOGA-1", "DTSTAMP:20261001T080000Z", "RECURRENCE-ID;TZID=Europe/Bucharest:20261221T180000", "DTSTART;TZID=Europe/Bucharest:20261222T200000", "DTEND;TZID=Europe/Bucharest:20261222T210000", "SUMMARY:Yoga (moved)", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
const put = (x, name, data, cal_ = x.calendars[0]) => x.files.set(cal_.url + name, { etag: "seed", data });
const brief = (r) => r.events.map(e => `${e.start.dateTime || e.start.date} ${e.summary}`);

describe("is this the calendar they mean", () => {
  test("the iPhone's, Apple's, iCloud's — in the words people use", () => {
    for (const s of ["Apple Calendar", "iCloud", "icloud calendar", "calendarul de pe iPhone", "Calendar Apple", "apple calendar icloud.com", "iCloud Calendar"]) assert.equal(cal.isAppleCalendar(s), true, s);
  });
  test("not another Apple thing, and not another calendar", () => {
    for (const s of ["Google Calendar", "Outlook", "Calendar", "Apple Music", "iCloud Mail", "iCloud Drive", "Apple Notes", "iCloud Photos", "Trello", ""]) assert.equal(cal.isAppleCalendar(s), false, s);
  });
  test("our own endpoint is recognised by its path", () => {
    assert.equal(cal.isAppleCalendarUrl("https://gepetel.example/icloud-mcp/calendar"), true);
    for (const u of ["https://gepetel.example/google-mcp/calendar", "https://caldav.icloud.com/", "", "nonsense"]) assert.equal(cal.isAppleCalendarUrl(u), false, u);
  });
});

describe("times", () => {
  test("a wall-clock time in a zone, both sides of a clock change", () => {
    assert.equal(new Date(cal.wallToUtc({ year: 2026, month: 12, day: 15, hour: 12, minute: 0, second: 0 }, TZ)).toISOString(), "2026-12-15T10:00:00.000Z");
    assert.equal(new Date(cal.wallToUtc({ year: 2026, month: 7, day: 15, hour: 12, minute: 0, second: 0 }, TZ)).toISOString(), "2026-07-15T09:00:00.000Z");
    assert.equal(cal.rfc3339(Date.parse("2026-12-15T10:00:00Z"), TZ), "2026-12-15T12:00:00+02:00");
    assert.equal(cal.rfc3339(Date.parse("2026-07-15T09:00:00Z"), TZ), "2026-07-15T12:00:00+03:00");
    assert.equal(cal.rfc3339(Date.parse("2026-12-15T10:00:00Z"), "America/New_York"), "2026-12-15T05:00:00-05:00");
    assert.equal(cal.rfc3339(Date.parse("2026-12-15T10:00:00Z"), ""), "2026-12-15T10:00:00Z");
  });
  test("what the model writes: an offset, or a local time with a zone, or a day", () => {
    assert.deepEqual(cal.parseWhen("2026-12-15T12:00:00+02:00", false, ""), { ms: Date.parse("2026-12-15T10:00:00Z") });
    assert.deepEqual(cal.parseWhen("2026-12-15T10:00:00Z", false, ""), { ms: Date.parse("2026-12-15T10:00:00Z") });
    assert.deepEqual(cal.parseWhen("2026-12-15T12:00", false, TZ), { ms: Date.parse("2026-12-15T10:00:00Z") });
    assert.deepEqual(cal.parseWhen("2026-12-15", false, ""), { date: "2026-12-15" });
    assert.deepEqual(cal.parseWhen("2026-12-15T09:00:00+02:00", true, ""), { date: "2026-12-15" });
  });
  test("a local time with no zone is refused with what to add, not guessed", () => {
    assert.throws(() => cal.parseWhen("2026-12-15T12:00", false, ""), /no UTC offset: add one .* or pass timeZone/);
    assert.throws(() => cal.parseWhen("next tuesday", false, TZ), /not a time I can read/);
    assert.throws(() => cal.parseWhen("", false, TZ), /a time is required/);
  });
});

describe("reading", () => {
  test("there are several calendars and no primary one: all are read, and lists that aren't event calendars are left out", async () => {
    const { x, call } = memoryDav([
      { url: "https://dav.example/1/calendars/home/", name: "Home", components: ["VEVENT"] },
      { url: "https://dav.example/1/calendars/work/", name: "Work", components: ["VEVENT"] },
      { url: "https://dav.example/1/calendars/tasks/", name: "Reminders", components: ["VTODO"] },
    ]);
    assert.deepEqual((await call("list_calendars")).calendars, [{ id: "home", summary: "Home" }, { id: "work", summary: "Work" }]);
    put(x, "a.ics", cal.buildEvent({ summary: "Dentist", start: { ms: Date.parse("2026-12-15T10:00:00Z") }, end: { ms: Date.parse("2026-12-15T11:00:00Z") } }, NOW, "A").ics);
    put(x, "b.ics", cal.buildEvent({ summary: "Standup", start: { ms: Date.parse("2026-12-14T08:00:00Z") }, end: { ms: Date.parse("2026-12-14T08:15:00Z") } }, NOW, "B").ics, x.calendars[1]);
    const all = await call("list_events", { timeZone: TZ });
    assert.deepEqual(brief(all), ["2026-12-14T10:00:00+02:00 Standup", "2026-12-15T12:00:00+02:00 Dentist"], "soonest first, across calendars");
    assert.deepEqual(all.events.map(e => e.calendar), ["Work", "Home"]);
    assert.deepEqual(brief(await call("list_events", { calendarId: "work", timeZone: TZ })), ["2026-12-14T10:00:00+02:00 Standup"]);
    assert.deepEqual(brief(await call("list_events", { calendarId: "Home", timeZone: TZ })), ["2026-12-15T12:00:00+02:00 Dentist"], "by its name too");
    await assert.rejects(call("list_events", { calendarId: "nope" }), /no calendar "nope" — they have: Home, Work/);
  });

  test("a repeating event: each time it happens in the range, minus the cancelled week, with the moved week where it went", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    const r = await call("list_events", { startTime: "2026-12-12T00:00:00+02:00", endTime: "2027-01-06T00:00:00+02:00", timeZone: TZ });
    assert.deepEqual(brief(r), ["2026-12-22T20:00:00+02:00 Yoga (moved)", "2026-12-28T18:00:00+02:00 Yoga", "2027-01-04T18:00:00+02:00 Yoga"]);
    assert.ok(r.events.every(e => e.repeats));
    assert.deepEqual(r.events.map(e => e.id), ["home/YOGA-1@20261221T180000", "home/YOGA-1@20261228T180000", "home/YOGA-1@20270104T180000"], "each occurrence has an id of its own");
    assert.equal(r.events[1].location, "Sala Mare");
  });

  test("a weekly class keeps its hour on the wall through a clock change", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    const r = await call("list_events", { startTime: "2026-10-19T00:00:00+03:00", endTime: "2026-11-03T00:00:00+02:00", timeZone: TZ });
    assert.deepEqual(brief(r), ["2026-10-19T18:00:00+03:00 Yoga", "2026-10-26T18:00:00+02:00 Yoga", "2026-11-02T18:00:00+02:00 Yoga"]);
  });

  test("with no range: from now, the next 30 days; a long range is cut, and said to be", async () => {
    const { x, call } = memoryDav();
    for (const [uid, day] of [["P", "2026-12-11"], ["S", "2026-12-20"], ["F", "2027-02-01"]]) put(x, `${uid}.ics`, cal.buildEvent({ summary: uid, start: { ms: Date.parse(`${day}T10:00:00Z`) }, end: { ms: Date.parse(`${day}T11:00:00Z`) } }, NOW, uid).ics);
    assert.deepEqual((await call("list_events")).events.map(e => e.summary), ["S"], "not yesterday's, not February's");
    const long = await call("list_events", { startTime: "2026-01-01T00:00:00Z", endTime: "2029-01-01T00:00:00Z" });
    assert.match(long.note, /cut to 400 days/);
    await assert.rejects(call("list_events", { startTime: "2026-12-20T00:00:00Z", endTime: "2026-12-19T00:00:00Z" }), /endTime must be after startTime/);
  });

  test("more than fit on a page: the rest is counted, not dropped silently", async () => {
    const { x, call } = memoryDav();
    for (let i = 0; i < 5; i++) put(x, `E${i}.ics`, cal.buildEvent({ summary: `E${i}`, start: { ms: Date.parse("2026-12-13T10:00:00Z") + i * 3600_000 }, end: { ms: Date.parse("2026-12-13T10:30:00Z") + i * 3600_000 } }, NOW, `E${i}`).ics);
    const r = await call("list_events", { pageSize: 2 });
    assert.equal(r.events.length, 2);
    assert.match(r.more, /^3 more in this range/);
  });

  test("an all-day event is a date, and ends the day after its last day", async () => {
    const { call } = memoryDav();
    const made = await call("create_event", { summary: "Concediu", startTime: "2026-12-21", endTime: "2026-12-24", allDay: true });
    assert.deepEqual([made.start, made.end, made.allDay], [{ date: "2026-12-21" }, { date: "2026-12-24" }, true]);
    const one = await call("create_event", { summary: "Zi liberă", startTime: "2026-12-30", endTime: "2026-12-30", allDay: true });
    assert.deepEqual(one.end, { date: "2026-12-31" }, "a single day given as start = end still ends the next day");
  });

  test("search: any calendar, title or place or notes, what's coming first", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    put(x, "old.ics", cal.buildEvent({ summary: "Dentist", start: { ms: Date.parse("2026-09-01T10:00:00Z") }, end: { ms: Date.parse("2026-09-01T11:00:00Z") }, description: "radiografie" }, NOW, "old").ics);
    put(x, "new.ics", cal.buildEvent({ summary: "Control", start: { ms: Date.parse("2027-01-10T10:00:00Z") }, end: { ms: Date.parse("2027-01-10T11:00:00Z") }, location: "Cabinet dentist" }, NOW, "new").ics);
    assert.deepEqual(brief(await call("search_events", { query: "dentist", timeZone: TZ })), ["2027-01-10T12:00:00+02:00 Control", "2026-09-01T13:00:00+03:00 Dentist"]);
    assert.deepEqual((await call("search_events", { query: "RADIOGRAFIE" })).events.map(e => e.summary), ["Dentist"]);
    assert.equal((await call("search_events", { query: "yoga", pageSize: 2 })).events.length, 2);
    assert.deepEqual((await call("search_events", { query: "nimic de găsit" })).events, []);
    await assert.rejects(call("search_events", {}), /query is required/);
  });

  test("a file that isn't a calendar entry is skipped, not a crash", async () => {
    const { x, call } = memoryDav();
    put(x, "junk.ics", "not an icalendar file");
    put(x, "ok.ics", cal.buildEvent({ summary: "Ok", start: { ms: Date.parse("2026-12-13T10:00:00Z") }, end: { ms: Date.parse("2026-12-13T11:00:00Z") } }, NOW, "ok").ics);
    assert.deepEqual((await call("list_events")).events.map(e => e.summary), ["Ok"]);
  });
});

describe("writing", () => {
  test("a new event goes into the first calendar unless one is named, and the answer says which", async () => {
    const { x, call } = memoryDav([{ url: "https://dav.example/1/calendars/home/", name: "Home", components: ["VEVENT"] }, { url: "https://dav.example/1/calendars/work/", name: "Work", components: ["VEVENT"] }]);
    const made = await call("create_event", { summary: "Dentist, la 12; et. 2", startTime: "2026-12-15T12:00:00+02:00", endTime: "2026-12-15T13:00:00+02:00", location: "Str. Exemplu 1", description: "Adu radiografia,\nnu uita", timeZone: TZ });
    assert.equal(made.created, true);
    assert.match(made.note, /in the "Home" calendar/);
    assert.equal(made.start.dateTime, "2026-12-15T12:00:00+02:00");
    const file = [...x.files.values()][0].data;
    assert.match(file, /DTSTART:20261215T100000Z/);
    assert.match(file, /SUMMARY:Dentist\\, la 12\\; et\. 2/, "commas and semicolons are escaped, as the format wants");
    assert.match(file, /DESCRIPTION:Adu radiografia\\,\\nnu uita/);
    assert.equal((await call("get_event", { eventId: made.id })).summary, "Dentist, la 12; et. 2", "and read back as they were written");
    const work = await call("create_event", { calendarId: "work", summary: "Standup", startTime: "2026-12-16T09:00", endTime: "2026-12-16T09:15", timeZone: TZ });
    assert.match(work.note, /in the "Work" calendar/);
    assert.equal(work.id.startsWith("work/"), true);
  });

  test("what can't be made is refused in words: an end before its start, a day mixed with a time, a read-only calendar", async () => {
    const { x, call } = memoryDav();
    await assert.rejects(call("create_event", { summary: "X", startTime: "2026-12-15T13:00:00Z", endTime: "2026-12-15T12:00:00Z" }), /ends before it starts/);
    await assert.rejects(call("create_event", { summary: "X", startTime: "2026-12-15", endTime: "2026-12-15T12:00:00Z" }), /both be dates .* or both be times/);
    await assert.rejects(call("create_event", { startTime: "2026-12-15T12:00:00Z", endTime: "2026-12-15T13:00:00Z" }), /summary is required/);
    x.calendars[0].readOnly = true;
    await assert.rejects(call("create_event", { summary: "X", startTime: "2026-12-15T12:00:00Z", endTime: "2026-12-15T13:00:00Z" }), /read-only for this account/);
    assert.equal(x.writes, 0);
  });

  test("moving an event keeps its length and the zone it was written in; only what was given changes", async () => {
    const { x, call } = memoryDav();
    put(x, "D.ics", ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:D", "DTSTART;TZID=Europe/Bucharest:20261215T120000", "DTEND;TZID=Europe/Bucharest:20261215T133000", "SUMMARY:Dentist", "LOCATION:Cabinet", "BEGIN:VALARM", "ACTION:DISPLAY", "TRIGGER:-PT30M", "END:VALARM", "END:VEVENT", "END:VCALENDAR"].join("\r\n"));
    const moved = await call("update_event", { eventId: "home/D", startTime: "2026-12-16T15:00:00+02:00", timeZone: TZ });
    assert.deepEqual([moved.start.dateTime, moved.end.dateTime], ["2026-12-16T15:00:00+02:00", "2026-12-16T16:30:00+02:00"]);
    const file = x.files.get("https://dav.example/1/calendars/home/D.ics").data;
    assert.match(file, /DTSTART;TZID=Europe\/Bucharest:20261216T150000/);
    assert.match(file, /LOCATION:Cabinet/);
    assert.match(file, /BEGIN:VALARM/, "their reminder on the event survives");
    assert.match(file, /SEQUENCE:1/);
    const renamed = await call("update_event", { eventId: "home/D", summary: "Dentist (mutat)", location: "" });
    assert.equal(renamed.summary, "Dentist (mutat)");
    assert.equal(renamed.location, undefined, "an empty place removes it");
    await assert.rejects(call("update_event", { eventId: "home/D" }), /nothing to change/);
    await assert.rejects(call("update_event", { eventId: "home/D", endTime: "2026-12-16T10:00:00+02:00" }), /would end before it starts/);
  });

  test("a repeating event: renamed as a series; moving it is refused with where it can be done", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    await assert.rejects(call("update_event", { eventId: "home/YOGA-1@20261228T180000", startTime: "2026-12-28T19:00:00+02:00" }), /repeating event.*Calendar app.*title, place and notes I can change/s);
    assert.equal(x.writes, 0);
    const r = await call("update_event", { eventId: "home/YOGA-1@20261228T180000", summary: "Yoga cu Ioana", timeZone: TZ });
    assert.equal(r.summary, "Yoga cu Ioana");
    assert.equal(r.start.dateTime, "2026-12-28T18:00:00+02:00", "the occurrence they were looking at is what comes back");
    assert.match(r.note, /whole series/);
  });

  test("deleting one occurrence cancels that week only; the series, and the moved week, stay", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    const range = { startTime: "2026-12-12T00:00:00+02:00", endTime: "2027-01-06T00:00:00+02:00", timeZone: TZ };
    assert.match((await call("delete_event", { eventId: "home/YOGA-1@20261228T180000" })).cancelled, /one occurrence/);
    assert.deepEqual(brief(await call("list_events", range)), ["2026-12-22T20:00:00+02:00 Yoga (moved)", "2027-01-04T18:00:00+02:00 Yoga"]);
    assert.match(x.files.get("https://dav.example/1/calendars/home/YOGA-1.ics").data, /EXDATE;TZID=Europe\/Bucharest:20261228T180000/);
    // The moved week is cancelled by the day it was moved FROM, and its own entry goes with it.
    await call("delete_event", { eventId: "home/YOGA-1@20261221T180000" });
    assert.deepEqual(brief(await call("list_events", range)), ["2027-01-04T18:00:00+02:00 Yoga"]);
    assert.doesNotMatch(x.files.get("https://dav.example/1/calendars/home/YOGA-1.ics").data, /Yoga \(moved\)/);
    await assert.rejects(call("delete_event", { eventId: "home/YOGA-1@20261229T180000" }), /not \(or no longer\) in the series/);
  });

  test("the whole series goes only when asked for; a plain event just goes", async () => {
    const { x, call } = memoryDav();
    put(x, "YOGA-1.ics", YOGA);
    await call("delete_event", { eventId: "home/YOGA-1@20261228T180000", wholeSeries: true });
    assert.equal(x.files.size, 0);
    const made = await call("create_event", { summary: "X", startTime: "2026-12-15T12:00:00Z", endTime: "2026-12-15T13:00:00Z" });
    assert.deepEqual(await call("delete_event", { eventId: made.id }), { ok: true, deleted: made.id });
    await assert.rejects(call("delete_event", { eventId: made.id }), /no longer in the calendar/);
    await assert.rejects(call("delete_event", { eventId: "not-an-id" }), /not an event id from this calendar/);
  });

  test("changed on the phone in the same moment: nothing is overwritten, and they're told to look again", async () => {
    const { x, dav } = memoryDav();
    put(x, "D.ics", cal.buildEvent({ summary: "Dentist", start: { ms: Date.parse("2026-12-15T10:00:00Z") }, end: { ms: Date.parse("2026-12-15T11:00:00Z") } }, NOW, "D").ics);
    const stale = { ...dav, object: async (c, url) => ({ ...(await dav.object(c, url)), etag: "older" }) };
    await assert.rejects(cal.callTool("update_event", { eventId: "home/D", summary: "Y" }, stale, NOW), /changed on another device just now/);
  });
});

describe("the connection (MCP)", () => {
  const rpc = (method, params) => ({ jsonrpc: "2.0", id: 7, method, ...(params ? { params } : {}) });
  test("the same tool names as Google's calendar, so nothing else needs to know it is Apple's", () => {
    assert.deepEqual(cal.TOOLS.map(t => t.name), ["list_calendars", "list_events", "get_event", "search_events", "create_event", "update_event", "delete_event"]);
    assert.deepEqual(cal.TOOLS.filter(t => t.annotations.readOnlyHint).map(t => t.name), ["list_calendars", "list_events", "get_event", "search_events"], "what a check-in may use");
    const all = JSON.stringify(cal.TOOLS);
    assert.doesNotMatch(all, /attendee|Meet/i, "no guests and no Meet are offered: this calendar sends no invitations");
  });
  test("a token of ours is needed, and one that finds no login is a connection to redo", async () => {
    const { dav } = memoryDav();
    assert.equal((await cal.handle("", rpc("tools/list"), async () => dav))[0], 401);
    assert.equal((await cal.handle("Basic abc", rpc("tools/list"), async () => dav))[0], 401);
    const [status, body] = await cal.handle("Bearer gone", rpc("initialize"), async () => null);
    assert.equal(status, 401);
    assert.match(body.error.message, /no longer set up/);
    let seen = "";
    await cal.handle("Bearer  T0KEN ", rpc("ping"), async (t) => { seen = t; return dav; });
    assert.equal(seen, "T0KEN");
  });
  test("handshake, list, call", async () => {
    const { dav } = memoryDav();
    const go = (m, p) => cal.handle("Bearer t", rpc(m, p), async () => dav, NOW);
    assert.equal((await go("initialize"))[1].result.serverInfo.name, "gepetel-apple-calendar");
    assert.deepEqual(await go("notifications/initialized"), [202, null]);
    assert.equal((await go("tools/list"))[1].result.tools.length, 7);
    const [s, b] = await go("tools/call", { name: "list_calendars", arguments: {} });
    assert.equal(s, 200);
    assert.deepEqual(JSON.parse(b.result.content[0].text).calendars, [{ id: "home", summary: "Home" }]);
    assert.equal((await go("nonsense"))[1].error.code, -32601);
  });
  test("a password Apple no longer takes fails the CONNECTION (401), at the list and at a call — that is what gets them asked to connect again", async () => {
    const { x, dav } = memoryDav();
    x.refuse = true;
    for (const [m, p] of [["tools/list"], ["tools/call", { name: "list_events", arguments: {} }]]) {
      const [status, body] = await cal.handle("Bearer t", rpc(m, p), async () => dav, NOW);
      assert.equal(status, 401, m);
      assert.match(body.error.message, /Apple refused the sign-in/);
    }
  });
  test("Apple being unreachable is not a refusal: the list still stands, and a call says to try again", async () => {
    const { x, dav } = memoryDav();
    x.down = true;
    assert.equal((await cal.handle("Bearer t", rpc("tools/list"), async () => dav, NOW))[0], 200);
    const [status, body] = await cal.handle("Bearer t", rpc("tools/call", { name: "list_events", arguments: {} }), async () => dav, NOW);
    assert.equal(status, 200);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /could not be reached just now/);
  });
  test("a mistake in a call is the tool's answer, for the model to read", async () => {
    const { dav } = memoryDav();
    const [status, body] = await cal.handle("Bearer t", rpc("tools/call", { name: "create_event", arguments: { summary: "X", startTime: "2026-12-15T12:00", endTime: "2026-12-15T13:00" } }), async () => dav, NOW);
    assert.equal(status, 200);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /no UTC offset/);
    assert.match((await cal.handle("Bearer t", rpc("tools/call", { name: "respond_to_event", arguments: {} }), async () => dav, NOW))[1].result.content[0].text, /unknown tool/);
  });
});

describe("the app-specific password", () => {
  test("as Apple shows it, however it was pasted", () => {
    for (const s of ["abcd-efgh-ijkl-mnop", "abcdefghijklmnop", " ABCD EFGH IJKL MNOP ", "abcd-efgh ijkl-mnop\n"]) assert.equal(normalizePassword(s), "abcd-efgh-ijkl-mnop", JSON.stringify(s));
  });
  test("their ordinary Apple password is recognised as not one, before Apple is ever asked", () => {
    for (const s of ["abcd-efgh-ijkl-mnop", "abcdefghijklmnop"]) assert.equal(looksLikeAppPassword(s), true);
    for (const s of ["Parola123!", "abcd-efgh-ijkl", "abcd-efgh-ijkl-mno1", "", "correct horse battery staple"]) assert.equal(looksLikeAppPassword(s), false, s);
  });
});
