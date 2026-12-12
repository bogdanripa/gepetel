// Where a group is (GEP-143), against a real database (set TEST_DATABASE_URL).
// A set location is what every group-level clock reads, and the DM group list
// shows it as confirmed; clearing goes back to the members' numbers.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, mongoose;
const GROUP = "40799999971-1234567891@g.us";
const MEMBER = "40799999971@s.whatsapp.net";

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  m = (await import("../dist/mongo.js")).default;
  mongoose = (await import("mongoose")).default;
});
beforeEach(async () => {
  if (skip) return;
  await mongoose.connection.collection("groups").deleteMany({ chatId: GROUP });
  await mongoose.connection.collection("groups").insertOne({ chatId: GROUP, name: "Ski", participants: ["40799999971", "40799999972", "40750271099"], botPresent: true, addedAt: new Date() });
});
after(async () => { if (!skip) { await mongoose.connection.collection("groups").deleteMany({ chatId: GROUP }); await mongoose.disconnect(); } });

const inList = async () => (await m.getGroupsByParticipant(MEMBER)).find(g => g.chatId === GROUP);

test("unset: the members' guess", { skip }, async () => {
  assert.deepEqual(await m.groupZoneOf(GROUP), { timezone: "Europe/Bucharest", source: "inferred" });
  const g = await inList();
  assert.equal(g.timezone, "Europe/Bucharest");
  assert.equal(g.place, undefined);
});

test("set: every reader sees it, the DM list calls it confirmed", { skip }, async () => {
  await m.setGroupLocation(GROUP, { place: "Ischgl", timezone: "Europe/Vienna", until: null }, "+40 799 999 971");
  const stored = await mongoose.connection.collection("groups").findOne({ chatId: GROUP });
  assert.equal(stored.location.place, "Ischgl");
  assert.equal(stored.location.by, "40799999971");
  assert.ok(stored.location.setAt instanceof Date);
  assert.equal(stored.location.until, null);
  const z = await m.groupZoneOf(GROUP);
  assert.equal(z.timezone, "Europe/Vienna");
  assert.equal(z.source, "set");
  const g = await inList();
  assert.equal(g.timezone, "Europe/Vienna");
  assert.equal(g.timezoneConfident, true);
  assert.equal(g.place, "Ischgl");
  // A scheduled task created now takes the zone where the group is.
  assert.equal((await m.getGroupByChatId(GROUP)).location.timezone, "Europe/Vienna");
});

test("an expired one is kept but ignored", { skip }, async () => {
  await m.setGroupLocation(GROUP, { place: "Ischgl", timezone: "Europe/Vienna" }, "40799999971", new Date(Date.now() - 11 * 86400000));
  assert.equal((await m.groupZoneOf(GROUP)).timezone, "Europe/Bucharest");
  assert.equal((await mongoose.connection.collection("groups").findOne({ chatId: GROUP })).location.place, "Ischgl");
});

test("clear: null, back to the guess", { skip }, async () => {
  await m.setGroupLocation(GROUP, { place: "Ischgl", timezone: "Europe/Vienna" }, "40799999971");
  await m.setGroupLocation(GROUP, null, "40799999971");
  const stored = await mongoose.connection.collection("groups").findOne({ chatId: GROUP });
  assert.equal(stored.location, null);
  assert.equal((await m.groupZoneOf(GROUP)).source, "inferred");
  const g = await inList();
  assert.equal(g.timezone, "Europe/Bucharest");
  assert.equal(g.place, undefined);
});
