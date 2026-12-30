// GEP-404: "remind me" in a group, through the real reply loop and a real
// database, with only the model stubbed: whose number is saved, where it goes
// when due, and what the model is told.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { testDbUrl } from "./helpers/testDb.mjs";
import { nextCall } from "./helpers/howDoI.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363404000000002@g.us";
const ANA = "40711404001", DAN = "40711404002", LID = "111404001000";
const T = new Date(Date.now() + 2 * 86400_000); T.setUTCMinutes(0, 0, 0);
const due_date = T.toISOString();
let m, oai, turns, backlog, mongoose, reminders, api, script, outputs, seq = 0;

before(async () => {
  if (skip) return;
  api = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", d => chunks.push(d));
    req.on("end", () => {
      const q = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      for (const i of Array.isArray(q.input) ? q.input : []) if (i.type === "function_call_output") outputs.push(i.output);
      const next = script.length ? nextCall(q, ...script[0]) : null;
      if (next?.name === script[0]?.[0]) script.shift();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [next ? { type: "function_call", id: `fc-${seq}`, call_id: `call-${seq}`, ...next }
          : { type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      }));
    });
  });
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  oai = (await import("../dist/oai.js")).default;
  turns = (await import("../dist/turn.js")).default;
  backlog = (await import("../dist/creditsBacklog.js")).default;
  for (let i = 0; i < 100 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  reminders = mongoose.connection.db.collection("reminders");
});
const clean = async () => { await reminders.deleteMany({ chat_id: G }); };
beforeEach(async () => { if (skip) return; script = []; outputs = []; await clean(); });
after(async () => {
  if (skip) return;
  await clean();
  api.close(); api.closeAllConnections();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const rows = () => reminders.find({ chat_id: G }).sort({ _id: 1 }).toArray();
/** One group reply for each of these calls by the model; the last tool's answer. */
async function ask(calls, { zone, phone = ANA, lid = LID, turn = null, askedBy, message = "Ana: @gepetel remind me" } = {}) {
  outputs = [];
  for (const c of calls) {
    script = [c];
    await oai.generateGroupReply(G, "Trip", 3, [], message, 0, true, zone, phone, turn, lid, ...(askedBy ? [askedBy] : []));
    assert.equal(script.length, 0, "the call was made");
  }
  assert.doesNotMatch(outputs.join("\n"), /\+?407\d{8}/, "no number in any tool result");
  return JSON.parse(outputs.at(-1));
}
const create = (o = {}) => ["create_reminder", { title: "Send the form", due_date, is_individual: true, for_me: true, ...o }];

test("for_me is saved on the sender's number, and goes to them and not to the group", { skip }, async () => {
  await ask([create({ phone_number: "+40799999999" }), ["create_recurring_reminder", { title: "Water the plants", due_date, recurrence: "daily", for_me: true, phone_number: "+40799999999" }]]);
  const got = await rows();
  assert.deepEqual(got.map(r => [r.title, r.is_individual, r.phone_number, r.recurrence ?? null]),
    [["Send the form", true, `+${ANA}`, null], ["Water the plants", true, `+${ANA}`, "daily"]]);
  await reminders.updateMany({ chat_id: G }, { $set: { due_date: new Date(Date.now() - 1000) } });
  const sent = [];
  await m.fireDueReminders(async (to, text) => { sent.push([to, text]); return true; });
  assert.deepEqual(sent.sort(), [[ANA, "⏰ Reminder: Send the form"], [ANA, "⏰ Reminder: Water the plants"]]);
});

test("no number, and a hidden id: in the group, with the name once", { skip }, async () => {
  for (const o of [{ phone: "", lid: "" }, { phone: LID, lid: LID }]) {
    await clean();
    await ask([create(), create({ title: "Ana: pay the rent" })], o);
    assert.deepEqual((await rows()).map(r => [r.title, r.is_individual, r.phone_number ?? null]), [["@Ana: Send the form", false, null], ["Ana: pay the rent", false, null]]);
  }
});

test("another member's request folded in: nothing private through for_me; a line not for him changes nothing", { skip }, async () => {
  const turn = turns.beginTurn(G);
  turns.offerToTurn(G, "Dan: @gepetel me too, at 11", true, "", { author: "Dan", phone: DAN, lid: "" });
  assert.match((await ask([create()], { turn })).error, /more than one person/);
  assert.equal((await rows()).length, 0);
  const quiet = turns.beginTurn(G);
  turns.offerToTurn(G, "Dan: haha", false, "", { author: "Dan", phone: DAN, lid: "" });
  await ask([create()], { turn: quiet });
  assert.equal((await rows())[0].phone_number, `+${ANA}`);
  turns.delivered(G);
});

test("a catch-up note: two authors never, one author yes; folded into a live reply too", { skip }, async () => {
  const item = (author, authorPhone) => ({ author, authorPhone, messageId: "", text: "@gepetel remind me", at: new Date() });
  const note = items => ({ phone: items.at(-1).authorPhone, lid: "", message: backlog.catchUpNote(items), askedBy: backlog.askersOf(items) });
  assert.match((await ask([create()], note([item("Dan", DAN), item("Ana", ANA)]))).error, /more than one person/);
  const live = turns.beginTurn(G);
  live.caughtUp = [item("Dan", DAN)];
  assert.match((await ask([create()], { turn: live })).error, /more than one person/);
  assert.equal((await rows()).length, 0);
  await ask([create()], note([item("Ana", ANA), item("Ana", ANA)]));
  assert.deepEqual((await rows()).map(r => [r.is_individual, r.phone_number]), [[true, `+${ANA}`]]);
  turns.delivered(G);
});

test("update_reminder: for_me makes it theirs, a new time alone keeps whose it is", { skip }, async () => {
  const { reminder_id } = await m.toolFunctions.create_reminder({ chat_id: G, title: "Send the form", due_date: T, is_individual: false, phone_number: null });
  await ask([["update_reminder", { reminder_id, for_me: true }]]);
  const later = new Date(T.getTime() + 3600_000);
  const r = await ask([["update_reminder", { reminder_id, due_date: later.toISOString() }]], { phone: DAN, lid: "", message: "Dan: make it an hour later" });
  assert.equal(r.private_for, "another member, not the person asking");
  const [row] = await rows();
  assert.deepEqual([row.is_individual, row.phone_number, row.due_date.getTime()], [true, `+${ANA}`, later.getTime()]);
  await ask([["update_reminder", { reminder_id, for_me: true }]], { phone: LID, lid: LID });
  const [now] = await rows();
  assert.deepEqual([now.is_individual, now.phone_number, now.title], [false, null, "@Ana: Send the form"]);
});

test("an individual reminder with neither is refused with the way out", { skip }, async () => {
  const r = await ask([create({ for_me: undefined })]);
  assert.match(r.error, /for_me[\s\S]*name in the title[\s\S]*Never ask/);
  assert.equal((await rows()).length, 0);
});

test("a repeat within 15 minutes updates the one just set", { skip }, async () => {
  await ask([create()]);
  const r = await ask([create({ title: "Send the form to Radu" })]);
  assert.equal(r.updated_existing, true);
  assert.deepEqual([r.is_private, r.private_for], [true, "the person asking"]);
  assert.deepEqual((await rows()).map(x => x.title), ["Send the form to Radu"]);
});

test("list and search carry no number, of the asker or of anyone else", { skip }, async () => {
  for (const [title, phone_number] of [["Mine form", `+${ANA}`], ["Dan's form", `+${DAN}`]]) await m.toolFunctions.create_reminder({ chat_id: G, title, due_date: T, is_individual: true, phone_number });
  for (const tool of ["list_reminders", "search_reminders"]) {
    const r = await ask([[tool, tool === "search_reminders" ? { text: "form" } : {}]]);
    assert.deepEqual(r.map(x => [x.title, x.private_for]).sort(), [["Dan's form", "another member, not the person asking"], ["Mine form", "the person asking"]]);
  }
});

test("a time written without a zone is saved as the group's hour", { skip }, async () => {
  await ask([create({ due_date: "2030-12-30T10:00:00" })], { zone: { timezone: "Europe/Bucharest", source: "inferred" } });
  assert.equal((await rows())[0].due_date.toISOString(), "2030-12-30T08:00:00.000Z");
});
