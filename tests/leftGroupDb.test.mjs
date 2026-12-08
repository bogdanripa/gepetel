// GEP-209 (GEP-198, B3): a group he has left — botPresent:false — gets nothing
// he would post on his own: no scheduled post, no reminder, no unprompted
// post, no name-day note. A reminder for one member, sent to them privately,
// still goes. Needs a throwaway database: set TEST_DATABASE_URL.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, u, mongoose, db;
const LEFT = "120363209209209209@g.us";
const IN = "120363209209209210@g.us";
const MEMBER = "40711209209";

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  await new Promise(r => setTimeout(r, 500));
  db = mongoose.connection.db;
});
const clean = async () => {
  await db.collection("groups").deleteMany({ chatId: { $in: [LEFT, IN] } });
  await db.collection("reminders").deleteMany({ chat_id: { $in: [LEFT, IN] } });
  await db.collection("scheduledtasks").deleteMany({ chat_id: { $in: [LEFT, IN] } });
  await db.collection("interactionlogs").deleteMany({ chatId: { $in: [LEFT, IN] } }).catch(() => {});
};
const past = new Date(Date.now() - 3600_000);
beforeEach(async () => {
  if (skip) return;
  await clean();
  // Both groups are due for an unprompted post; only one still has him.
  const due = { nextUnpromptedAt: past, messagesSinceLastSend: 50, participants: [`${MEMBER}@s.whatsapp.net`] };
  await db.collection("groups").insertMany([
    { chatId: LEFT, name: "Left", botPresent: false, ...due },
    { chatId: IN, name: "In", botPresent: true, ...due },
  ]);
});
after(async () => { if (!skip) { await clean(); await mongoose.disconnect(); } });

const bot = () => `${u.BOT_PHONE_DIGITS[0]}@s.whatsapp.net`;
const rosterWithout = async () => ({ participants: [`${MEMBER}@s.whatsapp.net`] });
const rosterWith = async () => ({ participants: [`${MEMBER}@s.whatsapp.net`, bot()] });
const reminder = (chat_id, title, extra = {}) =>
  db.collection("reminders").insertOne({ chat_id, title, due_date: past, is_individual: false, claimed_at: null, ...extra });
const flag = async chatId => (await db.collection("groups").findOne({ chatId })).botPresent;

test("botLeftGroup: only a group row that says so", { skip }, async () => {
  assert.equal(await m.botLeftGroup(LEFT), true);
  assert.equal(await m.botLeftGroup(IN), false);
  assert.equal(await m.botLeftGroup("120363000000000001@g.us"), false);   // unknown: not "left"
  assert.equal(await m.botLeftGroup(`${MEMBER}@s.whatsapp.net`), false);  // a 1:1 never is
});

test("no unprompted post and no name-day note for a group he has left", { skip }, async () => {
  const due = (await m.getGroupsDueForUnprompted(10)).map(g => g.chatId);
  assert.ok(due.includes(IN));
  assert.ok(!due.includes(LEFT));
  const his = (await m.groupsHeIsIn()).map(g => g.chatId);
  assert.ok(his.includes(IN));
  assert.ok(!his.includes(LEFT));
});

test("no reminder in a group he has left: a one-off is dropped, a recurring one moves on", { skip }, async () => {
  await reminder(LEFT, "ONE-OFF");
  await reminder(LEFT, "WEEKLY", { recurrence: "weekly" });
  await reminder(IN, "STILL-HERE");
  const sent = [];
  const rang = [];
  const res = await m.fireDueReminders(async (to, msg) => { sent.push({ to, msg }); return true; },
    async chatId => { rang.push(chatId); }, rosterWithout);
  assert.deepEqual(sent, [{ to: IN, msg: "⏰ Reminder: STILL-HERE" }]);
  assert.deepEqual(rang, []);
  assert.equal(res.fired, 1);
  assert.equal(await db.collection("reminders").findOne({ chat_id: LEFT, title: "ONE-OFF" }), null);
  const weekly = await db.collection("reminders").findOne({ chat_id: LEFT, title: "WEEKLY" });
  assert.ok(weekly.due_date > new Date(), "re-armed to a future time");
  assert.equal(weekly.claimed_at, null);
  assert.equal(await flag(LEFT), false);
});

test("a private reminder from that group still reaches the member", { skip }, async () => {
  await reminder(LEFT, "PRIVATE", { is_individual: true, phone_number: `+${MEMBER}` });
  const sent = [];
  await m.fireDueReminders(async (to, msg) => { sent.push({ to, msg }); return true; }, undefined, rosterWithout);
  assert.deepEqual(sent, [{ to: MEMBER, msg: "⏰ Reminder: PRIVATE" }]);
});

test("a stale flag: the roster has him, so the reminder goes and the flag is put right", { skip }, async () => {
  await reminder(LEFT, "STALE");
  const sent = [];
  await m.fireDueReminders(async (to, msg) => { sent.push(to); return true; }, undefined, rosterWith);
  assert.deepEqual(sent, [LEFT]);
  assert.equal(await flag(LEFT), true);
});

test("an unreadable roster decides nothing: not sent, not dropped", { skip }, async () => {
  await reminder(LEFT, "HELD");
  const sent = [];
  for (const check of [async () => null, async () => { throw new Error("gateway down"); }, async () => ({ participants: [] })]) {
    await db.collection("reminders").updateOne({ chat_id: LEFT, title: "HELD" }, { $set: { claimed_at: null } });
    await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, check);
  }
  assert.deepEqual(sent, []);
  assert.ok(await db.collection("reminders").findOne({ chat_id: LEFT, title: "HELD" }));
  assert.equal(await flag(LEFT), false);
});

test("without a roster check the flag stands: no reminder", { skip }, async () => {
  await reminder(LEFT, "NO-CHECK");
  const sent = [];
  await m.fireDueReminders(async (to) => { sent.push(to); return true; });
  assert.deepEqual(sent, []);
});

test("no scheduled post in a group he has left (the roster confirms it); the task is paused", { skip }, async () => {
  const t = await m.createScheduledTask({
    chat_id: LEFT, kind: "poll", payload: { question: "Lunch?", options: ["Pizza", "Sushi"] },
    hour_local: 9, days_of_week: "weekdays",
  }, { admin: true });
  // Due on the cron: Wednesday 2026-02-04, 09:00 Bucharest (07:00Z).
  await db.collection("scheduledtasks").updateOne({ task_id: t.task_id }, { $set: { createdAt: new Date("2020-01-01T00:00:00Z") } });
  const sent = [];
  const deps = {
    sendMessage: async (to, msg) => { sent.push({ to, msg }); return "id"; },
    sendPoll: async (to) => { sent.push({ to }); return "id"; },
    checkGroup: rosterWithout,
  };
  const r = await m.fireDueScheduledTasks(deps, new Date("2026-02-04T07:00:00Z"));
  assert.equal(r.fired, 0);
  assert.deepEqual(sent, []);
  assert.equal((await db.collection("scheduledtasks").findOne({ task_id: t.task_id })).active, false);
  // And "run it now" says so rather than posting.
  const now = await m.runScheduledTaskNow(t.task_id, deps, { admin: true });
  assert.equal(now.sent, false);
  assert.deepEqual(sent, []);
});
