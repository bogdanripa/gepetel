// GEP-271: the out-of-credits outage alert — opened once, reminded every 12h,
// closed once on the first success. Telegram is mocked; Mongo is the throwaway
// one (npm run test:db). Never touches OpenAI.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let o, tg, m, mongoose, llm, sent = [], origNotify;

// What OpenAI answers on an empty balance, and on an ordinary rate limit.
const empty = () => Object.assign(new Error("429 You exceeded your current quota, please check your plan and billing details."),
  { status: 429, code: "insufficient_quota", type: "insufficient_quota", error: { code: "insufficient_quota", type: "insufficient_quota" } });
const rateLimit = () => Object.assign(new Error("429 Rate limit reached for gpt-5.6-terra on tokens per min (TPM)."),
  { status: 429, code: "rate_limit_exceeded", type: "tokens", error: { code: "rate_limit_exceeded", type: "tokens" } });

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;   // connects
  o = (await import("../dist/creditsOutage.js")).default;
  tg = (await import("../dist/telegram.js")).default;
  llm = (await import("../dist/llmUsage.js")).default;
  for (let i = 0; i < 50 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  origNotify = tg.notify;
  tg.notify = async (text) => { sent.push(text); return true; };
});
beforeEach(async () => {
  if (skip) return;
  sent = [];
  await o.CreditOutage.deleteMany({});
  o._reset();
});
after(async () => {
  if (skip) return;
  tg.notify = origNotify;
  await o.CreditOutage.deleteMany({});
  await mongoose.disconnect();
});

const doc = () => o.CreditOutage.findById("openai").lean();
const ageNotice = async (ms) => o.CreditOutage.updateOne({ _id: "openai" }, { $set: { lastNotifiedAt: new Date(Date.now() - ms) } });
const ageStart = async (ms) => o.CreditOutage.updateOne({ _id: "openai" }, { $set: { startedAt: new Date(Date.now() - ms) } });
const H = 3600_000;

test("AC1: the first failure sends one 'empty' alert; 20 more across 3 chats within 12h send nothing", { skip }, async () => {
  await o.failure(empty(), { id: "g1@g.us", name: "Hack *athons*" });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /OpenAI balance is empty/);
  assert.match(sent[0], /Hack \\\*athons\\\*/, "the chat name is Markdown-escaped");
  assert.match(sent[0], /platform\.openai\.com/);
  for (let i = 0; i < 20; i++) await o.failure(empty(), { id: ["g1@g.us", "g2@g.us", "40700000001@c.us"][i % 3], name: "x" });
  assert.equal(sent.length, 1);
  const d = await doc();
  assert.equal(d.open, true);
  assert.equal(d.firstChatName, "Hack *athons*");
  assert.deepEqual([...d.chatIds].sort(), ["40700000001@c.us", "g1@g.us", "g2@g.us"]);
});

test("AC2: two concurrent first failures send exactly one alert", { skip }, async () => {
  await Promise.all([o.failure(empty(), { id: "a", name: "A" }), o.failure(empty(), { id: "b", name: "B" })]);
  assert.equal(sent.length, 1);
  assert.deepEqual([...(await doc()).chatIds].sort(), ["a", "b"]);
});

test("AC2b: concurrent first failures after an earlier, closed outage still send one alert", { skip }, async () => {
  await o.failure(empty(), { id: "a" }); await o.success(); sent = [];
  await Promise.all([1, 2, 3, 4].map(i => o.failure(empty(), { id: `c${i}` })));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /balance is empty/);
});

test("AC3: a failure 12h after the last notice sends one reminder with duration and chat count; the next sends nothing", { skip }, async () => {
  await o.failure(empty(), { id: "a", name: "A" });
  await o.failure(empty(), { id: "b", name: "B" });
  await ageStart(24 * H + 5 * 60_000);
  await ageNotice(12 * H + 1000);
  sent = [];
  await o.failure(empty(), { id: "c", name: "C" });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Still out of OpenAI credits — 24h 5m now\. 3 chats affected since/);
  await o.failure(empty(), { id: "c", name: "C" });
  assert.equal(sent.length, 1);
  // Under 12h: nothing.
  await ageNotice(11 * H);
  await o.failure(empty(), { id: "d" });
  assert.equal(sent.length, 1);
});

test("AC4: the first success sends one 'back' message; later successes send nothing and do not query Mongo", { skip }, async () => {
  await o.failure(empty(), { id: "a" });
  await o.failure(empty(), { id: "b" });
  await ageStart(49 * H + 12 * 60_000);
  sent = [];
  await o.success();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /OpenAI credits are back.*Outage lasted 49h 12m; 2 chats affected\./);
  const d = await doc();
  assert.equal(d.open, false);
  assert.ok(d.endedAt);
  // Spy on every query the model could make.
  const calls = [];
  const spied = ["findOne", "findById", "findOneAndUpdate", "updateOne", "find"];
  const keep = Object.fromEntries(spied.map(k => [k, o.CreditOutage[k]]));
  for (const k of spied) o.CreditOutage[k] = function (...a) { calls.push(k); return keep[k].apply(this, a); };
  try {
    for (let i = 0; i < 10; i++) await o.success();
  } finally { Object.assign(o.CreditOutage, keep); }
  assert.equal(sent.length, 1);
  assert.deepEqual(calls, []);
});

test("AC4b: concurrent first successes send exactly one 'back'", { skip }, async () => {
  await o.failure(empty(), { id: "a" });
  sent = [];
  await Promise.all([o.success(), o.success(), o.success()]);
  assert.equal(sent.length, 1);
});

test("AC5: a restart mid-outage neither repeats 'empty' nor loses 'back'", { skip }, async () => {
  await o.failure(empty(), { id: "a" });
  assert.equal(sent.length, 1);
  o._reset();   // the process restarted; the outage is only in Mongo now
  await o.failure(empty(), { id: "b" });
  assert.equal(sent.length, 1, "no second 'empty'");
  o._reset();
  await o.success();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /credits are back.*2 chats affected/);
});

test("AC6: an ordinary rate-limit 429 opens nothing and sends nothing", { skip }, async () => {
  for (let i = 0; i < 5; i++) await o.failure(rateLimit(), { id: "a" });
  await o.failure(new Error("boom"), { id: "a" });
  assert.equal(sent.length, 0);
  assert.equal(await doc(), null);
});

test("AC7: with Telegram unconfigured, a failure neither throws nor loses the outage", { skip }, async () => {
  tg.notify = origNotify;   // the real one: it reads the env and declines
  const saved = { t: process.env.TELEGRAM_BOT_TOKEN, c: process.env.TELEGRAM_CHAT_ID };
  delete process.env.TELEGRAM_BOT_TOKEN; delete process.env.TELEGRAM_CHAT_ID;
  const quiet = console.log; console.log = () => {};
  try {
    await o.failure(empty(), { id: "a" });
    assert.equal((await doc()).open, true, "kept, so 'back' still goes out once Telegram is configured");
  } finally {
    console.log = quiet;
    if (saved.t !== undefined) process.env.TELEGRAM_BOT_TOKEN = saved.t;
    if (saved.c !== undefined) process.env.TELEGRAM_CHAT_ID = saved.c;
    tg.notify = async (text) => { sent.push(text); return true; };
  }
  await o.success();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /credits are back/);
});

test("AC8: the in-chat notice keeps its once-a-day-per-chat claim", { skip }, async () => {
  const chat = "40799271008@c.us";
  await mongoose.connection.db.collection("groups").deleteMany({ chatId: chat });
  await mongoose.connection.db.collection("groups").insertOne({ chatId: chat, lastCreditsNoticeAt: null });
  try {
    assert.equal(await m.claimCreditsNotice(chat), true);
    assert.equal(await m.claimCreditsNotice(chat), false);
    await o.failure(empty(), { id: chat });   // the outage does not touch it
    assert.equal(await m.claimCreditsNotice(chat), false);
  } finally {
    await mongoose.connection.db.collection("groups").deleteMany({ chatId: chat });
  }
});

test("meter(): a client's failures open the outage, its first success closes it; the chat comes from withChat", { skip }, async () => {
  let fail = true;
  const client = llm.meter({ responses: { create: async () => { if (fail) throw empty(); return { usage: {} }; } } });
  const quiet = console.log; console.log = () => {};
  try {
    await assert.rejects(o.withChat({ id: "g9@g.us", name: "Pulse group" }, () => client.responses.create({ model: "gpt-5-nano" })));
    await new Promise(r => setTimeout(r, 300));
    assert.equal(sent.length, 1);
    assert.match(sent[0], /in \*Pulse group\*/);
    // The reply path's catch reports the same error again: counted once.
    fail = false;
    await client.responses.create({ model: "gpt-5-nano" });
    await new Promise(r => setTimeout(r, 300));
  } finally { console.log = quiet; }
  assert.equal(sent.length, 2);
  assert.match(sent[1], /credits are back/);
});

test("the same error reported twice (client wrapper, then app.ts) is counted once", { skip }, async () => {
  const e = empty();
  await o.failure(e, { id: "a" });
  await ageNotice(13 * H);
  await o.failure(e, { id: "a" });
  assert.equal(sent.length, 1);
});
