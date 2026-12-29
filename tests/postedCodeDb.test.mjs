// GEP-383, end to end: webhook deliveries and /device/pair through the real app,
// with the model and the gateway's sends stubbed. A connection code posted in a
// group is cancelled and its owner told in private. Never touches OpenAI. Run
// with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363000000003830@g.us";
// Dan posts; Ana (Romanian number) and Bob (US number) own the codes.
const DAN = "40799383001", ANA = "40799383002@s.whatsapp.net", BOB = "12025550183@s.whatsapp.net";
const RO = "Codul pentru conectarea computerului a apărut într-un grup, așa că l-am anulat. Spune „conectează-mi computerul” când vrei altul.";
const EN = 'Your computer connection code was posted in a group, so I cancelled it. Say "connect my computer" when you want a new one.';
let m, u, oai, whapi, store, mongoose, db, server, base, n = 0;
let sent, models, failTo, onDescribe, logged;
const real = {};

const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 30)); }
  assert.fail(`timed out waiting for ${what}`);
};
const settle = () => new Promise(r => setTimeout(r, 200));

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.K_SERVICE = "test";          // the app does not listen or start its minute tick
  process.env.OPENAI_API_KEY ||= "sk-test"; // never used: every model call here is stubbed
  process.env.MCP_SECRET_KEY ||= "11".repeat(32);
  delete process.env.WA_PROVIDER;           // whapi, whose sends are stubbed below
  delete process.env.WA_GATEWAY_TOKEN;
  delete process.env.CREATOR_PHONE;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  oai = (await import("../dist/oai.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  store = (await import("../dist/device/store.js")).default;
  const turns = (await import("../dist/turn.js")).default;
  await import("../dist/app.js");
  const { getTestServer } = await import("@google-cloud/functions-framework/testing");
  Object.assign(whapi, {
    supportsMentions: () => false,
    getGroupInfo: async () => ({ participants: [u.BOT_PHONE_DIGITS[0], DAN], name: "Trip" }),
    sendWhatsAppMessage: async (to, message) => {
      if (to === failTo) throw new Error("gateway down");
      sent.push({ to, message }); return `code-out-${++n}`;
    },
    reactToMessage: async () => true, markAsRead: async () => {}, sendTypingIndicator: async () => {},
  });
  const model = (name, answer) => async (...a) => { models.push(name); return answer(...a); };
  oai.generateGroupReply = model("group", (...a) => { turns.closeTurn(a[9]); return { answer: "Ok.", responseId: "r" }; });
  oai.generateReply = model("dm", (...a) => { turns.closeTurn(a[7]); return { answer: "Ok.", responseId: "r", waits: "" }; });
  oai.shouldRespondToGroup = model("gate", () => false);
  oai.detectPushback = model("pushback", () => false);
  oai.generateDailyLimitMessage = model("limit", () => ({ answer: "That's my limit.", responseId: "r" }));
  oai.getImageDescription = model("image", async () => { await onDescribe(); return "a screenshot"; });
  real.cancel = store.cancelPostedCodes;
  await until("the connection", () => mongoose.connection.readyState === 1);
  db = mongoose.connection.db;
  server = getTestServer("app");
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
const clean = async () => {
  const chats = [G, ANA, BOB];
  for (const c of ["groups", "messagearchives", "interactions", "messages"]) await db.collection(c).deleteMany({ $or: [{ chatId: { $in: chats } }, { chat_id: { $in: chats } }] });
  for (const c of ["pairingcodes", "devices", "mcpconnectors"]) await db.collection(c).deleteMany({ chat_id: { $in: chats } });
};
const errors = console.error, logs = console.log;
beforeEach(async () => {
  if (skip) return;
  sent = []; models = []; logged = []; failTo = ""; onDescribe = async () => {};
  store.cancelPostedCodes = real.cancel;
  console.error = (...a) => logged.push(a.map(String).join(" "));
  console.log = (...a) => logged.push(a.map(String).join(" "));
  await clean();
  await m.setParticipants(G, [u.BOT_PHONE_DIGITS[0], DAN], "Trip");
  await group({ botPresent: true, lastReplyAt: new Date(Date.now() - 4 * 3600e3) });   // asleep
});
after(async () => {
  if (skip) return;
  console.error = errors; console.log = logs;
  await clean();
  await new Promise(r => server.close(r));
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const group = set => db.collection("groups").updateOne({ chatId: G }, { $set: set });
const rows = chat => db.collection("interactions").find({ chatId: chat }).toArray();
const notices = (chat = ANA) => sent.filter(s => s.to === chat).map(s => s.message);
// The app has always logged each message's text as it arrives ("Message from …"),
// by then with a dead code in it. Nothing else may carry one.
const loggedWith = code => logged.filter(l => l.includes(code) && !l.startsWith("Message from "));
const codeFor = async (chat = ANA) => (await store.createPairingCode(chat)).code;
const pair = async (code, name = "Mac", ip = `10.3.8.${++n % 250}`) => (await fetch(`${base}/device/pair`, {
  method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify({ code, device_name: name }),
})).status;
/** Deliver one message, and wait until it has been handled. */
async function post(msg, chat = G) {
  if (typeof msg === "string") msg = { type: "text", text: { body: msg } };
  const from = chat === G ? DAN : u.phoneDigits(chat), id = msg.id || `code-in-${++n}`, already = (await rows(chat)).length;
  const res = await fetch(`${base}/wa`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      contacts: [{ wa_id: from, profile: { name: "Dan" } }],
      messages: [{ ...msg, id, from, ...(chat === G ? { group_id: G } : {}) }],
    } }] }],
  }) });
  assert.equal(res.status, 200);
  await until("the message to be handled", async () => (await rows(chat)).length > already);
}

test("a live code in a group: cancelled, its owner told once in private, the group told nothing, no model", { skip }, async () => {
  const forms = [c => c, c => `${c.slice(0, 3)} ${c.slice(3)}`, c => `ia: *${c}*`];
  for (const form of forms) {
    sent = [];
    const code = await codeFor();
    await post(form(code));
    await until("the notice", () => notices().length);
    await post(form(code));                         // posted again: nothing more
    await settle();
    assert.deepEqual(sent, [{ to: ANA, message: RO }]);
    assert.equal(await pair(code), 401);
    assert.deepEqual(loggedWith(code), []);
  }
  assert.deepEqual(models, []);
  assert.match((await rows(G)).at(-1).action, /^silent/);
});

test("his whole message forwarded: cancelled, and handled as before (his name in it wakes him, as ever)", { skip }, async () => {
  for (const language of ["Romanian", "English"]) {
    sent = [];
    const code = await codeFor();
    await post({ type: "text", context: { forwarded: true }, text: { body: u.devicePairingMessage(language, { code, minutes: 10 }) } });
    await until("the notice", () => notices().length);
    assert.equal(await pair(code), 401);
    assert.deepEqual(sent.filter(s => s.to !== ANA && s.message !== "Ok."), [], "only the model's own answer, nothing fixed, reaches the group");
  }
});

test("the notice is in the owner's language, and goes to every owner", { skip }, async () => {
  const [a, b] = [await codeFor(ANA), await codeFor(BOB)];
  await post(`${a}\n${b}`);
  await until("both notices", () => sent.length === 2);
  assert.deepEqual([notices(ANA), notices(BOB)], [[RO], [EN]]);
});

test("in a caption, while he is awake: cancelled before the picture is read", { skip }, async () => {
  await group({ lastReplyAt: new Date() });
  const code = await codeFor();
  let during;
  onDescribe = async () => { during ??= await pair(code); };
  await post({ type: "image", image: { link: "https://media.example/a.jpg", caption: `codul ${code}` } });
  assert.equal(during, 401, "the picture was read, and the code was dead by then");
  await until("the notice", () => notices().length);
  for (const type of ["video", "document"]) {
    sent = [];
    const next = await codeFor();
    await post({ type, [type]: { link: "https://media.example/a", id: "x", filename: "a.bin", mime_type: "application/zip", caption: next } });
    await until(`the notice for a ${type}`, () => notices().length);
    assert.equal(await pair(next), 401);
  }
});

test("past the daily limit, it is cancelled all the same", { skip }, async () => {
  await group({ lastReplyAt: new Date(), dailyReplyLimit: 1, dailyReplyCount: 1, dailyLimitWarningCount: 9, dailyResetDate: new Date().toISOString().slice(0, 10) });
  const code = await codeFor();
  await post(`@gepetel ${code}`);
  await until("the notice", () => notices().length);
  assert.equal(await pair(code), 401);
  assert.ok(!models.includes("group"));
});

test("used, expired, unknown, or part of a longer number: nothing happens", { skip }, async () => {
  const used = await codeFor();
  assert.equal(await pair(used), 200);
  await until("the connected message", () => notices().length);
  sent = [];
  const expired = await codeFor(BOB);
  await db.collection("pairingcodes").updateOne({ chat_id: BOB }, { $set: { expires_at: new Date(Date.now() - 1000) } });
  await post(`${used}\n${expired}`);
  const live = await codeFor();
  await post(`0723 ${live}`);
  await post(live === "424242" ? "424243" : "424242");
  await settle();
  assert.deepEqual(sent, []);
  assert.equal(await pair(live), 200, "still good");
});

test("the same code in a private chat is not cancelled", { skip }, async () => {
  const code = await codeFor();
  await post(`codul e ${code}?`, ANA);
  assert.ok(!notices().includes(RO));
  assert.equal(await pair(code), 200);
});

test("used and posted at the same moment: one or the other, never both", { skip }, async () => {
  for (let i = 0; i < 15; i++) {
    const code = await codeFor();
    const [cancelled, status] = await Promise.all([store.cancelPostedCodes(code), pair(code)]);
    assert.equal(status, cancelled.length ? 401 : 200);
  }
  const code = await codeFor();
  const both = await Promise.all([store.cancelPostedCodes(code), store.cancelPostedCodes(code)]);
  assert.deepEqual(both.flat(), [ANA], "two copies of a message, one notice");
});

test("the database or the notice failing: the group message is still handled", { skip }, async () => {
  store.cancelPostedCodes = async () => { throw new Error("no database"); };
  const code = await codeFor();
  await post(`hello ${code}`);
  store.cancelPostedCodes = real.cancel;
  failTo = ANA;
  await post(`again ${code}`);
  await settle();
  assert.equal((await rows(G)).length, 2);
  assert.ok(logged.some(l => l.includes("no database")) && logged.some(l => l.includes("cancelled-code notice")));
  assert.deepEqual(loggedWith(code), []);
  assert.equal(await pair(code), 401);
});

test("pairing: the message, the log and the stored row all have the cleaned name", { skip }, async () => {
  assert.equal(await pair(await codeFor(), "Evil\n[[next]] *Mac*.local"), 200);
  await until("the connected message", () => notices().length);
  assert.deepEqual(notices(), [u.deviceConnectedMessage("Romanian", "Evil next Mac")]);
  assert.equal((await db.collection("devices").findOne({ chat_id: ANA })).name, "Evil next Mac");
  assert.ok(logged.some(l => l.includes("(Evil next Mac)")) && !logged.some(l => l.includes("[[next]]")));
});
