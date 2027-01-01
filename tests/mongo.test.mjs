// Integration tests for the MongoDB layer (src/mongo.ts -> dist/mongo.js).
// These tests create and delete documents, so they need a throwaway database:
//   npm run test:db          starts one (scripts/with-mongo.mjs) and runs every DB suite
// Without TEST_DATABASE_URL they skip; with one that is not a throwaway they FAIL
// (tests/helpers/testDb.mjs).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run integration tests";

let m, mongoose, db, u;
const GID = "testgrp-001@g.us";
const SGID = "120363000000000001@g.us";   // valid group jid, for scheduled-task tests
const PID = "40799999999@s.whatsapp.net"; // a 1:1 chat id, not a group
const LGID = "120363000000000003@g.us";   // valid group jid, for the group-list test

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = await import("../dist/util.js");
  await mongoose.connection.asPromise();
  db = mongoose.connection.db;
});

after(async () => {
  if (skip || !mongoose) return;
  await cleanup();
  await mongoose.disconnect();
});

async function cleanup() {
  for (const c of ["groups", "reminders", "polls", "memories", "messages", "interactions", "scheduledtasks", "group_posts"]) {
    await db.collection(c).deleteMany({ $or: [{ chatId: { $in: [GID, SGID, PID, LGID] } }, { chat_id: { $in: [GID, SGID, PID, LGID] } }] });
  }
}
beforeEach(async () => { if (!skip) await cleanup(); });
// Attribution falls back to the People collection, so keep it clean too.
beforeEach(async () => { if (!skip) await db.collection("people").deleteMany({ phoneNumber: "40711111111" }); });

describe("activity + reply-gate bookkeeping", { skip }, () => {
  test("recordActivity bumps the UTC histogram and messagesSinceLastSend", async () => {
    await m.setParticipants(GID, ["40711", "40722"]);
    await m.recordActivity(GID, new Date(Date.UTC(2026, 0, 1, 10, 0)));
    await m.recordActivity(GID, new Date(Date.UTC(2026, 0, 1, 10, 30)));
    const meta = await m.getGroupMetadata(GID);
    assert.equal(meta.numUnsentMessages !== undefined, true);
    const g = await db.collection("groups").findOne({ chatId: GID });
    assert.equal(g.activityByHour["10"], 2);
    assert.equal(g.messagesSinceLastSend, 2);
  });

  test("markGroupReplied resets the counter and stores his last line", async () => {
    await m.setParticipants(GID, ["40711"]);
    await m.recordActivity(GID);
    await m.markGroupReplied(GID, "the number is 021 555 1234");
    const g = await db.collection("groups").findOne({ chatId: GID });
    assert.equal(g.messagesSinceLastSend, 0);
    const meta = await m.getGroupMetadata(GID);
    assert.equal(meta.lastReplyText, "the number is 021 555 1234");
    assert.ok(meta.lastReplyAt);
  });

  test("saveMessage / getCachedMessages / getLastMessagesThenDeleteThem", async () => {
    await m.setParticipants(GID, ["40711"]);
    await m.saveMessage(GID, "Ana", "msg one");
    await m.saveMessage(GID, "Mihai", "msg two");
    const cached = await m.getCachedMessages(GID);
    assert.equal(cached.length, 2);
    const flushed = await m.getLastMessagesThenDeleteThem(GID);
    assert.equal(flushed.length, 2);
    assert.equal((await m.getCachedMessages(GID)).length, 0);
  });
});

describe("group list (review page)", { skip }, () => {
  test("getGroupList only lists actual groups, not the 1:1 docs newMessage also creates", async () => {
    // A real group jid: getGroupList keeps only ids that pass the group-id guard
    // (/^[\d-]{10,31}@g\.us$/), which GID ("testgrp-001@g.us") does not.
    await m.setParticipants(LGID, ["40711", "40722"], "Real Group");
    // `newMessage` upserts a `Group` doc for every chat, groups and 1:1s alike
    // (previousMessageId needs somewhere to live for a private chat too) — the
    // review page must not show those as nameless "groups".
    await m.newMessage(PID, "Ana", "hi", async () => ({ participants: [], name: "" }));
    const rows = await m.getGroupList();
    const ids = rows.map((g) => g.chatId);
    assert.ok(ids.includes(LGID));
    assert.ok(!ids.includes(PID));
  });
});

describe("getGroupById id guard", { skip }, () => {
  test("a non-ObjectId id resolves to null instead of throwing a CastError", async () => {
    assert.equal(await m.getGroupById("abc"), null);
    assert.equal(await m.getGroupById("120363000000000001@g.us"), null);
    assert.equal(await m.getGroupById("123456789012"), null); // 12 chars: isValid() says yes, we say no
  });
  test("a valid ObjectId with no group resolves to null", async () => {
    assert.equal(await m.getGroupById(new mongoose.Types.ObjectId().toString()), null);
  });
});

describe("reminders tool", { skip }, () => {
  test("create / list / delete", async () => {
    const r = await m.toolFunctions.create_reminder({ chat_id: GID, title: "drink water", due_date: new Date(Date.now() + 3600e3), is_individual: false });
    assert.equal(r.title, "drink water");
    const list = await m.toolFunctions.list_reminders({ chat_id: GID });
    assert.equal(list.length, 1);
    await m.toolFunctions.delete_reminder({ chat_id: GID, reminder_id: r.reminder_id });
    assert.equal((await m.toolFunctions.list_reminders({ chat_id: GID })).length, 0);
  });

  test("individual reminder requires a phone number", async () => {
    await assert.rejects(
      () => m.toolFunctions.create_reminder({ chat_id: GID, title: "ping", due_date: new Date(Date.now() + 3600e3), is_individual: true }),
      /phone_number is required/i
    );
  });

  test("update_reminder can flip is_individual to false and clears the phone", async () => {
    const r = await m.toolFunctions.create_reminder({ chat_id: GID, title: "x", due_date: new Date(Date.now() + 3600e3), is_individual: true, phone_number: "+40750271099" });
    const upd = await m.toolFunctions.update_reminder({ chat_id: GID, reminder_id: r.reminder_id, is_individual: false });
    assert.equal(upd.is_individual, false);
    assert.equal(upd.phone_number ?? null, null);
  });

  test("fireDueReminders delivers due ones and deletes them; future ones stay", async () => {
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "DUE", due_date: new Date(Date.now() - 1000), is_individual: false });
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "FUTURE", due_date: new Date(Date.now() + 3600e3), is_individual: false });
    const sent = [];
    const res = await m.fireDueReminders(async (to, msg) => { sent.push({ to, msg }); return true; });
    assert.equal(res.fired, 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].msg, /DUE/);
    assert.equal(sent[0].to, GID); // group reminder goes to the group
    const left = await m.toolFunctions.list_reminders({ chat_id: GID });
    assert.equal(left.length, 1);
    assert.equal(left[0].title, "FUTURE");
  });

  test("failed delivery keeps the reminder for a retry", async () => {
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "RETRY", due_date: new Date(Date.now() - 1000), is_individual: false });
    const res = await m.fireDueReminders(async () => false);
    assert.equal(res.fired, 0);
    // list_reminders only shows FUTURE reminders, so count the doc directly.
    assert.equal(await db.collection("reminders").countDocuments({ chat_id: GID }), 1);
  });

  // "Sună-mă la 9 să…": written first, then the phone — and the phone only
  // when the written one went out, so a failed send is not a call each retry.
  test("a reminder they asked to be phoned for: the message, then the call, once", async () => {
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "PILLS", due_date: new Date(Date.now() - 1000), is_individual: false, by_call: true });
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "PLAIN", due_date: new Date(Date.now() - 1000), is_individual: false });
    const order = [];
    const res = await m.fireDueReminders(async (to, msg) => { order.push(`msg:${msg}`); return true; }, async (chatId, what) => { order.push(`call:${chatId}:${what}`); });
    assert.equal(res.fired, 2);
    assert.deepEqual(order.filter(x => /PILLS/.test(x)), ["msg:⏰ Reminder: PILLS", `call:${GID}:PILLS`]);
    assert.equal(order.filter(x => x.startsWith("call:")).length, 1, "an ordinary reminder is never a call");
    assert.equal(await db.collection("reminders").countDocuments({ chat_id: GID }), 0);
  });

  test("a reminder by phone whose message fails is not phoned, and a call that throws does not lose the reminder's delivery", async () => {
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "LATER", due_date: new Date(Date.now() - 1000), is_individual: false, by_call: true });
    let rang = 0;
    const failed = await m.fireDueReminders(async () => false, async () => { rang++; });
    assert.equal(failed.fired, 0);
    assert.equal(rang, 0);
    // Claimed by that run: a second look a moment later leaves it alone.
    const again = await m.fireDueReminders(async () => true, async () => { rang++; });
    assert.equal(again.fired, 0);
    assert.equal(rang, 0);
    // The claim lapses, and it goes out; a call that throws is logged, not fatal.
    await db.collection("reminders").updateMany({ chat_id: GID }, { $set: { claimed_at: new Date(Date.now() - 10 * 60_000) } });
    const log = console.error; console.error = () => {};
    try {
      const third = await m.fireDueReminders(async () => true, async () => { rang++; throw new Error("line busy"); });
      assert.equal(third.fired, 1);
    } finally { console.error = log; }
    assert.equal(rang, 1);
    assert.equal(await db.collection("reminders").countDocuments({ chat_id: GID }), 0);
  });

  test("two runs at the same moment deliver a reminder once", async () => {
    await m.toolFunctions.create_reminder({ chat_id: GID, title: "ONCE", due_date: new Date(Date.now() - 1000), is_individual: false, by_call: true });
    let sent = 0, rang = 0;
    const slow = async () => { sent++; await new Promise(r => setTimeout(r, 150)); return true; };
    const [a, b] = await Promise.all([m.fireDueReminders(slow, async () => { rang++; }), m.fireDueReminders(slow, async () => { rang++; })]);
    assert.equal(a.fired + b.fired, 1);
    assert.equal(sent, 1);
    assert.equal(rang, 1);
    // …and leaves exactly one entry in the interaction log (GEP-136).
    const logged = (await m.getInteractions(GID)).filter(it => it.action === "reminder");
    assert.equal(logged.length, 1);
    assert.equal(logged[0].incoming, "(reminder) + call");
  });

  // GEP-136: a fired reminder is in the interaction log, like a scheduled post.
  const reminderLog = async (chatId) => (await m.getInteractions(chatId)).filter(it => it.action === "reminder");

  test("a delivered group reminder is logged once, with the exact text sent", async () => {
    await m.setParticipants(SGID, ["40711"], "Test group");
    await m.toolFunctions.create_reminder({ chat_id: SGID, title: "LOGME", due_date: new Date(Date.now() - 1000), is_individual: false });
    const sent = [];
    const res = await m.fireDueReminders(async (to, msg) => { sent.push(msg); return true; });
    assert.equal(res.fired, 1);
    const logged = await reminderLog(SGID);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].author, "(reminder)");
    assert.equal(logged[0].isGroup, true);
    assert.equal(logged[0].groupName, "Test group");
    assert.equal(logged[0].incoming, "(reminder)");
    assert.equal(logged[0].reply, "⏰ Reminder: LOGME");
    assert.equal(logged[0].reply, sent[0]);
  });

  test("an individual reminder goes to the number, is logged under the chat, without the number", async () => {
    await m.toolFunctions.create_reminder({ chat_id: SGID, title: "PRIVATE", due_date: new Date(Date.now() - 1000), is_individual: true, phone_number: "+40750271099" });
    const sent = [];
    await m.fireDueReminders(async (to, msg) => { sent.push(to); return true; });
    assert.deepEqual(sent, ["40750271099"]);
    const logged = await reminderLog(SGID);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].chatId, SGID);
    assert.equal(logged[0].incoming, "(reminder, sent privately)");
    const json = JSON.stringify(logged[0]);
    for (const digits of ["40750271099", "750271099", "0750271099"]) assert.ok(!json.includes(digits), `entry leaks ${digits}`);
  });

  test("a failed send logs nothing; the successful retry logs once", async () => {
    await m.toolFunctions.create_reminder({ chat_id: SGID, title: "FLAKY", due_date: new Date(Date.now() - 1000), is_individual: false });
    const log = console.error; console.error = () => {};
    try { await m.fireDueReminders(async () => false); } finally { console.error = log; }
    assert.equal((await reminderLog(SGID)).length, 0);
    await db.collection("reminders").updateMany({ chat_id: SGID }, { $set: { claimed_at: new Date(Date.now() - 10 * 60_000) } });
    const res = await m.fireDueReminders(async () => true);
    assert.equal(res.fired, 1);
    assert.equal((await reminderLog(SGID)).length, 1);
  });

  test("a recurring reminder that fires twice is logged twice", async () => {
    await m.toolFunctions.create_recurring_reminder({ chat_id: SGID, title: "daily", due_date: new Date(Date.now() - 1000), recurrence: "daily", is_individual: false });
    await m.fireDueReminders(async () => true);
    // Bring the next occurrence forward so the second call fires it.
    await db.collection("reminders").updateMany({ chat_id: SGID }, { $set: { due_date: new Date(Date.now() - 1000) } });
    await m.fireDueReminders(async () => true);
    assert.equal((await reminderLog(SGID)).length, 2);
  });

  test("recurring reminder re-arms to a future occurrence instead of being deleted", async () => {
    await m.toolFunctions.create_recurring_reminder({ chat_id: GID, title: "standup", due_date: new Date(Date.now() - 1000), recurrence: "daily", is_individual: false });
    const res = await m.fireDueReminders(async () => true);
    assert.equal(res.fired, 1);
    const docs = await db.collection("reminders").find({ chat_id: GID }).toArray();
    assert.equal(docs.length, 1);                       // still there
    assert.ok(new Date(docs[0].due_date) > new Date()); // advanced to the future
    assert.equal(docs[0].recurrence, "daily");
  });

  test("create_recurring_reminder rejects a bad recurrence", async () => {
    await assert.rejects(
      () => m.toolFunctions.create_recurring_reminder({ chat_id: GID, title: "x", due_date: new Date(), recurrence: "yearly", is_individual: false }),
      /recurrence must be one of/i
    );
  });
});

describe("free limit extension (one-time)", { skip }, () => {
  test("adds once, stores email, then refuses", async () => {
    await m.setParticipants(GID, ["40711"]);
    await db.collection("groups").updateOne({ chatId: GID }, { $set: { dailyReplyLimit: 64, freeExtensionUsed: false } });
    const r1 = await m.extendDailyLimitOnce(GID, 200, "x@y.com");
    assert.equal(r1.newLimit, 264);
    const g = await db.collection("groups").findOne({ chatId: GID });
    assert.equal(g.dailyReplyLimit, 264);
    assert.equal(g.freeExtensionUsed, true);
    assert.equal(g.extensionEmail, "x@y.com");
    const r2 = await m.extendDailyLimitOnce(GID, 100);
    assert.equal(r2.alreadyUsed, true);
    // limit unchanged after the refused second attempt
    assert.equal((await db.collection("groups").findOne({ chatId: GID })).dailyReplyLimit, 264);
  });
});

describe("message dedup (idempotency)", { skip }, () => {
  const MID = "wamid-test-001";
  beforeEach(async () => { if (!skip) await db.collection("processedmessages").deleteMany({ messageId: MID }); });

  test("first sighting returns true, redeliveries return false", async () => {
    assert.equal(await m.markMessageProcessed(MID), true);   // first time -> process
    assert.equal(await m.markMessageProcessed(MID), false);  // redelivery -> skip
    assert.equal(await m.markMessageProcessed(MID), false);
  });

  test("a message another server run took and never finished is taken over; one finished, or being handled here, isn't", async () => {
    // A deploy: the old server took it, died; the gateway redelivered to the new one.
    const old = new Date(Date.now() - m.TAKEOVER_AFTER_MS - 1000);
    await db.collection("processedmessages").insertOne({ messageId: MID, owner: "an-old-run", done: false, claimedAt: old, createdAt: old });
    assert.equal(await m.markMessageProcessed(MID), true, "taken over");
    assert.equal(await m.markMessageProcessed(MID), false, "being handled here");
    await m.markMessageDone(MID);
    await db.collection("processedmessages").updateOne({ messageId: MID }, { $set: { owner: "another-run" } });
    assert.equal(await m.markMessageProcessed(MID), false, "finished");
  });

  test("a claim still fresh is left to its run: both servers alive during a deploy answered twice", async () => {
    await db.collection("processedmessages").insertOne({ messageId: MID, owner: "a-live-run", done: false, claimedAt: new Date(), createdAt: new Date() });
    assert.equal(await m.markMessageProcessed(MID), false, "too soon");
    assert.equal(await m.markMessageProcessed(MID, new Date(Date.now() + m.TAKEOVER_AFTER_MS + 1000)), true, "the run is plainly gone");
    // A row from before claimedAt: its creation is the claim.
    await db.collection("processedmessages").deleteMany({ messageId: MID });
    await db.collection("processedmessages").insertOne({ messageId: MID, owner: "a-live-run", done: false, createdAt: new Date() });
    assert.equal(await m.markMessageProcessed(MID), false);
  });

  test("a different id is processed independently; empty id is always processed", async () => {
    assert.equal(await m.markMessageProcessed("wamid-test-002"), true);
    assert.equal(await m.markMessageProcessed(""), true);    // nothing to dedup on
    await db.collection("processedmessages").deleteMany({ messageId: "wamid-test-002" });
  });

  test("has a TTL index for auto-expiry", async () => {
    const idx = await db.collection("processedmessages").indexes();
    assert.ok(idx.some(i => i.expireAfterSeconds));
  });
});

describe("wake-up ingest cap (getLastMessagesThenDeleteThem limit)", { skip }, () => {
  test("returns only the most recent N but clears the whole cache", async () => {
    await m.setParticipants(GID, ["40711"]);
    for (let i = 0; i < 5; i++) await m.saveMessage(GID, "Ana", `m${i}`);
    const got = await m.getLastMessagesThenDeleteThem(GID, 3);
    assert.equal(got.length, 3);                 // capped at 3
    assert.equal(got[0].text, "m4");             // newest-first
    assert.equal((await m.getCachedMessages(GID)).length, 0); // surplus dropped too
  });
});

describe("growth nudge (per-person mention counter)", { skip }, () => {
  const PHONE = "40799000111";
  beforeEach(async () => { if (!skip) await db.collection("usergrowths").deleteMany({ phoneNumber: PHONE }); });

  test("counts mentions; only claims once threshold + 1 week are both met, then never again", async () => {
    // 9 mentions, all just now -> never claimed (neither threshold nor age met).
    for (let i = 0; i < 9; i++) {
      const r = await m.recordUserMention(PHONE);
      assert.equal(r.claimedNudge, false);
    }
    let g = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.equal(g.helloMentions, 9);

    // 10th mention reaches the count, but helloFirstAt is still "now" -> not aged.
    assert.equal((await m.recordUserMention(PHONE)).claimedNudge, false);

    // Backdate the first mention to 8 days ago -> next mention qualifies.
    await db.collection("usergrowths").updateOne(
      { phoneNumber: PHONE },
      { $set: { helloFirstAt: new Date(Date.now() - 8 * 864e5) } }
    );
    assert.equal((await m.recordUserMention(PHONE)).claimedNudge, true);

    // Flag is set -> no further claims, ever.
    assert.equal((await m.recordUserMention(PHONE)).claimedNudge, false);
    g = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.equal(g.nudgeSent, true);
    assert.ok(g.nudgeSentAt);
  });

  test("normalizes the phone (a '+'-prefixed number maps to the same record)", async () => {
    await m.recordUserMention("+" + PHONE);
    await m.recordUserMention(PHONE);
    const docs = await db.collection("usergrowths").find({ phoneNumber: PHONE }).toArray();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].helloMentions, 2);
  });
});

describe("known members roster", { skip }, () => {
  test("returns only members we have names for (digit-normalized match)", async () => {
    await m.setParticipants(GID, ["40711@s.whatsapp.net", "40722@s.whatsapp.net", "40733@s.whatsapp.net"], "Poker Night");
    await m.updatePeople({ phoneNumber: "40711", name: "Ana" });
    await m.updatePeople({ phoneNumber: "+40722", name: "Bo" });
    // 40733 never messaged -> unknown
    const known = await m.getKnownMembers(GID);
    assert.deepEqual(known.sort(), ["Ana", "Bo"]);
    const g = await db.collection("groups").findOne({ chatId: GID });
    assert.equal(g.name, "Poker Night"); // group name stored
  });
});

describe("interaction review log", { skip }, () => {
  test("logs entries and reads them back newest-first", async () => {
    await m.logInteraction({ chatId: GID, groupName: "T", isGroup: true, author: "Ana", incoming: "hi @gepetel", action: "replied", reply: "hey!" });
    await m.logInteraction({ chatId: GID, groupName: "T", isGroup: true, author: "Bo", incoming: "chill", action: "silent:gate-no", reply: "" });
    const got = await m.getInteractions(GID, 50);
    assert.equal(got.length, 2);
    assert.equal(got[0].action, "silent:gate-no"); // newest first
    assert.ok(got[0].createdAt);
  });
  test("entries logged in the same millisecond still read back newest-first (GEP-238)", async () => {
    // Pin the tie the fast CI runner produced by chance: same createdAt, ids minted
    // a0 < a1 < a2. They are stored oldest-id first, so storage/index order alone
    // reads them back wrong; only the _id tie-break gives newest-first.
    const at = new Date();
    const docs = [0, 1, 2].map(i => ({ _id: new mongoose.Types.ObjectId(), chatId: GID, action: `a${i}`, createdAt: at }));
    for (const d of docs) await db.collection("interactions").insertOne(d);
    const got = await m.getInteractions(GID, 50);
    assert.deepEqual(got.map(g => g.action), ["a2", "a1", "a0"]);
  });
  test("counts by action inside a window: one chat's, or everyone's (the invite-link ceiling)", async () => {
    const now = Date.now();
    const row = (chatId, action, agoMs) => ({ chatId, action, createdAt: new Date(now - agoMs) });
    await db.collection("interactions").insertMany([
      row(PID, "join-by-link", 60_000),
      row(PID, "join-by-link-failed", 120_000),
      row(PID, "join-by-link", 25 * 3600_000),   // yesterday: outside the day
      row(PID, "replied", 60_000),                // another action
      row(GID, "join-by-link", 60_000),           // another chat
    ]);
    const actions = ["join-by-link", "join-by-link-failed"];
    const before = await m.countInteractions(actions, 24 * 3600_000);
    assert.equal(await m.countInteractions(actions, 24 * 3600_000, PID), 2);
    assert.ok(before >= 3);
    assert.equal(await m.countInteractions(actions, 26 * 3600_000, PID), 3);
    assert.equal(await m.countInteractions(["nothing-logs-this"], 24 * 3600_000), 0);
  });
  test("has a TTL index for ~2-week auto-expiry", async () => {
    const idx = await db.collection("interactions").indexes();
    assert.ok(idx.some(i => i.expireAfterSeconds));
  });
});

describe("split_bill tool", { skip }, () => {
  test("splits with a tip", async () => {
    const r = await m.toolFunctions.split_bill({ total: 200, people: 4, tip_percent: 10 });
    assert.equal(r.per_person, 55);
  });
});

describe("polls tool + vote recording", { skip }, () => {
  test("create poll, record votes, read results", async () => {
    const poll = await m.toolFunctions.create_poll({ chat_id: GID, question: "Pizza?", options: ["Yes", "No"] });
    await m.setPollWaMessageId(poll.poll_id, "WA_MSG_1");
    await m.recordPollVotes("WA_MSG_1", { total: 3, results: [
      { name: "Yes", count: 2, voters: ["40711000001", "40711000002"] },
      { name: "No", count: 1, voters: ["40711000003"] },
    ]});
    const res = await m.toolFunctions.get_poll_results({ chat_id: GID, poll_id: poll.poll_id });
    // get_poll_results answers "who won" / "did everyone vote": the raw total as
    // total_votes, distinct voters as people_who_voted, options as `option`.
    assert.equal(res.total_votes, 3);
    assert.equal(res.people_who_voted, 3);
    assert.deepEqual(res.leading_options, ["Yes"]);
    const yes = res.results.find(r => r.option === "Yes");
    assert.equal(yes.count, 2);
  });
});

describe("memory tool", { skip }, () => {
  test("remember / list / delete", async () => {
    const mem = await m.toolFunctions.remember_fact({ chat_id: GID, summary: "trip to the mountains on Sat" });
    const list = await m.toolFunctions.list_memories({ chat_id: GID });
    assert.equal(list.length, 1);
    const id = mem._id?.toString?.() || mem.id || list[0]._id?.toString?.();
    await m.toolFunctions.delete_memory({ chat_id: GID, memory_id: id });
    assert.equal((await m.toolFunctions.list_memories({ chat_id: GID })).length, 0);
  });
  // The Mac app's "Manage Memories…" edits by id; the chat is what scopes it.
  test("updateMemory edits this chat's memory, never another chat's", async () => {
    const mem = await m.addMemory(PID, "likes window seats", "", ["travel"]);
    const id = String(mem._id);
    assert.equal(await m.updateMemory(GID, id, { summary: "hijacked" }), null);
    assert.equal(await m.updateMemory(PID, "not-an-id", { summary: "x" }), null);
    const out = await m.updateMemory(PID, id, { details: "  aisle on long flights  ", tags: ["a", " ", "b"] });
    assert.equal(out.summary, "likes window seats");
    assert.equal(out.details, "aisle on long flights");
    assert.deepEqual(out.tags, ["a", "b"]);
    await assert.rejects(m.updateMemory(PID, id, { summary: "  " }), /required/);
  });
});

describe("unprompted scheduling", { skip }, () => {
  test("a due, active group is selected; an on-cooldown one is not", async () => {
    await m.setParticipants(GID, ["40711", "40722"]);
    // Make it due + active.
    await db.collection("groups").updateOne({ chatId: GID }, { $set: { nextUnpromptedAt: new Date(Date.now() - 1000), messagesSinceLastSend: 12 } });
    let due = await m.getGroupsDueForUnprompted(10);
    assert.ok(due.some(g => g.chatId === GID));
    // Reschedule into the future -> no longer due.
    await m.scheduleNextUnprompted(GID);
    due = await m.getGroupsDueForUnprompted(10);
    assert.ok(!due.some(g => g.chatId === GID));
  });

  test("active group below the message threshold is not selected", async () => {
    await m.setParticipants(GID, ["40711"]);
    await db.collection("groups").updateOne({ chatId: GID }, { $set: { nextUnpromptedAt: new Date(Date.now() - 1000), messagesSinceLastSend: 3 } });
    const due = await m.getGroupsDueForUnprompted(10);
    assert.ok(!due.some(g => g.chatId === GID));
  });
});

// --- Scheduled tasks ---------------------------------------------------------

const MEMBER = "40711111111";
const OUTSIDER = "40799999999";

function pollTask(overrides = {}) {
  return {
    chat_id: SGID, kind: "poll",
    payload: { question: "Lunch?", options: ["Pizza", "Sushi"] },
    hour_local: 9, days_of_week: "weekdays",
    ...overrides,
  };
}

// A calendar date n days from now (YYYY-MM-DD), from the same Date the code
// reads, so a test built on it never expires. A week out is a future date in
// every timezone.
function daysFromNow(n) {
  return new Date(Date.now() + n * 24 * 3600 * 1000).toISOString().slice(0, 10);
}
// 09:00 in Europe/Bucharest on that date, as an instant (07:00Z in winter,
// 06:00Z in summer).
function localNine(ymd) {
  for (const h of [5, 6, 7, 8]) {
    const at = new Date(`${ymd}T0${h}:00:00Z`);
    const p = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Bucharest", hour: "2-digit", hourCycle: "h23" }).format(at);
    if (p === "09") return at;
  }
  throw new Error(`no 09:00 Europe/Bucharest on ${ymd}`);
}

// The tests run at fixed instants in the past, but tasks are stamped with the
// real createdAt. Backdate anything "created after" the instant being simulated,
// so the created-after-slot guard only bites in the tests that mean it to.
async function fire(deps, now) {
  await db.collection("scheduledtasks").updateMany({ createdAt: { $gt: now }, keep_created: { $ne: true } },
    { $set: { createdAt: new Date("2020-01-01T00:00:00Z") } });
  return m.fireDueScheduledTasks(deps, now);
}

// Records what would have been sent, so tests assert on effects not network.
function spyDeps() {
  const sent = { messages: [], polls: [] };
  return {
    sent,
    sendMessage: async (to, message) => { sent.messages.push({ to, message }); return true; },
    sendPoll: async (to, question, options, allowMultiple) => {
      sent.polls.push({ to, question, options, allowMultiple });
      return "wamid.TEST123";
    },
    // Default: the gateway says the bot is in the group.
    checkGroup: async () => ({ participants: ["40750271099"], name: "g" }),
    alerts: [],
    alertPaused: async function (i) { this.alerts.push(i); },
  };
}

describe("scheduled tasks — authorization", { skip }, () => {
  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("a member of the group can create a task", async () => {
    const t = await m.createScheduledTask(pollTask(), { requesterChatId: MEMBER });
    assert.equal(t.chat_id, SGID);
    assert.equal(t.created_by, MEMBER);          // attribution comes from the context
    assert.deepEqual(t.days_of_week, [1, 2, 3, 4, 5]);
  });

  test("a non-member CANNOT create a task in that group", async () => {
    await assert.rejects(
      () => m.createScheduledTask(pollTask(), { requesterChatId: OUTSIDER }),
      /not a member/
    );
    assert.equal(await db.collection("scheduledtasks").countDocuments({ chat_id: SGID }), 0);
  });

  test("no context at all is refused (fail-closed)", async () => {
    await assert.rejects(() => m.createScheduledTask(pollTask(), {}), /no requester/);
  });

  test("admin may target any group", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    assert.equal(t.chat_id, SGID);
  });

  test("a non-member can neither see, edit nor delete an existing task", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    // Same "not found" as a missing id — existence is not confirmed.
    await assert.rejects(() => m.deleteScheduledTask(t.task_id, { requesterChatId: OUTSIDER }), /not found/);
    await assert.rejects(() => m.updateScheduledTask(t.task_id, { active: false }, { requesterChatId: OUTSIDER }), /not found/);
    assert.deepEqual(await m.listScheduledTasks(SGID, { requesterChatId: OUTSIDER }), []);
    // …and it survived all of that.
    assert.equal(await db.collection("scheduledtasks").countDocuments({ task_id: t.task_id }), 1);
  });

  test("a member sees the task and can delete it", async () => {
    const t = await m.createScheduledTask(pollTask(), { requesterChatId: MEMBER });
    const list = await m.listScheduledTasks(undefined, { requesterChatId: MEMBER });
    assert.equal(list.length, 1);
    assert.equal(list[0].schedule, "every workday at 09:00 (Europe/Bucharest)");
    await m.deleteScheduledTask(t.task_id, { requesterChatId: MEMBER });
    assert.equal(await db.collection("scheduledtasks").countDocuments({ task_id: t.task_id }), 0);
  });

  test("a task cannot be re-pointed at another group", async () => {
    const t = await m.createScheduledTask(pollTask(), { requesterChatId: MEMBER });
    await assert.rejects(
      () => m.updateScheduledTask(t.task_id, { chat_id: "120363000000000000@g.us" }, { requesterChatId: MEMBER }),
      /can't be moved/
    );
  });

  test("creating against an unknown group fails", async () => {
    await assert.rejects(
      () => m.createScheduledTask(pollTask({ chat_id: "120363000000000000@g.us" }), { admin: true }),
      /not in a group/
    );
  });
});

describe("scheduled tasks — firing", { skip }, () => {
  // Wed 2026-02-04, 09:00 Europe/Bucharest.
  const DUE = new Date("2026-02-04T07:00:00Z");
  const NOT_DUE = new Date("2026-02-04T10:00:00Z");   // 12:00 local, past the 2h grace window

  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("sends the poll when due, and not when it isn't", async () => {
    await m.createScheduledTask(pollTask(), { admin: true });

    let d = spyDeps();
    assert.equal((await fire(d, NOT_DUE)).fired, 0);
    assert.equal(d.sent.polls.length, 0);

    d = spyDeps();
    const r = await fire(d, DUE);
    assert.equal(r.fired, 1);
    assert.deepEqual(d.sent.polls[0], {
      to: SGID, question: "Lunch?", options: ["Pizza", "Sushi"], allowMultiple: false,
    });
  });

  test("firing opens the follow-up window but never burns the daily limit or the gossip cadence", async () => {
    // A group Gepetel last spoke in long ago — i.e. currently silent.
    const longAgo = new Date("2026-01-01T00:00:00Z");
    await db.collection("groups").updateOne({ chatId: SGID },
      { $set: { lastReplyAt: longAgo, lastReplyText: "an old line", dailyReplyCount: 3, messagesSinceLastSend: 7 } });

    await m.createScheduledTask(pollTask(), { admin: true });
    await fire(spyDeps(), DUE);

    const g = await db.collection("groups").findOne({ chatId: SGID });
    // He just spoke: a "care 3?" a minute later must reach the gatekeeper, and
    // the gatekeeper must know what he said.
    assert.ok(new Date(g.lastReplyAt) > longAgo);
    assert.match(g.lastReplyText, /Lunch\?/);
    assert.equal(g.dailyReplyCount, 3);          // scheduled posts don't burn the daily limit
    assert.equal(g.messagesSinceLastSend, 7);    // nor disturb the gossip cadence
  });

  test("what was posted is cached so he has context when he does wake up", async () => {
    await m.createScheduledTask(pollTask(), { admin: true });
    await fire(spyDeps(), DUE);
    const cached = await m.getCachedMessages(SGID);
    const mine = cached.filter(c => c.from === "Gepetel");
    assert.equal(mine.length, 1);
    assert.match(mine[0].text, /\[poll\] Lunch\? — options: Pizza, Sushi/);
  });

  test("does not double-post within the same hour", async () => {
    await m.createScheduledTask(pollTask(), { admin: true });
    const d = spyDeps();
    assert.equal((await fire(d, DUE)).fired, 1);
    assert.equal((await fire(d, new Date("2026-02-04T07:40:00Z"))).fired, 0);
    assert.equal(d.sent.polls.length, 1);
  });

  test("the poll is registered so incoming votes can be tallied", async () => {
    await m.createScheduledTask(pollTask(), { admin: true });
    await fire(spyDeps(), DUE);
    const poll = await db.collection("polls").findOne({ chat_id: SGID });
    assert.equal(poll.question, "Lunch?");
    assert.equal(poll.wa_message_id, "wamid.TEST123");
  });

  test("text tasks send their stored copy verbatim", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "text", payload: { text: "standup in 5" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const d = spyDeps();
    await fire(d, DUE);
    assert.equal(d.sent.messages[0].message, "standup in 5");
  });

  test("catch-up: a skipped 08:00 tick is made up at 09:00, exactly once", async () => {
    await m.createScheduledTask(pollTask({ hour_local: 8 }), { admin: true });
    const d = spyDeps();
    // The 08:00 tick (06:00Z) never happened; 09:00 local is 07:00Z.
    assert.equal((await fire(d, DUE)).fired, 1);
    assert.equal((await fire(d, new Date("2026-02-04T08:00:00Z"))).fired, 0);   // 10:00
    assert.equal((await fire(d, new Date("2026-02-04T09:00:00Z"))).fired, 0);   // 11:00
    assert.equal(d.sent.polls.length, 1);
  });

  test("missed alert: sent once when the window has passed, never repeated", async () => {
    await m.createScheduledTask(pollTask({ hour_local: 8 }), { admin: true });
    const d = spyDeps();
    const late = new Date("2026-02-04T09:00:00Z");                               // 11:00 local
    const r1 = await fire(d, late);
    assert.equal(r1.fired, 0);
    assert.equal(r1.missed, 1);
    assert.equal((await fire(d, new Date("2026-02-04T10:00:00Z"))).missed, 0);   // next hourly tick
    assert.equal(d.sent.polls.length, 0);
    const t = await db.collection("scheduledtasks").findOne({ chat_id: SGID });
    assert.equal(t.missed_alerted_for, "2026-02-04");
  });

  test("no alert when the occurrence fired, or for a task created after its slot", async () => {
    await m.createScheduledTask(pollTask({ hour_local: 8 }), { admin: true });
    const d = spyDeps();
    await fire(d, new Date("2026-02-04T06:00:00Z"));                             // fires at 08:00
    assert.equal((await fire(d, new Date("2026-02-04T09:00:00Z"))).missed, 0);

    await db.collection("scheduledtasks").deleteMany({});
    const t = await m.createScheduledTask(pollTask({ hour_local: 8 }), { admin: true });
    // Created 10:30 local (08:30Z), after the 08:00 slot.
    await db.collection("scheduledtasks").updateOne({ task_id: t.task_id },
      { $set: { createdAt: new Date("2026-02-04T08:30:00Z"), keep_created: true } });
    const r = await m.fireDueScheduledTasks(spyDeps(), new Date("2026-02-04T09:00:00Z"));   // 11:00
    assert.equal(r.missed, 0);
    assert.equal(r.fired, 0);
  });

  test("an inactive task never fires", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    await m.updateScheduledTask(t.task_id, { active: false }, { admin: true });
    const d = spyDeps();
    assert.equal((await fire(d, DUE)).fired, 0);
    assert.equal(d.sent.polls.length, 0);
  });

  async function absentCase(checkGroup) {
    await m.createScheduledTask(pollTask(), { admin: true });
    await m.setBotPresent(SGID, false);
    const d = spyDeps();
    d.checkGroup = checkGroup;
    const r = await fire(d, DUE);
    const t = await db.collection("scheduledtasks").findOne({ chat_id: SGID });
    return { d, r, t };
  }

  test("cached absent + fresh fetch confirms absence: paused, one alert", async () => {
    const { d, r, t } = await absentCase(async () => ({ participants: ["40711111111"], name: "g" }));
    assert.equal(r.fired, 0);
    assert.equal(d.sent.polls.length, 0);
    assert.equal(t.active, false);
    assert.equal(d.alerts.length, 1);
    // A later delivery of the now-inactive task must not alert again.
    await m.runScheduledTaskNow(t.task_id, d, { admin: true });
    assert.equal(d.alerts.length, 1);
  });

  test("cached absent + fresh fetch says present: sends, restores flag, no alert", async () => {
    const { d, r, t } = await absentCase(async () => ({ participants: ["40750271099"], name: "g" }));
    assert.equal(r.fired, 1);
    assert.equal(d.sent.polls.length, 1);
    assert.equal(t.active, true);
    assert.equal(d.alerts.length, 0);
    assert.equal((await db.collection("groups").findOne({ chatId: SGID })).botPresent, true);
  });

  test("fresh fetch throws or is inconclusive: task stays active, nothing sent, retried", async () => {
    for (const check of [async () => { throw new Error("timeout"); }, async () => null, async () => ({ participants: [] })]) {
      await cleanup();
      await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
      const { d, r, t } = await absentCase(check);
      assert.equal(r.fired, 0);
      assert.equal(d.sent.polls.length, 0);
      assert.equal(t.active, true);
      assert.equal(d.alerts.length, 0);
    }
  });

  test("reactivate brings a paused task back; unknown id is not found", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    await m.updateScheduledTask(t.task_id, { active: false }, { admin: true });
    await m.updateScheduledTask(t.task_id, { active: true }, { admin: true });
    assert.equal((await db.collection("scheduledtasks").findOne({ task_id: t.task_id })).active, true);
    await assert.rejects(() => m.updateScheduledTask("nope", { active: true }, { admin: true }), /not found/);
  });

  test("a failed send releases the slot so it can retry within the hour", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "text", payload: { text: "hi" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const failing = { ...spyDeps(), sendMessage: async () => { throw new Error("whapi down"); } };
    const r = await fire(failing, DUE);
    assert.equal(r.failed, 1);
    const t = await db.collection("scheduledtasks").findOne({ chat_id: SGID });
    assert.equal(t.last_fired_at, null);          // claim released

    const ok = spyDeps();
    assert.equal((await fire(ok, new Date("2026-02-04T07:30:00Z"))).fired, 1);
  });

  test("run-now ignores the schedule and doesn't consume the real slot", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    const d = spyDeps();
    const r = await m.runScheduledTaskNow(t.task_id, d, { admin: true });   // 'not due' time irrelevant
    assert.equal(r.sent, true);
    assert.equal(d.sent.polls.length, 1);
    const row = await db.collection("scheduledtasks").findOne({ task_id: t.task_id });
    assert.equal(row.last_fired_at, null);
    // …so the scheduled run still happens later.
    assert.equal((await fire(spyDeps(), DUE)).fired, 1);
  });

  test("a member can trigger their own task by hand", async () => {
    const t = await m.createScheduledTask(pollTask(), { requesterChatId: MEMBER });
    const d = spyDeps();
    const r = await m.runScheduledTaskNow(t.task_id, d, { requesterChatId: MEMBER });
    assert.equal(r.sent, true);
    assert.equal(d.sent.polls.length, 1);
  });

  test("run-now reports failure instead of pretending it sent", async () => {
    const t = await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "ceva" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const d = spyDeps();
    d.generate = async () => null;              // nothing to say
    const r = await m.runScheduledTaskNow(t.task_id, d, { admin: true });
    assert.equal(r.sent, false);                // caller must be able to tell
    assert.equal(r.reason, "nothing-to-send");
    assert.equal(d.sent.messages.length, 0);
  });

  test("run-now is subject to the same membership check", async () => {
    const t = await m.createScheduledTask(pollTask(), { admin: true });
    await assert.rejects(() => m.runScheduledTaskNow(t.task_id, spyDeps(), { requesterChatId: OUTSIDER }), /not found/);
  });
});

describe("scheduled tasks — generated kind", { skip }, () => {
  const DUE = new Date("2026-02-04T07:00:00Z");   // Wed 09:00 Europe/Bucharest

  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("a generated task sends whatever the generator returns", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "spune o gluma" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const d = { ...spyDeps(), generate: async () => "de ce nu joaca ursii poker? prea multi cheetahs" };
    d.sendMessage = async (to, message) => { d.sent.messages.push({ to, message }); return true; };
    const r = await fire(d, DUE);
    assert.equal(r.fired, 1);
    assert.match(d.sent.messages[0].message, /prea multi cheetahs/);
  });

  test("the generator gets the task and the group, so it can match the group's language", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "noutati din Formula 1", web_search: true },
        hour_local: 9, days_of_week: [3] },
      { admin: true });
    let seen = null;
    const d = spyDeps();
    d.generate = async (task, group) => {
      seen = { kind: task.kind, instruction: task.payload.instruction, web: task.payload.web_search, chatId: group.chatId };
      return "ceva";
    };
    await fire(d, DUE);
    assert.deepEqual(seen, { kind: "generated", instruction: "noutati din Formula 1", web: true, chatId: SGID });
  });

  test("nothing is posted when the generator has nothing (or the API is down)", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "nimic" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const d = spyDeps();
    d.generate = async () => null;          // what a 429 / "no answer" looks like here
    const r = await fire(d, DUE);
    assert.equal(r.fired, 0);
    assert.equal(d.sent.messages.length, 0);
    assert.equal(d.sent.polls.length, 0);
    // Nothing was posted, so there's nothing to remember either.
    assert.equal((await m.getCachedMessages(SGID)).filter(c => c.from === "Gepetel").length, 0);
  });

  test("a missing generator degrades to silence, never to a broken post", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "o gluma" }, hour_local: 9, days_of_week: [3] },
      { admin: true });
    const d = spyDeps();                     // no `generate` at all
    assert.equal((await fire(d, DUE)).fired, 0);
    assert.equal(d.sent.messages.length, 0);
  });
});

describe("scheduled tasks — attribution", { skip }, () => {
  const DUE = new Date("2026-02-04T07:00:00Z");

  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("a poll credits whoever scheduled it, in its title", async () => {
    await m.createScheduledTask(pollTask({ created_by_name: "Bogdan Ripa" }), { requesterChatId: MEMBER });
    const d = spyDeps();
    await fire(d, DUE);
    assert.equal(d.sent.polls[0].question, "Lunch? (via @Bogdan)");
    // Options are untouched — attribution must never eat a poll answer.
    assert.deepEqual(d.sent.polls[0].options, ["Pizza", "Sushi"]);
  });

  test("a message credits them on its own line", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "text", payload: { text: "standup in 5" }, hour_local: 9,
        days_of_week: [3], created_by_name: "Bogdan" },
      { requesterChatId: MEMBER });
    const d = spyDeps();
    await fire(d, DUE);
    assert.equal(d.sent.messages[0].message, "standup in 5\n\n— via @Bogdan");
  });

  test("falls back to the stored contact name when none was captured", async () => {
    await m.updatePeople({ phoneNumber: MEMBER, name: "Andrei" });
    await m.createScheduledTask(pollTask(), { requesterChatId: MEMBER });   // no created_by_name
    const d = spyDeps();
    await fire(d, DUE);
    assert.equal(d.sent.polls[0].question, "Lunch? (via @Andrei)");
  });

  // GEP-296: the archived line is how a reply quoting the post is recognised.
  beforeEach(async () => { if (!skip) await db.collection("messagearchives").deleteMany({ chatId: SGID }); });
  const archivedLine = async () => (await db.collection("messagearchives").findOne({ chatId: SGID, from: "Gepetel" }))?.text;

  test("the archived poll carries the credit it was sent with, and reads as relayed", async () => {
    await m.createScheduledTask(pollTask({ created_by_name: "Bogdan" }), { requesterChatId: MEMBER });
    await fire(spyDeps(), DUE);
    assert.equal(await archivedLine(), "[poll] Lunch? (via @Bogdan) — options: Pizza, Sushi");
    assert.equal(u.isRelayedPost(await archivedLine()), true);
  });

  test("a generated text the model signed goes out with the platform's credit only", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "o gluma" }, hour_local: 9, days_of_week: [3], created_by_name: "Bogdan" },
      { requesterChatId: MEMBER });
    const d = spyDeps();
    d.generate = async () => "O glumă.\n\n— via @Ana";
    await fire(d, DUE);
    assert.equal(d.sent.messages[0].message, "O glumă.\n\n— via @Bogdan");
    assert.equal(u.isRelayedPost(await archivedLine()), true);
  });

  test("a generated text that is only a credit posts nothing", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "generated", payload: { instruction: "o gluma" }, hour_local: 9, days_of_week: [3], created_by_name: "Bogdan" },
      { requesterChatId: MEMBER });
    const d = spyDeps();
    d.generate = async () => "— via @Bogdan";
    assert.equal((await fire(d, DUE)).fired, 0);
    assert.equal(d.sent.messages.length, 0);
  });

  test("an unattributable task still sends, just without a credit", async () => {
    await m.createScheduledTask(pollTask(), { admin: true });   // no requester at all
    const d = spyDeps();
    await fire(d, DUE);
    assert.equal(d.sent.polls[0].question, "Lunch?");
  });
});

describe("one-off polls", { skip }, () => {
  // A future date relative to the clock the code reads, since creation refuses
  // one in the past — a literal date turns into a failure the day it passes.
  // ONCE_DUE is 09:00 Europe/Bucharest on that date, whatever its UTC offset.
  const ONCE_DAY = daysFromNow(7);
  const ONCE_DUE = localNine(ONCE_DAY);
  const atUtcHour = (ymd, h) => new Date(`${ymd}T${String(h).padStart(2, "0")}:00:00Z`);

  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("send_poll_now posts immediately and stores no schedule", async () => {
    const d = spyDeps();
    const r = await m.sendPollNow(SGID,
      { question: "Bere?", options: ["Da", "Nu"], allow_multiple: false },
      d, { requesterChatId: MEMBER }, "Bogdan");
    assert.equal(r.sent, true);
    assert.equal(d.sent.polls[0].question, "Bere? (via @Bogdan)");
    // The whole point: nothing recurring is left behind.
    assert.equal(await db.collection("scheduledtasks").countDocuments({ chat_id: SGID }), 0);
    // …but the poll itself is tracked, so votes still tally.
    assert.equal(await db.collection("polls").countDocuments({ chat_id: SGID }), 1);
  });

  test("send_poll_now still refuses a group you're not in", async () => {
    await assert.rejects(
      () => m.sendPollNow(SGID, { question: "q", options: ["a", "b"] }, spyDeps(), { requesterChatId: OUTSIDER }),
      /not a member/
    );
  });

  test("send_poll_now validates the poll like any other", async () => {
    await assert.rejects(
      () => m.sendPollNow(SGID, { question: "q", options: ["only"] }, spyDeps(), { admin: true }),
      /at least 2 distinct/
    );
  });

  test("send_message_now posts the text immediately, credited, and stores nothing", async () => {
    const d = spyDeps();
    const r = await m.sendMessageNow(SGID, { text: "La cât vin laptopurile?" },
      d, { requesterChatId: MEMBER }, "George Popescu");
    assert.equal(r.sent, true);
    assert.equal(d.sent.messages.length, 1);
    assert.equal(d.sent.messages[0].to, SGID);
    // Same attribution as a scheduled text: first name only, on its own line.
    assert.equal(d.sent.messages[0].message, "La cât vin laptopurile?\n\n— via @George");
    assert.equal(r.text, d.sent.messages[0].message);
    assert.equal(await db.collection("scheduledtasks").countDocuments({ chat_id: SGID }), 0);
    assert.equal(await db.collection("polls").countDocuments({ chat_id: SGID }), 0);
  });

  test("send_message_now refuses a group you're not in", async () => {
    await assert.rejects(
      () => m.sendMessageNow(SGID, { text: "hi" }, spyDeps(), { requesterChatId: OUTSIDER }),
      /not a member/
    );
  });

  test("send_message_now refuses an empty message", async () => {
    await assert.rejects(
      () => m.sendMessageNow(SGID, { text: "   " }, spyDeps(), { admin: true }),
      /needs payload.text/
    );
  });

  test("send_message_now reports a failed send instead of pretending", async () => {
    const d = spyDeps();
    d.sendMessage = async () => false;
    await assert.rejects(() => m.sendMessageNow(SGID, { text: "hi" }, d, { admin: true }), /send failed/);
  });

  test("send_message_now opens the follow-up window without burning the daily limit", async () => {
    const longAgo = new Date("2026-01-01T00:00:00Z");
    await db.collection("groups").updateOne({ chatId: SGID },
      { $set: { lastReplyAt: longAgo, dailyReplyCount: 3, messagesSinceLastSend: 7 } });
    await m.sendMessageNow(SGID, { text: "hi" }, spyDeps(), { admin: true });
    const g = await db.collection("groups").findOne({ chatId: SGID });
    assert.ok(new Date(g.lastReplyAt) > longAgo);
    assert.equal(g.lastReplyText, "hi");
    assert.equal(g.dailyReplyCount, 3);
    assert.equal(g.messagesSinceLastSend, 7);
  });

  test("send_poll_now opens the follow-up window without burning the daily limit", async () => {
    const longAgo = new Date("2026-01-01T00:00:00Z");
    await db.collection("groups").updateOne({ chatId: SGID },
      { $set: { lastReplyAt: longAgo, dailyReplyCount: 3, messagesSinceLastSend: 7 } });
    await m.sendPollNow(SGID, { question: "q", options: ["a", "b"] }, spyDeps(), { admin: true });
    const g = await db.collection("groups").findOne({ chatId: SGID });
    assert.ok(new Date(g.lastReplyAt) > longAgo);
    assert.equal(g.dailyReplyCount, 3);
    assert.equal(g.messagesSinceLastSend, 7);
  });

  test("a dated one-off runs on its day, then never again", async () => {
    const t = await m.createScheduledTask(
      { chat_id: SGID, kind: "poll", payload: { question: "Vineri?", options: ["Da", "Nu"] },
        hour_local: 9, run_on_date: ONCE_DAY },
      { admin: true });
    const d = spyDeps();
    assert.equal((await fire(d, ONCE_DUE)).fired, 1);
    // Retired, not repeated.
    const row = await db.collection("scheduledtasks").findOne({ task_id: t.task_id });
    assert.equal(row.active, false);
    assert.equal((await fire(spyDeps(), ONCE_DUE)).fired, 0);
  });

  test("a dated one-off still fires later the same day if its hour was missed", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "poll", payload: { question: "q", options: ["a", "b"] },
        hour_local: 9, run_on_date: ONCE_DAY },
      { admin: true });
    // 14:00 or 15:00 local — well past 09:00, same day.
    assert.equal((await fire(spyDeps(), atUtcHour(ONCE_DAY, 12))).fired, 1);
  });

  test("a dated one-off never fires on a different day", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "poll", payload: { question: "q", options: ["a", "b"] },
        hour_local: 9, run_on_date: ONCE_DAY },
      { admin: true });
    assert.equal((await fire(spyDeps(), localNine(daysFromNow(8)))).fired, 0);
  });

  test("a date in the past is rejected at creation", async () => {
    await assert.rejects(
      () => m.createScheduledTask(
        { chat_id: SGID, kind: "poll", payload: { question: "q", options: ["a", "b"] },
          hour_local: 9, run_on_date: "2020-01-01" }, { admin: true }),
      /in the past/
    );
    await assert.rejects(
      () => m.createScheduledTask(
        { chat_id: SGID, kind: "poll", payload: { question: "q", options: ["a", "b"] },
          hour_local: 9, run_on_date: "2026-02-30" }, { admin: true }),
      /real calendar date/
    );
  });
});

describe("duplicate posts (GEP-135)", { skip }, () => {
  const T0 = new Date("2026-12-02T18:00:00Z");
  const later = (ms) => new Date(T0.getTime() + ms);
  const OTHER = "40722222222";
  const SGID2 = "120363000000000002@g.us";
  const send = (d, text, opts = {}) => m.sendMessageNow(opts.gid || SGID, { text }, d,
    { requesterChatId: opts.who || MEMBER }, "Antonio", opts.now || T0);

  beforeEach(async () => {
    if (skip) return;
    await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, `${OTHER}@s.whatsapp.net`]);
    await m.setParticipants(SGID2, [`${MEMBER}@s.whatsapp.net`]);
  });
  after(async () => {
    if (skip || !db) return;
    for (const c of ["groups", "group_posts", "messages", "interactions"]) {
      await db.collection(c).deleteMany({ $or: [{ chatId: SGID2 }, { chat_id: SGID2 }] });
    }
  });

  test("the same text again, differing only in spacing, case or credit, is refused", async () => {
    const d = spyDeps();
    assert.equal((await send(d, "Bobo, când ai timp, aș vrea să vorbim.")).sent, true);
    const r = await send(d, "  bobo, CÂND ai timp,  aș vrea să vorbim.\n\n— via @Antonio", { now: later(2 * 60 * 1000) });
    assert.equal(r.sent, false);
    assert.equal(r.reason, "duplicate");
    assert.ok(r.already_posted_at instanceof Date);
    assert.equal(d.sent.messages.length, 1);
    // Only a fingerprint is stored, never the text.
    const row = await db.collection("group_posts").findOne({ chat_id: SGID });
    assert.equal(row.requester, MEMBER);
    assert.match(row.key, /^[0-9a-f]{64}$/);
  });

  test("another person, another group, other text, or after ten minutes: sent", async () => {
    const d = spyDeps();
    await send(d, "Ne vedem la 8");
    assert.equal((await send(d, "Ne vedem la 8", { who: OTHER })).sent, true);
    assert.equal((await send(d, "Ne vedem la 8", { gid: SGID2 })).sent, true);
    assert.equal((await send(d, "Ne vedem la 9")).sent, true);
    assert.equal((await send(d, "Ne vedem la 8", { now: later(10 * 60 * 1000 + 1000) })).sent, true);
    assert.equal(d.sent.messages.length, 5);
    // …and the refreshed row now guards from its new time.
    assert.equal((await send(d, "Ne vedem la 8", { now: later(11 * 60 * 1000) })).reason, "duplicate");
  });

  test("a failed send releases the claim, so it can be retried", async () => {
    const bad = spyDeps();
    bad.sendMessage = async () => false;
    await assert.rejects(() => send(bad, "Mâine la 10?"), /send failed/);
    const d = spyDeps();
    assert.equal((await send(d, "Mâine la 10?", { now: later(1000) })).sent, true);
  });

  test("two parallel sends of the same text: exactly one goes out", async () => {
    const d = spyDeps();
    const rs = await Promise.all([send(d, "Paralel"), send(d, "paralel ")]);
    assert.equal(rs.filter(r => r.sent).length, 1);
    assert.equal(rs.filter(r => r.reason === "duplicate").length, 1);
    assert.equal(d.sent.messages.length, 1);
  });

  test("a recurring text task is never checked, even right after the same text was sent", async () => {
    // Wed 2026-12-02 09:00 Europe/Bucharest = 07:00Z; weekly Wed + Thu, fired twice.
    await m.createScheduledTask({ chat_id: SGID, kind: "text", payload: { text: "Cafea?" },
      hour_local: 9, days_of_week: [3, 4] }, { requesterChatId: MEMBER });
    const d = spyDeps();
    await send(d, "Cafea?", { now: new Date("2026-12-02T06:59:00Z") });
    assert.equal((await fire(d, new Date("2026-12-02T07:00:00Z"))).fired, 1);
    await send(spyDeps(), "Altceva", { now: new Date("2026-12-03T06:59:00Z") });
    await db.collection("group_posts").updateMany({ chat_id: SGID }, { $set: { at: new Date("2026-12-03T06:58:00Z") } });
    assert.equal((await fire(d, new Date("2026-12-03T07:00:00Z"))).fired, 1);
    assert.equal(d.sent.messages.filter(x => /Cafea/.test(x.message)).length, 3);
  });

  test("a one-off text due now that repeats a just-sent post is refused at creation", async () => {
    await send(spyDeps(), "Vorbim diseară?", { now: new Date() });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Bucharest" }).format(new Date());
    await assert.rejects(
      () => m.createScheduledTask({ chat_id: SGID, kind: "text", payload: { text: "vorbim diseară?" },
        hour_local: 0, run_on_date: today, timezone: "Europe/Bucharest" }, { requesterChatId: MEMBER }),
      (e) => e instanceof m.DuplicatePostError && e.already_posted_at instanceof Date);
    assert.equal(await db.collection("scheduledtasks").countDocuments({ chat_id: SGID }), 0);
  });

  test("a later one-off is created, then refused and retired when it fires inside the window", async () => {
    const t = await m.createScheduledTask({ chat_id: SGID, kind: "text", payload: { text: "Plecăm la 7" },
      hour_local: 20, run_on_date: "2099-12-02", timezone: "UTC" }, { requesterChatId: MEMBER });
    const FIRE = new Date("2099-12-02T20:00:00Z");
    const d = spyDeps();
    await send(d, "Plecăm la 7", { now: new Date(FIRE.getTime() - 60 * 1000) });
    const r = await fire(d, FIRE);
    assert.equal(r.fired, 0);
    assert.equal(r.skipped, 1);
    assert.equal(d.sent.messages.length, 1);
    const row = await db.collection("scheduledtasks").findOne({ task_id: t.task_id });
    assert.equal(row.active, false);
    assert.ok(row.last_fired_at);
  });

  test("a one-off that fires with no recent duplicate is sent and recorded", async () => {
    await m.createScheduledTask({ chat_id: SGID, kind: "text", payload: { text: "Plecăm la 8" },
      hour_local: 20, run_on_date: "2099-12-02", timezone: "UTC" }, { requesterChatId: MEMBER });
    const FIRE = new Date("2099-12-02T20:00:00Z");
    const d = spyDeps();
    assert.equal((await fire(d, FIRE)).fired, 1);
    assert.equal((await send(d, "Plecăm la 8", { now: new Date(FIRE.getTime() + 60 * 1000) })).reason, "duplicate");
  });

  test("run_scheduled_task_now on a text task right after the same text was sent is refused", async () => {
    const t = await m.createScheduledTask({ chat_id: SGID, kind: "text", payload: { text: "Cine vine?" },
      hour_local: 9, days_of_week: [1] }, { requesterChatId: MEMBER });
    const d = spyDeps();
    await send(d, "Cine vine?");
    const r = await m.runScheduledTaskNow(t.task_id, d, { requesterChatId: MEMBER }, later(60 * 1000));
    assert.equal(r.sent, false);
    assert.equal(r.reason, "duplicate");
    assert.equal(d.sent.messages.length, 1);
  });

  test("an admin send with no requester and polls are never checked", async () => {
    const d = spyDeps();
    await m.sendMessageNow(SGID, { text: "Anunț" }, d, { admin: true }, "", T0);
    assert.equal((await m.sendMessageNow(SGID, { text: "Anunț" }, d, { admin: true }, "", T0)).sent, true);
    await m.sendPollNow(SGID, { question: "q", options: ["a", "b"] }, d, { requesterChatId: MEMBER });
    assert.equal((await m.sendPollNow(SGID, { question: "q", options: ["a", "b"] }, d, { requesterChatId: MEMBER })).sent, true);
    assert.equal(await db.collection("group_posts").countDocuments({ chat_id: SGID }), 0);
  });
});

describe("monthly scheduling (storage)", { skip }, () => {
  beforeEach(async () => {
    if (!skip) await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222"]);
  });

  test("stores days_of_month and leaves days_of_week empty", async () => {
    const t = await m.createScheduledTask(
      { chat_id: SGID, kind: "poll", payload: { question: "Birou?", options: ["Da", "Nu"] },
        hour_local: 9, days_of_month: [25, 21, 21] },
      { admin: true });
    assert.deepEqual(t.days_of_month, [21, 25]);   // sorted, de-duplicated
    assert.deepEqual(t.days_of_week, []);
    assert.equal(t.run_on_date, null);
  });

  test("fires on the 21st and 25th, and on nothing else", async () => {
    await m.createScheduledTask(
      { chat_id: SGID, kind: "poll", payload: { question: "Birou?", options: ["Da", "Nu"] },
        hour_local: 9, days_of_month: [21, 25] },
      { admin: true });
    // 09:00 Europe/Bucharest in August is 06:00Z.
    assert.equal((await fire(spyDeps(), new Date("2026-08-21T06:00:00Z"))).fired, 1);
    assert.equal((await fire(spyDeps(), new Date("2026-08-22T06:00:00Z"))).fired, 0);
    assert.equal((await fire(spyDeps(), new Date("2026-09-25T06:00:00Z"))).fired, 1);
  });

  test("switching to monthly clears the weekly days, and back again", async () => {
    const t = await m.createScheduledTask(
      { chat_id: SGID, kind: "text", payload: { text: "hi" }, hour_local: 9, days_of_week: [1, 2, 3, 4, 5] },
      { admin: true });
    const monthly = await m.updateScheduledTask(t.task_id, { days_of_month: [21, 25] }, { admin: true });
    assert.deepEqual(monthly.days_of_month, [21, 25]);
    assert.deepEqual(monthly.days_of_week, []);
    const weekly = await m.updateScheduledTask(t.task_id, { days_of_week: [5] }, { admin: true });
    assert.deepEqual(weekly.days_of_week, [5]);
    assert.deepEqual(weekly.days_of_month, []);
  });

  test("an explicit timezone overrides the one guessed from phone numbers", async () => {
    const t = await m.createScheduledTask(
      { chat_id: SGID, kind: "text", payload: { text: "hi" }, hour_local: 9,
        days_of_month: [21], timezone: "America/Los_Angeles" },
      { admin: true });
    assert.equal(t.timezone, "America/Los_Angeles");
    // 09:00 in LA is 16:00Z in August — not 06:00Z, which is Bucharest's.
    assert.equal((await fire(spyDeps(), new Date("2026-08-21T06:00:00Z"))).fired, 0);
    assert.equal((await fire(spyDeps(), new Date("2026-08-21T16:00:00Z"))).fired, 1);
  });

  test("getGroupsByParticipant reports the timezone and whether to trust it", async () => {
    const single = await m.getGroupsByParticipant(MEMBER);
    const g = single.find(x => x.chatId === SGID);
    assert.equal(g.timezone, "Europe/Bucharest");
    assert.equal(g.timezoneConfident, true);        // everyone is +40

    await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "447700900123"]);
    const mixed = (await m.getGroupsByParticipant(MEMBER)).find(x => x.chatId === SGID);
    assert.equal(mixed.timezoneConfident, false);   // RO + UK -> must be confirmed
  });
});

describe("growth nudges", { skip }, () => {
  const PHONE = "40766666666";
  beforeEach(async () => { if (!skip) await db.collection("usergrowths").deleteMany({ phoneNumber: PHONE }); });
  after(async () => { if (!skip) await db.collection("usergrowths").deleteMany({ phoneNumber: PHONE }); });

  // Mentions are counted as they arrive; the age gate is faked by backdating.
  // Returns whether ANY of the n mentions claimed a nudge — the claim lands on
  // the mention that crosses the threshold, not necessarily the last one.
  async function mention(n = 1) {
    let claimed = false, nudgeNumber;
    for (let i = 0; i < n; i++) {
      const r = await m.recordUserMention(PHONE);
      if (r.claimedNudge) { claimed = true; nudgeNumber = r.nudgeNumber; }
    }
    return { claimedNudge: claimed, nudgeNumber };
  }
  const backdate = (field, days) => db.collection("usergrowths").updateOne(
    { phoneNumber: PHONE },
    { $set: { [field]: new Date(Date.now() - days * 24 * 3600 * 1000) } });

  test("not nudged before enough mentions", async () => {
    await mention(2);
    await backdate("helloFirstAt", 30);
    const doc = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.equal(doc.nudgeCount || 0, 0);
  });

  test("not nudged before they've been around long enough", async () => {
    const r = await mention(5);          // plenty of mentions, but all just now
    assert.equal(r.claimedNudge, false);
  });

  test("nudged once both gates pass", async () => {
    await mention(2);
    await backdate("helloFirstAt", 30);
    const r = await mention(1);          // third mention crosses the threshold
    assert.equal(r.claimedNudge, true);
    assert.equal(r.nudgeNumber, 1);
  });

  test("never twice in a row — the cooldown holds", async () => {
    await mention(2);
    await backdate("helloFirstAt", 30);
    assert.equal((await mention(1)).claimedNudge, true);
    // Plenty more mentions, but the cooldown hasn't passed.
    assert.equal((await mention(10)).claimedNudge, false);
  });

  test("a follow-up needs BOTH the cooldown and fresh engagement", async () => {
    await mention(2);
    await backdate("helloFirstAt", 30);
    await mention(1);                                  // nudge #1
    await backdate("nudgeSentAt", 90);                 // cooldown long past

    // Cooldown alone isn't enough: they have to have engaged again since.
    assert.equal((await mention(1)).claimedNudge, false);   // 1 fresh mention, needs 3
    assert.equal((await mention(2)).claimedNudge, true);    // now 3 fresh -> nudge #2
    const doc = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.equal(doc.nudgeCount, 2);
  });

  test("stops for good at the lifetime cap", async () => {
    await mention(2);
    await backdate("helloFirstAt", 60);
    assert.ok(m.GROWTH_MAX_NUDGES >= 1);
    for (let i = 0; i < m.GROWTH_MAX_NUDGES; i++) {
      await backdate("nudgeSentAt", 90);
      assert.equal((await mention(3)).claimedNudge, true, `nudge ${i + 1} should fire`);
    }
    await backdate("nudgeSentAt", 90);
    assert.equal((await mention(5)).claimedNudge, false);   // capped at GROWTH_MAX_NUDGES
    const doc = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.equal(doc.nudgeCount, m.GROWTH_MAX_NUDGES);
  });

  test("someone nudged under the old one-shot rule counts as having had one", async () => {
    // Legacy row: nudgeSent true, no nudgeCount and none of the fields of today.
    await db.collection("usergrowths").insertOne({
      phoneNumber: PHONE, mentionCount: 20,
      firstMentionAt: new Date(Date.now() - 200 * 24 * 3600 * 1000),
      nudgeSent: true, nudgeSentAt: new Date(Date.now() - 200 * 24 * 3600 * 1000),
    });
    await mention(1);
    await backdate("helloFirstAt", 2);
    const r = await mention(1);
    assert.equal(r.claimedNudge, true);
    assert.equal(r.nudgeNumber, 2);      // counted as the SECOND, not the first
  });

  // GEP-417: the old count mixed real mentions with replies to reminders.
  const before = extra => db.collection("usergrowths").insertOne({
    phoneNumber: PHONE, mentionCount: 40, mentionsAtLastNudge: 0,
    firstMentionAt: new Date(Date.now() - 200 * 24 * 3600 * 1000), nudgeSent: false, nudgeSentAt: null, nudgeCount: 0, ...extra });

  test("a count from before the release starts again from zero, the day's wait included", async () => {
    await before();
    assert.equal((await mention(5)).claimedNudge, false, "enough mentions, but the first counted one is from today");
    const doc = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.deepEqual([doc.helloMentions, doc.mentionCount], [5, 40]);
    await backdate("helloFirstAt", 2);
    assert.equal((await mention(1)).claimedNudge, true);
  });

  test("earlier hellos, the 30-day wait and an opt-out hold across the release", async () => {
    const days = n => new Date(Date.now() - n * 24 * 3600 * 1000);
    for (const [what, extra] of [
      ["the wait", { nudgeSent: true, nudgeCount: 1, nudgeSentAt: days(10) }],
      ["the lifetime cap", { nudgeSent: true, nudgeCount: m.GROWTH_MAX_NUDGES, nudgeSentAt: days(90) }],
      ["an opt-out", { outreachOptOut: true }],
    ]) {
      await db.collection("usergrowths").deleteMany({ phoneNumber: PHONE });
      await before(extra);
      await mention(1);
      await backdate("helloFirstAt", 3);
      assert.equal((await mention(3)).claimedNudge, false, what);
    }
  });

  test("the check is asked only when a hello is due, and a no or a failure uses nothing up", async () => {
    let asked = 0;
    const answer = v => async () => { asked++; if (v instanceof Error) throw v; return v; };
    assert.equal((await m.recordUserMention(PHONE, answer(true))).claimedNudge, false);
    assert.equal((await m.recordUserMention(PHONE, answer(true))).claimedNudge, false);
    assert.equal(asked, 0, "two mentions, but both today");
    await backdate("helloFirstAt", 2);
    assert.equal((await m.recordUserMention(PHONE, answer(false))).claimedNudge, false);
    await assert.rejects(m.recordUserMention(PHONE, answer(new Error("down"))));
    const doc = await db.collection("usergrowths").findOne({ phoneNumber: PHONE });
    assert.deepEqual([doc.nudgeCount, doc.nudgeSent, doc.nudgeSentAt, doc.outreachStage], [0, false, null, ""]);
    assert.equal((await m.recordUserMention(PHONE, answer(true))).claimedNudge, true);
    assert.equal(asked, 3);
    assert.equal((await m.recordUserMention(PHONE, answer(true))).claimedNudge, false);
    assert.equal(asked, 3, "inside the 30 days nobody is asked");
  });
});

describe("group members — code-enforced access", { skip }, () => {
  const OTHER_GROUP = "120363000000000002@g.us";
  beforeEach(async () => {
    if (skip) return;
    await m.setParticipants(SGID, [`${MEMBER}@s.whatsapp.net`, "40722222222", "40733333333"], "Genezio TEAM");
    await m.updatePeople({ phoneNumber: MEMBER, name: "Bogdan" });
    await m.updatePeople({ phoneNumber: "40722222222", name: "Den" });
    // A group the requester is NOT in, with its own member.
    await m.setParticipants(OTHER_GROUP, ["40788888888"], "Secret Group");
    await m.updatePeople({ phoneNumber: "40788888888", name: "Cineva" });
  });
  after(async () => {
    if (skip) return;
    for (const c of ["groups", "scheduledtasks"]) await db.collection(c).deleteMany({ chatId: OTHER_GROUP, chat_id: OTHER_GROUP });
    await db.collection("groups").deleteMany({ chatId: OTHER_GROUP });
    await db.collection("people").deleteMany({ phoneNumber: { $in: ["40722222222", "40733333333", "40788888888"] } });
  });

  test("a member gets the names, and an honest count of who's still unknown", async () => {
    const r = await m.listGroupMembers(SGID, { requesterChatId: MEMBER });
    assert.equal(r.group_name, "Genezio TEAM");
    assert.deepEqual(r.known_names.sort(), ["Bogdan", "Den"]);
    assert.equal(r.total_members, 3);
    assert.equal(r.unknown_count, 1);        // 40733333333 has never spoken
  });

  test("never returns phone numbers", async () => {
    const r = await m.listGroupMembers(SGID, { requesterChatId: MEMBER });
    const blob = JSON.stringify(r);
    for (const p of [MEMBER, "40722222222", "40733333333"]) {
      assert.equal(blob.includes(p), false, `phone ${p} must not be in the response`);
    }
  });

  test("a NON-member is refused, and isn't told the group exists", async () => {
    await assert.rejects(
      () => m.listGroupMembers(OTHER_GROUP, { requesterChatId: MEMBER }),
      /not a member/
    );
  });

  test("refused for a group nobody is in, and for a bogus id", async () => {
    await assert.rejects(() => m.listGroupMembers("120363999999999999@g.us", { requesterChatId: MEMBER }), /not in a group/);
    await assert.rejects(() => m.listGroupMembers("not-a-group", { requesterChatId: MEMBER }), /must be a WhatsApp group id/);
    await assert.rejects(() => m.listGroupMembers(`${MEMBER}@s.whatsapp.net`, { requesterChatId: MEMBER }), /must be a WhatsApp group id/);
  });

  test("fail-closed: no requester at all is refused", async () => {
    await assert.rejects(() => m.listGroupMembers(SGID, {}), /no requester/);
    await assert.rejects(() => m.listGroupMembers(SGID, { requesterChatId: "" }), /no requester/);
  });

  test("a near-miss phone number does not pass as membership", async () => {
    // Prefixes, suffixes and one-digit-off numbers must all fail.
    for (const impostor of ["4071111111", "407111111119", "1111111", "1140711111111"]) {
      await assert.rejects(
        () => m.listGroupMembers(SGID, { requesterChatId: impostor }),
        /not a member/, `"${impostor}" must not pass as ${MEMBER}`
      );
    }
  });

  test("someone removed from the group loses access on the next roster refresh", async () => {
    assert.ok(await m.listGroupMembers(SGID, { requesterChatId: MEMBER }));
    await m.setParticipants(SGID, ["40722222222", "40733333333"], "Genezio TEAM");   // MEMBER removed
    await assert.rejects(() => m.listGroupMembers(SGID, { requesterChatId: MEMBER }), /not a member/);
  });
});

describe("1:1 abuse gate", { skip }, () => {
  const DM = "40755555555@s.whatsapp.net";
  beforeEach(async () => { if (!skip) await db.collection("dmquotas").deleteMany({ chatId: DM }); });
  after(async () => { if (!skip) await db.collection("dmquotas").deleteMany({ chatId: DM }); });

  test("an ordinary conversation is never blocked", async () => {
    // Spread across windows so the burst cap isn't what's being tested.
    let t = new Date("2026-08-16T09:00:00Z");
    for (let i = 0; i < 30; i++) {
      const r = await m.claimDmMessage(DM, t);
      assert.equal(r.allowed, true, `message ${i + 1} should be allowed`);
      t = new Date(t.getTime() + 11 * 60 * 1000);   // 11 min apart
    }
  });

  test("a burst is stopped, and clears by itself", async () => {
    const t0 = new Date("2026-08-16T09:00:00Z");
    let blocked = 0;
    for (let i = 0; i < 20; i++) {
      const r = await m.claimDmMessage(DM, new Date(t0.getTime() + i * 1000));
      if (!r.allowed) { blocked++; assert.equal(r.reason, "burst"); }
    }
    assert.ok(blocked > 0, "a 20-message burst must hit the limit");
    // Once the window has passed, they're served again.
    const later = await m.claimDmMessage(DM, new Date(t0.getTime() + 11 * 60 * 1000));
    assert.equal(later.allowed, true);
  });

  test("the daily cap holds, and resets the next UTC day", async () => {
    let t = new Date("2026-08-16T00:00:00Z");
    let allowed = 0;
    for (let i = 0; i < 60; i++) {
      const r = await m.claimDmMessage(DM, t);
      if (r.allowed) allowed++;
      t = new Date(t.getTime() + 11 * 60 * 1000);   // stay clear of the burst window
    }
    assert.equal(allowed, 40, "exactly the daily allowance should get through");
    // Next day: served again.
    const tomorrow = await m.claimDmMessage(DM, new Date("2026-08-17T08:00:00Z"));
    assert.equal(tomorrow.allowed, true);
  });

  test("we say why at most once an hour, then just stay quiet", async () => {
    const t0 = new Date("2026-08-16T09:00:00Z");
    // Exactly the burst allowance, all allowed — the next one is the first block.
    for (let i = 0; i < 12; i++) await m.claimDmMessage(DM, new Date(t0.getTime() + i * 1000));
    const first = await m.claimDmMessage(DM, new Date(t0.getTime() + 13_000));
    assert.equal(first.allowed, false);
    assert.equal(first.shouldTell, true);            // told once
    const second = await m.claimDmMessage(DM, new Date(t0.getTime() + 15_000));
    assert.equal(second.shouldTell, false);          // not again straight away
  });

  test("one person's budget is their own", async () => {
    const OTHER = "40766666667@s.whatsapp.net";
    const t0 = new Date("2026-08-16T09:00:00Z");
    for (let i = 0; i < 20; i++) await m.claimDmMessage(DM, new Date(t0.getTime() + i * 1000));
    const other = await m.claimDmMessage(OTHER, new Date(t0.getTime() + 21_000));
    assert.equal(other.allowed, true);
    await db.collection("dmquotas").deleteMany({ chatId: OTHER });
  });
});

describe("message archive (reply resolution)", { skip }, () => {
  const CHAT = "120363000000000009@g.us";
  beforeEach(async () => { if (!skip) await db.collection("messagearchives").deleteMany({ chatId: CHAT }); });
  after(async () => { if (!skip) await db.collection("messagearchives").deleteMany({ chatId: CHAT }); });

  test("stores and resolves a message by its WhatsApp id", async () => {
    await m.archiveMessage(CHAT, "wamid.AAA", "Ana", "hai sâmbătă la munte");
    assert.deepEqual(await m.getArchivedMessage("wamid.AAA"), { from: "Ana", text: "hai sâmbătă la munte", chatId: CHAT });
  });

  test("an unknown id resolves to null, not an error", async () => {
    assert.equal(await m.getArchivedMessage("wamid.NOPE"), null);
    assert.equal(await m.getArchivedMessage(""), null);
  });

  test("a redelivered webhook doesn't duplicate or throw", async () => {
    await m.archiveMessage(CHAT, "wamid.BBB", "Ana", "prima");
    await m.archiveMessage(CHAT, "wamid.BBB", "Ana", "prima");
    assert.equal(await db.collection("messagearchives").countDocuments({ messageId: "wamid.BBB" }), 1);
  });

  test("Gepetel's own messages are archived too, so replies to him resolve", async () => {
    await m.archiveMessage(CHAT, "wamid.CCC", "Gepetel", "am pus poll-ul");
    assert.deepEqual(await m.getArchivedMessage("wamid.CCC"), { from: "Gepetel", text: "am pus poll-ul", chatId: CHAT });
  });

  test("a long message is kept whole up to 20,000 characters, with the count of what was dropped", async () => {
    // GEP-308: 4,000 lost the end of a pasted plan.
    const row = id => db.collection("messagearchives").findOne({ messageId: id });
    await m.archiveMessage(CHAT, "wamid.DDD", "Ana", "y".repeat(5000));
    assert.deepEqual([(await row("wamid.DDD")).text.length, (await row("wamid.DDD")).dropped], [5000, 0]);
    await m.archiveMessage(CHAT, "wamid.DD2", "Ana", "y".repeat(25000));
    assert.deepEqual([(await row("wamid.DD2")).text.length, (await row("wamid.DD2")).dropped], [20000, 5000]);
    assert.equal((await m.getArchivedMessage("wamid.DDD")).text.length, 5000);
  });

  test("a voice note's words, written over the placeholder, are kept the same way", async () => {
    await m.archiveMessage(CHAT, "wamid.VVV", "Ana", "a voice message");
    await m.resolveVoiceNote("wamid.VVV", "z".repeat(20010));
    const r = await db.collection("messagearchives").findOne({ messageId: "wamid.VVV" });
    assert.deepEqual([r.text.length, r.dropped], [20000, 10]);
  });

  test("what Gepetel sent is remembered even when the provider gave no id", async () => {
    await m.archiveSent(CHAT, "wamid.FFF", "trimis prin API");
    await m.archiveSent(CHAT, true, "trimis fără id");
    await m.archiveSent(CHAT, false, "n-a plecat");
    const got = await m.getRecentMessages(CHAT);
    assert.deepEqual(got.map(x => [x.from, x.text]), [["Gepetel", "trimis prin API"], ["Gepetel", "trimis fără id"]]);
  });

  test("messages archived in the same millisecond come back in the order they were written", async () => {
    // Forced to one instant, so this does not depend on the clock being slow
    // enough to tie: the window must still read in write order (GEP-181).
    const texts = ["unu", "doi", "trei", "patru", "cinci", "sase"];
    for (const [i, t] of texts.entries()) await m.archiveMessage(CHAT, `wamid.TIE${i}`, i % 2 ? "Gepetel" : "Ana", t);
    await db.collection("messagearchives").updateMany({ chatId: CHAT }, { $set: { createdAt: new Date(Date.UTC(2026, 0, 1)) } });
    assert.deepEqual((await m.getRecentMessages(CHAT)).map(x => x.text), texts);
    assert.deepEqual((await m.getRecentMessages(CHAT, 3)).map(x => x.text), texts.slice(-3));
  });

  test("nothing is stored without an id or without text", async () => {
    await m.archiveMessage(CHAT, "", "Ana", "ceva");
    await m.archiveMessage(CHAT, "wamid.EEE", "Ana", "");
    assert.equal(await db.collection("messagearchives").countDocuments({ chatId: CHAT }), 0);
  });
});

describe("poll results — answering 'who won' and 'did everyone vote'", { skip }, () => {
  const G = "120363000000000012@g.us";
  beforeEach(async () => {
    if (skip) return;
    await db.collection("polls").deleteMany({ chat_id: G });
    await m.setParticipants(G, ["40711111111", "40722222222", "40733333333", "40750271099"], "Poll Group");
    for (const [ph, nm] of [["40711111111","Ana"],["40722222222","Den"],["40733333333","Radu"]]) {
      await m.updatePeople({ phoneNumber: ph, name: nm });
    }
  });
  after(async () => {
    if (skip) return;
    await db.collection("polls").deleteMany({ chat_id: G });
    await db.collection("people").deleteMany({ phoneNumber: { $in: ["40722222222","40733333333"] } });
  });

  const makePoll = async () => {
    const p = await m.toolFunctions.create_poll({ chat_id: G, question: "Ce mancam?", options: ["Pizza", "Sushi"] });
    await m.setPollWaMessageId(p.poll_id, "wamid.POLL1");
    return p.poll_id;
  };

  test("a vote updates the tally, and the winner is readable", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 3, results: [
      { name: "Pizza", count: 2, voters: ["40711111111", "40722222222"] },
      { name: "Sushi", count: 1, voters: ["40733333333"] } ] });
    const r = await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id });
    assert.deepEqual(r.leading_options, ["Pizza"]);
    assert.equal(r.total_votes, 3);
    assert.deepEqual(r.results[0].voters.sort(), ["Ana", "Den"]);
  });

  test("a tie reports both options rather than inventing a winner", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 2, results: [
      { name: "Pizza", count: 1, voters: ["40711111111"] },
      { name: "Sushi", count: 1, voters: ["40722222222"] } ] });
    const r = await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id });
    assert.deepEqual(r.leading_options.sort(), ["Pizza", "Sushi"]);
  });

  test("'did everyone vote' — who is missing, excluding Gepetel himself", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 1, results: [
      { name: "Pizza", count: 1, voters: ["40711111111"] }, { name: "Sushi", count: 0, voters: [] } ] });
    const r = await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id });
    assert.equal(r.group_size, 3);            // the bot is not a voter
    assert.equal(r.people_who_voted, 1);
    assert.equal(r.everyone_voted, false);
    assert.deepEqual(r.not_voted_names.sort(), ["Den", "Radu"]);
  });

  test("everyone_voted flips once the last person votes", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 3, results: [
      { name: "Pizza", count: 3, voters: ["40711111111", "40722222222", "40733333333"] } ] });
    const r = await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id });
    assert.equal(r.everyone_voted, true);
    assert.deepEqual(r.not_voted_names, []);
  });

  test("a multi-select voter is counted once, not once per option", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 2, results: [
      { name: "Pizza", count: 1, voters: ["40711111111"] },
      { name: "Sushi", count: 1, voters: ["40711111111"] } ] });
    const r = await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id });
    assert.equal(r.people_who_voted, 1, "one person picking two options is still one voter");
    assert.equal(r.total_votes, 2);
  });

  test("never returns a phone number", async () => {
    const id = await makePoll();
    await m.recordPollVotes("wamid.POLL1", { total: 1, results: [
      { name: "Pizza", count: 1, voters: ["40711111111"] } ] });
    const blob = JSON.stringify(await m.toolFunctions.get_poll_results({ chat_id: G, poll_id: id }));
    for (const ph of ["40711111111", "40722222222", "40733333333"]) {
      assert.equal(blob.includes(ph), false, `phone ${ph} must not appear`);
    }
  });

  test("a vote for an untracked poll is ignored, not an error", async () => {
    assert.equal(await m.recordPollVotes("wamid.UNKNOWN", { total: 1, results: [{ name: "x", count: 1 }] }), null);
  });
});

describe("conversation window", { skip }, () => {
  const C = "120363000000000021@g.us";
  beforeEach(async () => { if (!skip) await db.collection("messagearchives").deleteMany({ chatId: C }); });
  after(async () => { if (!skip) await db.collection("messagearchives").deleteMany({ chatId: C }); });

  test("returns the most recent N, oldest first", async () => {
    for (let i = 1; i <= 60; i++) {
      await m.archiveMessage(C, `id${String(i).padStart(3, "0")}`, "Ana", `msg ${i}`);
      // Distinct timestamps so ordering is deterministic.
      await db.collection("messagearchives").updateOne({ messageId: `id${String(i).padStart(3,"0")}` },
        { $set: { createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) } });
    }
    const w = await m.getRecentMessages(C, 50);
    assert.equal(w.length, 50);
    assert.equal(w[0].text, "msg 11", "should start at the 11th, dropping the oldest 10");
    assert.equal(w[49].text, "msg 60", "and end at the newest");
  });

  test("carries both sides of the conversation", async () => {
    await m.archiveMessage(C, "a1", "Ana", "salut");
    await m.archiveMessage(C, "a2", "Gepetel", "salut si tie");
    const w = await m.getRecentMessages(C, 50);
    assert.deepEqual(w.map(x => x.from), ["Ana", "Gepetel"]);
  });

  test("one enormous message can't crowd out the rest; the latest few get 3000, and every cut is marked", async () => {
    await m.archiveMessage(C, "big", "Ana", "x".repeat(5000));
    await db.collection("messagearchives").updateOne({ messageId: "big" }, { $set: { createdAt: new Date(Date.UTC(2026, 0, 1)) } });
    for (let i = 1; i <= 10; i++) {
      await m.archiveMessage(C, `n${i}`, "Ana", i === 10 ? "y".repeat(5000) : `msg ${i}`);
      await db.collection("messagearchives").updateOne({ messageId: `n${i}` }, { $set: { createdAt: new Date(Date.UTC(2026, 0, 2, 0, i)) } });
    }
    const w = await m.getRecentMessages(C, 50);
    assert.equal(w[0].text, "x".repeat(500) + " [… 4500 more characters not shown to you]", "an older one: 500");
    assert.equal(w[w.length - 1].text, "y".repeat(3000) + " [… 2000 more characters not shown to you]", "the newest (a pasted invitation): 3000");
    const r = await m.getRecentMessages(C, 50, { answering: ["Ana"], currentId: "n9", quotedId: "big" });
    assert.equal(r[0].text.length, 5000, "quoted: whole, however old");
    assert.equal(r[r.length - 1].text.length, 5000, "theirs, among the last ten: whole");
    assert.deepEqual(r.filter(x => x.current).map(x => x.text), ["msg 9"]);
  });

  test("an empty chat gives an empty window, not an error", async () => {
    assert.deepEqual(await m.getRecentMessages("120363000000000099@g.us", 50), []);
  });
});

describe("mention names", { skip }, () => {
  before(async () => {
    if (skip) return;
    await m.updatePeople({ phoneNumber: "40799112233", name: "Ana" });
    await m.updatePeople({ phoneNumber: "40799445566", name: "Radu" });
  });
  after(async () => {
    if (skip) return;
    await db.collection("people").deleteMany({ phoneNumber: { $in: ["40799112233", "40799445566"] } });
  });

  test("a known number becomes a name", async () => {
    assert.equal(await m.resolveMentionNames("@40799112233 pe la cat plecati?"), "@Ana pe la cat plecati?");
  });
  test("several mentions in one message all resolve", async () => {
    assert.equal(await m.resolveMentionNames("@40799112233 si @40799445566 veniti?"), "@Ana si @Radu veniti?");
  });
  // Phone numbers never reach the model (product decision, GEP-181): an id we
  // have no name for becomes the same anonymous handle that person's own
  // messages carry. A missing LID mapping is the gateway's to surface — it keeps
  // the raw id in its payload — not the text the model reads.
  test("an unresolved LID becomes the anonymous handle, never a raw id", async () => {
    const out = await m.resolveMentionNames("@81656102801535 pe la cat plecati?");
    assert.equal(out, `@${u.anonymousHandle("81656102801535")} pe la cat plecati?`);
    assert.match(out, /^@Member-[0-9a-z]{3} pe la cat plecati\?$/);
    assert.doesNotMatch(out, /\d{7,}/);
  });
  test("a number we have no name for becomes the anonymous handle", async () => {
    const out = await m.resolveMentionNames("@40700000000 cine esti?");
    assert.equal(out, `@${u.anonymousHandle("40700000000")} cine esti?`);
    assert.doesNotMatch(out, /40700000000/);
  });
  test("text without mentions is untouched and costs no lookup", async () => {
    assert.equal(await m.resolveMentionNames("salut, ce faceti?"), "salut, ce faceti?");
    assert.equal(await m.resolveMentionNames(""), "");
  });
  test("an email or price isn't mistaken for a mention", async () => {
    assert.equal(await m.resolveMentionNames("costa 1500 lei"), "costa 1500 lei");
    assert.equal(await m.resolveMentionNames("scrie la ana@exemplu.ro"), "scrie la ana@exemplu.ro");
  });
});

// GEP-224: a stored "name" that is just a number must not reach the model, and
// a member stays taggable by the handle a reminder was written with after they
// get a real name.
describe("placeholder names and handles (GEP-224)", { skip }, () => {
  const NUM = "40799778801", NAMED = "40799778802", BARE = "40799778803";
  before(async () => {
    if (skip) return;
    await db.collection("people").insertMany([
      { phoneNumber: NUM, name: NUM },
      { phoneNumber: NAMED, name: "Ryan" },
    ]);
  });
  after(async () => {
    if (skip) return;
    await db.collection("people").deleteMany({ phoneNumber: { $in: [NUM, NAMED, BARE] } });
  });

  test("resolveMentionNames gives the handle, not a number stored as a name", async () => {
    const out = await m.resolveMentionNames(`@${NUM} vii?`);
    assert.equal(out, `@${u.anonymousHandle(NUM)} vii?`);
    assert.doesNotMatch(out, /\d{7,}/);
  });

  test("getNamedMembers: real name with the handle as alias; placeholder and nameless by handle", async () => {
    await m.setParticipants(GID, [NUM, NAMED, BARE]);
    const got = await m.getNamedMembers(GID);
    const by = Object.fromEntries(got.map(x => [x.phone, x]));
    assert.deepEqual(by[NAMED], { phone: NAMED, name: "Ryan", aliases: [u.anonymousHandle(NAMED)] });
    assert.deepEqual(by[NUM], { phone: NUM, name: u.anonymousHandle(NUM) });
    assert.deepEqual(by[BARE], { phone: BARE, name: u.anonymousHandle(BARE) });
    const r = u.tagMembers(`led by ${u.anonymousHandle(NUM)} and ${u.anonymousHandle(NAMED)}`, got);
    assert.equal(r.sent, `led by @${NUM} and @${NAMED}`);
    assert.equal(r.archived, `led by @${u.anonymousHandle(NUM)} and @Ryan`);
  });
});

// GEP-224 B: a handle the stored roster can't place gets one fresh roster read
// before it is scrubbed — it may be someone who joined after the roster was stored.
describe("roster refresh before the scrub (GEP-224 B)", { skip }, () => {
  const G = "120363000000000224@g.us";
  const BOT = "40750271099", OLD = "40799224001", NEW = "40799224002";
  const h = (p) => u.anonymousHandle(p);
  const text = (p) => `Decoration led by ${h(p)}`;
  beforeEach(async () => { if (!skip) await m.setParticipants(G, [BOT, OLD]); });
  after(async () => { if (!skip) await db.collection("groups").deleteMany({ chatId: G }); });
  const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };

  test("a newcomer's handle: roster re-read once, stored, and the handle becomes a tag", async () => {
    let reads = 0;
    const refresh = async () => { reads++; return { participants: [BOT, OLD, NEW], name: "g" }; };
    const r = await m.tagForGroup(G, text(NEW), await m.getNamedMembers(G), refresh);
    assert.equal(reads, 1);
    assert.equal(r.sent, `Decoration led by @${NEW}`);
    assert.deepEqual(r.mentions, [NEW]);
    assert.deepEqual((await db.collection("groups").findOne({ chatId: G })).participants, [BOT, OLD, NEW]);
  });

  test("a handle the stored roster already places: no read at all", async () => {
    let reads = 0;
    const r = await m.tagForGroup(G, text(OLD), await m.getNamedMembers(G), async () => { reads++; return null; });
    assert.equal(reads, 0);
    assert.equal(r.sent, `Decoration led by @${OLD}`);
  });

  test("still nobody's after the re-read: read once, then scrubbed", async () => {
    let reads = 0;
    const r = await quiet(() => m.tagForGroup(G, `${text(NEW)} and ${h("40799224009")}`, [], async () => { reads++; return { participants: [BOT, OLD], name: "g" }; }));
    assert.equal(reads, 1);
    assert.equal(r.sent, "Decoration led by and");
  });

  test("a failed, throwing or doubtful read goes on to the scrub and leaves the roster alone", async () => {
    for (const refresh of [async () => null, async () => { throw new Error("boom"); },
                           async () => ({ participants: [], notMember: true }), async () => ({ participants: [OLD, NEW] })]) {
      const e = console.error; console.error = () => {};
      let r; try { r = await quiet(() => m.tagForGroup(G, text(NEW), [], refresh)); } finally { console.error = e; }
      assert.equal(r.sent, "Decoration led by");
      assert.deepEqual((await db.collection("groups").findOne({ chatId: G })).participants, [BOT, OLD]);
    }
  });

  test("the scheduled-task path refreshes through deps.checkGroup", async () => {
    const t = await m.createScheduledTask({ chat_id: G, kind: "text", payload: { text: text(NEW) },
      hour_local: 9, days_of_week: "weekdays" }, { admin: true });
    const sent = [];
    const d = {
      supportsMentions: true,
      sendMessage: async (to, message, mentions) => { sent.push({ message, mentions }); return "wamid.GEP224"; },
      sendPoll: async () => true,
      checkGroup: async () => ({ participants: [BOT, OLD, NEW], name: "g" }),
    };
    await m.runScheduledTaskNow(t.task_id, d, { admin: true });
    assert.equal(sent.length, 1);
    assert.match(sent[0].message, new RegExp(`led by @${NEW}`));
    assert.deepEqual(sent[0].mentions, [NEW]);
    await db.collection("scheduledtasks").deleteMany({ chat_id: G });
  });
});

describe("shared expenses (the group tab)", { skip }, () => {
  const G = "120363000000000031@g.us";
  beforeEach(async () => { if (!skip) await db.collection("expenses").deleteMany({ chat_id: G }); });
  after(async () => { if (!skip) await db.collection("expenses").deleteMany({ chat_id: G }); });
  const owed = (r) => (r.balances[0]?.who_owes_whom || []).map(t => `${t.from}->${t.to} ${t.amount}`).sort();

  test("dinner with two payers and a tip", async () => {
    // "124 split 4 ways, Dragos paid the bill, I tipped 20 on top"
    const r = await m.toolFunctions.record_expense({
      chat_id: G, description: "cina", currency: "RON", total: 144,
      paid_by: [{ name: "Dragos", amount: 124 }, { name: "Bogdan", amount: 20 }],
      split_between: ["Bogdan", "Dragos", "Ana", "Radu"],
    });
    assert.deepEqual(owed(r), ["Ana->Dragos 36 RON", "Bogdan->Dragos 16 RON", "Radu->Dragos 36 RON"]);
  });

  test("a two-person round: one pays, both share", async () => {
    const r = await m.toolFunctions.record_expense({
      chat_id: G, description: "beri", currency: "RON", total: 24,
      paid_by: [{ name: "Bogdan", amount: 24 }], split_between: ["Bogdan", "Dragos"],
    });
    assert.deepEqual(owed(r), ["Dragos->Bogdan 12 RON"]);
  });

  test("a loan is shared by the borrower alone", async () => {
    const r = await m.toolFunctions.record_expense({
      chat_id: G, description: "imprumut", currency: "RON", total: 20,
      paid_by: [{ name: "Bogdan", amount: 20 }], split_between: ["Carmen"],
    });
    assert.deepEqual(owed(r), ["Carmen->Bogdan 20 RON"]);
  });

  test("a settlement reduces the debt instead of adding one", async () => {
    await m.toolFunctions.record_expense({ chat_id: G, total: 20, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 20 }], split_between: ["Carmen"] });
    const r = await m.toolFunctions.record_settlement({ chat_id: G, from: "Carmen", to: "Bogdan", amount: 20, currency: "RON" });
    assert.equal(r.note, "nothing owed — everyone is square");
  });

  test("payments that don't add up to the stated total are refused", async () => {
    await assert.rejects(() => m.toolFunctions.record_expense({
      chat_id: G, total: 200, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 20 }], split_between: ["Ana", "Bogdan"] }), /which is right/);
  });

  test("explicit shares must add up to the total", async () => {
    await assert.rejects(() => m.toolFunctions.record_expense({
      chat_id: G, total: 100, currency: "RON", paid_by: [{ name: "Bogdan", amount: 100 }],
      split_between: ["Ana", "Bogdan"], shares: [10, 20] }), /add up to/);
  });

  test("two currencies stay two separate tabs", async () => {
    await m.toolFunctions.record_expense({ chat_id: G, total: 20, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 20 }], split_between: ["Carmen"] });
    await m.toolFunctions.record_expense({ chat_id: G, total: 50, currency: "EUR",
      paid_by: [{ name: "Ana", amount: 50 }], split_between: ["Radu"] });
    const r = await m.toolFunctions.get_balances({ chat_id: G });
    assert.deepEqual(r.balances.map(b => b.currency).sort(), ["EUR", "RON"]);
  });

  test("an odd total splits to the penny, losing nothing", async () => {
    const r = await m.toolFunctions.record_expense({ chat_id: G, total: 10, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 10 }], split_between: ["Bogdan", "Ana", "Radu"] });
    const rows = await db.collection("expenses").find({ chat_id: G }).toArray();
    assert.equal(rows[0].shares.reduce((s, x) => s + x.amount, 0), 1000, "shares must sum to the total exactly");
    assert.deepEqual(owed(r), ["Ana->Bogdan 3.33 RON", "Radu->Bogdan 3.33 RON"]);
  });

  test("deleting a wrong entry undoes its effect", async () => {
    await m.toolFunctions.record_expense({ chat_id: G, description: "gresit", total: 90, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 90 }], split_between: ["Ana"] });
    const { entries: [row] } = await m.toolFunctions.list_expenses({ chat_id: G });
    const r = await m.toolFunctions.delete_expense({ chat_id: G, expense_id: row.internal_id_do_not_show });
    assert.equal(r.note, "nothing owed — everyone is square");
  });

  test("refuses the obviously wrong: no payer, no split, self-settlement", async () => {
    await assert.rejects(() => m.toolFunctions.record_expense({ chat_id: G, total: 10, paid_by: [], split_between: ["Ana"] }), /who paid/);
    await assert.rejects(() => m.toolFunctions.record_expense({ chat_id: G, total: 10, paid_by: [{ name: "Ana", amount: 10 }], split_between: [] }), /split between/);
    await assert.rejects(() => m.toolFunctions.record_settlement({ chat_id: G, from: "Ana", to: "Ana", amount: 5 }), /same person/);
    await assert.rejects(() => m.toolFunctions.record_settlement({ chat_id: G, from: "Ana", to: "Radu", amount: 0 }), /more than zero/);
  });
});

describe("cross-currency reconciliation", { skip }, () => {
  const G = "120363000000000041@g.us";
  beforeEach(async () => { if (!skip) await db.collection("expenses").deleteMany({ chat_id: G }); });
  after(async () => { if (!skip) await db.collection("expenses").deleteMany({ chat_id: G }); });

  const mixedTab = async () => {
    await m.toolFunctions.record_expense({ chat_id: G, description: "cina", total: 300, currency: "RON",
      paid_by: [{ name: "Bogdan", amount: 300 }], split_between: ["Bogdan", "Ana", "Radu"] });
    await m.toolFunctions.record_expense({ chat_id: G, description: "hotel", total: 90, currency: "EUR",
      paid_by: [{ name: "Ana", amount: 90 }], split_between: ["Bogdan", "Ana", "Radu"] });
  };

  test("a mixed tab collapses into one currency at a real rate", async () => {
    await mixedTab();
    const r = await m.toolFunctions.convert_balances({ chat_id: G, to_currency: "EUR" });
    assert.equal(r.balances.length, 1, "only one currency should remain");
    assert.equal(r.balances[0].currency, "EUR");
    assert.equal(r.converted[0].from, "RON");
    assert.ok(r.converted[0].rate > 0 && r.converted[0].rate < 1, "a RON->EUR rate should be well under 1");
    assert.ok(r.converted[0].rate_date, "the rate's date must be reported — it may be a previous business day");
  });

  test("every currency book still sums to zero afterwards", async () => {
    await mixedTab();
    await m.toolFunctions.convert_balances({ chat_id: G, to_currency: "EUR" });
    const rows = await db.collection("expenses").find({ chat_id: G }).toArray();
    const net = {};
    for (const e of rows) {
      for (const p of e.payers) net[e.currency] = (net[e.currency] || 0) + p.amount;
      for (const s of e.shares) net[e.currency] = (net[e.currency] || 0) - s.amount;
    }
    for (const [cur, v] of Object.entries(net)) assert.equal(v, 0, `${cur} must net to zero`);
  });

  test("the conversion is recorded, so the history explains itself", async () => {
    await mixedTab();
    await m.toolFunctions.convert_balances({ chat_id: G, to_currency: "EUR" });
    const h = await m.toolFunctions.list_expenses({ chat_id: G });
    const conversions = h.entries.filter(e => e.kind === "conversion");
    assert.equal(conversions.length, 2, "one entry closes the old book, one opens the new");
    assert.match(conversions[0].what, /RON → EUR/);
  });

  test("converting an already-single-currency tab is a no-op, not an error", async () => {
    await m.toolFunctions.record_expense({ chat_id: G, total: 90, currency: "EUR",
      paid_by: [{ name: "Ana", amount: 90 }], split_between: ["Ana", "Radu"] });
    const r = await m.toolFunctions.convert_balances({ chat_id: G, to_currency: "EUR" });
    assert.deepEqual(r.converted, []);
    assert.match(r.note, /already in EUR/);
  });

  test("a nonsense currency is refused before anything is written", async () => {
    await mixedTab();
    await assert.rejects(() => m.toolFunctions.convert_balances({ chat_id: G, to_currency: "monopoly" }), /isn't a currency/);
    const rows = await db.collection("expenses").countDocuments({ chat_id: G });
    assert.equal(rows, 2, "the ledger must be untouched");
  });
});
