// The public holiday lookup (GEP-331): dates from the date-holidays package, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
const { publicHolidays, daysCovered } = await import("../dist/holidays.js");
const NOW = new Date("2026-12-22T09:00:00Z");
const look = (args, now = NOW) => publicHolidays(args, now);
const dates = r => r.holidays.map(h => h.date);

test("Romania, Monday to Friday: exactly the ten dates, and the last day covered", async () => {
  const r = await look({ country: "RO" });
  assert.deepEqual(dates(r), ["2026-12-25", "2027-01-01", "2027-01-06", "2027-01-07", "2027-04-30", "2027-05-03", "2027-06-01", "2027-06-21", "2027-11-30", "2027-12-01"]);
  assert.equal(r.from, "2026-12-22");
  assert.equal(r.covers_until, "2027-12-22");
  assert.deepEqual(r.holidays[5], { date: "2027-05-03", weekday: "Monday", name: "A doua zi de Paști" });
  assert.equal("regional_may_be_missing" in r, false);
  assert.doesNotMatch(r.note, /regional/);
  assert.deepEqual(await look({ country: " ro ", start_date: "2026-12-22", days_of_week: [] }), r);
});

test("other days: a Saturday post gets the Saturday ones, the second day of 1-2 January among them", async () => {
  assert.deepEqual(dates(await look({ country: "RO", days_of_week: [6] })), ["2026-12-26", "2027-01-02", "2027-05-01"]);
  assert.ok((await look({ country: "RO", days_of_week: ["someday"] })).error);
});

test("two holidays on one date are one entry with both names", async () => {
  const r = await look({ country: "RO" }, new Date("2026-05-30T09:00:00Z"));
  assert.deepEqual(r.holidays.filter(h => h.date === "2026-06-01").map(h => h.name), ["Ziua Copilului / A doua zi de Rusalii"]);
});

test("the United Kingdom: the substitute day is there, and regional ones may be missing", async () => {
  for (const country of ["GB", "UK"]) {
    const r = await look({ country });
    assert.ok(dates(r).includes("2026-12-28"));
    assert.equal(r.regional_may_be_missing, true);
    assert.match(r.note, /regional ones may be missing/);
  }
  for (const country of ["DE", "ES", "US"]) assert.equal((await look({ country })).regional_may_be_missing, true, country);
});

test("an unknown country is an error that sends him to the web, never an empty list", async () => {
  for (const country of ["XX", "Romania", "", undefined, "constructor"]) {
    const r = await look({ country });
    assert.match(r.error, /on the web/, String(country));
    assert.equal("holidays" in r, false);
  }
});

test("today is the country's own date, and a start date is checked", async () => {
  assert.equal((await look({ country: "RO" }, new Date("2026-12-24T22:30:00Z"))).from, "2026-12-25");
  assert.equal((await look({ country: "RO", start_date: "2028-02-29" })).covers_until, "2029-02-28");
  for (const start_date of ["2027-02-30", "soon", "2026-12-21", "2090-01-01"]) assert.ok((await look({ country: "RO", start_date })).error, start_date);
});

test("the days an entry covers: several days, a day the clocks change, and part of a day", () => {
  const e = (date, start, hours) => ({ date, start: new Date(start), end: new Date(Date.parse(start) + hours * 3_600_000) });
  assert.deepEqual(daysCovered(e("2027-01-01 00:00:00", "2026-12-31T22:00:00Z", 48)), ["2027-01-01", "2027-01-02"]);
  assert.deepEqual(daysCovered(e("2027-03-28 00:00:00", "2027-03-27T22:00:00Z", 23)), ["2027-03-28"]);
  assert.deepEqual(daysCovered(e("2027-10-31 00:00:00", "2027-10-30T21:00:00Z", 25)), ["2027-10-31"]);
  assert.deepEqual(daysCovered(e("2026-12-24 13:00:00", "2026-12-24T13:00:00Z", 11)), []);
  assert.deepEqual(daysCovered(e("2026-12-24 12:00:00", "2026-12-24T12:00:00Z", 36)), ["2026-12-25"]);
});
