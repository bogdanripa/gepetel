// What search_memory finds, against a real database (GEP-410). Set TEST_DATABASE_URL, or npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363410000000001@g.us", OTHER = "120363410000000002@g.us", CHATS = [G, OTHER];
let mem, mongoose, inGroup, seq = 0;

const clean = async () => {
  await mongoose.connection.collection("messagearchives").deleteMany({ chatId: { $in: CHATS } });
  await mongoose.models.Memory.deleteMany({ chatId: { $in: CHATS } });
};
before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  await import("../dist/mongo.js");
  mem = (await import("../dist/memory.js")).default;
  ({ inGroup } = await import("../dist/wall.js"));
  mongoose = (await import("mongoose")).default;
});
beforeEach(async () => { if (!skip) await clean(); });
after(async () => { if (!skip) { await clean(); await mongoose.disconnect(); } });

/** Messages, each `minutesAgo`. */
const say = (rows, chatId = G) => mongoose.models.MessageArchive.insertMany(rows.map(([from, text, minutesAgo, more]) => ({ messageId: `gep410-${++seq}`, chatId, from, text, dropped: 0, createdAt: new Date(Date.now() - minutesAgo * 60_000), ...more })));
const EXPLAINED = `Drizzlepot is a plant pot on a weighing plate. ${"Dry soil is lighter than wet soil. ".repeat(40)}`.slice(0, 1200);
const search = words => inGroup(G, () => mem.search(G, words));   // as in a group reply, behind the wall

for (const mentions of [20, 230]) test(`an explanation, then ${mentions} newer mentions: it is found, with enough to explain it from`, { skip }, async () => {
  await say([["Farid", EXPLAINED, 5 * 24 * 60], ...Array.from({ length: mentions }, (_, i) => ["Bela", `drizzlepot again, ${i}`, i + 1])]);
  const { found } = await search("drizzlepot");
  assert.equal(found.length, 12);
  const it = found.find(f => f.from === "Farid");
  assert.ok(it?.text.length >= 1000, JSON.stringify(found).slice(0, 500));
  assert.equal(found[0].text, "drizzlepot again, 0", "the newest mentions are still there");
});

test("every option in one search, as he does it: the explanation of the last one is still found", { skip }, async () => {
  await say([["Farid", EXPLAINED, 5 * 24 * 60], ...Array.from({ length: 30 }, (_, i) => ["Bela", `clap switch or night lamp for the mini project, ${i}`, i + 1])]);
  const { found } = await search("mini project viva clap switch light-sensor night lamp drizzlepot");
  assert.ok(found.find(f => f.from === "Farid")?.text.length >= 1000);
});

test("many long matches stay within the total, and a cut one says so", { skip }, async () => {
  await say(Array.from({ length: 30 }, (_, i) => ["Farid", `drizzlepot ${"y".repeat(4500)}`, i + 1, i ? {} : { dropped: 100 }]));
  const { found } = await search("drizzlepot");
  assert.equal(found.length, 12);
  assert.ok(found.reduce((n, f) => n + f.text.length, 0) <= 6000);
  assert.ok(found.every(f => /^\d+ more characters not shown$/.test(f.cut)));
  assert.equal(found[0].cut, `${4511 + 100 - found[0].text.length} more characters not shown`);
});

test("notes come first, old ones marked; nothing from another chat; nothing found says so", { skip }, async () => {
  const note = (summary, more = {}) => ({ chatId: G, summary, details: "", ...more });
  await mongoose.models.Memory.insertMany([note("Drizzlepot is due on the 8th"), note("Drizzlepot was due on the 5th", { status: "superseded" }), note("Drizzlepot parts are on the way", { expires_at: new Date(Date.now() - 1000) })]);
  await say([["Gepetel", "drizzlepot it is", 3]]);
  await say([["Dan", "drizzlepot elsewhere", 1]], OTHER);
  const { found } = await search("drizzlepot");
  assert.deepEqual(found.map(f => f.kind), ["note", "note", "note", "message"]);
  assert.equal(found.find(f => /5th/.test(f.text)).no_longer_true, true);
  assert.equal(found.find(f => /parts/.test(f.text)).expired, true);
  assert.equal(found[3].from, "you");
  assert.match((await search("zeppelin")).note, /Nothing kept matches/);
});
