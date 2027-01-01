// GEP-417, end to end: webhook deliveries through the real app, his own posts
// sent by the real paths, and OpenAI replaced by a local server that answers
// the annoyed-with-him check. What counts towards the private hello, and when
// it is held back. Run with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363000000004170@g.us";
const DAN = "40799417001", ANA = "40799417002", DM = `${DAN}@s.whatsapp.net`;
let m, u, oai, whapi, say, cron, mongoose, db, server, model, url, n = 0;
let sent = [], judged = [], verdict = "no", logged = [];
const realLog = console.log;
const DAY = 86_400_000;

before(async () => {
  if (skip) return;
  model = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => { body += d; }).on("end", () => {
      judged.push(JSON.parse(body).input[0].content);
      // 400: an answer the client doesn't retry.
      if (verdict === null) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"test"}}');
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: "r", object: "response", model: "gpt-5.6-luna", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: verdict, annotations: [] }] }],
      }));
    });
  });
  await new Promise(r => model.listen(0, "127.0.0.1", r));
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${model.address().port}/v1`;
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.K_SERVICE = "test";          // the app does not listen or start its minute tick
  delete process.env.WA_PROVIDER;           // whapi, whose sends are stubbed below
  delete process.env.WA_GATEWAY_TOKEN;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  oai = (await import("../dist/oai.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  say = (await import("../dist/say.js")).default;
  cron = await import("../dist/cron.js");
  const turns = (await import("../dist/turn.js")).default;
  await import("../dist/app.js");
  const { getTestServer } = await import("@google-cloud/functions-framework/testing");
  const send = async (to, text) => { const id = `hello-out-${++n}`; sent.push({ to: String(to), text, id }); return id; };
  Object.assign(whapi, {
    supportsMentions: () => false,
    getGroupInfo: async () => ({ participants: [u.BOT_PHONE_DIGITS[0], DAN, ANA], name: "Office" }),
    sendWhatsAppMessage: send, sendWhatsAppPoll: send, sendWhatsAppImage: (to, _image, caption) => send(to, caption),
    reactToMessage: async () => true, markAsRead: async () => {}, sendTypingIndicator: async () => {},
  });
  oai.generateGroupReply = async (...a) => { turns.closeTurn(a[9]); return { answer: "The bus leaves at 9.", responseId: "r" }; };
  oai.shouldRespondToGroup = async () => false;
  oai.detectPushback = async () => false;
  oai.firstNameOf = async () => "Dan";
  oai.generateGrowthOpener = async () => ({ answer: "Hi Dan, how are you?", responseId: "r" });
  for (let i = 0; i < 50 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  db = mongoose.connection.db;
  server = getTestServer("app");
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}/wa`;
});
const clean = async () => {
  const mine = { $in: [G, DM] };
  for (const c of ["groups", "messagearchives", "interactions", "messages", "reminders", "polls", "attentions", "groupposts", "scheduledtasks"]) await db.collection(c).deleteMany({ $or: [{ chatId: mine }, { chat_id: mine }] });
  await db.collection("interactions").deleteMany({ action: "growth-opener" });   // the day's quota is shared by everyone
  await db.collection("usergrowths").deleteMany({ phoneNumber: { $in: [DAN, ANA] } });
  await db.collection("people").deleteMany({ phoneNumber: { $in: [DAN, ANA] } });
};
beforeEach(async () => {
  if (skip) return;
  console.log = realLog;
  sent = []; judged = []; verdict = "no"; logged = [];
  await clean();
  await m.setParticipants(G, [u.BOT_PHONE_DIGITS[0], DAN, ANA], "Office");
  await db.collection("groups").updateOne({ chatId: G }, { $set: { botPresent: true } });
  console.log = (...a) => { logged.push(a.join(" ")); realLog(...a); };
});
after(async () => {
  console.log = realLog;
  if (skip) return;
  await clean();
  await new Promise(r => server.close(r));
  model.closeAllConnections(); model.close();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

/** Dan writes in the group; returns what the app did with it ("replied", …). */
async function write(text, quoting) {
  const id = `hello-in-${++n}`, had = await db.collection("interactions").countDocuments({ chatId: G, incoming: { $exists: true }, author: "Dan" });
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: DAN, profile: { name: "Dan" } }],
      messages: [{ id, from: DAN, group_id: G, type: "text", text: { body: text }, ...(quoting ? { context: { id: quoting } } : {}) }],
    } }] }],
  }) });
  assert.equal(res.status, 200);
  for (let i = 0; i < 200; i++) {
    const rows = await db.collection("interactions").find({ chatId: G, author: "Dan" }).sort({ _id: 1 }).toArray();
    if (rows.length > had) return rows.at(-1).action;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail("the message was never handled");
}
const row = () => db.collection("usergrowths").findOne({ phoneNumber: DAN });
const count = async () => (await row())?.helloMentions || 0;
const hellos = () => sent.filter(s => s.to.startsWith(DAN)).length;
const lastPost = () => sent.filter(s => s.to === G).at(-1).id;
/** As if everything counted so far was said two days ago. */
const aDayOn = () => db.collection("usergrowths").updateOne({ phoneNumber: DAN, helloFirstAt: { $exists: true } }, { $set: { helloFirstAt: new Date(Date.now() - 2 * DAY) } });
const helloLines = () => logged.filter(l => l.startsWith("Private hello:"));

async function scheduled(task) {
  const task_id = `hello-task-${++n}`;
  await db.collection("scheduledtasks").insertOne({ chat_id: G, task_id, hour_local: 9, active: true, ...task });
  const r = await m.runScheduledTaskNow(task_id, cron.scheduledTaskDeps(), { admin: true });
  assert.equal(r.sent, true);
}
const AUTOMATIC = {
  "a reminder": async () => {
    await db.collection("reminders").insertOne({ chat_id: G, title: "send the form", due_date: new Date(Date.now() - 1000), is_individual: false, recurrence: null });
    await cron.fireReminders();
  },
  "a scheduled post": () => scheduled({ kind: "text", payload: { text: "Good morning, office." } }),
  "a poll": () => scheduled({ kind: "poll", payload: { question: "Who is in today?", options: ["me", "not me"] } }),
  "an unprompted post": () => say.sayAndRemember(G, "There is a food market by the river on Saturday."),
  "a post from before the release": () => say.sayAndRemember(G, "The bus leaves at 9."),
};
for (const [what, post] of Object.entries(AUTOMATIC)) test(`two replies to ${what}, a day apart: answered as before, nothing counted`, { skip }, async () => {
  for (let i = 0; i < 2; i++) {
    await post();
    assert.equal(await write("be serious, that is no help", lastPost()), "replied");
    await aDayOn();
  }
  assert.deepEqual([await count(), hellos(), judged.length], [0, 0, 0]);
  const lines = helloLines();
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => l.includes("not counted") && !l.includes("serious")), "logged, without what was said");
});

test("his name or a tag inside a reply to a reminder counts", { skip }, async () => {
  await AUTOMATIC["a reminder"]();
  const reminder = lastPost();
  await write("gepetel, move it to Friday", reminder);
  assert.equal(await count(), 1);
  await write(`@${u.BOT_PHONE_DIGITS[0]} and tell Ana`, reminder);
  assert.equal(await count(), 2);
});

test("called by name twice, a day apart: one hello, and the check saw the message", { skip }, async () => {
  await write("gepetel, when does the bus leave?");
  assert.deepEqual([hellos(), judged.length], [0, 0], "nothing to judge yet");
  await aDayOn();
  assert.equal(await write("gepetel, and the one back?"), "replied");
  assert.equal(hellos(), 1);
  assert.deepEqual(judged, ["The member's message:\ngepetel, and the one back?"]);
  await write("gepetel, thanks");
  assert.deepEqual([hellos(), judged.length], [1, 1]);
});

test("quoting his answers twice, a day apart: one hello", { skip }, async () => {
  await write("gepetel, when does the bus leave?");
  await db.collection("usergrowths").deleteMany({ phoneNumber: DAN });
  const answer = lastPost();
  await write("and the one back?", answer);
  await aDayOn();
  await write("and on Sunday?", answer);
  assert.deepEqual([await count(), hellos()], [2, 1]);
  assert.match(judged[0], /^Gepetel's line it replies to:\nThe bus leaves at 9\.\n\nThe member's message:\nand on Sunday\?$/);
});

test("a picture he made for someone counts, one from elsewhere doesn't", { skip }, async () => {
  await say.showAndRemember(G, "aGk=", "a cat", "generated image", true);
  await write("make it blue", lastPost());
  assert.equal(await count(), 1);
  await say.showAndRemember(G, "aGk=", "a cat");
  await write("make it blue", lastPost());
  assert.equal(await count(), 1);
});

for (const [what, v] of [["annoyed", "yes"], ["unreadable", "perhaps"], ["empty", ""], ["failed", null]])
  test(`${what} check: no hello, nothing used up, and a friendly mention later sends it`, { skip }, async () => {
    await write("gepetel, when does the bus leave?");
    await aDayOn();
    verdict = v;
    assert.equal(await write("gepetel, shut up already"), "replied", "the group reply doesn't depend on it");
    assert.deepEqual([hellos(), judged.length], [0, 1]);
    const r = await row();
    assert.deepEqual([r.nudgeCount, r.nudgeSent, r.nudgeSentAt, r.outreachStage], [0, false, null, ""]);
    assert.match(helloLines().at(-1), v === "yes" ? /held back .* annoyed with him/ : /held back .* no clear answer/);
    assert.ok(helloLines().every(l => !l.includes("shut up")));
    verdict = "no";
    await write("gepetel, what about the bus back?");
    assert.equal(hellos(), 1);
  });

test("two qualifying messages at once: one hello", { skip }, async () => {
  const counted = () => m.recordUserMention(DAN, async () => { await new Promise(r => setTimeout(r, 50)); return true; });
  await counted();
  await aDayOn();
  const r = await Promise.all([counted(), counted(), counted()]);
  assert.equal(r.filter(x => x.claimedNudge).length, 1);
});
