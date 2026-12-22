// GEP-296, end to end: a webhook delivery through the real app, with the model
// and the gateway's sends stubbed. A reply under a post he relayed does not wake
// him, and a "— via @Name" the model writes reaches neither the group, the
// archive, the stored last line nor the log. Run with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363000000002960@g.us";
const DAN = "40799296001", ANA = "40799296002";
const POST = "Please enter your days off.\n\n— via @Dan";
let m, u, oai, whapi, backlog, mongoose, db, server, url, n = 0;
let sent = [], replies = 0, gated = 0, answer = "", gate = false;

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
  backlog = (await import("../dist/creditsBacklog.js")).default;
  const turns = (await import("../dist/turn.js")).default;
  await import("../dist/app.js");
  const { getTestServer } = await import("@google-cloud/functions-framework/testing");
  Object.assign(whapi, {
    supportsMentions: () => false,
    getGroupInfo: async () => ({ participants: [u.BOT_PHONE_DIGITS[0], DAN, ANA], name: "Office" }),
    sendWhatsAppMessage: async (to, message) => { sent.push(message); return `out-${++n}`; },
    reactToMessage: async () => true, markAsRead: async () => {}, sendTypingIndicator: async () => {},
  });
  // The real one closes the turn it was given when it is done.
  oai.generateGroupReply = async (...a) => { replies++; turns.closeTurn(a[9]); return { answer, responseId: "r" }; };
  oai.shouldRespondToGroup = async () => { gated++; return gate; };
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
  sent = []; replies = gated = 0; answer = "Sure."; gate = false;
  await clean();
  await m.setParticipants(G, [u.BOT_PHONE_DIGITS[0], DAN, ANA], "Office");
  await db.collection("groups").updateOne({ chatId: G }, { $set: { botPresent: true, lastReplyAt: new Date(Date.now() - 4 * 3600e3) } });
  await m.archiveMessage(G, "post-1", "Gepetel", POST);
  await m.archiveMessage(G, "line-1", "Gepetel", "The office closes on the 24th.");
});
after(async () => {
  if (skip) return;
  await clean();
  await new Promise(r => server.close(r));
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const log = () => db.collection("interactions").find({ chatId: G }).toArray();
// One delivery, and its line in the interaction log once it has been handled.
async function say(text, quoting) {
  const id = `in-${++n}`;
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: DAN, profile: { name: "Dan" } }],
      messages: [{ id, from: DAN, group_id: G, type: "text", text: { body: text }, ...(quoting ? { context: { id: quoting } } : {}) }],
    } }] }],
  }) });
  assert.equal(res.status, 200);
  for (let i = 0; i < 100; i++) {
    const rows = await log();
    if (rows.length) return rows[0];
    await new Promise(r => setTimeout(r, 50));
  }
  assert.fail("the message was never handled");
}
const archived = async () => (await db.collection("messagearchives").find({ chatId: G, from: "Gepetel", messageId: /^out-/ }).toArray()).map(x => x.text);

test("a reply under a relayed post, hours later: silent, no model asked", { skip }, async () => {
  const row = await say("please enter your days off for December", "post-1");
  assert.equal(row.action, "silent:out-of-window");
  assert.deepEqual([replies, gated, sent.length], [0, 0, 0]);
});

test("the same within five minutes of the post: the gatekeeper decides", { skip }, async () => {
  await db.collection("groups").updateOne({ chatId: G }, { $set: { lastReplyAt: new Date() } });
  const row = await say("please enter your days off for December", "post-1");
  assert.equal(row.action, "silent:gate-no");
  assert.deepEqual([replies, gated], [0, 1]);
});

test("his name under a relayed post, or a quote of his own line: answered", { skip }, async () => {
  assert.equal((await say("@gepetel you seem undecided", "post-1")).action, "replied");
  await db.collection("interactions").deleteMany({ chatId: G });
  assert.equal((await say("and on the 25th?", "line-1")).action, "replied");
  assert.equal(replies, 2);
});

test("a credit the model wrote: sent, archived, stored and logged without it", { skip }, async () => {
  answer = "Days off go in the calendar.\n\n— via @Dan";
  const row = await say("@gepetel where do days off go?");
  const clean = "Days off go in the calendar.";
  assert.deepEqual(sent, [clean]);
  assert.deepEqual(await archived(), [clean]);
  assert.equal(row.reply, clean);
  assert.equal((await db.collection("groups").findOne({ chatId: G })).lastReplyText, clean);
});

test("a reply that is only a credit: nothing is sent", { skip }, async () => {
  answer = "— via @Dan";
  assert.equal((await say("@gepetel hm")).action, "silent:no-answer");
  assert.deepEqual(sent, []);
  assert.deepEqual(await archived(), []);
});

test("the catch-up after an outage: the same in a group, a 1:1 untouched", { skip }, async () => {
  const run = async (isGroup, text) => {
    const out = { sent: [], logged: [] };
    const outcome = await backlog.catchUpTurn(isGroup ? G : `${DAN}@s.whatsapp.net`, isGroup, [{ author: "Dan", authorPhone: DAN, messageId: "q1", text: "hi", at: new Date() }], {
      leftGroup: async () => false, dailyLimitReached: async () => false, timezone: async () => "UTC",
      generate: async () => ({ answer: text }),
      send: async (_c, _g, a) => { out.sent.push(a); return true; },
      log: async (_c, _g, _a, reply) => { out.logged.push(reply); },
    });
    return { outcome, ...out };
  };
  assert.deepEqual(await run(true, "Done. — via @Dan"), { outcome: "replied", sent: ["Done."], logged: ["Done."] });
  assert.deepEqual(await run(true, "— via @Dan"), { outcome: "stale", sent: [], logged: [""] });
  assert.deepEqual(await run(false, "Done. — via @Dan"), { outcome: "replied", sent: ["Done. — via @Dan"], logged: ["Done. — via @Dan"] });
});
