// GEP-411, end to end: a webhook delivery through the real app while the
// over-talking brake is on, with the model and the gateway's sends stubbed. A
// message that quotes him reaches the gatekeeper with the line it quotes, up to
// the hard limit. Run with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363000000004110@g.us";
const DAN = "40799411001", ANA = "40799411002";
let m, u, oai, whapi, mongoose, db, server, url, n = 0;
let replies = 0, asked = [], gate = false, logged = [];
const realLog = console.log;

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.K_SERVICE = "test";          // the app does not listen or start its minute tick
  process.env.OPENAI_API_KEY ||= "sk-test"; // never used: every model call here is stubbed
  delete process.env.WA_PROVIDER;           // whapi, whose sends are stubbed below
  delete process.env.WA_GATEWAY_TOKEN;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  oai = (await import("../dist/oai.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  const turns = (await import("../dist/turn.js")).default;
  await import("../dist/app.js");
  const { getTestServer } = await import("@google-cloud/functions-framework/testing");
  Object.assign(whapi, {
    supportsMentions: () => false,
    getGroupInfo: async () => ({ participants: [u.BOT_PHONE_DIGITS[0], DAN, ANA], name: "Office" }),
    sendWhatsAppMessage: async () => `out-${++n}`,
    reactToMessage: async () => true, markAsRead: async () => {}, sendTypingIndicator: async () => {},
  });
  oai.generateGroupReply = async (...a) => { replies++; turns.closeTurn(a[9]); return { answer: "Sure.", responseId: "r" }; };
  oai.shouldRespondToGroup = async (conversation, line, strict = false) => { asked.push({ conversation, line, strict }); return gate; };
  oai.detectPushback = async () => false;
  for (let i = 0; i < 50 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  db = mongoose.connection.db;
  server = getTestServer("app");
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/wa`;
});
const clean = async () => {
  for (const c of ["groups", "messagearchives", "interactions", "messages"]) await db.collection(c).deleteMany({ $or: [{ chatId: G }, { chat_id: G }] });
  await db.collection("people").deleteMany({ phoneNumber: { $in: [DAN, ANA] } });
};
beforeEach(async () => {
  if (skip) return;
  replies = 0; asked = []; gate = false; logged = [];
  await clean();
  await m.setParticipants(G, [u.BOT_PHONE_DIGITS[0], DAN, ANA], "Office");
  await db.collection("groups").updateOne({ chatId: G }, { $set: { botPresent: true, lastReplyAt: new Date(), lastReplyText: "line 1" } });
  console.log = (...a) => { logged.push(a.join(" ")); realLog(...a); };
});
after(async () => {
  console.log = realLog;
  if (skip) return;
  await clean();
  await new Promise(r => server.close(r));
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

// `count` lines of his in the last minutes, "line <count>" the oldest and
// "line 1" the last, with Ana writing in between.
async function talked(count) {
  const at = s => new Date(Date.now() - s * 1000);
  const rows = [];
  for (let i = count; i >= 1; i--) rows.push(
    { chatId: G, messageId: `ana-${i}`, from: "Ana", text: `ana ${i}`, createdAt: at(i * 20 + 10) },
    { chatId: G, messageId: `his-${i}`, from: "Gepetel", text: `line ${i}`, createdAt: at(i * 20) });
  await db.collection("messagearchives").insertMany(rows);
}
async function say(text, quoting) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: DAN, profile: { name: "Dan" } }],
      messages: [{ id: `quote-brake-in-${++n}`, from: DAN, group_id: G, type: "text", text: { body: text }, ...(quoting ? { context: { id: quoting } } : {}) }],
    } }] }],
  }) });
  assert.equal(res.status, 200);
  for (let i = 0; i < 100; i++) {
    const rows = await db.collection("interactions").find({ chatId: G }).toArray();
    if (rows.length) return rows[0].action;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail("the message was never handled");
}
const gateLines = () => logged.filter(l => l.startsWith("Reply gate"));

test("5 lines, a quote of an older one: the gatekeeper judges it against that line", { skip }, async () => {
  await talked(5);
  gate = true;
  assert.equal(await say("and which are easy to add", "his-3"), "replied");
  assert.equal(replies, 1);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].line, "line 3", "not his last line");
  const lines = asked[0].conversation.split("\n");
  assert.equal(lines.at(-1), 'Dan: [replying to Gepetel: "line 3"] and which are easy to add');
  assert.equal(lines.at(-2), "Gepetel (me): line 1", "the message is there once");
  assert.deepEqual(gateLines(), ["Reply gate: 5 lines of his in the last 10 min, and a quote of him — gatekeeper says yes."]);
});

test("9 lines, the gatekeeper says no: silent, as gate-no", { skip }, async () => {
  await talked(9);
  assert.equal(await say("nice one, you comedian", "his-1"), "silent:gate-no");
  assert.deepEqual([asked.length, replies], [1, 0]);
  assert.match(gateLines()[0], /^Reply gate: 9 lines .* gatekeeper says no\.$/);
});

test("10 lines: a quote is dropped without asking, and the log says so", { skip }, async () => {
  await talked(10);
  gate = true;
  assert.equal(await say("and which are easy to add", "his-1"), "silent:talked-enough");
  assert.deepEqual([asked.length, replies], [0, 0]);
  assert.match(gateLines()[0], /^Reply gate: 10 lines .* a quote of him dropped, the limit for those is 10\.$/);
});

test("8 lines, no quote and no name: the gatekeeper, held to requests, decides", { skip }, async () => {
  await talked(8);
  assert.equal(await say("well, he got you all"), "silent:gate-no");
  await db.collection("interactions").deleteMany({ chatId: G });
  gate = true;
  assert.equal(await say("one more thing, do you work in Excel?"), "replied");
  assert.deepEqual(asked.map(a => a.strict), [true, true]);
  assert.equal(asked[1].line, "line 1");
  assert.equal(asked[1].conversation.split("\n").at(-1), "Dan: one more thing, do you work in Excel?");
  assert.equal(replies, 1);
  assert.match(gateLines()[1], /^Reply gate: 8 lines .* gatekeeper says yes\.$/);
});

test("silent, no model asked: a laugh under his line, a quote of someone else, or 10 lines", { skip }, async () => {
  await talked(5);
  gate = true;
  for (const [text, quoting] of [["haha", "his-1"], ["which are easy to add", "ana-1"]]) {
    assert.equal(await say(text, quoting), "silent:talked-enough", text);
    await db.collection("interactions").deleteMany({ chatId: G });
  }
  await db.collection("messagearchives").deleteMany({ chatId: G });
  await talked(10);
  assert.equal(await say("which are easy to add"), "silent:talked-enough");
  assert.deepEqual([asked.length, replies], [0, 0]);
});

test("4 lines, a quote: a reply, no gatekeeper", { skip }, async () => {
  await talked(4);
  assert.equal(await say("and which are easy to add", "his-1"), "replied");
  assert.deepEqual([asked.length, replies], [0, 1]);
});
