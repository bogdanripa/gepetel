// Every call as a row, and the page's numbers, against a real database
// (llmUsage.ts, usageReport.ts).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl();
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let usage, reports, wall, mongoose;
const PERSON = "40799999981@s.whatsapp.net", GROUP = "120363999999999981@g.us";

before(async () => {
  if (skip) return;
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  usage = (await import("../dist/llmUsage.js")).default;
  reports = (await import("../dist/usageReport.js")).default;
  wall = await import("../dist/wall.js");
  wall.install();   // mongo.ts does this in the relay
});
const wipe = async () => { for (const c of ["llmcalls", "llmusages"]) await mongoose.connection.collection(c).deleteMany({}); };
beforeEach(async () => { if (!skip) await wipe(); });
after(async () => { if (!skip) { await wipe(); await mongoose.disconnect(); } });

const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
const client = (result, fail) => usage.meter({ responses: { create: async () => { if (fail) throw fail; return result; } } });
const REPLY = { id: "resp_1", usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 3_000, cache_write_tokens_details: { ttl_30m_tokens: 3_000 } }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 50 } }, output: [{ type: "web_search_call", action: { type: "search" } }] };
// sol: 1,000 fresh at 5, 6,000 cached at 0.5, 3,000 written at 6.25, 200 out at 30, one search.
const REPLY_USD = (1_000 * 5 + 6_000 * 0.5 + 3_000 * 6.25 + 200 * 30) / 1e6 + 0.01;

test("a call is a row: what, for whom, the counts as returned, and the dollars", { skip }, async () => {
  async function answerInGroup() { return client(REPLY).responses.create({ model: "gpt-5.6-sol" }); }
  await quiet(() => usage.inChat(PERSON, answerInGroup));
  await usage.flush();
  const rows = await mongoose.connection.collection("llmcalls").find({}).toArray();
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.deepEqual([r.api, r.model, r.site, r.chatId, r.source, r.ok, r.ref], ["responses", "gpt-5.6-sol", "llmUsageDb.test:answerInGroup", PERSON, "relay", true, "resp_1"]);
  assert.deepEqual(r.items, { text_in: 1_000, text_cached: 6_000, write_30m: 3_000, text_out: 200, searches: 1 });
  assert.deepEqual([r.input, r.output, r.reasoning, r.unpriced], [10_000, 200, 50, false]);
  assert.ok(Math.abs(r.usd - REPLY_USD) < 1e-9);
  // The day's totals carry the same dollars.
  const day = await mongoose.connection.collection("llmusages").findOne({ model: "gpt-5.6-sol" });
  assert.deepEqual([day.calls, day.input, day.cached, day.output], [1, 10_000, 6_000, 200]);
  assert.ok(Math.abs(day.usd - REPLY_USD) < 1e-9);
});

test("a call that failed is a row with its error, and is not in the day's totals", { skip }, async () => {
  const broke = Object.assign(new Error("You have no credits remaining"), { status: 429, code: "credit_balance_exhausted" });
  await quiet(() => assert.rejects(() => client(null, broke).responses.create({ model: "gpt-5.6-sol" })));
  await usage.flush();
  const r = await mongoose.connection.collection("llmcalls").findOne({});
  assert.deepEqual([r.ok, r.error, r.usd], [false, "429 credit_balance_exhausted", 0]);
  assert.equal(await mongoose.connection.collection("llmusages").countDocuments({}), 0);
});

test("inside a group a call is counted on the group, and nobody else's rows can be read from there", { skip }, async () => {
  await quiet(() => wall.inGroup(GROUP, () => client(REPLY).responses.create({ model: "gpt-5.6-sol" })));
  await usage.flush();
  assert.equal((await usage.LlmCall.findOne({}).lean()).chatId, GROUP);
  // Its own rows are its own; a private chat's are out of reach, asked for or swept up.
  assert.equal((await wall.inGroup(GROUP, () => usage.LlmCall.find({}).lean().exec())).length, 1);
  await assert.rejects(() => wall.inGroup(GROUP, () => usage.LlmCall.find({ chatId: PERSON }).lean().exec()));
  await quiet(() => usage.inChat(PERSON, () => client(REPLY).responses.create({ model: "gpt-5.6-luna" })));
  await usage.flush();
  await assert.rejects(() => wall.inGroup(GROUP, () => usage.LlmCall.find({}).lean().exec()));
  assert.equal((await usage.LlmCall.find({}).lean()).length, 2);
});

test("the page's numbers: by day, model, purpose, chat and source, with the latest calls", { skip }, async () => {
  const now = new Date("2026-12-17T10:00:00Z");
  const row = (at, model, items, f = {}) => usage.callOf(model, items, { at: new Date(at), ...f });
  await quiet(() => {
    usage.write(row("2026-12-17T09:00:00Z", "gpt-5.6-sol", { text_in: 100_000, text_out: 1_000 }, { site: "oai:generateGroupReply", chatId: GROUP }));     // $0.53
    usage.write(row("2026-12-17T08:00:00Z", "gpt-5.6-luna", { text_in: 100_000 }, { site: "pulse:look", chatId: PERSON }));                                 // $0.02
    usage.write(row("2026-12-16T08:00:00Z", "gpt-5.6-luna", { text_in: 200_000 }, { site: "pulse:look", chatId: PERSON }));                                 // $0.04
    usage.write(row("2026-12-16T07:00:00Z", "gpt-5.6-luna", { text_in: 50_000 }, { site: "replay:reply", source: "replay" }));                             // $0.01
    usage.write(row("2026-12-16T06:00:00Z", "gpt-5.6-luna", {}, { site: "pulse:look", chatId: PERSON, error: "429 credit_balance_exhausted" }));
    usage.write(row("2026-12-16T05:00:00Z", "brand-new-model", { text_in: 10 }, { site: "oai:generateReply", chatId: PERSON }));
    usage.write(row("2026-12-10T08:00:00Z", "gpt-5.6-sol", { text_in: 1_000_000 }, { site: "oai:generateGroupReply", chatId: GROUP }));                    // before the window
  });
  await usage.flush();
  const r = await reports.report(2, now);
  const cents = x => Math.round(x * 100);
  assert.deepEqual([r.total.calls, cents(r.total.usd), r.total.failed, r.total.unpriced], [6, 60, 1, 1]);
  assert.deepEqual(r.byDay.map(d => [d.key, d.calls, cents(d.usd)]), [["2026-12-17", 2, 55], ["2026-12-16", 4, 5]]);
  assert.deepEqual(r.byModel.map(d => d.key), ["responses · gpt-5.6-sol", "responses · gpt-5.6-luna", "responses · brand-new-model"]);
  assert.deepEqual(r.bySite.map(d => [d.key, d.calls, cents(d.usd)]).slice(0, 2), [["oai:generateGroupReply", 1, 53], ["pulse:look", 3, 6]]);
  assert.deepEqual(r.byChat.map(d => [d.key, cents(d.usd)]), [[GROUP, 53], [PERSON, 6], ["", 1]]);
  assert.deepEqual(r.bySource.map(d => [d.key, d.calls]), [["relay", 5], ["replay", 1]]);
  assert.equal(r.recent.length, 6);
  assert.equal(r.recent[0].site, "oai:generateGroupReply");
  // A week back takes the older one in.
  assert.equal((await reports.report(8, now)).total.calls, 7);
  // Rendered, it carries the total.
  assert.match(reports.render(r, { [GROUP]: "Hiking (group …9981)" }), /<b>\$0\.600<\/b> over 6 calls, 1 of them failed/);
});

test("what one reply costs: all its rounds, over the messages answered, a silent one included", { skip }, async () => {
  const at = new Date(), day = at.toISOString().slice(0, 10);
  const row = (site, usd, source = "relay") => ({ at, api: "responses", model: "gpt-6-luna", site, source, ok: true, usd });
  await mongoose.connection.collection("llmcalls").insertMany([
    row("oai:groupReplyBehindWall", 0.002), row("oai:groupReplyBehindWall", 0.001), row("oai:groupReplyBehindWall", 0.001),
    row("oai:groupReplyBehindWall", 9, "replay"), row("oai:generateReply", 0.5),
  ]);
  const log = mongoose.connection.collection("interactions"), mine = { chatId: GROUP };
  await log.deleteMany({});   // the other suites' replies of today would count too
  try {
    await log.insertMany([
      { ...mine, isGroup: true, author: "Ana", action: "replied", createdAt: at }, { ...mine, isGroup: true, author: "Dan", action: "silent:no-answer", createdAt: at },
      { ...mine, isGroup: true, author: "Dan", action: "silent:not-addressed", createdAt: at }, { ...mine, isGroup: true, author: "(api)", action: "replied", createdAt: at },
    ]);
    const r = await reports.report(1);
    assert.deepEqual(r.perReply.map(x => [x.day, x.kind, x.replies, Number(x.each.toFixed(6))]), [[day, "group", 2, 0.002]], "a private day with no logged reply has no figure");
    assert.match(reports.render(r), /Cost of one reply/);
  } finally { await log.deleteMany(mine); }
});
