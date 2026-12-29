// The quiet pass over a kept sheet against the real records: claims, the mark,
// the ceiling and the wall. The model is a stub, Google is in memory. Needs a
// throwaway database — npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
import { fakeGoogle } from "./helpers/fakeGoogle.mjs";
const TEST_DB = testDbUrl();
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const A = "120363375000000001@g.us", B = "120363375000000002@g.us", HOUR = 3_600_000;
let mongoose, db, S, P, m, usage, wall, g, asked, reply, now;

const clean = async () => {
  for (const [c, k] of [["groupsheets", "chat_id"], ["sheetholds", "chat_id"], ["groups", "chatId"], ["messagearchives", "chatId"], ["interactions", "chatId"], ["llmcalls", "chatId"]]) await db.collection(c).deleteMany({ [k]: { $in: [A, B] } });
  await db.collection("creditoutages").deleteMany({});
};
before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB; process.env.OPENAI_API_KEY ||= "test-key-not-used";
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  await mongoose.connection.asPromise();
  db = mongoose.connection.db;
  S = await import("../dist/groupSheets.js"); P = await import("../dist/sheetPass.js");
  usage = (await import("../dist/llmUsage.js")).default; wall = (await import("../dist/wall.js")).default;
});
after(async () => { if (!skip) { await clean(); await mongoose.disconnect(); } });
beforeEach(async () => {
  if (skip) return;
  await clean();
  g = fakeGoogle(); asked = []; now = new Date();
  reply = input => ({ set_cells: [], add_rows: said(input).map(x => ({ cells: [x.text, x.from], message: x.n })) });
});
const shown = input => input.split("[The messages]\n")[1].split("\n").map(l => JSON.parse(l));
const said = input => shown(input).filter(x => x.n);
/** Everything real but Google, the model and the clock. */
const deps = () => ({ ...P.live, now: () => now, signedIn: async () => true, log() {}, error() {},
  google: S.googleWith(g.fetch, async () => "at-1", async () => "bot@example.com"), ask: async i => { asked.push(i); return reply(i); } });
const sheet = async (chat, id, rec = {}) => {
  g.files[id] = { title: id, tab: "List", tabId: 0, rows: [["Ce", "Cine"]], role: "reader", rowCount: 1000 };
  await db.collection("groupsheets").insertOne({ chat_id: chat, sheet_id: id, title: id, access: "view", account: "x", keep: true, created_at: new Date(+now - 48 * HOUR), kept_change_at: now, ...rec });
};
const rec = id => db.collection("groupsheets").findOne({ sheet_id: id });
let seq = 0;
const posted = (chat, from, text, at = new Date(+now - HOUR)) => ({ messageId: `sp-${++seq}`, chatId: chat, from, text, createdAt: at });
const post = (...x) => db.collection("messagearchives").insertMany(x);

test("posted before the setting was on, by people only, in this group only", { skip }, async () => {
  await sheet(A, "SA");
  await post(posted(A, "Ana", "vin"), posted(A, "Gepetel", "am notat"), posted(A, "Dan", "[reacted with 👍 to a message: \"x\"]"), posted(B, "Radu", "secret"), posted(A, "Dan", "vechi", new Date(+now - 72 * HOUR)));
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  assert.deepEqual(g.files.SA.rows, [["Ce", "Cine"], ["vin", "Ana"]]);
  const r = await rec("SA"), log = await db.collection("interactions").find({ chatId: A }).toArray();
  assert.ok(r.read_id && r.rows_at && r.pass_at && !("tries" in r));
  assert.deepEqual(log.map(x => x.action), ["sheet-pass"]);
  assert.equal(await db.collection("messagearchives").countDocuments({ chatId: A, from: "Gepetel" }), 1, "nothing said in the group");
  now = new Date(+now + 5 * HOUR); g.calls.length = 0;
  assert.deepEqual(await P.sweep(deps()), ["nothing new"]);
  assert.deepEqual([g.calls.length, asked.length, +(await rec("SA")).pass_at], [0, 1, +r.pass_at]);
});

test("450 messages: all read, in order, over three passes, also within one millisecond", { skip }, async () => {
  await sheet(A, "SA");
  await post(...Array.from({ length: 450 }, (_, i) => posted(A, "Ana", `lucru ${i}`, new Date(+now - HOUR + Math.floor(i / 300)))));
  for (let i = 0; i < 4; i++) { await P.sweep(deps()); now = new Date(+now + 4 * HOUR + 1); }
  assert.deepEqual(asked.map(x => said(x).length), [200, 200, 50]);
  assert.deepEqual(g.files.SA.rows.slice(1).map(r => r[0]), Array.from({ length: 450 }, (_, i) => `lucru ${i}`));
});

test("two processes at once, and one started again: never two passes over the same messages", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  const out = (await Promise.all([1, 2, 3, 4].map(() => P.sweep(deps())))).flat();
  assert.equal(out.filter(x => x === "changed").length, 1, String(out));
  assert.equal(asked.length, 1);
  await post(posted(A, "Dan", "pâine")); now = new Date(+now + 3 * HOUR);
  assert.deepEqual(await P.sweep(deps()), [], "the 4 hours are in the record, not in the process");
});

test("two processes at once on a later pass: only one takes it, though the mark is where it was", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  now = new Date(+now + 5 * HOUR); await post(posted(A, "Dan", "pâine"));
  assert.ok((await rec("SA")).read_at);
  // Both have read the record before either claims it.
  let here = 0, go; const both = new Promise(r => { go = r; });
  const d = () => ({ ...deps(), store: { ...P.store, claim: async (...x) => { if (++here === 2) go(); await both; return P.store.claim(...x); } } });
  const out = (await Promise.all([P.sweep(d()), P.sweep(d())])).flat();
  assert.deepEqual([out.sort(), here, asked.length], [["changed", "taken"], 2, 2]);
  assert.deepEqual(g.files.SA.rows.slice(1), [["vin", "Ana"], ["pâine", "Dan"]]);
});

test("killed after the claim: read again 4 hours later, with the try counted", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  const [r] = await P.store.kept(), [line] = await P.store.after(A, new Date(0), null, now);
  const claimed = await P.store.claim(r, line.at, line, now);
  assert.equal(claimed.tries, 1);
  assert.equal(await P.store.claim(r, line.at, line, now), null);
  assert.deepEqual(await P.sweep(deps()), []);
  now = new Date(+now + 4 * HOUR + 1);
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
});

test("turned off and on again under a running pass: the old pass moves nothing", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  const was = reply;
  reply = async i => { await db.collection("groupsheets").updateOne({ sheet_id: "SA" }, { $unset: { pass_at: 1, tries: 1 }, $set: { read_at: new Date(+now - 2 * HOUR) } }); return was(i); };
  assert.deepEqual(await P.sweep(deps()), ["stopped"]);
  assert.equal(g.files.SA.rows.length, 1);
  reply = was;
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
});

test("a held sheet, a group he left, an open outage: no pass", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  await S.hold(A, true); assert.deepEqual(await P.sweep(deps()), ["skipped"]); await S.hold(A, false);
  await db.collection("groups").insertOne({ chatId: A, name: "G", botPresent: false }); assert.deepEqual(await P.sweep(deps()), ["skipped"]);
  await db.collection("groups").updateOne({ chatId: A }, { $set: { botPresent: true } });
  await db.collection("creditoutages").insertOne({ _id: "openai", open: true }); assert.deepEqual(await P.sweep(deps()), ["skipped"]);
  await db.collection("creditoutages").deleteMany({});
  assert.deepEqual([asked.length, g.calls.length], [0, 0]);
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
});

test("the ceiling counts the passes' own rows of the last 24 hours, and nobody else's", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  const row = (usd, x = {}) => ({ at: new Date(+now - HOUR), site: P.SITE, source: "relay", chatId: B, usd, ...x });
  await db.collection("llmcalls").insertMany([row(5, { site: "oai:generateReply" }), row(5, { source: "replay" }), row(5, { at: new Date(+now - 25 * HOUR) }), row(0.3), row(0.19)]);
  assert.ok(Math.abs(await P.store.spent(new Date(+now - 24 * HOUR)) - 0.49) < 1e-9);
  assert.deepEqual(await P.sweep(deps()), []);
  assert.deepEqual([asked.length, (await rec("SA")).pass_at], [0, undefined]);
  await db.collection("llmcalls").deleteMany({ usd: 0.19 });
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
});

test("a call made in a pass is counted as one, on its group", { skip }, async () => {
  await sheet(A, "SA"); await post(posted(A, "Ana", "vin"));
  const was = reply;
  reply = i => { usage.record("gpt-6-luna", { id: "r1", usage: { input_tokens: 1_000_000, output_tokens: 0 } }); return was(i); };
  await P.sweep(deps()); await usage.flush();
  const rows = await db.collection("llmcalls").find({ chatId: A }).toArray();
  assert.deepEqual(rows.map(r => [r.site, r.source]), [[P.SITE, "relay"]]);
  assert.ok(await P.store.spent(new Date(+now - HOUR)) > 0);
});

test("from inside a pass another group's sheet and messages can't be read", { skip }, async () => {
  await sheet(A, "SA"); await sheet(B, "SB"); await post(posted(A, "Ana", "vin"), posted(B, "Radu", "secret"));
  const was = reply, tried = [];
  reply = async i => {
    const here = wall.currentGroup(), other = here === A ? B : A;
    for (const f of [() => P.store.after(other, new Date(0), null, now), () => P.store.get({ chat_id: other, sheet_id: other === A ? "SA" : "SB" }), () => P.store.kept()]) tried.push(await f().then(() => "read", () => "refused"));
    return was(i);
  };
  assert.deepEqual(await P.sweep(deps()), ["changed", "changed"]);
  assert.deepEqual([...new Set(tried)], ["refused"]);
  assert.deepEqual([g.files.SA.rows[1], g.files.SB.rows[1]], [["vin", "Ana"], ["secret", "Radu"]]);
});

test("turned on in a chat: the first pass takes what was posted before anyone asked, and later ones follow", { skip }, async () => {
  const made = new Date(+now - 48 * HOUR), mark = new mongoose.Types.ObjectId("ffffffffffffffffffffffff");
  await sheet(A, "SA", { keep: false, rows_at: new Date(+now - 5 * HOUR), read_at: made, read_id: mark, pass_at: new Date(+now - HOUR), tries: 2, tries_to_at: made });
  await post(posted(A, "Ana", "vin", new Date(+now - 5 * HOUR)), posted(A, "Dan", "apa", new Date(+now - 6 * HOUR)));
  assert.deepEqual(await P.sweep(deps()), [], "off: no pass");
  const run = args => S.run(A, "update_sheet", args, state, { ...S.live, google: deps().google, log() {} });
  let state = S.newState();
  assert.equal((await run({ add_rows: [["bere", "Radu"]], keep_current: true })).kept_up_to_date, true);
  const r = await rec("SA");
  assert.deepEqual([r.keep, "read_id" in r, "pass_at" in r, "tries" in r, "tries_to_at" in r, +r.read_at], [true, false, false, false, false, +now - 5 * HOUR]);
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  assert.deepEqual(g.files.SA.rows, [["Ce", "Cine"], ["bere", "Radu"], ["vin", "Ana"]], "also the message of that very moment");
  // On again when it is on: the mark, its message and the 4 hours stay.
  const after = await rec("SA");
  assert.equal((await run({ keep_current: true })).kept_up_to_date, true);
  assert.deepEqual(await rec("SA"), after);
  assert.equal((await run({ keep_current: false })).kept_up_to_date, false);
  await post(posted(A, "Ana", "paine", new Date(+now + HOUR))); now = new Date(+now + 5 * HOUR);
  assert.deepEqual(await P.sweep(deps()), []);
});

const back = min => new Date(+now - min * 60_000);
test("what the model sees around the new messages: his posts among them, 10 lines before within a day, no reactions, this chat only", { skip }, async () => {
  await sheet(A, "SA", { read_at: back(100) });
  await post(
    posted(A, "Ana", "prea vechi", back(60 + 25 * 60)), posted(A, "Dan", "a doua zi", back(60 + 23 * 60)),
    ...Array.from({ length: 9 }, (_, i) => posted(A, i % 2 ? "Dan" : "Gepetel", `inainte ${i}`, back(120 - i))),
    posted(A, "Gepetel", "[reacted 👍 to Ana message]", back(105)), posted(A, "Dan", '[reacted with 👍 to a message: "x"]', back(104)),
    posted(B, "Gepetel", "secret", back(103)), posted(B, "Gepetel", "secret", back(50)),
    posted(A, "Ana", "vin", back(60)), posted(A, "Gepetel", "cine aduce apa?\n\n— via @Ana", back(50)), posted(A, "Gepetel", "[reacted 👍 to Ana message]", back(45)), posted(A, "Dan", "eu", back(40)), posted(A, "Gepetel", "dupa", back(30)));
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  assert.deepEqual(shown(asked[0]).map(x => x.n ? `${x.n} ${x.text}` : x.text), ["a doua zi", ...Array.from({ length: 9 }, (_, i) => `inainte ${i}`), "1 vin", "cine aduce apa?\n\n— via @Ana", "2 eu"]);
  assert.ok(shown(asked[0]).every(x => !!x.n !== !!x.context));
  assert.deepEqual(g.files.SA.rows, [["Ce", "Cine"], ["vin", "Ana"], ["eu", "Dan"]]);
  // No more than 10, the nearest ones; and what was read before is context now.
  await post(posted(A, "Ana", "gheata", back(-60))); now = new Date(+now + 5 * HOUR);
  await P.sweep(deps());
  const next = shown(asked[1]);
  assert.deepEqual([next.length, next.at(-2).text, next.at(-1).n], [11, "dupa", 1]);
});

test("lines before the first new message: only from the 24 hours before it, also when there are fewer than 10", { skip }, async () => {
  await sheet(A, "SA", { read_at: back(100) });
  const day = 24 * 60;
  await post(posted(A, "Dan", "prea vechi", back(60 + day + 1)), posted(A, "Dan", "la limita", back(60 + day - 1)), posted(A, "Ana", "vin", back(60)));
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  assert.deepEqual(shown(asked[0]).map(x => x.text), ["la limita", "vin"]);
});

test("the same millisecond: his post stays where it was written", { skip }, async () => {
  await sheet(A, "SA", { read_at: back(100) });
  await post(...["q0", "m1", "q1", "m2", "q2"].map(t => posted(A, t[0] === "q" ? "Gepetel" : "Ana", t, back(60))));
  await P.sweep(deps());
  assert.deepEqual(shown(asked[0]).map(x => x.text), ["q0", "m1", "q1", "m2"]);
});

test("a reply carries what it quotes, however old; gone or from another chat, it goes in without", { skip }, async () => {
  await sheet(A, "SA", { read_at: back(100) });
  const old = posted(A, "Gepetel", "cine aduce spumantul?", back(9 * 24 * 60)), theirs = posted(A, "Ana", "x".repeat(900), back(8 * 24 * 60)), other = posted(B, "Radu", "secret", back(70));
  await post(old, theirs, other);
  for (const [i, q] of [old.messageId, theirs.messageId, other.messageId, "gone", undefined].entries()) await m.archiveMessage(A, `sp-reply-${i}`, "Irina", `raspuns ${i}`, q);
  now = new Date(+now + HOUR);
  assert.deepEqual(await P.sweep(deps()), ["changed"]);
  const got = shown(asked[0]);
  assert.deepEqual(got.map(x => x.replies_to?.from), ["Gepetel", "Ana", undefined, undefined, undefined]);
  assert.equal(got[0].replies_to.text, "cine aduce spumantul?");
  assert.match(got[1].replies_to.text, /^x{500} \[… 400 more characters/);
  assert.ok(!asked[0].includes("secret"));
  assert.equal(g.files.SA.rows.length, 6);
});

test("very long posts, and many of them, stay within the limits", { skip }, async () => {
  await sheet(A, "SA", { read_at: back(100) });
  await post(posted(A, "Ana", "vin", back(90)), ...Array.from({ length: 80 }, (_, i) => posted(A, "Gepetel", `${i} ${"y".repeat(3000)}`, back(80 - i / 10))), posted(A, "Dan", "apa", back(60)));
  await P.sweep(deps());
  const c = shown(asked[0]).filter(x => x.context);
  assert.ok(c.every(x => x.text.length <= 501) && c.length === 29 && c.at(-1).text.startsWith("79 "), String(c.length));
});

test("from inside a pass another group's context can't be read", { skip }, async () => {
  await post(posted(B, "Gepetel", "secret", back(70)));
  const line = { id: new mongoose.Types.ObjectId(), at: back(60), from: "x", text: "x" };
  await assert.rejects(wall.inGroup(A, () => P.store.around(B, line, line)));
});

test("the quoted id is stored only on a reply, and a live reply's window doesn't change with it", { skip }, async () => {
  await m.archiveMessage(A, "sp-w1", "Ana", "cine vine?");
  await m.archiveMessage(A, "sp-w2", "Dan", "eu");
  const was = await m.getRecentMessages(A, 50, { answering: ["Dan"], currentId: "sp-w2", quotedId: "sp-w1" });
  assert.ok(!("quotedId" in await db.collection("messagearchives").findOne({ messageId: "sp-w2" })));
  await m.archiveMessage(A, "sp-w2", "Dan", "eu", "sp-w1");
  assert.equal((await db.collection("messagearchives").findOne({ messageId: "sp-w2" })).quotedId, "sp-w1");
  assert.deepEqual(await m.getRecentMessages(A, 50, { answering: ["Dan"], currentId: "sp-w2", quotedId: "sp-w1" }), was);
});
