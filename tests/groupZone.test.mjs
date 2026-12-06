// Where a group is (GEP-143): one pure function decides a group's zone, from
// what is stored on it, at read time. A Romanian group skiing in Ischgl asked
// the time and was told 18:10 (Bucharest, from their numbers) when it was
// 17:10 where they stood. No DB, no network.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import u from "../dist/util.js";

const RO = ["40711111111@s.whatsapp.net", "40722222222@s.whatsapp.net", "40750271099"];
const NOW = new Date("2026-11-30T15:10:53Z");
const days = n => n * 86400000;
const at = (base, ms) => new Date(base.getTime() + ms);
const ischgl = (extra = {}) => ({ place: "Ischgl", timezone: "Europe/Vienna", setAt: at(NOW, -days(1)), until: null, by: "40711111111", ...extra });

describe("groupZone", () => {
  test("no location: inferred from the members, bot left out", () => {
    assert.deepEqual(u.groupZone({ participants: RO }, NOW), { timezone: "Europe/Bucharest", source: "inferred" });
    assert.deepEqual(u.groupZone({ participants: RO, location: null }, NOW), { timezone: "Europe/Bucharest", source: "inferred" });
    assert.deepEqual(u.groupZone(null, NOW), { timezone: "UTC", source: "inferred" });
  });
  test("an active location wins", () => {
    const z = u.groupZone({ participants: RO, location: ischgl() }, NOW);
    assert.equal(z.timezone, "Europe/Vienna");
    assert.equal(z.source, "set");
    assert.equal(z.place, "Ischgl");
  });
  test(`lapses ${u.GROUP_LOCATION_DAYS} days after the last set`, () => {
    assert.equal(u.GROUP_LOCATION_DAYS, 10);
    const loc = ischgl({ setAt: at(NOW, -days(10) + 60000) });
    assert.equal(u.groupZone({ participants: RO, location: loc }, NOW).source, "set");
    assert.equal(u.groupZone({ participants: RO, location: loc }, at(NOW, 60000)).source, "inferred");
  });
  test("until wins over the 10 days, both ways", () => {
    const earlier = ischgl({ setAt: at(NOW, -days(1)), until: at(NOW, -1000) });
    assert.equal(u.groupZone({ participants: RO, location: earlier }, NOW).timezone, "Europe/Bucharest");
    const later = ischgl({ setAt: at(NOW, -days(20)), until: at(NOW, days(1)) });
    assert.equal(u.groupZone({ participants: RO, location: later }, NOW).timezone, "Europe/Vienna");
  });
  test("cleared → inferred", () => {
    assert.equal(u.groupZone({ participants: RO, location: null }, NOW).source, "inferred");
  });
  test("a bad stored zone degrades to the guess instead of throwing", () => {
    for (const timezone of ["Mars/Base", "EST", "", undefined, "+01:00"]) {
      assert.deepEqual(u.groupZone({ participants: RO, location: ischgl({ timezone }) }, NOW), { timezone: "Europe/Bucharest", source: "inferred" });
    }
  });
});

describe("isTimeZone / canonicalZone", () => {
  test("refuses abbreviations, offsets and made-up zones", () => {
    for (const z of ["EST", "CET", "+01:00", "UTC+1", "Mars/Base", "", null, "Europe/Vienna; drop"]) assert.equal(u.isTimeZone(z), false, String(z));
  });
  test("accepts real IANA zones", () => {
    for (const z of ["Europe/Vienna", "UTC", "America/Argentina/Buenos_Aires", "Etc/GMT+1"]) assert.equal(u.isTimeZone(z), true, z);
  });
  test("canonicalZone fixes the case", () => {
    assert.equal(u.canonicalZone("europe/vienna"), "Europe/Vienna");
  });
});

describe("groupNowLine", () => {
  test("inferred: says it's a guess and what to do about it", () => {
    assert.equal(u.groupNowLine({ timezone: "Europe/Bucharest", source: "inferred" }, NOW),
      "[Context] Right now it is Monday, 30 November 2026 at 17:10 (Europe/Bucharest, guessed from the members' phone numbers; if the chat shows the group is somewhere else, use the local time there). Use this for any date/time reasoning.");
  });
  test("set: local time there, where, since when", () => {
    const z = u.groupZone({ participants: RO, location: ischgl({ setAt: NOW }) }, NOW);
    assert.equal(u.groupNowLine(z, NOW),
      "[Context] Right now it is Monday, 30 November 2026 at 16:10 (Europe/Vienna, where the group is: Ischgl, set 30 November). Use this for any date/time reasoning.");
  });
  test("set with until", () => {
    const z = u.groupZone({ participants: RO, location: ischgl({ setAt: NOW, until: new Date("2026-12-06T22:59:59.999Z") }) }, NOW);
    assert.match(u.groupNowLine(z, NOW), /\(Europe\/Vienna, where the group is: Ischgl, set 30 November, until 6 December\)/);
  });
  test("the clock is currentTimeString's, minus its zone", () => {
    const clock = u.currentTimeString("Europe/Vienna", NOW).replace(/ \(Europe\/Vienna\)$/, "");
    assert.ok(u.groupNowLine({ timezone: "Europe/Vienna", source: "inferred" }, NOW).includes(`Right now it is ${clock} (`));
  });
});

describe("groupLocationInput (set_group_location's checks)", () => {
  test("a good one, canonicalised; until is the end of that day there", () => {
    const v = u.groupLocationInput({ place: " Ischgl ", timezone: "europe/vienna", until: "2026-12-06" }, NOW);
    assert.equal(v.ok, true);
    assert.equal(v.place, "Ischgl");
    assert.equal(v.timezone, "Europe/Vienna");
    assert.equal(v.until.toISOString(), "2026-12-06T22:59:59.999Z");
    assert.equal(u.groupLocationInput({ place: "Ischgl", timezone: "Europe/Vienna" }, NOW).until, null);
  });
  test("refused, with a reason", () => {
    const bad = [
      { place: "", timezone: "Europe/Vienna" },
      { place: "x".repeat(61), timezone: "Europe/Vienna" },
      { place: "Ischgl", timezone: "CET" },
      { place: "Ischgl", timezone: "+01:00" },
      { place: "Ischgl", timezone: "Europe/Vienna", until: "2026-02-30" },
      { place: "Ischgl", timezone: "Europe/Vienna", until: "6 Dec" },
      { place: "Ischgl", timezone: "Europe/Vienna", until: "2026-11-29" },
      { place: "Ischgl", timezone: "Europe/Vienna", until: "2027-03-01" },
    ];
    for (const a of bad) {
      const v = u.groupLocationInput(a, NOW);
      assert.equal(v.ok, false, JSON.stringify(a));
      assert.ok(v.why.length > 5);
    }
    assert.equal(u.groupLocationInput({ place: "Ischgl", timezone: "CET" }, NOW).why, "\"CET\" is not an IANA time zone. Use one like Europe/Vienna.");
  });
  test("today there is fine, as is 60 days ahead", () => {
    assert.equal(u.groupLocationInput({ place: "Ischgl", timezone: "Europe/Vienna", until: "2026-11-30" }, NOW).ok, true);
    assert.equal(u.groupLocationInput({ place: "Ischgl", timezone: "Europe/Vienna", until: "2027-01-29" }, NOW).ok, true);
  });
});

// "One function" stays true only if nobody adds a second. A group's zone is
// util.groupZone's; inferTimezone over a group's members is how this broke.
test("no group-level inferTimezone left in the server", () => {
  for (const f of ["src/app.ts", "src/cron.ts", "src/oai.ts", "src/mongo.ts"]) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    for (const bad of ["inferTimezone(members", "inferTimezone(u.stripBot", "inferTimezone(group"]) {
      assert.ok(!src.includes(bad), `${f} still has ${bad}`);
    }
  }
});
