// The budget held open across a test file (helpers/budgeted.mjs), and the
// behavioral suite refusing without it. Nothing here reaches OpenAI.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import OpenAI from "openai";
import { openBudget } from "./helpers/budgeted.mjs";
import { Refused } from "../dist/agentBudget.js";
import usage from "../dist/llmUsage.js";

const KEYS = ["OPENAI_API_KEY", "OPENAI_TEST_API_KEY", "GEPETEL_DATABASE_URL", "GEPETEL_DATABASE_URL1"];
const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]])), realFetch = globalThis.fetch, { log, warn } = console;
let sent, answer;
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  process.env.OPENAI_API_KEY = "sk-production";
  sent = [];
  answer = () => Response.json({ id: "r", output: [], usage: { input_tokens: 1_000, output_tokens: 100 } });
  globalThis.fetch = async (_url, init) => { sent.push(new Headers(init.headers).get("authorization")); return answer(); };
  console.log = console.warn = () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Object.assign(console, { log, warn });
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});
const plan = { name: "suite", plannedUsd: 0.1, models: ["gpt-5.6-luna"] };
/** Like oai.ts: a client built on the production key, and a check that answers "no" when its call fails. */
const api = () => {
  const client = usage.meter(new OpenAI({ apiKey: "sk-production" }));
  const call = () => client.responses.create({ model: "gpt-5.6-luna", input: "hi" });
  return { call, check: () => call().then(() => true, () => false) };
};

test("calls from separate tests go through one run, on the agents' key", async () => {
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  const b = await openBudget(plan), oai = b.wrap(api());
  await oai.call();
  assert.equal(await oai.check(), true);
  await b.close();
  assert.deepEqual(sent, ["Bearer sk-agents", "Bearer sk-agents"]);
});

test("a refused plan rejects before anything is sent", async () => {
  await assert.rejects(openBudget(plan), e => e instanceof Refused && /no database/.test(e.message));
  assert.equal(sent.length, 0);
});

test("a stop fails the test it happens in even when the code swallows it, and every one after", async () => {
  process.env.OPENAI_TEST_API_KEY = "sk-agents";
  answer = () => Response.json({ error: { message: "You have no credits remaining", code: "credit_balance_exhausted" } }, { status: 429 });
  const b = await openBudget(plan), oai = b.wrap(api());
  await assert.rejects(oai.check(), /no credits remaining/);
  await assert.rejects(oai.check(), /no credits remaining/);
  await assert.rejects(b.close(), /no credits remaining/);
  assert.equal(sent.length, 1);
});

test("npm run test:llm on the production key with no database refuses and sends nothing, a test database or not", async () => {
  let hits = 0;
  const openai = http.createServer((_q, r) => { hits++; r.writeHead(500).end(); });
  await new Promise(r => openai.listen(0, "127.0.0.1", r));
  try {
    for (const TEST_DATABASE_URL of ["", "mongodb://127.0.0.1:1/gepetel_test"]) {
      const env = { ...process.env, RUN_LLM_TESTS: "1", OPENAI_API_KEY: "sk-dummy", TEST_DATABASE_URL, OPENAI_BASE_URL: `http://127.0.0.1:${openai.address().port}/v1` };
      delete env.NODE_TEST_CONTEXT;   // or the child reports to this runner instead of printing
      const child = spawn(process.execPath, ["--test", "tests/llm.test.mjs"], { env });
      let out = "";
      child.stdout.on("data", d => { out += d; });
      child.stderr.on("data", d => { out += d; });
      const code = await new Promise(r => child.on("close", r));
      assert.notEqual(code, 0);
      assert.match(out, /refused: no database/);
    }
    assert.equal(hits, 0);
  } finally { openai.close(); }
});
