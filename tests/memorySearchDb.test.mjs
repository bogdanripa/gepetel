// What search_memory finds, against a real database (GEP-410). Set TEST_DATABASE_URL, or npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363410000000001@g.us", OTHER = "120363410000000002@g.us", CHATS = [G, OTHER, "40700000418@s.whatsapp.net", "40700000419@s.whatsapp.net"];
// The 1:1 of a member of G and of OTHER, and of someone who is in neither.
const MEMBER = "40700000418@s.whatsapp.net", STRANGER = "40700000419@s.whatsapp.net";
let mem, mongoose, inGroup, seq = 0;

const clean = async () => {
  await mongoose.connection.collection("messagearchives").deleteMany({ chatId: { $in: CHATS } });
  await mongoose.models.Memory.deleteMany({ chatId: { $in: CHATS } });
  await mongoose.models.Group.deleteMany({ chatId: { $in: CHATS } });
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

// ── one cut result, whole, by its id (GEP-418) ──
const LIST = Array.from({ length: 16 }, (_, i) => `${i + 1}. missing thing ${i + 1} | ${"note ".repeat(14)}`).join("\n").padEnd(1538, ".") + "\n17. kettle";
const others = Array.from({ length: 60 }, (_, i) => ["Bela", `missing again, ${i} ${"z".repeat(i % 2 ? 1400 : 400)}`, i + 1]);
const read = id => inGroup(G, () => mem.read(G, id));
const idOf = async (chatId, text) => String((await mongoose.models.MessageArchive.findOne({ chatId, text }).lean())._id);
const groups = () => mongoose.models.Group.insertMany([G, OTHER].map(chatId => ({ chatId, name: "Camp", participants: [MEMBER] })));

test("a 1,550-character list, 60 messages back: found cut with an id, whole by it, in a group, a 1:1 and a member's 1:1 about the group", { skip }, async () => {
  assert.ok(LIST.length === 1549, `${LIST.length}`);
  await groups();
  await say([["Farid", LIST, 24 * 60], ...others]);
  await say([["Ana", LIST, 24 * 60], ...others], MEMBER);
  for (const [who, find, open] of [
    ["Farid", () => search("missing thing"), read],
    ["Ana", () => mem.search(MEMBER, "missing thing"), id => mem.read(MEMBER, id)],
    ["Farid", () => mem.searchGroupFor(MEMBER, G, "missing thing"), id => mem.readGroupFor(MEMBER, G, id)],
  ]) {
    const { found } = await find(), it = found.find(f => f.from === who);
    assert.ok(it.cut && it.text.length < LIST.length && !it.text.includes("kettle"), JSON.stringify(it));
    assert.ok(found.every(f => !f.cut === !f.id), "an id on the cut ones only");
    const r = await open(it.id);
    assert.deepEqual(r, { found: [{ kind: "message", from: who, when: it.when, text: LIST }] });
  }
});

test("20,000 characters come back whole; a longer original says how many are gone; a cut note keeps its flag", { skip }, async () => {
  const full = "drizzlepot ".padEnd(20_000, "y");
  await say([["Farid", full, 5], ["Dan", full.replace("y", "w"), 4, { dropped: 321 }], ["Gepetel", "drizzlepot, mine", 3]]);
  const [farid, dan] = [(await read(await idOf(G, full))).found[0], (await read(await idOf(G, full.replace("y", "w")))).found[0]];
  assert.equal(farid.text, full);
  assert.equal(farid.cut, undefined);
  assert.equal(dan.text.length, 20_000);
  assert.equal(dan.cut, "321 more characters not shown");
  assert.equal((await read(await idOf(G, "drizzlepot, mine"))).found[0].from, "you");

  const details = "d".repeat(7000);
  await mongoose.models.Memory.insertMany([{ chatId: G, summary: "Zeppelin plan", details, status: "superseded" }, { chatId: G, summary: "Zeppelin trip", details, expires_at: new Date(Date.now() - 1000) }]);
  const { found } = await search("zeppelin");
  assert.equal(found.length, 2);
  for (const f of found) {
    const { cut, id, text, ...rest } = f;
    assert.ok(cut && id && (rest.no_longer_true || rest.expired), JSON.stringify(rest));
    assert.deepEqual((await read(id)).found, [{ ...rest, text: `${text.slice(0, 13)} — ${details}` }]);
  }
});

test("an id of another chat, a malformed one and one that is gone: one answer, the same everywhere, with no text", { skip }, async () => {
  await groups();
  await say([["Farid", "secret of the group", 5], ["Farid", "gone", 5]]);
  await say([["Dan", "secret of the other group", 5]], OTHER);
  await say([["Ana", "secret of Ana", 5]], MEMBER);
  await say([["Eva", "secret of Eva", 5]], STRANGER);
  const note = String((await mongoose.models.Memory.create({ chatId: OTHER, summary: "secret note" }))._id);
  const [g, gone, other, ana, eva] = [await idOf(G, "secret of the group"), await idOf(G, "gone"), await idOf(OTHER, "secret of the other group"), await idOf(MEMBER, "secret of Ana"), await idOf(STRANGER, "secret of Eva")];
  await mongoose.models.MessageArchive.deleteOne({ _id: gone });
  const bad = [gone, "", "nope", "gep410-1", g.slice(1), `${g}0`, "{\"$ne\":null}", "undefined"];
  const none = async (open, ids, where) => { for (const id of ids) assert.deepEqual(await open(id), mem.NOT_FOUND, `${where}: ${id}`); };
  await none(read, [...bad, other, note, ana, eva], "group");
  await none(id => mem.read(MEMBER, id), [...bad, g, other, note, eva], "1:1");
  await none(id => mem.readGroupFor(MEMBER, G, id), [...bad, other, note, ana, eva], "1:1 about a group");
  await none(id => mem.readGroupFor(STRANGER, G, id), [...bad, g, other, note, ana, eva], "1:1, not a member");
  for (const notOne of ["", "nope", MEMBER, "120363410000000009@g.us"]) await none(id => mem.readGroupFor(MEMBER, notOne, id), [...bad, g, ana], `group "${notOne}"`);
  assert.deepEqual(mem.NOT_FOUND.found, []);
  assert.doesNotMatch(JSON.stringify(mem.NOT_FOUND), /secret|another|other chat|elsewhere|member/);
  assert.equal((await mem.readGroupFor(MEMBER, G, g)).found[0].text, "secret of the group", "and the real one opens");
});
