// The agents' OpenAI budget (GEP-361), as far as it goes without a database:
// what is refused, whose key is used. Nothing here reaches OpenAI: fetch is a fake.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";

const KEYS = ["OPENAI_API_KEY", "OPENAI_TEST_API_KEY", "OPENAI_PROJECT_ID", "GEPETEL_DATABASE_URL", "GEPETEL_DATABASE_URL1"];
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])), realFetch = globalThis.fetch;
const { guarded, planGuard, agentKey, Refused } = await import("../dist/agentBudget.js");
const usage = (await import("../dist/llmUsage.js")).default;

let sent, answer;
const ok = () => Response.json({ id: "resp_1", output: [], usage: { input_tokens: 1_000, output_tokens: 100 } });
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  process.env.OPENAI_API_KEY = "sk-production";
  sent = []; answer = ok;
  globalThis.fetch = async (url, init) => { sent.push(new Headers(init.headers)); return answer(); };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});
const quiet = async fn => { const { log, warn } = console; console.log = console.warn = () => {}; try { return await fn(); } finally { Object.assign(console, { log, warn }); } };
const plan = { name: "trial", plannedUsd: 0.1, models: ["gpt-5.6-luna"] };
const ask = client => client.responses.create({ model: "gpt-5.6-luna", input: "hi" });
const base = { spent: 0, plannedUsd: 0.5, models: ["gpt-5.6-sol"], counted: true, ownKey: false, confirmed: false };

test("the plan: refused past $2 with what was spent before it, let through under it or with the owner's yes", () => {
  assert.equal(planGuard(base), null);
  assert.equal(planGuard({ ...base, spent: 1.5 }), null, "exactly $2 is within it");
  assert.match(planGuard({ ...base, spent: 1.6 }), /refused: agents have spent \$1\.60.*\$0\.50 more would pass the shared \$2\.00/);
  assert.match(planGuard({ ...base, plannedUsd: 2.1 }), /refused/);
  assert.equal(planGuard({ ...base, spent: 1.6, confirmed: true }), null);
});

test("what can't be counted is refused, owner's yes or not", () => {
  for (const confirmed of [false, true]) {
    assert.match(planGuard({ ...base, confirmed, counted: false }), /no database/);
    assert.match(planGuard({ ...base, confirmed, models: ["gpt-5.6-sol", "gpt-9"] }), /no price for gpt-9/);
    for (const plannedUsd of [0, -1, NaN, undefined]) assert.match(planGuard({ ...base, confirmed, plannedUsd }), /planned to cost/);
    assert.match(planGuard({ ...base, confirmed, models: [] }), /name the models/);
  }
  assert.equal(planGuard({ ...base, counted: false, ownKey: true }), null, "agents' own key can't use up real chats' credit");
});

test("the production key with no database refuses the run before anything is sent", async () => {
  let ran = false;
  await assert.rejects(guarded(plan, async () => { ran = true; }), e => e instanceof Refused && /no database/.test(e.message));
  assert.deepEqual([ran, sent.length], [false, 0]);
});

test("a database that can't be reached refuses the run", async () => {
  process.env.GEPETEL_DATABASE_URL = "mongodb://127.0.0.1:1/gepetel_test?serverSelectionTimeoutMS=200";
  await assert.rejects(guarded(plan, async () => {}), e => e instanceof Refused && /can't be counted/.test(e.message));
});

test("with a test key set, a run uses it on every client, and real chats never do", async () => {
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  process.env.OPENAI_PROJECT_ID = "proj_production";
  // As oai.ts builds its client: at import, on the production key.
  const relay = usage.meter(new OpenAI({ apiKey: process.env.OPENAI_API_KEY }));
  await quiet(() => ask(relay));
  await quiet(() => guarded(plan, async ({ client }) => {
    await ask(client);
    await ask(relay);
    assert.equal(process.env.OPENAI_API_KEY, "sk-agents", "for what reads the key itself");
  }));
  await quiet(() => ask(relay));
  assert.deepEqual(sent.map(h => h.get("authorization")), ["Bearer sk-production", "Bearer sk-agents", "Bearer sk-agents", "Bearer sk-production"]);
  assert.deepEqual(sent.map(h => h.get("openai-project")), ["proj_production", null, null, "proj_production"], "a key and another project's id don't go together");
  assert.equal(process.env.OPENAI_API_KEY, "sk-production", "put back");
});

test("without a test key agents fall back to the production one", () => {
  assert.equal(agentKey({ OPENAI_API_KEY: "a" }), "a");
  assert.equal(agentKey({ OPENAI_API_KEY: "a", OPENAI_TEST_API_KEY: " " }), "a");
  assert.equal(agentKey({ OPENAI_API_KEY: "a", OPENAI_TEST_API_KEY: "b" }), "b");
});

test("a 429 is not retried, and ends the run even when the script swallows it", async () => {
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  answer = () => Response.json({ error: { message: "You have no credits remaining", code: "credit_balance_exhausted" } }, { status: 429 });
  await assert.rejects(quiet(() => guarded(plan, async ({ client }) => {
    for (let i = 0; i < 3; i++) await ask(client).catch(() => {});
  })), e => e instanceof Refused && /no credits remaining/.test(e.message));
  assert.equal(sent.length, 1);
});

test("a model with no price is stopped at the call, when the plan didn't name it", async () => {
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  await assert.rejects(quiet(() => guarded(plan, async ({ client }) => { await client.responses.create({ model: "gpt-9", input: "hi" }); })), /no price for gpt-9/);
  assert.equal(sent.length, 0);
});
