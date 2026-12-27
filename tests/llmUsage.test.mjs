// What a call costs, what it was for and whose it was (llmUsage.ts): the
// arithmetic the "who used the credits?" page stands on. No database, no
// model — a fake client returns the usage blocks the API documents.
import { test } from "node:test";
import assert from "node:assert/strict";
import usage from "../dist/llmUsage.js";
import { render, money } from "../dist/usageReport.js";

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
const quiet = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

// --- prices ----------------------------------------------------------------

test("a reply is priced on what it read fresh, read from the cache, wrote to the cache, and said", () => {
  const items = usage.responseItems({ usage: { input_tokens: 12_000, input_tokens_details: { cached_tokens: 4_000, cache_write_tokens: 7_000, cache_write_tokens_details: { ttl_30m_tokens: 7_000, ttl_12h_tokens: 0 } }, output_tokens: 500, output_tokens_details: { reasoning_tokens: 200 } } });
  assert.deepEqual(items, { text_in: 1_000, text_cached: 4_000, write_30m: 7_000, text_out: 500 });
  // sol: 5 fresh, 0.5 cached, 6.25 written, 30 out — per million.
  close(usage.usdOf("gpt-5.6-sol", items), (1_000 * 5 + 4_000 * 0.5 + 7_000 * 6.25 + 500 * 30) / 1e6);
});

test("cached and written tokens are parts of the input, never added on top of it", () => {
  const items = usage.responseItems({ usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 600, cache_write_tokens: 400, cache_write_tokens_details: { ttl_12h_tokens: 400 } }, output_tokens: 0 } });
  assert.deepEqual(items, { text_cached: 600, write_12h: 400 });
  const call = usage.callOf("gpt-5.6-luna", items);
  assert.equal(call.input, 1_000);
});

test("a write with no lifetime given is the default one", () => {
  assert.deepEqual(usage.responseItems({ usage: { input_tokens: 2_000, input_tokens_details: { cache_write_tokens: 1_500 }, output_tokens: 10 } }), { text_in: 500, write_30m: 1_500, text_out: 10 });
});

test("past the long-context line the whole request is on the higher rates", () => {
  const under = { text_in: usage.LONG_CONTEXT, text_out: 1_000 }, over = { text_in: usage.LONG_CONTEXT + 1, text_out: 1_000 };
  close(usage.usdOf("gpt-5.6-sol", under), (usage.LONG_CONTEXT * 5 + 1_000 * 30) / 1e6);
  close(usage.usdOf("gpt-5.6-sol", over), ((usage.LONG_CONTEXT + 1) * 10 + 1_000 * 45) / 1e6);
});

test("the three text models are on OpenAI's list as read", () => {
  const k = 100_000, per = usd => usd * 10;   // a tenth of a million tokens: under the long-context line
  for (const [model, fresh, cached, out] of [["gpt-5.6-sol", 5, 0.5, 30], ["gpt-5.6-terra", 2, 0.2, 12], ["gpt-5.6-luna", 0.2, 0.02, 1.2]]) {
    close(per(usage.usdOf(model, { text_in: k })), fresh);
    close(per(usage.usdOf(model, { text_cached: k })), cached);
    close(per(usage.usdOf(model, { text_out: k })), out);
    close(per(usage.usdOf(model, { write_30m: k })), fresh * 1.25);
    close(per(usage.usdOf(model, { write_12h: k })), fresh * 2.5);
  }
});

test("a dated snapshot is priced as its model; flex is half, fast is double", () => {
  close(usage.usdOf("gpt-5.6-luna-2026-10-01", { text_in: 100_000 }), 0.02);
  close(usage.usdOf("gpt-5.6-sol", { text_out: 1e6 }, "flex"), 15);
  close(usage.usdOf("gpt-5.6-sol", { text_out: 1e6 }, "priority"), 60);
  // A search costs what it costs on any tier.
  close(usage.usdOf("gpt-5.6-sol", { searches: 1 }, "flex"), 0.01);
});

test("a search is a cent each, on any model, and only a search counts as one", () => {
  const res = { usage: { input_tokens: 100, output_tokens: 10 }, output: [
    { type: "web_search_call", action: { type: "search", query: "x" } }, { type: "web_search_call", action: { type: "open_page" } },
    { type: "web_search_call", action: { type: "find_in_page" } }, { type: "web_search_call" }, { type: "message" },
  ] };
  const items = usage.responseItems(res);
  assert.equal(items.searches, 2);
  close(usage.usdOf("gpt-5.6-luna", { searches: 3 }), 0.03);
});

test("a model with no price is not quietly free: the row says so", () => {
  assert.equal(usage.usdOf("some-new-model", { text_in: 10 }), null);
  const call = usage.callOf("some-new-model", { text_in: 10 });
  assert.equal(call.unpriced, true);
  assert.equal(call.usd, 0);
  // A kind of token the model has no rate for is the same thing.
  assert.equal(usage.usdOf("gpt-5.6-luna", { audio_in: 10 }), null);
  // Nothing used costs nothing, whatever the model.
  assert.equal(usage.usdOf("some-new-model", {}), 0);
});

test("a picture: text and image tokens in, image tokens out", () => {
  const items = usage.imageItems({ usage: { input_tokens: 1_050, input_tokens_details: { text_tokens: 50, image_tokens: 1_000 }, output_tokens: 4_000 } });
  assert.deepEqual(items, { text_in: 50, image_in: 1_000, image_out: 4_000 });
  // The model asked for now, and the one its old rows name.
  for (const model of ["gpt-image-2.6-flare", "gpt-image-2"]) close(usage.usdOf(model, items), (50 * 5 + 1_000 * 8 + 4_000 * 30) / 1e6);
});

test("a voice note written down is billed by the minute, however the answer counts it", () => {
  assert.deepEqual(usage.transcriptionItems({ usage: { type: "duration", seconds: 90 } }, true), { minutes: 1.5 });
  // Ten audio tokens are a second of sound.
  assert.deepEqual(usage.transcriptionItems({ usage: { type: "tokens", input_tokens: 620, input_token_details: { audio_tokens: 600, text_tokens: 20 }, output_tokens: 40 } }, true), { minutes: 1 });
  close(usage.usdOf("gpt-transcribe", { minutes: 2 }), 0.009);
  assert.equal(usage.byMinute("gpt-transcribe"), true);
  assert.equal(usage.byMinute("gpt-4o-transcribe"), false);
  // What a call's caller said, as it came back in the trial of 2026-12-27 (GEP-348).
  const heard = { type: "conversation.item.input_audio_transcription.completed", content_index: 0, transcript: "Alo? Da, bună.", languages: [{ code: "ro" }], usage: { type: "duration", seconds: 4 } };
  close(usage.usdOf("gpt-transcribe", usage.transcriptionItems(heard, true)), 4 / 60 * 0.0045);
  // A model billed by the token keeps its tokens.
  assert.deepEqual(usage.transcriptionItems({ usage: { type: "tokens", input_tokens: 620, input_token_details: { audio_tokens: 600, text_tokens: 20 }, output_tokens: 40 } }), { audio_in: 600, text_in: 20, text_out: 40 });
});

test("a phone call's response: audio and text, cached counted once", () => {
  const items = usage.realtimeItems({
    input_tokens: 3_000, output_tokens: 700,
    input_token_details: { text_tokens: 2_000, audio_tokens: 1_000, cached_tokens: 1_500, cached_tokens_details: { text_tokens: 1_200, audio_tokens: 300 } },
    output_token_details: { text_tokens: 100, audio_tokens: 600 },
  });
  assert.deepEqual(items, { text_in: 800, text_cached: 1_200, audio_in: 700, audio_cached: 300, text_out: 100, audio_out: 600 });
  close(usage.usdOf("gpt-realtime-2.1", items), (800 * 4 + 1_200 * 0.4 + 700 * 32 + 300 * 0.4 + 100 * 24 + 600 * 64) / 1e6);
  const call = usage.callOf("gpt-realtime-2.1", items, { api: "realtime" });
  assert.equal(call.input, 3_000);
  assert.equal(call.output, 700);
});

test("a Live call is its seconds, at the active rate", () => {
  for (const model of ["gpt-live-1", "gpt-live-1.1", "gpt-live-1.2"]) close(usage.usdOf(model, { minutes: 90 / 60 }), 0.075);
});

// --- what it was for ---------------------------------------------------------

test("what a call was for is the first function of ours that isn't plumbing", () => {
  const stack = [
    "Error",
    "    at here (file:///srv/dist/llmUsage.js:170:30)",
    "    at client.responses.create (file:///srv/dist/oai.js:60:30)",
    "    at file:///srv/dist/oai.js:119:60",
    "    at Object.create (file:///srv/dist/toolLoop.js:201:29)",
    "    at async runToolLoop (file:///srv/dist/toolLoop.js:190:20)",
    "    at async Object.generateReply (file:///srv/dist/oai.js:1800:12)",
    "    at async processIncoming (file:///srv/dist/app.js:400:20)",
  ].join("\n");
  assert.equal(usage.siteFrom(stack), "oai:generateReply");
  assert.equal(usage.siteFrom("Error\n    at look (file:///srv/dist/pulse.js:189:40)\n    at async pulseFor (file:///srv/dist/pulse.js:244:30)"), "pulse:look");
  assert.equal(usage.siteFrom("Error\n    at node:internal/process/task_queues:95:5\n    at /srv/node_modules/openai/core.js:1:1"), "");
  assert.equal(usage.siteFrom(""), "");
});

// A fake client: `calls` is what reached "the API".
function fake(result, fail) {
  const calls = [];
  const fn = kind => async req => { calls.push([kind, req]); if (fail) throw fail; return typeof result === "function" ? result(req) : result; };
  return { calls, responses: { create: fn("responses") }, images: { generate: fn("image"), edit: fn("edit") }, audio: { transcriptions: { create: fn("transcription") } } };
}
// Rows as they would be written: write() is the one door, so it is what we watch.
async function rowsOf(fn) {
  const seen = [], log = console.log;
  console.log = line => { if (String(line).startsWith("[usage]")) seen.push(String(line)); };
  const before = usage.spent();
  try { await fn(); } finally { console.log = log; }
  const after = usage.spent();
  return { lines: seen, calls: after.calls - before.calls, usd: after.usd - before.usd };
}

test("every kind of call a client makes is counted once, with its cost", async () => {
  const client = usage.meter(fake(req => req.prompt
    ? { usage: { input_tokens: 20, input_tokens_details: { text_tokens: 20, image_tokens: 0 }, output_tokens: 1_000 } }
    : req.file ? { text: "hi", usage: { type: "duration", seconds: 60 } }
    : { id: "resp_1", usage: { input_tokens: 1_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100 }, output: [] }));
  async function answerSomeone() { return client.responses.create({ model: "gpt-5.6-luna", input: "x" }); }
  const got = await rowsOf(async () => {
    await answerSomeone();
    await client.images.generate({ model: "gpt-image-2.6-flare", prompt: "a cat" });
    await client.audio.transcriptions.create({ model: "gpt-transcribe", file: {} });
  });
  assert.equal(got.calls, 3);
  close(got.usd, (1_000 * 0.2 + 100 * 1.2) / 1e6 + (20 * 5 + 1_000 * 30) / 1e6 + 0.0045);
  assert.match(got.lines[0], /responses model=gpt-5\.6-luna in=1000 .* out=100 usd=0\.00032 for=llmUsage\.test:answerSomeone/);
  assert.match(got.lines[1], /^\[usage\] image model=gpt-image-2\.6-flare/);
  assert.match(got.lines[2], /^\[usage\] transcription model=gpt-transcribe .*minutes=1\.00 usd=0\.00450/);
});

test("a call that fails is a row too, costs nothing, and still fails for the caller", async () => {
  const client = usage.meter(fake(null, Object.assign(new Error("You have no credits remaining"), { status: 429, code: "credit_balance_exhausted" })));
  const got = await rowsOf(async () => {
    await assert.rejects(() => client.responses.create({ model: "gpt-5.6-sol", input: "x" }), /no credits/);
  });
  assert.equal(got.calls, 1);
  assert.equal(got.usd, 0);
  assert.match(got.lines[0], /model=gpt-5\.6-sol failed \(429 credit_balance_exhausted\)/);
});

test("a streamed call is passed through untouched: whoever reads the stream counts it", async () => {
  const stream = { marker: true };
  const client = usage.meter(fake(stream));
  const got = await rowsOf(async () => { assert.equal(await client.responses.create({ model: "gpt-5.6-sol", stream: true }), stream); });
  assert.equal(got.calls, 0);
  const counted = await rowsOf(async () => usage.record("gpt-5.6-sol", { id: "resp_2", usage: { input_tokens: 10, output_tokens: 10 } }, { site: "oai:generateReply" }));
  assert.equal(counted.calls, 1);
  assert.match(counted.lines[0], /for=oai:generateReply/);
});

test("a call is counted on the chat whose turn it is, through every await and whatever it starts", async () => {
  const seen = [];
  const client = usage.meter(fake(() => { seen.push(usage.here().chatId); return { usage: { input_tokens: 1, output_tokens: 1 } }; }));
  const ask = () => client.responses.create({ model: "gpt-5.6-luna" });
  await quiet(async () => {
    await Promise.all([
      usage.inChat("111@s.whatsapp.net", async () => { await new Promise(r => setTimeout(r, 5)); await ask(); await Promise.resolve(); await ask(); }),
      usage.inChat("222@g.us", async () => { await ask(); await new Promise(r => setTimeout(r, 10)); void ask(); await new Promise(r => setTimeout(r, 5)); }),
    ]);
    await ask();
  });
  assert.deepEqual(seen.sort(), ["", "111@s.whatsapp.net", "111@s.whatsapp.net", "222@g.us", "222@g.us"]);
});

test("a name given for a call made after a wait wins over the stack, and a replay is marked as one", async () => {
  await usage.at("oai:generateReply", async () => {
    await new Promise(r => setTimeout(r, 1));
    assert.equal(usage.here().site, "oai:generateReply");
  });
  assert.equal(usage.here().source, "relay");
  await usage.from("replay", async () => { assert.equal(usage.here().source, "replay"); });
  const call = usage.callOf("gpt-5.6-luna", { text_in: 1 }, { ...usage.at("x:y", () => usage.from("replay", () => usage.inChat("9@g.us", () => usage.here()))) });
  assert.deepEqual([call.site, call.source, call.chatId], ["x:y", "replay", "9@g.us"]);
});

test("counting never breaks the call it counts", async () => {
  const client = usage.meter(fake({ usage: "not what was promised", output: 7 }));
  const res = await quiet(() => client.responses.create({ model: "gpt-5.6-luna" }));
  assert.equal(res.output, 7);
  await quiet(() => { usage.record("gpt-5.6-luna", null); usage.failed("gpt-5.6-luna", null); usage.recordRealtime("gpt-realtime-2.1", undefined); usage.recordMinutes("gpt-live-1", NaN); usage.recordTranscription("gpt-4o-transcribe", {}); });
});

// --- the page ----------------------------------------------------------------

test("the page names chats, shows what failed and what has no price, and escapes what it prints", () => {
  const line = (key, extra = {}) => ({ key, calls: 2, usd: 1.5, input: 1000, output: 100, failed: 0, unpriced: 0, ...extra });
  const html = render({
    since: "2026-12-11T00:00:00.000Z", until: "2026-12-17T10:00:00.000Z", days: 7, pricedOn: "2026-12-17",
    total: line("", { calls: 4, usd: 3, failed: 1, unpriced: 1 }), byDay: [line("2026-12-17")], byModel: [line("responses · gpt-5.6-sol")],
    bySite: [line("oai:generateReply"), line("")], byChat: [line("40700000001@s.whatsapp.net"), line("1203630000@g.us"), line("")], bySource: [line("relay"), line("replay")],
    recent: [
      { at: "2026-12-17T09:59:00.000Z", api: "responses", model: "gpt-5.6-sol", site: "oai:<b>x", chatId: "1203630000@g.us", source: "replay", ok: true, error: "", input: 1000, output: 100, usd: 0.008, unpriced: false, items: { text_in: 1000, text_out: 100 } },
      { at: "2026-12-17T09:58:00.000Z", api: "responses", model: "gpt-5.6-sol", site: "", chatId: "", source: "relay", ok: false, error: "429 credit_balance_exhausted", input: 0, output: 0, usd: 0, unpriced: false, items: {} },
    ],
  }, { "1203630000@g.us": "Hiking <club> (group …0000)" });
  assert.match(html, /<b>\$3\.00<\/b> over 4 calls, 1 of them failed/);
  assert.match(html, /1 call\(s\) used something with no price/);
  assert.doesNotMatch(html, /Cost of one reply/, "nothing to show, nothing shown");
  assert.match(html, /Hiking &lt;club&gt; \(group …0000\)/);
  assert.match(html, /…0001/, "a chat with no name is its last four digits, never the number");
  assert.doesNotMatch(html, /40700000001/);
  assert.match(html, /nobody's turn/);
  assert.match(html, /429 credit_balance_exhausted/);
  assert.match(html, /oai:&lt;b&gt;x/);
  assert.match(html, /By source/);
  assert.equal(money(0.00042), "$0.0004");
  assert.equal(money(0.042), "$0.042");
  assert.equal(money(12.345), "$12.35");
});
