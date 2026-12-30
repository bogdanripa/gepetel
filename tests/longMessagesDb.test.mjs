// A long message on its way to the model (GEP-308): webhook in, the running
// app, a stub gateway and a stub model, and what the model was sent. Needs a
// throwaway database — npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const A = "120363308000000001@g.us", B = "120363308000000002@g.us";
const ANA = "40711308308", DAN = "40711308309", BOT = "40750271099", DM = `${ANA}@s.whatsapp.net`;
const CHATS = [A, B, DM];
let m, mongoose, db, appProc, gateway, model, base, output = "", seq = 0, answer = "ok, that is all";
const posts = [], requests = [];

const json = (res, o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const listen = handler => new Promise(resolve => {
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => { body += d; });
    req.on("end", () => handler(req, res, body ? JSON.parse(body) : null));
  }).listen(0, "127.0.0.1", () => resolve(s));
});
const until = async (what, fn, ms = 8_000) => {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}\n${output.slice(-3000)}`);
    await new Promise(r => setTimeout(r, 50));
  }
};
const clean = async () => {
  for (const c of ["messagearchives", "messages", "interactions", "interactionlogs", "dmquotas"]) await db.collection(c).deleteMany({ chatId: { $in: CHATS } });
};

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  await until("the connection", () => mongoose.connection.readyState === 1);
  db = mongoose.connection.db;
  await db.collection("groups").deleteMany({ chatId: { $in: CHATS } });
  await db.collection("groups").insertMany([A, B].map(chatId => ({ chatId, name: "Plan group", botPresent: true, participants: [ANA, DAN, BOT].map(d => `${d}@s.whatsapp.net`), numParticipants: 3, dailyReplyLimit: 1000 })));
  gateway = await listen((req, res, body) => {
    if (req.method === "GET" && req.url.startsWith("/groups/")) return json(res, { name: "Plan group", participants: [ANA, DAN, BOT].map(id => ({ id })), participants_count: 3 });
    if (req.url.endsWith("/messages") && body?.type === "text") posts.push(body);
    json(res, { messages: [{ id: `out-${++seq}` }] });
  });
  model = await listen((req, res, body) => {
    requests.push(body);
    json(res, {
      id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: [{ type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text: answer, annotations: [] }] }],
    });
  });
  const probe = await listen(() => {});
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  appProc = spawn(process.execPath, ["dist/app.js"], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, HOST: "127.0.0.1", PORT: String(port), GEPETEL_DATABASE_URL: TEST_DB,
      WA_PROVIDER: "wa-gateway", WA_GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`, WA_GATEWAY_TOKEN: "t",
      OPENAI_API_KEY: "stub", OPENAI_BASE_URL: `http://127.0.0.1:${model.address().port}`,
    },
  });
  appProc.stdout.on("data", d => { output += d; });
  appProc.stderr.on("data", d => { output += d; });
  await until("the app", () => fetch(`${base}/api/health`).then(r => r.ok, () => false), 30_000);
});
beforeEach(async () => { if (!skip) { answer = "ok, that is all"; await clean(); } });
after(async () => {
  if (skip) return;
  appProc?.kill();
  gateway?.close(); gateway?.closeAllConnections(); model?.close(); model?.closeAllConnections();
  await clean();
  await db.collection("groups").deleteMany({ chatId: { $in: CHATS } });
  await mongoose.disconnect();
});

/** A message arrives and he answers it: every text of the reply's own model request. */
async function answered(body, { chat = A, from = ANA, name = "Ana", id = `in-${++seq}`, context } = {}) {
  const already = requests.length, sent = posts.length;
  const r = await fetch(`${base}/wa`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t", "x-webhook-secret": "t" },
    body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value: {
      contacts: [{ wa_id: from, profile: { name } }],
      messages: [{ id, from, ...(chat === DM ? {} : { group_id: chat }), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body }, ...(context ? { context } : {}) }],
    } }] }] }),
  });
  assert.equal(r.status, 200);
  const req = await until("the reply's request", () => requests.slice(already).find(q => (q?.tools || []).some(t => t.name === "how_do_i")));
  await until("the reply", () => posts.length > sent);
  await until("the reply to be over", () => db.collection("interactions").findOne({ chatId: chat, action: "replied" }).then(async x => x && (await db.collection("messagearchives").findOne({ chatId: chat }, { sort: { createdAt: -1, _id: -1 } }))?.from === "Gepetel"));
  await new Promise(done => setTimeout(done, 100));
  return req.input.map(i => typeof i.content === "string" ? i.content : JSON.stringify(i.content));
}
const PLAN = n => `PLAN-START ${"item ".repeat(Math.floor((n - 20) / 5))}PLAN-END`;
const long = PLAN(5000);
const having = (texts, s) => texts.filter(t => t.includes(s)).length;

for (const [where, chat, call] of [["a group", A, "@gepetel "], ["a 1:1", DM, ""]]) {
  test(`${where}: whole and once on its own turn, and whole on the next`, { skip }, async () => {
    let t = await answered(call + long, { chat });
    assert.equal(having(t, long), 1);
    assert.equal(having(t, "PLAN-START"), 1, "no second, cut copy");
    t = await answered(`${call}yes works`, { chat });
    assert.equal(having(t, long), 1);
    assert.equal(having(t, "yes works"), 1);
    assert.equal(having(t, "not shown to you"), 0);
  });

  test(`${where}: once also when forwarded, or sent as a reply`, { skip }, async () => {
    await answered(`${call}what shall we do`, { chat, id: `q-${chat}` });
    for (const context of [{ forwarded: true }, { id: `q-${chat}` }]) {
      await db.collection("messagearchives").deleteMany({ chatId: chat, text: /PLAN-START/ });
      const t = await answered(call + long, { chat, context });
      assert.equal(having(t, long), 1);
      assert.equal(having(t, "PLAN-START"), 1);
      assert.match(t.find(x => x.includes(long)), context.forwarded ? /\[forwarded\]/ : /\[replying to Ana: /);
    }
  });
}

test("over 20,000: his turn sees what is kept, and the note about the rest", { skip }, async () => {
  const t = await answered(`@gepetel ${"z".repeat(25_000 - 9)}`);
  const it = t.filter(x => x.includes("zzz"));
  assert.equal(it.length, 1);
  assert.match(it[0], /z \[… 5000 more characters not shown to you\]$/);
});

test("someone else quoting it gets it whole, past the last ten; unquoted it is cut and says so; from another chat, nothing", { skip }, async () => {
  await m.archiveMessage(A, "plan", "Ana", long);
  for (let i = 0; i < 12; i++) await m.archiveMessage(A, `f${i}`, "Dan", `line ${i}`);
  const dan = { from: DAN, name: "Dan" };
  let t = await answered("@gepetel track this", { ...dan, context: { id: "plan" } });
  assert.equal(having(t, long), 1);
  t = await answered("@gepetel and what do you think", dan);
  assert.equal(having(t, long), 0);
  assert.equal(having(t, ` [… ${long.length - 500} more characters not shown to you]`), 1);
  t = await answered("@gepetel track this", { ...dan, chat: B, context: { id: "plan" } });
  assert.equal(having(t, "PLAN-END"), 0);
});

for (const [where, chat, call] of [["a group", A, "@gepetel "], ["a 1:1", DM, ""]]) {
  test(`${where}: their own list, 20 messages back, reaches him whole; the 51st message isn't there (GEP-403)`, { skip }, async () => {
    const list = PLAN(1550);
    await m.archiveMessage(chat, "gone", "Ana", `TOO-OLD ${PLAN(1550)}`);
    for (let i = 0; i < 28; i++) await m.archiveMessage(chat, `e${i}`, "Ana", `earlier ${i}`);
    await m.archiveMessage(chat, "list", "Ana", list);
    // In a 1:1 the others are Gepetel's lines.
    for (let i = 0; i < 20; i++) await m.archiveMessage(chat, `f${i}`, i % 3 ? (chat === DM ? "Gepetel" : "Dan") : "Ana", `line ${i}`);
    const t = await answered(`${call}make that short points`, { chat });
    assert.equal(having(t, list), 1);
    assert.equal(having(t, "TOO-OLD"), 0);
    assert.equal(having(t, "earlier 0"), 1, "the oldest of the 50");
    assert.equal(having(t, "not shown to you"), 0);
  });
}

test("a reply is archived with the id it quotes, and any other message without one", { skip }, async () => {
  await answered("@gepetel me too", { id: "in-reply", context: { id: "x" } });
  await answered("@gepetel hello", { id: "in-plain" });
  const row = messageId => db.collection("messagearchives").findOne({ chatId: A, messageId });
  assert.equal((await row("in-reply")).quotedId, "x");
  assert.ok(!("quotedId" in await row("in-plain")));
});

test("the mark in his answer is not sent, nor kept", { skip }, async () => {
  answer = "Done up to the sixth. [… 2000 more characters not shown to you]";
  await answered("@gepetel hello");
  assert.equal(posts.at(-1).text.body, "Done up to the sixth.");
  assert.equal(await db.collection("messagearchives").countDocuments({ chatId: A, text: /not shown/ }), 0);
});

test("every other reader of the archive gets no more of a long message than before", { skip }, async () => {
  const start = new Date(Date.now() - 60_000);
  await db.collection("groups").updateOne({ chatId: A }, { $set: { participants: [`${ANA}@s.whatsapp.net`] } });
  await m.archiveMessage(A, "r1", "Ana", "y".repeat(20_000));
  assert.equal((await m.groupMessagesSince(A, start, DM)).messages[0].text.length, 1500);
  assert.equal((await m.getMessagesSince(A, start)).messages[0].text.length, 200);
  assert.ok((await m.recentGroupTalk(A, "Dan")).length < 230);
  const { default: u } = await import("../dist/util.js");
  assert.equal((await m.getRecentMessages(A, 25))[0].text, `${"y".repeat(3000)} ${u.cutMark(17_000)}`);
  assert.ok(u.formatQuotedContext(await m.getArchivedMessage("r1"), "ok").length < 220);
  // The line a follow-up is written from: whole, as the archive kept it before.
  const noon = new Date(Date.now() + 86_400_000);
  noon.setUTCHours(10, 0, 0, 0);
  await m.archiveMessage(DM, "r2", "Ana", "w".repeat(20_000));
  await db.collection("followups").deleteMany({ chat_id: DM });
  await db.collection("followups").insertOne({ chat_id: DM, about: "x", due_at: new Date(), created_at: start, sent_at: null, answered: false });
  const due = (await m.claimDueFollowUps(noon)).find(x => x.chatId === DM);
  await db.collection("followups").deleteMany({ chat_id: DM });
  assert.equal(due.lastLine.length, 4000);
  assert.ok(due.since.every(l => l.length <= 310));
});

test("a 1:1: an empty answer sends no text and archives nothing, logs one error, and the turn ends as usual (GEP-397, GEP-400)", { skip }, async () => {
  const sent = posts.length, logged = output.length;
  answer = "";
  const r = await fetch(`${base}/wa`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t", "x-webhook-secret": "t" },
    body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value: {
      contacts: [{ wa_id: ANA, profile: { name: "Ana" } }],
      messages: [{ id: `in-${++seq}`, from: ANA, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "thanks" } }],
    } }] }] }),
  });
  assert.equal(r.status, 200);
  assert.equal((await until("the turn to be over", () => db.collection("interactions").findOne({ chatId: DM, action: "replied" }))).reply, "");
  await new Promise(done => setTimeout(done, 200));
  assert.equal(posts.length, sent);
  assert.equal(await db.collection("messagearchives").countDocuments({ chatId: DM, from: "Gepetel" }), 0);
  assert.doesNotMatch(output.slice(logged), /send.*fail|failed to send/i);
  const errors = output.slice(logged).split("\n").filter(l => l.includes("Empty answer"));
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(DM) && !errors[0].includes("thanks"), "the chat, never what was said");
});
