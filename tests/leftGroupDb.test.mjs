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

// After a real leave an unreadable roster is the usual answer, not an edge
// case: wa-gateway drops the group's cached roster when he is removed, so the
// lookup fails from then on. Nothing goes out, and the row never stays due.
const unreadable = [async () => null, async () => { throw new Error("gateway down"); }, async () => ({ participants: [] })];
const isDue = async (chat_id, title) => (await db.collection("reminders").findOne({ chat_id, title })).due_date <= new Date();

test("an unreadable roster: nothing is sent, and a one-off is asked about again in an hour", { skip }, async () => {
  const sent = [];
  for (const check of unreadable) {
    await db.collection("reminders").deleteMany({ chat_id: LEFT });
    await reminder(LEFT, "HELD");
    await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, check);
    const row = await db.collection("reminders").findOne({ chat_id: LEFT, title: "HELD" });
    assert.ok(row, "kept for now");
    assert.ok(row.due_date > new Date(Date.now() + 55 * 60_000), "out of the due queue for about an hour");
    assert.equal(row.held_from.getTime(), past.getTime(), "remembers when it was first due");
    assert.equal(row.claimed_at, null);
    // Asked again later, the original time is kept, not the pushed-back one.
    await db.collection("reminders").updateOne({ _id: row._id }, { $set: { due_date: past } });
    await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, check);
    assert.equal((await db.collection("reminders").findOne({ _id: row._id })).held_from.getTime(), past.getTime());
  }
  assert.deepEqual(sent, []);
  assert.equal(await flag(LEFT), false);
});

test("an unreadable roster: a one-off first due over a day ago is dropped", { skip }, async () => {
  const dayAgo = new Date(Date.now() - 25 * 3600_000);
  await reminder(LEFT, "STALE-HELD", { held_from: dayAgo });
  await reminder(LEFT, "OLD-NEVER-HELD", { due_date: dayAgo });
  const sent = [];
  await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, async () => null);
  assert.deepEqual(sent, []);
  assert.equal(await db.collection("reminders").countDocuments({ chat_id: LEFT }), 0);
});

test("an unreadable roster: a recurring one moves to its next time", { skip }, async () => {
  await reminder(LEFT, "DAILY", { recurrence: "daily" });
  const sent = [];
  await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, async () => null);
  assert.deepEqual(sent, []);
  assert.equal(await isDue(LEFT, "DAILY"), false);
  assert.equal((await db.collection("reminders").findOne({ chat_id: LEFT, title: "DAILY" })).claimed_at, null);
});

test("held reminders cannot crowd out others: past 100 of them, a private one still fires", { skip }, async () => {
  // 120 group reminders in the left group, all due before the private one, so
  // the first tick (capped at 100) is all of them; none may still be due after.
  const rows = Array.from({ length: 120 }, (_, i) => ({
    chat_id: LEFT, title: `HELD-${i}`, due_date: new Date(past.getTime() - (120 - i) * 1000),
    is_individual: false, claimed_at: null, recurrence: i % 2 ? "weekly" : null,
  }));
  await db.collection("reminders").insertMany(rows);
  await reminder(IN, "PRIVATE-ELSEWHERE", { is_individual: true, phone_number: `+${MEMBER}` });
  const sent = [];
  const send = async (to, msg) => { sent.push({ to, msg }); return true; };
  await m.fireDueReminders(send, undefined, async () => null);
  await m.fireDueReminders(send, undefined, async () => null);
  assert.deepEqual(sent, [{ to: MEMBER, msg: "⏰ Reminder: PRIVATE-ELSEWHERE" }]);
  assert.equal(await db.collection("reminders").countDocuments({ chat_id: LEFT, due_date: { $lte: new Date() } }), 0);
  assert.equal(await db.collection("reminders").countDocuments({ chat_id: LEFT }), 120, "held, not dropped");
});

test("update_reminder with a new time starts the hold afresh", { skip }, async () => {
  await reminder(LEFT, "MOVED", { reminder_id: "r-moved", held_from: new Date(Date.now() - 23 * 3600_000) });
  const when = new Date(Date.now() + 3600_000);
  await m.toolFunctions.update_reminder({ chat_id: LEFT, reminder_id: "r-moved", due_date: when });
  const row = await db.collection("reminders").findOne({ chat_id: LEFT, reminder_id: "r-moved" });
  assert.equal(row.held_from, null);
  assert.equal(row.due_date.getTime(), when.getTime());
});

// GEP-217: the gateway saying plainly "not a member" is proof, not an
// unreadable roster — the one-off is dropped at once, not held for a day.
const notMember = async () => ({ participants: [], name: "", notMember: true });
test("'not a member' from the gateway: a one-off is dropped, a recurring one moves on, nothing sent", { skip }, async () => {
  await reminder(LEFT, "GONE-ONCE");
  await reminder(LEFT, "GONE-WEEKLY", { recurrence: "weekly" });
  const sent = [];
  await m.fireDueReminders(async (to) => { sent.push(to); return true; }, undefined, notMember);
  assert.deepEqual(sent, []);
  assert.equal(await db.collection("reminders").findOne({ chat_id: LEFT, title: "GONE-ONCE" }), null, "dropped, not held");
  const weekly = await db.collection("reminders").findOne({ chat_id: LEFT, title: "GONE-WEEKLY" });
  assert.ok(weekly.due_date > new Date());
  assert.equal(weekly.held_from ?? null, null);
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

test("'not a member' from the gateway pauses the scheduled task (not skipped forever)", { skip }, async () => {
  const t = await m.createScheduledTask({
    chat_id: LEFT, kind: "poll", payload: { question: "Lunch?", options: ["Pizza", "Sushi"] },
    hour_local: 9, days_of_week: "weekdays",
  }, { admin: true });
  await db.collection("scheduledtasks").updateOne({ task_id: t.task_id }, { $set: { createdAt: new Date("2020-01-01T00:00:00Z") } });
  const sent = [];
  const alerts = [];
  const deps = {
    sendMessage: async (to, msg) => { sent.push({ to, msg }); return "id"; },
    sendPoll: async (to) => { sent.push({ to }); return "id"; },
    checkGroup: notMember,
    alertPaused: async (info) => { alerts.push(info); },
  };
  const r = await m.fireDueScheduledTasks(deps, new Date("2026-02-04T07:00:00Z"));
  assert.equal(r.fired, 0);
  assert.deepEqual(sent, []);
  assert.equal((await db.collection("scheduledtasks").findOne({ task_id: t.task_id })).active, false);
  assert.equal(alerts.length, 1);
});
