// GEP-264's "once per person per 6 hours", as attention.claimSent keeps it in a
// real database: atomic, per person, given back on a failed send, and counted
// as an asked-for message.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let attention, mongoose;
const A = "40799999981@s.whatsapp.net", B = "40799999982@s.whatsapp.net";
const H = 3600_000, SIX = 6 * H, KIND = "private-hello";
const NOW = new Date("2026-12-15T03:02:00Z");

before(async () => {
  if (skip) return;
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  attention = (await import("../dist/attention.js")).default;
});
const wipe = async () => { await mongoose.connection.collection("attentions").deleteMany({ chat_id: { $in: [A, B] } }); };
beforeEach(async () => { if (!skip) await wipe(); });
after(async () => { if (!skip) { await wipe(); await mongoose.disconnect(); } });

test("one per person per 6 hours, and the next one after", { skip }, async () => {
  assert.equal(await attention.claimSent(A, KIND, SIX, { asked: true }, NOW), true);
  assert.equal(await attention.claimSent(A, KIND, SIX, { asked: true }, new Date(NOW.getTime() + 5 * H)), false);
  assert.equal(await attention.claimSent(B, KIND, SIX, { asked: true }, NOW), true, "another person is not held back");
  assert.equal(await attention.claimSent(A, KIND, SIX, { asked: true }, new Date(NOW.getTime() + SIX + 1000)), true);
});

test("two at once: exactly one goes", { skip }, async () => {
  const r = await Promise.all([1, 2, 3, 4].map(() => attention.claimSent(A, KIND, SIX, { asked: true }, NOW)));
  assert.equal(r.filter(Boolean).length, 1);
});

test("a failed send gives the turn back", { skip }, async () => {
  assert.equal(await attention.claimSent(A, KIND, SIX, { asked: true }, NOW), true);
  await attention.releaseSent(A, KIND, NOW);
  assert.equal(await attention.claimSent(A, KIND, SIX, { asked: true }, new Date(NOW.getTime() + 60_000)), true);
});

test("it is an asked-for message: the unprompted gap ignores it", { skip }, async () => {
  await attention.claimSent(A, KIND, SIX, { asked: true }, NOW);
  const row = await mongoose.connection.collection("attentions").findOne({ chat_id: A });
  assert.deepEqual(row.sent.map(s => [s.kind, s.asked]), [[KIND, true]]);
});
