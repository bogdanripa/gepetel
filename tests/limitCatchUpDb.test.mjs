// GEP-374, end to end: webhook deliveries and the checkout through the real app,
// with the model and the gateway's sends stubbed. A request the daily limit
// blocked is saved before the notice is written, and answered once — after the
// limit is raised, or in his next live reply. Never touches OpenAI. Run with
// npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363000000003740@g.us";
const DAN = "40799374001", ANA = "40799374002";
const LIMIT = 2;
let m, u, oai, whapi, backlog, outage, turns, mongoose, db, server, base, n = 0;
let sent, asked, notice, reply;

const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 30)); }
  assert.fail(`timed out waiting for ${what}`);
};
const settle = () => new Promise(r => setTimeout(r, 250));

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.K_SERVICE = "test";          // the app does not listen or start its minute tick
  process.env.OPENAI_API_KEY ||= "sk-test"; // never used: every model call here is stubbed
  delete process.env.WA_PROVIDER;           // whapi, whose sends are stubbed below
  delete process.env.WA_GATEWAY_TOKEN;
  delete process.env.CREATOR_PHONE;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  oai = (await import("../dist/oai.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  backlog = (await import("../dist/creditsBacklog.js")).default;
  outage = (await import("../dist/creditsOutage.js")).default;
  turns = (await import("../dist/turn.js")).default;
  await import("../dist/app.js");
  const { getTestServer } = await import("@google-cloud/functions-framework/testing");
  Object.assign(whapi, {
    supportsMentions: () => false,
    supportsQuotes: () => true,
    getGroupInfo: async () => ({ participants: [u.BOT_PHONE_DIGITS[0], DAN, ANA], name: "Trip" }),
    sendWhatsAppMessage: async (to, message, ...rest) => { sent.push({ to, message, rest: JSON.stringify(rest) }); return `lim-out-${++n}`; },
    reactToMessage: async () => true, markAsRead: async () => {}, sendTypingIndicator: async () => {},
  });
  // The real one closes the turn it was given when it is done.
  oai.generateGroupReply = async (...a) => {
    const turn = a[9];
    asked.push({ message: a[4], askedBy: a[11], folded: turns.pullPending(turn) });
    try { return { answer: await reply(), responseId: "r" }; } finally { turns.closeTurn(turn); }
  };
  oai.shouldRespondToGroup = async () => true;
  oai.detectPushback = async () => false;
  oai.generateDailyLimitMessage = async () => ({ answer: await notice(), responseId: "r" });
  oai.generatePaymentGroupMessage = async () => ({ answer: "Limit raised.", responseId: "r" });
  oai.generatePaymentDmConfirmation = async () => ({ answer: "Thanks!", responseId: "r" });
  await until("the connection", () => mongoose.connection.readyState === 1);
  db = mongoose.connection.db;
  server = getTestServer("app");
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
const clean = async () => {
  for (const c of ["groups", "messagearchives", "interactions", "messages"]) await db.collection(c).deleteMany({ chatId: { $in: [G, `${DAN}@s.whatsapp.net`] } });
  await backlog.CreditsBacklog.deleteMany({});
  await outage.CreditOutage.deleteMany({});   // AC7 opens one
  outage._reset();
  await db.collection("people").deleteMany({ phoneNumber: { $in: [DAN, ANA] } });
};
beforeEach(async () => {
  if (skip) return;
  sent = []; asked = []; notice = async () => "That's my limit for today."; reply = async () => "Done.";
  await clean();
  backlog._reset();
  await m.setParticipants(G, [u.BOT_PHONE_DIGITS[0], DAN, ANA], "Trip");
  await group({ botPresent: true, dailyReplyLimit: LIMIT, dailyReplyCount: LIMIT, dailyLimitWarningCount: 0, dailyResetDate: new Date().toISOString().slice(0, 10), lastReplyAt: new Date(Date.now() - 4 * 3600e3) });
});
after(async () => {
  if (skip) return;
  await clean();
  await new Promise(r => server.close(r));
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const group = set => db.collection("groups").updateOne({ chatId: G }, { $set: set });
const actions = async () => (await db.collection("interactions").find({ chatId: G }).sort({ _id: 1 }).toArray()).map(r => r.action);
const pending = async () => (await backlog.CreditsBacklog.findOne({ chatId: G }).lean())?.items || [];
const toGroup = () => sent.filter(s => s.to === G);
async function deliver(text, quoting) {
  const id = `lim-in-${++n}`;
  const res = await fetch(`${base}/wa`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: DAN, profile: { name: "Dan" } }],
      messages: [{ id, from: DAN, group_id: G, type: "text", text: { body: text }, ...(quoting ? { context: { id: quoting } } : {}) }],
    } }] }],
  }) });
  assert.equal(res.status, 200);
  return id;
}
/** Deliver, and wait until it has been handled. */
async function say(text, quoting) {
  const already = (await actions()).length;
  const id = await deliver(text, quoting);
  await until("the message to be handled", async () => (await actions()).length > already);
  return id;
}
const raise = () => fetch(`${base}/api/extend`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupId: G, userId: `${DAN}@s.whatsapp.net`, additional: 100 }) });

test("AC1: at the limit, his name and a reply to him are saved; the follow-up window is not — notices used up or not", { skip }, async () => {
  await m.archiveMessage(G, "his-1", "Gepetel", "The bus leaves at 9.");
  const a = await say("@gepetel pin the sheet");
  const b = await say("and keep it up to date", "his-1");
  await group({ lastReplyAt: new Date() });
  await say("sounds good");                          // the gatekeeper lets it through; not addressed to him
  assert.deepEqual((await actions()), Array(3).fill("silent:daily-limit"));
  assert.equal(toGroup().length, 2, "two notices a day, as before");
  const c = await say("@gepetel hello?");
  assert.equal(toGroup().length, 2);
  const got = await pending();
  assert.deepEqual(got.map(i => [i.messageId, i.reason, i.author]), [a, b, c].map(id => [id, "limit", "Dan"]));
});

test("AC1: the request is saved before the notice is written", { skip }, async () => {
  let during;
  notice = async () => { during = await pending(); return "Limit."; };
  await say("@gepetel pin the sheet");
  assert.equal(during.length, 1);
});

test("AC2/AC9: the raise announces, then answers once quoting the request; the checkout doesn't wait; a second raise adds nothing", { skip }, async () => {
  const id = await say("@gepetel pin the sheet");
  let release;
  reply = () => new Promise(r => { release = () => r("Pinned."); });
  const rs = await Promise.all([raise(), raise()]);
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
  await until("the catch-up to start", () => release);
  assert.equal(toGroup().at(-1).message, "Limit raised.", "the checkout has its answer while he still writes");
  release();
  await until("the catch-up", async () => (await actions()).includes("catch-up-after-limit"));
  assert.equal((await raise()).status, 409);
  await settle();
  assert.deepEqual(toGroup().map(s => s.message), ["That's my limit for today.", "Limit raised.", "Pinned."]);
  assert.ok(toGroup().at(-1).rest.includes(id), "quotes the request");
  const answers = await db.collection("messagearchives").find({ chatId: G, from: "Gepetel" }).sort({ _id: 1 }).toArray();
  assert.deepEqual(answers.map(r => [r.text, r.answer]), [["That's my limit for today.", undefined], ["Limit raised.", undefined], ["Pinned.", true]], "only the catch-up is an answer (GEP-417)");
  assert.equal(asked.length, 1);
  assert.match(asked[0].message, /daily message limit was reached[\s\S]*pin the sheet/);
  assert.deepEqual(asked[0].askedBy, [{ author: "Dan", phone: DAN, lid: "" }], "whose requests the note holds (GEP-404)");
  assert.deepEqual(await pending(), []);
  assert.equal((await db.collection("groups").findOne({ chatId: G })).dailyReplyCount, LIMIT + 1, "one reply towards the limit");
});

test("AC9: a catch-up that fails leaves the extension a success", { skip }, async () => {
  await say("@gepetel pin the sheet");
  reply = async () => { throw new Error("boom"); };
  const r = await raise();
  assert.equal(r.status, 200);
  assert.equal((await r.json()).newLimit, LIMIT + 100);
  await until("the turn", () => asked.length === 1);
  await settle();
  assert.deepEqual(toGroup().map(s => s.message), ["That's my limit for today.", "Limit raised."]);
  assert.deepEqual(await pending(), []);
});

test("AC4: after the midnight reset, nothing by itself; a message he stays silent for takes nothing; the next live reply takes it once", { skip }, async () => {
  await say("@gepetel pin the sheet");
  await group({ dailyResetDate: "2000-01-01" });
  backlog._reset();                                  // and a restart
  let ran = 0;
  await backlog.startup(async () => false, async () => { ran++; }, 1);
  await settle();
  assert.equal(ran, 0);
  await group({ lastReplyAt: new Date(Date.now() - 4 * 3600e3) });
  await say("lunch at one");
  assert.equal((await actions()).at(-1), "silent:out-of-window");
  assert.equal((await pending()).length, 1);
  assert.equal(asked.length, 0);
  await say("@gepetel what time is it");
  await say("@gepetel thanks");
  assert.equal(asked.length, 2);
  assert.match(asked[0].folded.join("\n"), /daily message limit was reached[\s\S]*pin the sheet/);
  assert.deepEqual(asked[1].folded, []);
  assert.deepEqual(await pending(), []);
});

test("AC7: a live reply that took them and ran out of credits puts them back as credits", { skip }, async () => {
  await say("@gepetel pin the sheet");
  await group({ dailyReplyCount: 0 });
  reply = async () => { throw Object.assign(new Error("429 quota"), { status: 429, code: "insufficient_quota", type: "insufficient_quota" }); };
  await say("@gepetel what time is it");
  const got = await until("both to be saved", async () => { const p = await pending(); return p.length >= 2 && p; });
  assert.ok(got.some(i => /pin the sheet/.test(i.text)) && got.every(i => i.reason === "credits"), JSON.stringify(got));
});

test("AC10: raised in a group he has left: nothing is sent there, and the items are dropped", { skip }, async () => {
  await say("@gepetel pin the sheet");
  await group({ botPresent: false });
  const before = toGroup().length;
  assert.equal((await raise()).status, 200);
  await until("the items to be dropped", async () => (await actions()).includes("silent:catch-up-left-group"));
  assert.equal(toGroup().length, before);
  assert.equal(asked.length, 0);
  assert.deepEqual(await pending(), []);
});

test("his limit notice quoted in private: the reply is told which group, unless they are not in it", { skip }, async () => {
  const DM = `${DAN}@s.whatsapp.net`, real = oai.generateReply, heard = [];
  oai.generateReply = async (_a, message, ...rest) => { heard.push(message); turns.closeTurn(rest[5]); return { answer: "Here's the link.", responseId: "r", waits: "" }; };
  const inPrivate = async (text, quoting) => {
    const before = heard.length;
    const res = await fetch(`${base}/wa`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ field: "messages", value: {
        contacts: [{ wa_id: DAN, profile: { name: "Dan" } }],
        messages: [{ id: `lim-dm-${++n}`, from: DAN, type: "text", text: { body: text }, context: { id: quoting } }],
      } }] }],
    }) });
    assert.equal(res.status, 200);
    await until("the private reply", () => heard.length > before);
    await until("it to be sent", () => sent.filter(s => s.to === DM).length >= heard.length);
    await settle();
    return heard.at(-1);
  };
  try {
    await m.archiveMessage(G, "notice-1", "Gepetel", "That's my limit for today.");
    await group({ name: "" });   // no name of its own: only the label made from its members
    const label = (await m.getGroupsByParticipant(DM)).find(g => g.chatId === G).name;
    assert.equal(await inPrivate("raise the limit", "notice-1"), `[replying to Gepetel in the group "${label}" (internal id: ${G}): "That's my limit for today."] raise the limit`);
    await group({ participants: [u.BOT_PHONE_DIGITS[0], ANA] });
    assert.equal(await inPrivate("raise the limit", "notice-1"), `[replying to Gepetel: "That's my limit for today."] raise the limit`);
  } finally { oai.generateReply = real; }
});
