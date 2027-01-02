// GEP-434: a deleted note also leaves the chat's summary, and the tidy doesn't bring it back. Through the real group
// reply, the real Mac app route and a real database; only the model is a stub. Set TEST_DATABASE_URL, or npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { testDbUrl } from "./helpers/testDb.mjs";
import { nextCall } from "./helpers/howDoI.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363434000000001@g.us", OTHER = "120363434000000002@g.us", ME = "40700000434@s.whatsapp.net", CHATS = [G, OTHER, ME];
const NOTE = "Ana is allergic to peanuts";
const CARD = "Friends who eat out\nAna (allergic to peanuts) picks the restaurants\nAna does the bookings";
const CUT = "Friends who eat out\nAna does the bookings";
let m, mem, oai, store, mongoose, api, app, script, outputs, tidies, tidyAnswer, whileTidying, seq = 0;

before(async () => {
  if (skip) return;
  api = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", d => chunks.push(d));
    req.on("end", async () => {
      const q = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      const tidying = q.text?.format?.name === "tidy";
      if (tidying) { tidies.push(q.input[0].content); await whileTidying?.(); }
      for (const i of Array.isArray(q.input) ? q.input : []) if (i.type === "function_call_output") outputs.push(i.output);
      const next = !tidying && script.length ? nextCall(q, ...script[0]) : null;
      if (next?.name === script[0]?.[0]) script.shift();
      const text = tidying ? JSON.stringify({ card: "tidied", supersede: [], expire: [], merge: [], ...tidyAnswer }) : "ok";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [next ? { type: "function_call", id: `fc-${seq}`, call_id: `call-${seq}`, ...next }
          : { type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }],
      }));
    });
  });
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  mem = (await import("../dist/memory.js")).default;
  oai = (await import("../dist/oai.js")).default;
  store = (await import("../dist/device/store.js")).default;
  const routes = (await import("../dist/device/memories.js")).default;
  store.deviceForToken = async t => t === "good" ? { device_id: "d_434", chat_id: ME } : null;
  const x = express();
  routes.registerMemoryRoutes(x);
  app = http.createServer(x);
  await new Promise(r => app.listen(0, "127.0.0.1", r));
  await mem.MemoryCard.init();
});
const clean = async () => {
  await mem.MemoryCard.deleteMany({ chat_id: { $in: CHATS } });
  for (const c of ["Memory", "MessageArchive"]) await mongoose.models[c].deleteMany({ chatId: { $in: CHATS } });
};
beforeEach(async () => { if (skip) return; script = []; outputs = []; tidies = []; tidyAnswer = {}; whileTidying = null; await clean(); });
after(async () => {
  if (skip) return;
  await clean();
  for (const s of [api, app]) { s.close(); s.closeAllConnections(); }
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const note = async (chatId, summary = NOTE) => String((await m.addMemory(chatId, summary))._id);
const card = (chatId, text = CARD, more = {}) => mem.MemoryCard.create({ chat_id: chatId, card: text, ...more });
const cardOf = async chatId => (await mem.MemoryCard.findOne({ chat_id: chatId }).lean())?.card;
const notes = async chatId => (await m.listMemories(chatId, { all: true })).map(x => x.summary);
const say = (chatId, text, minutes) => mongoose.models.MessageArchive.create({ messageId: `gep434-${++seq}`, chatId, from: "Ana", text, createdAt: new Date(Date.now() + minutes * 60_000) });
/** One group reply in which the model deletes this; what the tool told it. */
async function inGroupDelete(memory_id) {
  outputs = [];
  script = [["delete_memory", { memory_id }]];
  await oai.generateGroupReply(G, "Food", 3, [], "Ana: @gepetel forget that", 0, true, "UTC", "40711434001", null, "");
  assert.equal(script.length, 0, "the call was made");
  return outputs.at(-1);
}
const fromTheMac = id => fetch(`http://127.0.0.1:${app.address().port}/device/memories/${id}`, { method: "DELETE", headers: { authorization: "Bearer good" } });
/** Run `fn` while the summary can't be written. */
async function cardFails(fn) {
  const real = mem.MemoryCard.updateOne;
  mem.MemoryCard.updateOne = () => Promise.reject(new Error("no database"));
  try { return await fn(); } finally { mem.MemoryCard.updateOne = real; }
}

test("in a group, by id: the note and the line that says it go; the other lines, notes and chats stay", { skip }, async () => {
  const id = await note(G);
  await note(G, "Dinner is on Fridays"); await note(OTHER);
  for (const c of CHATS) await card(c);
  assert.match(await inGroupDelete(id), /deleted/);
  assert.equal(await cardOf(G), CUT);
  assert.deepEqual(await notes(G), ["Dinner is on Fridays"]);
  for (const c of [OTHER, ME]) assert.equal(await cardOf(c), CARD);
  assert.deepEqual(await notes(OTHER), [NOTE]);
});

test("from the Mac app: the same, in that person's chat only", { skip }, async () => {
  const id = await note(ME), theirs = await note(G);
  await card(ME); await card(G);
  assert.equal((await fromTheMac(theirs)).status, 404);
  assert.equal(await cardOf(ME), CARD);
  assert.equal((await fromTheMac(id)).status, 200);
  assert.equal(await cardOf(ME), CUT);
  assert.deepEqual(await notes(ME), []);
  assert.equal(await cardOf(G), CARD);
  assert.deepEqual(await notes(G), [NOTE]);
});

test("an unknown id, or another chat's: not found, and nothing changes", { skip }, async () => {
  const theirs = await note(OTHER);
  await note(G); await card(G); await card(OTHER);
  const before = await mem.MemoryCard.find({ chat_id: { $in: CHATS } }).sort({ chat_id: 1 }).lean();
  for (const id of [theirs, "0".repeat(24)]) {
    assert.match(await inGroupDelete(id), /not found/);
    assert.equal((await fromTheMac(id)).status, 404);
  }
  assert.deepEqual(await mem.MemoryCard.find({ chat_id: { $in: CHATS } }).sort({ chat_id: 1 }).lean(), before);
  assert.deepEqual([await notes(G), await notes(OTHER)], [[NOTE], [NOTE]]);
});

test("the summary can't be updated: not reported as done, nothing deleted, and trying again works", { skip }, async () => {
  const id = await note(G), mine = await note(ME);
  await card(G); await card(ME);
  for (const which of [id, "peanuts"]) assert.match(await cardFails(() => inGroupDelete(which)), /error/);
  assert.equal((await cardFails(() => fromTheMac(mine))).status, 500);
  assert.deepEqual([await notes(G), await notes(ME), await cardOf(G)], [[NOTE], [NOTE], CARD]);
  assert.match(await inGroupDelete(id), /deleted/);
  assert.equal((await fromTheMac(mine)).status, 200);
  assert.deepEqual([await cardOf(G), await cardOf(ME)], [CUT, CUT]);
});

test("two notes deleted at the same time: both lines go", { skip }, async () => {
  const ids = [await note(G), await note(G, "Dan hates loud places")];
  await card(G, `${CARD}\nLoud places are out, Dan hates them`);
  await Promise.all(ids.map(id => mem.forgetNote(G, id)));
  assert.equal(await cardOf(G), CUT);
});

test("by words, the lines that go are the ones that went before: all the words, not half", { skip }, async () => {
  await note(G); await card(G);
  assert.equal(JSON.parse(await inGroupDelete("allergic to cashews")).forgotten, 0);
  assert.equal(await cardOf(G), CARD);
  assert.equal(JSON.parse(await inGroupDelete("peanuts")).forgotten, 1);
  assert.equal(await cardOf(G), CUT);
});

// The card is there, or the chat never had one; tidied long enough ago to be due tonight.
for (const [how, chatId, forget] of [
  ["by id, in a group", G, id => inGroupDelete(id)],
  ["by words, in a group", G, () => inGroupDelete("peanuts")],
  ["by id, in private", ME, id => fromTheMac(id)],
  ["by words, in private", ME, () => mem.forget(ME, "peanuts")],
]) for (const had of [true, false]) test(`that night's tidy (${how}, ${had ? "with" : "without"} a summary) gets no message from before, but the later ones and the notes left`, { skip }, async () => {
  const id = await note(chatId);
  await note(chatId, "Dinner is on Fridays");
  if (had) await card(chatId, CARD, { tidied_at: new Date(Date.now() - 24 * 3600_000) });
  await say(chatId, "no peanuts for me please", -60);
  await forget(id);
  await say(chatId, "the new place is great", 1);
  const ran = await mem.runTidy();
  assert.equal(tidies.length, 1, JSON.stringify(ran));
  assert.doesNotMatch(tidies[0], /peanuts/);
  assert.match(tidies[0], /Dinner is on Fridays/);
  assert.match(tidies[0], /the new place is great/);
  assert.equal(await cardOf(chatId), "tidied");
});

test("without a deletion the tidy reads what was said since the last one, as before", { skip }, async () => {
  await note(G); await card(G, CARD, { tidied_at: new Date(Date.now() - 24 * 3600_000) });
  await say(G, "two days ago", -48 * 60); await say(G, "an hour ago", -60);
  await mem.tidy(G);
  assert.doesNotMatch(tidies[0], /two days ago/);
  assert.match(tidies[0], /an hour ago/);
});

for (const had of [true, false]) test(`a note deleted while the tidy is writing (${had ? "with" : "without"} a summary): what it wrote isn't kept`, { skip }, async () => {
  const id = await note(G), b = await note(G, "No peanuts at dinner");
  if (had) await card(G);
  whileTidying = () => mem.forgetNote(G, id);
  tidyAnswer = { card: NOTE, merge: [{ ids: [id, b], summary: NOTE }] };
  assert.match(await mem.tidy(G), /^skipped/);
  assert.equal(await cardOf(G), had ? CUT : "");
  assert.deepEqual(await notes(G), ["No peanuts at dinner"]);
});
