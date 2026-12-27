// The $2 a day all agents share (GEP-361), counted from the rows in llmcalls.
// The clients are fakes: nothing here reaches OpenAI.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl();
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
process.env.OPENAI_API_KEY ||= "test-key-unused";
delete process.env.OPENAI_TEST_API_KEY;
let usage, b, mongoose, db;

const wipe = async () => { for (const c of ["llmcalls", "llmusages", "replaybudget", "creditoutages"]) await db.collection(c).deleteMany({}); };
before(async () => {
  if (skip) return;
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  db = mongoose.connection.db;
  usage = (await import("../dist/llmUsage.js")).default;
  b = await import("../dist/agentBudget.js");
});
beforeEach(async () => { if (!skip) await wipe(); });
after(async () => { if (!skip) { await wipe(); await mongoose.disconnect(); } });

const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };
const spentBy = (source, usd, hoursAgo = 1) => db.collection("llmcalls").insertOne({ source, usd, at: new Date(Date.now() - hoursAgo * 3600_000) });
/** A client whose every call costs 50 cents: 100,000 tokens in at $5 a million. */
const HALF = { id: "r", output: [], usage: { input_tokens: 100_000, output_tokens: 0 } };
const fake = () => { const f = { sent: 0 }; f.client = usage.meter({ responses: { create: async () => { f.sent++; await new Promise(r => setTimeout(r, 5)); return HALF; } } }); return f; };
const ask = f => f.client.responses.create({ model: "gpt-5.6-sol" });
const plan = (o = {}) => ({ name: "trial", plannedUsd: 0.5, models: ["gpt-5.6-sol"], confirmed: false, ...o });
const refused = rx => e => { assert.ok(e instanceof b.Refused, e.stack); assert.match(e.message, rx); return true; };

test("replays and scripts share the total; real chats and yesterday's runs are not in it", { skip }, async () => {
  await spentBy("relay", 50); await spentBy("replay", 1, 25);
  await spentBy("replay", 0.9); await spentBy("script", 0.8);
  assert.ok(Math.abs(await b.agentSpending() - 1.7) < 1e-9);
  for (const source of ["replay", "script"]) await assert.rejects(b.guarded(plan({ source }), async () => assert.fail("ran")), refused(/spent \$1\.70/));
  const f = fake();
  await quiet(() => b.guarded(plan({ plannedUsd: 0.3 }), () => ask(f)));
  assert.equal(f.sent, 1);
});

test("a run stops before the next call once the total passes $2", { skip }, async () => {
  await spentBy("replay", 0.9);
  const f = fake();
  await assert.rejects(quiet(() => b.guarded(plan(), async () => { for (let i = 0; i < 10; i++) await ask(f); })), refused(/stopped: agents have spent \$2\.40/));
  assert.equal(f.sent, 3);   // 0.90, 1.40, 1.90 were under it
  await assert.rejects(b.guarded(plan({ source: "replay", plannedUsd: 0.01 }), async () => {}), refused(/spent \$2\.40/));
});

test("calls fired all at once are held to a few in the air, and stop too", { skip }, async () => {
  const f = fake();
  await assert.rejects(quiet(() => b.guarded(plan({ source: "replay" }), () => Promise.all(Array.from({ length: 40 }, () => ask(f).catch(() => {}))))), refused(/stopped/));
  assert.ok(f.sent >= 4 && f.sent <= 4 + b.AT_ONCE - 1, `${f.sent} calls`);
});

test("the owner's yes lets it past $2", { skip }, async () => {
  await spentBy("script", 1.9);
  const f = fake();
  await quiet(() => b.guarded(plan({ confirmed: true }), async () => { await ask(f); await ask(f); }));
  assert.equal(f.sent, 2);
});

test("a script's calls are rows under its name, sessions recorded by hand too, and they count", { skip }, async () => {
  const f = fake();
  await quiet(() => b.guarded(plan({ name: "GEP-1 trial", models: ["gpt-5.6-sol", "gpt-live-1.2"] }), async ({ check }) => {
    await ask(f);
    await check("gpt-live-1.2");
    usage.recordMinutes("gpt-live-1.2", 60);
  }));
  const rows = await db.collection("llmcalls").find({}).sort({ usd: 1 }).toArray();
  assert.deepEqual(rows.map(r => [r.source, r.site, r.api, r.usd]), [["script", "script:GEP-1 trial", "live", 0.05], ["script", "script:GEP-1 trial", "responses", 0.5]]);
  assert.ok(Math.abs(await b.agentSpending() - 0.55) < 1e-9);
});

test("one agent run at a time, and the next may start when it ends, even badly", { skip }, async () => {
  await assert.rejects(quiet(() => b.guarded(plan({ name: "first" }), async () => {
    await assert.rejects(b.guarded(plan({ source: "replay", name: "second" }), async () => assert.fail("ran")), refused(/another agent run has the budget \(first/));
    throw new Error("a bug in the script");
  })), /a bug in the script/);
  assert.equal(await quiet(() => b.guarded(plan({ name: "third" }), async () => "ran")), "ran");
});

test("a run whose lock was taken over makes no more calls", { skip }, async () => {
  const f = fake();
  await assert.rejects(quiet(() => b.guarded(plan(), async () => {
    await ask(f);
    await db.collection("replaybudget").updateOne({ _id: "lock" }, { $set: { by: "someone else" } });
    await ask(f);
  })), refused(/took over/));
  assert.equal(f.sent, 1);
});

test("an unpriced model refuses the run and leaves the lock free", { skip }, async () => {
  await assert.rejects(b.guarded(plan({ models: ["gpt-9"] }), async () => assert.fail("ran")), refused(/no price for gpt-9/));
  assert.equal(await quiet(() => b.guarded(plan(), async () => "ran")), "ran");
});

test("the agents' own key running dry is not the real chats' outage", { skip }, async () => {
  const broke = Object.assign(new Error("You have no credits remaining"), { status: 429, code: "credit_balance_exhausted" });
  const client = usage.meter({ responses: { create: async () => { throw broke; } } });
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  try { await assert.rejects(quiet(() => b.guarded(plan(), () => client.responses.create({ model: "gpt-5.6-sol" }))), /no credits/); }
  finally { delete process.env.OPENAI_TEST_API_KEY; }
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await db.collection("creditoutages").countDocuments({}), 0);
});
