// GEP-309: one Telegram message, ever, when OpenAI no longer has a model we
// call. Telegram is mocked; Mongo is the throwaway one (npm run test:db).
// Never touches OpenAI.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let a, tg, usage, wall, mongoose, origNotify, sent = [], takes = true;
const GROUP = "120363999999999982@g.us";

// As the SDK throws them: the status in front of the text, the code beside it.
const err = (status, text, code) => Object.assign(new Error(`${status} ${text}`), { status, code, error: { message: text, code } });
const retired = (model = "gpt-5-nano") => err(404, `The model ${model} has been deprecated`);
const unknown = (model = "gpt-9") => err(404, `The model \`${model}\` does not exist or you do not have access to it.`, "model_not_found");

before(async () => {
  a = (await import("../dist/modelAlert.js")).default;
  if (skip) return;
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  tg = (await import("../dist/telegram.js")).default;
  usage = (await import("../dist/llmUsage.js")).default;
  wall = await import("../dist/wall.js");
  wall.install();   // mongo.ts does this in the relay
  origNotify = tg.notify;
  tg.notify = async text => { sent.push(text); return takes; };
});
const wipe = async () => { await a.ModelAlert.deleteMany({}); await usage.LlmCall.deleteMany({}); };
beforeEach(async () => { if (skip) return; sent = []; takes = true; await wipe(); });
after(async () => { if (skip) return; tg.notify = origNotify; await wipe(); await mongoose.disconnect(); });

const quiet = async fn => {
  const { log, error } = console;
  console.log = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, error }); }
};
const fail = (model, e, f = { site: "oai:firstNameOf" }) => quiet(() => a.failure(model, e, f));
const throws = e => async () => { throw e; };

test("what counts as a missing model, and what doesn't", () => {
  for (const e of [
    retired(), unknown(), err(404, "whatever", "model_not_found"),
    err(404, "The model gpt-5.6-luna has been shut down, use gpt-6-luna instead."),
    err(404, "The requested model 'x' does not exist."),
  ]) assert.equal(a.isModelGone(e), true, e.message);
  for (const e of [
    err(404, "Previous response with id 'resp_1' not found.", "previous_response_not_found"),
    err(404, "No such File object: file-1"), err(404, "File model.csv not found"), err(404, "status code (no body)"),
    err(429, "Rate limit reached for model gpt-5.6-luna", "rate_limit_exceeded"),
    err(500, "The model gpt-5-nano does not exist"), err(400, "Unsupported value for this model"),
    new Error("The model gpt-5-nano has been deprecated"), null, undefined, "404",
  ]) assert.equal(a.isModelGone(e), false, String(e?.message ?? e));
});

// What OpenAI answered to a model it doesn't have, on 2026-12-23 (GEP-321).
const REFUSED = {
  live: 'Model "gpt-made-up-317" is not supported in realtime mode.',
  realtime: 'Model "gpt-made-up-317" is not supported in realtime mode. See https://platform.openai.com/docs/models for a list of supported models.',
};

test("an error in an event, with no HTTP status: the code, or a text that names the model as gone", () => {
  const MODEL = "gpt-transcribe";
  for (const e of [
    { code: "model_not_found", message: "whatever" }, { code: "invalid_model" },
    { type: "invalid_request_error", message: "The model `gpt-transcribe` does not exist or you do not have access to it." },
    { code: "model_deprecated", message: "The model gpt-transcribe has been deprecated" },
  ]) assert.equal(a.isModelGoneEvent(MODEL, e), true, JSON.stringify(e));
  for (const e of [
    { code: "audio_unintelligible", message: "The audio could not be transcribed." }, { message: "The model could not finish: item not found" },
    { code: "rate_limit_exceeded", message: "Rate limit reached for model gpt-transcribe" }, { type: "server_error" }, {}, null, undefined,
  ]) assert.equal(a.isModelGoneEvent(MODEL, e), false, JSON.stringify(e));
});

test("a call OpenAI refused to start: invalid_model and model_not_found count on any 4xx but a 429, and only there", () => {
  for (const text of Object.values(REFUSED)) {
    const e = err(400, text, "invalid_model");
    assert.equal(a.isModelGone(e, true), true, text);
    assert.equal(a.isModelGone({ status: 400, code: e.code }, true), true, "the code on the error");
    assert.equal(a.isModelGone({ status: 400, error: e.error }, true), true, "the code in the body");
  }
  for (const [code, text] of [["invalid_model", REFUSED.live], ["model_not_found", "The requested model 'x' does not exist."]]) {
    for (const status of [400, 403, 404, 422]) assert.equal(a.isModelGone(err(status, text, code), true), true, `${status} ${code}`);
    for (const status of [429, 500]) assert.equal(a.isModelGone(err(status, text, code), true), false, `${status} ${code}`);
    assert.equal(a.isModelGone(err(400, text, code)), false, `${code}: any other call keeps GEP-309's rule`);
  }
  assert.equal(a.isModelGone(err(404, REFUSED.live, "invalid_model")), false);
  for (const e of [err(400, REFUSED.live), err(400, REFUSED.live, "invalid_value"), err(404, "No session found with id rtc_1"), err(404, "Call not found", "call_not_found"), new Error("fetch failed")])
    assert.equal(a.isModelGone(e, true), false, e.message);
});

for (const [api, text] of Object.entries(REFUSED)) {
  test(`a call refused on ${api} for its model sends one message; the same answer to an ordinary call sends none`, { skip }, async () => {
    const refused = () => err(400, text, "invalid_model");
    await fail("gpt-made-up-317", refused(), { site: "oai:reply" });
    assert.equal(sent.length, 0);
    for (let i = 0; i < 2; i++) await fail("gpt-made-up-317", refused(), { site: "voice:callStart", api, callStart: true });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /OpenAI says: 400 Model "gpt-made-up-317" is not supported in realtime mode\./);
  });
}

test("the first failure says which model, what for, when, and what OpenAI said", { skip }, async () => {
  await fail("my_model", unknown("my_model"));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /the model my\\_model/, "escaped for Markdown");
  assert.match(sent[0], /\d{4}-\d\d-\d\d \d\d:\d\d UTC, for oai:firstNameOf\./);
  assert.match(sent[0], /OpenAI says: 404 The model \\`my\\_model\\` does not exist/);
});

test("simultaneous failures send one message, and none follows: the claim is in Mongo, not in the process", { skip }, async () => {
  await Promise.all([1, 2, 3, 4].map(() => fail("gpt-5-nano", retired())));
  assert.equal(sent.length, 1);
  await fail("gpt-5-nano", retired());
  assert.equal(sent.length, 1);
  assert.ok((await a.ModelAlert.findById("gpt-5-nano").lean()).sentAt);
});

test("a second model gets its own message", { skip }, async () => {
  await fail("gpt-5-nano", retired());
  await fail("gpt-9", unknown());
  assert.equal(sent.length, 2);
  assert.match(sent[1], /gpt-9/);
});

test("a message Telegram didn't take is tried again on the next failure, not by the same one", { skip }, async () => {
  takes = false;
  const e = retired();
  await fail("gpt-5-nano", e);
  await fail("gpt-5-nano", e);
  assert.equal(sent.length, 1, "the same error, passing a second wrapper");
  takes = true;
  await fail("gpt-5-nano", retired());
  assert.equal(sent.length, 2);
  await fail("gpt-5-nano", retired());
  assert.equal(sent.length, 2);
});

test("a claim left by a process that died before sending is taken over, a fresh one is not", { skip }, async () => {
  await a.ModelAlert.create({ _id: "gpt-5-nano", claimedAt: new Date() });
  await fail("gpt-5-nano", retired());
  assert.equal(sent.length, 0);
  await a.ModelAlert.updateOne({ _id: "gpt-5-nano" }, { $set: { claimedAt: new Date(Date.now() - a.CLAIM_MS - 1000) } });
  await fail("gpt-5-nano", retired());
  assert.equal(sent.length, 1);
});

test("other failures and replays send nothing and claim nothing", { skip }, async () => {
  await fail("m", err(404, "Previous response with id 'resp_1' not found."));
  await fail("m", err(429, "Rate limit reached for model m", "rate_limit_exceeded"));
  await fail("m", err(503, "The model is overloaded"));
  const client = usage.meter({ responses: { create: throws(retired()) } });
  await quiet(() => usage.from("replay", () => assert.rejects(client.responses.create({ model: "gpt-5-nano" }))));
  await usage.flush();
  assert.equal(sent.length, 0);
  assert.equal(await a.ModelAlert.countDocuments({}), 0);
});

test("through meter(): replies, streams, pictures and voice notes all count, and the caller still gets the error", { skip }, async () => {
  const gone = {};
  for (const m of ["reply", "stream", "image", "edit", "voice"]) gone[m] = retired(m);
  const byModel = async req => { throw gone[req.model]; };
  const client = usage.meter({ responses: { create: byModel }, images: { generate: byModel, edit: byModel }, audio: { transcriptions: { create: byModel } } });
  const is = m => e => e === gone[m];
  await quiet(async () => {
    await assert.rejects(client.responses.create({ model: "reply" }), is("reply"));
    await assert.rejects(client.responses.create({ model: "stream", stream: true }), is("stream"));
    await assert.rejects(client.images.generate({ model: "image" }), is("image"));
    await assert.rejects(client.images.edit({ model: "edit" }), is("edit"));
    await assert.rejects(client.audio.transcriptions.create({ model: "voice" }), is("voice"));
    usage.failed("by-hand", retired("by-hand"), { site: "x:y" });
    await usage.flush();
  });
  assert.equal(sent.length, 6);
  assert.match(sent.find(t => /model image\*/.test(t)), /\(image\)/);
});

test("a call made while working in a group alerts too: the wall doesn't refuse the claim", { skip }, async () => {
  const client = usage.meter({ responses: { create: throws(retired()) } });
  await quiet(async () => {
    await wall.inGroup(GROUP, () => assert.rejects(client.responses.create({ model: "gpt-5-nano" })));
    await usage.flush();
  });
  assert.equal(sent.length, 1);
});

test("the call doesn't wait for Telegram, and a Telegram that throws doesn't reach it", { skip }, async () => {
  const keep = tg.notify;
  let release;
  tg.notify = () => new Promise((_, no) => { release = () => no(new Error("boom")); });
  const warn = console.warn; console.warn = () => {};
  try {
    const e = retired();
    const client = usage.meter({ responses: { create: throws(e) } });
    await quiet(() => assert.rejects(client.responses.create({ model: "gpt-5-nano" }), x => x === e));
    while (!release) await new Promise(r => setTimeout(r, 5));
    release();
    await usage.flush();
  } finally { tg.notify = keep; console.warn = warn; }
});
