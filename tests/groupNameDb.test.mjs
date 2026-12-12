// The name a group reply is generated with (GEP-240), against a real database
// (set TEST_DATABASE_URL). wa-gateway sends no subject on a message, so the
// reply path takes the name newMessage returns: the stored one, read after its
// refresh.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, mongoose;
const GROUP = "40799999972-1234567892@g.us";
const ROSTER = ["40799999972", "40799999973", "40750271099"];

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  m = (await import("../dist/mongo.js")).default;
  mongoose = (await import("mongoose")).default;
});
beforeEach(async () => { if (!skip) await mongoose.connection.collection("groups").deleteMany({ chatId: GROUP }); });
after(async () => { if (!skip) { await mongoose.connection.collection("groups").deleteMany({ chatId: GROUP }); await mongoose.disconnect(); } });

const seed = (name) => mongoose.connection.collection("groups").insertOne({
  chatId: GROUP, name, participants: ROSTER, numParticipants: ROSTER.length, botPresent: true,
  addedAt: new Date(), lastChecked: new Date(),   // fresh: no daily refresh due
});

test("stored name set, chatName empty: the stored name comes back, no lookup", { skip }, async () => {
  await seed("Ischgl Opening 2026");
  let calls = 0;
  const r = await m.newMessage(GROUP, "Ana", "hi", async () => { calls++; return { participants: ROSTER, name: "" }; }, "");
  assert.equal(r.name, "Ischgl Opening 2026");
  assert.equal(calls, 0);
});

test("stored name empty, getGroupInfo has one: that name comes back on this message", { skip }, async () => {
  await seed("");
  let calls = 0;
  const r = await m.newMessage(GROUP, "Ana", "hi", async () => { calls++; return { participants: ROSTER, name: "Ski Crew" }; }, "");
  assert.equal(calls, 1);
  assert.equal(r.name, "Ski Crew");
  assert.equal((await mongoose.connection.collection("groups").findOne({ chatId: GROUP })).name, "Ski Crew");
});

test("a group that really has no name stays empty", { skip }, async () => {
  await seed("");
  const r = await m.newMessage(GROUP, "Ana", "hi", async () => ({ participants: ROSTER }), "");
  assert.equal(r.name, "");
});

test("a chatName on the message (whapi) wins and is stored", { skip }, async () => {
  await seed("Old");
  const r = await m.newMessage(GROUP, "Ana", "hi", async () => ({ participants: ROSTER }), "New");
  assert.equal(r.name, "New");
});
