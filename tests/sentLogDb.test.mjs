// GEP-233: the interaction log records the text that actually went out — the
// archived form sayAndArchive produced after tagging/scrubbing — not the raw
// text the caller handed in. Needs a throwaway database: set TEST_DATABASE_URL.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, u, say, whapi, mongoose, db;
const G = "120363000000002330@g.us";
const NAMED = "40799233001", NAMELESS = "40799233002", STRANGER = "40799233009";
const orig = {};
let sent = [];

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  delete process.env.WA_PROVIDER;   // whapi, whose send we stub below
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  say = (await import("../dist/say.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  await new Promise(r => setTimeout(r, 500));
  db = mongoose.connection.db;
  for (const k of ["sendWhatsAppMessage", "supportsMentions", "getGroupInfo"]) orig[k] = whapi[k];
  whapi.supportsMentions = () => true;
  // The roster read before a scrub: nobody new, so an unknown handle is scrubbed.
  whapi.getGroupInfo = async () => ({ participants: [`${u.BOT_PHONE_DIGITS[0]}`, NAMED, NAMELESS], name: "Decor" });
  whapi.sendWhatsAppMessage = async (to, message, mentions) => { sent.push({ to, message, mentions }); return `msg-${sent.length}`; };
});
const clean = async () => {
  for (const c of ["groups", "messagearchives", "interactions", "reminders"]) await db.collection(c).deleteMany({ $or: [{ chatId: G }, { chat_id: G }] });
  await db.collection("people").deleteMany({ phoneNumber: { $in: [NAMED, NAMELESS, STRANGER] } });
};
beforeEach(async () => {
  if (skip) return;
  sent = [];
  await clean();
  await db.collection("people").insertOne({ phoneNumber: NAMED, name: "Ryan Gosling" });
  await m.setParticipants(G, [NAMED, NAMELESS], "Decor");
});
after(async () => {
  if (skip) return;
  Object.assign(whapi, orig);
  await clean();
  await mongoose.disconnect();
});

const fire = async (title) => {
  await m.toolFunctions.create_reminder({ chat_id: G, title, due_date: new Date(Date.now() - 1000), is_individual: false });
  const quiet = console.warn; console.warn = () => {};
  try { return await m.fireDueReminders(say.sayAndArchive); } finally { console.warn = quiet; }
};
const logged = async () => (await db.collection("interactions").find({ chatId: G, action: "reminder" }).toArray()).map(x => x.reply);

test("a reminder whose handle can be tagged: logged as @<Name>, sent as the tag", { skip }, async () => {
  const res = await fire(`Decoration led by ${u.anonymousHandle(NAMED)}`);
  assert.equal(res.fired, 1);
  assert.equal(sent[0].message, `⏰ Reminder: Decoration led by @${NAMED}`);
  assert.deepEqual(sent[0].mentions, [NAMED]);
  const [reply] = await logged();
  assert.equal(reply, "⏰ Reminder: Decoration led by @Ryan Gosling");
  assert.doesNotMatch(reply, /Member-/);
});

test("a reminder whose handle cannot be tagged: logged with the handle removed, as sent", { skip }, async () => {
  const res = await fire(`Decoration led by ${u.anonymousHandle(STRANGER)}`);
  assert.equal(res.fired, 1);
  assert.doesNotMatch(sent[0].message, /Member-/);
  const [reply] = await logged();
  assert.equal(reply, sent[0].message);
  assert.equal(reply, "⏰ Reminder: Decoration led by");
  assert.doesNotMatch(reply, /Member-/);
});

test("a reminder with no handle: logged as before", { skip }, async () => {
  await fire("Buy the tree");
  assert.deepEqual(await logged(), ["⏰ Reminder: Buy the tree"]);
});

test("sayAndArchive returns the archived form; sayAndRemember still a boolean; nothing else changes on the wire", { skip }, async () => {
  const text = `${u.anonymousHandle(NAMED)} brings lights`;
  const r = await say.sayAndArchive(G, text, { archiveNote: "[out of credits]" });
  assert.deepEqual(r, { ok: true, archived: "@Ryan Gosling brings lights" });   // no archiveNote in it
  assert.equal(await say.sayAndRemember(G, text), true);
  assert.equal(sent[0].message, sent[1].message);
  assert.equal(sent[0].message, `@${NAMED} brings lights`);
});

test("a failed send: ok false (callers log only on success)", { skip }, async () => {
  const s = whapi.sendWhatsAppMessage;
  whapi.sendWhatsAppMessage = async () => null;
  try {
    const r = await say.sayAndArchive(G, "hello");
    assert.equal(r.ok, false);
    assert.equal(await say.sayAndRemember(G, "hello"), false);
    assert.equal((await m.fireDueReminders(say.sayAndArchive)).fired, 0);
  } finally { whapi.sendWhatsAppMessage = s; }
});

test("short messages in a 1:1: archived is the bubbles that went out, a blank line apart", { skip }, async () => {
  const dm = `${STRANGER}@s.whatsapp.net`;
  const r = await say.sayAndArchive(dm, "one [[next]] two");
  assert.equal(r.ok, true);
  assert.equal(r.archived, "one\n\ntwo");
  await db.collection("messagearchives").deleteMany({ chatId: dm });
});
