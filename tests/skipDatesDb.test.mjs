// GEP-325: a recurring post that leaves out given dates, against a real
// database and through his own tools, with the model stubbed. Dates are worked
// out from today, so nothing here expires. Run with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const G = "120363325000000001@g.us", ANA = "40711325325", DM = `${ANA}@s.whatsapp.net`;
const TZ = "Europe/Bucharest";
let m, u, oai, mongoose, db, model, script = [], outputs = [], seq = 0;

const plus = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
// A Wednesday one to two weeks out, and dates around it.
const WED = [...Array(7).keys()].map(i => plus(TODAY, 7 + i)).find(d => new Date(`${d}T00:00:00Z`).getUTCDay() === 3);
const THU = plus(WED, 1), SAT = plus(WED, 3), NEXT_WED = plus(WED, 7);
// `hour` o'clock in Bucharest on that date.
const at = (ymd, hour) => [2, 3].map(off => new Date(Date.parse(`${ymd}T00:00:00Z`) + (hour - off) * 3_600_000))
  .find(d => { const p = u.localParts(d, TZ); return p.ymd === ymd && p.hour === hour; });
const base = "every workday at 09:00 (Europe/Bucharest)";
const poll = (o = {}) => ({ chat_id: G, kind: "poll", payload: { question: "Office?", options: ["Yes", "No"] }, hour_local: 9, days_of_week: [1, 2, 3, 4, 5], timezone: TZ, ...o });
const ctx = { requesterChatId: DM };
const stored = id => db.collection("scheduledtasks").findOne({ task_id: id });
const deps = () => {
  const polls = [];
  return { polls, sendMessage: async () => true, sendPoll: async (_to, q) => { polls.push(q); return `wamid.${++seq}`; }, checkGroup: async () => ({ participants: ["40750271099"], name: "g" }), alertPaused: async () => {} };
};

before(async () => {
  if (skip) return;
  // The model: plays `script` one tool call at a time, then says "ok".
  model = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => { body += d; });
    req.on("end", () => {
      const q = JSON.parse(body || "{}");
      const names = (q.tools || []).map(t => t.name);
      for (const i of Array.isArray(q.input) ? q.input : []) if (i.type === "function_call_output") outputs.push(JSON.parse(i.output));
      const next = script.length && names.includes(script[0][0]) ? script.shift() : null;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [next ? { type: "function_call", id: `fc-${seq}`, call_id: `call-${seq}`, name: next[0], arguments: JSON.stringify(next[1]) }
          : { type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      }));
    });
  });
  await new Promise(r => model.listen(0, "127.0.0.1", r));
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  delete process.env.TELEGRAM_BOT_TOKEN;   // a missed alert here is only logged
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  u = (await import("../dist/util.js")).default;
  oai = (await import("../dist/oai.js")).default;
  for (let i = 0; i < 100 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  db = mongoose.connection.db;
});
const clean = async () => {
  await db.collection("scheduledtasks").deleteMany({});
  for (const c of ["groups", "messagearchives", "messages", "interactions"]) await db.collection(c).deleteMany({ $or: [{ chatId: { $in: [G, DM] } }, { chat_id: G }] });
};
beforeEach(async () => {
  if (skip) return;
  script = []; outputs = [];
  await clean();
  await m.setParticipants(G, [ANA, "40711325326"], "Office");
});
after(async () => {
  if (skip) return;
  await clean();
  model.close(); model.closeAllConnections();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

test("a skipped day posts nothing and alerts nobody; the next day posts", { skip }, async () => {
  const t = await m.createScheduledTask(poll({ skip_dates: [WED] }), ctx);
  const d = deps();
  for (const h of [9, 10, 11, 12, 20]) {
    const r = await m.fireDueScheduledTasks(d, at(WED, h));
    assert.deepEqual([r.due, r.fired, r.missed], [0, 0, 0], `${h}:00`);
  }
  assert.equal((await stored(t.task_id)).missed_alerted_for, null);
  assert.equal((await m.fireDueScheduledTasks(d, at(THU, 9))).fired, 1);
  assert.equal(d.polls.length, 1);
});

test("by hand it posts on a skipped date", { skip }, async () => {
  const t = await m.createScheduledTask(poll({ skip_dates: [WED] }), ctx);
  const d = deps();
  assert.equal((await m.runScheduledTaskNow(t.task_id, d, ctx, at(WED, 9))).sent, true);
  assert.equal(d.polls.length, 1);
});

test("an update adds, unskip removes only what it names, other edits keep the list", { skip }, async () => {
  const t = await m.createScheduledTask(poll({ skip_dates: [THU, WED, THU] }), ctx);
  const dates = async () => (await stored(t.task_id)).skip_dates;
  assert.deepEqual(await dates(), [WED, THU], "merged and sorted");
  await m.updateScheduledTask(t.task_id, { skip_dates: [NEXT_WED] }, ctx);
  assert.deepEqual(await dates(), [WED, THU, NEXT_WED]);
  await m.updateScheduledTask(t.task_id, { unskip_dates: [THU, SAT] }, ctx);
  assert.deepEqual(await dates(), [WED, NEXT_WED], "one that wasn't skipped is ignored");
  await m.updateScheduledTask(t.task_id, { hour_local: 10, days_of_week: [3], payload: { question: "In?" } }, ctx);
  assert.deepEqual(await dates(), [WED, NEXT_WED]);
  await m.updateScheduledTask(t.task_id, { active: false }, ctx);
  await m.updateScheduledTask(t.task_id, { active: true }, ctx);
  assert.deepEqual(await dates(), [WED, NEXT_WED]);
});

test("past dates go whenever the list is saved", { skip }, async () => {
  const t = await m.createScheduledTask(poll(), ctx);
  await db.collection("scheduledtasks").updateOne({ task_id: t.task_id }, { $set: { skip_dates: ["2020-01-01", WED] } });
  await m.updateScheduledTask(t.task_id, { skip_dates: [THU] }, ctx);
  assert.deepEqual((await stored(t.task_id)).skip_dates, [WED, THU]);
});

test("every refusal leaves what is stored as it was", { skip }, async () => {
  const t = await m.createScheduledTask(poll({ skip_dates: [WED] }), ctx);
  const once = await m.createScheduledTask(poll({ days_of_week: undefined, run_on_date: WED }), ctx);
  const many = Array.from({ length: 60 }, (_, i) => plus(NEXT_WED, i));
  const refusals = [
    [t, { skip_dates: ["2027-02-30"] }, /not a real date/],
    [t, { skip_dates: ["1 January"] }, /not a real date/],
    [t, { unskip_dates: ["1 January"] }, /not a real date/],
    [t, { skip_dates: [THU, plus(TODAY, -1)] }, /in the past/],
    [t, { skip_dates: many }, /at most 60/],
    [once, { skip_dates: [WED] }, /only once/],
  ];
  for (const [task, patch, why] of refusals) {
    const before = await stored(task.task_id);
    await assert.rejects(() => m.updateScheduledTask(task.task_id, { hour_local: 15, ...patch }, ctx), why);
    assert.deepEqual(await stored(task.task_id), before);
  }
  const n = await db.collection("scheduledtasks").countDocuments({});
  for (const [o, why] of [
    [{ skip_dates: ["2027-02-30"] }, /not a real date/], [{ skip_dates: [plus(TODAY, -1)] }, /in the past/],
    [{ skip_dates: [WED, ...many] }, /at most 60/], [{ days_of_week: undefined, run_on_date: WED, skip_dates: [WED] }, /only once/],
  ]) await assert.rejects(() => m.createScheduledTask(poll(o), ctx), why);
  assert.equal(await db.collection("scheduledtasks").countDocuments({}), n);
  await m.createScheduledTask(poll({ skip_dates: many }), ctx);   // exactly 60 is fine
});

test("a task stored before this field existed: listed, fired and edited as before", { skip }, async () => {
  const t = await m.createScheduledTask(poll(), ctx);
  await db.collection("scheduledtasks").updateOne({ task_id: t.task_id }, { $unset: { skip_dates: "" } });
  assert.equal((await m.listScheduledTasks(G, ctx))[0].schedule, base);
  assert.equal((await m.fireDueScheduledTasks(deps(), at(WED, 9))).fired, 1);
  await m.updateScheduledTask(t.task_id, { skip_dates: [THU] }, ctx);
  assert.deepEqual((await stored(t.task_id)).skip_dates, [THU]);
});

const inPrivate = () => oai.generateReply("Ana", "da", [{ from: "Ana", text: "da" }], TZ, DM, [{ name: "Office", chatId: G, dailyReplyLimit: 20, timezone: TZ, timezoneConfident: true }]);

test("his tools carry the dates into storage and back, and name one it wouldn't post on", { skip }, async () => {
  script = [["create_scheduled_task", { group_chat_id: G, kind: "poll", question: "Office?", options: ["Yes", "No"], allow_multiple: false, hour_local: 9, days_of_week: [1, 2, 3, 4, 5], timezone: TZ, skip_dates: [WED] }]];
  await inPrivate();
  assert.equal(outputs.at(-1).when, `${base}, except ${WED}`);
  assert.equal("nothing_to_skip_on" in outputs.at(-1), false);
  const id = outputs.at(-1).internal_id_do_not_show;
  script = [["update_scheduled_task", { task_id: id, skip_dates: [THU, SAT] }]];
  await inPrivate();
  assert.equal(outputs.at(-1).when, `${base}, except ${WED}, ${THU}`);
  assert.deepEqual(outputs.at(-1).nothing_to_skip_on, [SAT]);
  assert.deepEqual((await stored(id)).skip_dates, [WED, THU, SAT]);
  script = [["update_scheduled_task", { task_id: id, unskip_dates: [WED] }]];
  await inPrivate();
  assert.deepEqual((await stored(id)).skip_dates, [THU, SAT]);
});

test("creating an every-workday post reminds him of the holiday offer; listing and changing it don't (GEP-329)", { skip }, async () => {
  const args = { group_chat_id: G, kind: "poll", question: "Office?", options: ["Yes", "No"], allow_multiple: false, hour_local: 9, days_of_week: [1, 2, 3, 4, 5], timezone: TZ };
  script = [["create_scheduled_task", args]];
  await inPrivate();
  assert.match(outputs.at(-1).note, /public holidays/);
  const id = outputs.at(-1).internal_id_do_not_show;
  script = [["list_scheduled_tasks", {}]];
  await inPrivate();
  assert.equal("note" in outputs.at(-1)[0], false);
  script = [["update_scheduled_task", { task_id: id, hour_local: 10 }]];
  await inPrivate();
  assert.equal(outputs.at(-1).when, "every workday at 10:00 (Europe/Bucharest)");
  assert.equal("note" in outputs.at(-1), false);
});

test("the holiday lookup answers in the private chat, and stores nothing (GEP-331)", { skip }, async () => {
  const before = await db.collection("scheduledtasks").countDocuments();
  script = [["public_holidays", { country: "RO", days_of_week: [0, 1, 2, 3, 4, 5, 6] }]];
  await inPrivate();
  assert.equal(outputs.at(-1).from, TODAY);
  assert.ok(outputs.at(-1).holidays.some(h => h.date.endsWith("-12-01")));
  script = [["public_holidays", { country: "XX" }]];
  await inPrivate();
  assert.match(outputs.at(-1).error, /on the web/);
  assert.equal(await db.collection("scheduledtasks").countDocuments(), before);
});

test("list_scheduled_posts in the group shows them", { skip }, async () => {
  await m.createScheduledTask(poll({ skip_dates: [WED, SAT] }), ctx);
  script = [["list_scheduled_posts", {}]];
  await oai.generateGroupReply(G, "Office", 2, [], "@gepetel what's scheduled?", 1, true, { timezone: TZ, source: "inferred" }, ANA);
  assert.equal(outputs.at(-1)[0].when, `${base}, except ${WED}`);
});
