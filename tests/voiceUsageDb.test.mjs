// GEP-317: every model call of a phone call is a row in llmcalls, and so is a
// call OpenAI refused to start; a missing model reaches the owner either way.
// Telegram, OpenAI and Twilio are mocked; Mongo is the throwaway one
// (npm run test:db).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import OpenAI from "openai";
import { WebSocketServer } from "ws";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";

let v, outbound, usage, alert, calls, tg, mongoose, origNotify, sent = [];
const real = { fetch: globalThis.fetch, request: https.request };
const SECRET = "test-callback-secret";
const CHAT = "40722123456@s.whatsapp.net", OWNER = "40799000000@s.whatsapp.net";
const SITE = "voice:callStart";
const BASE = { VOICE_ENABLED: "1", VOICE_OUTBOUND: "1", OPENAI_API_KEY: "sk-test", VOICE_CALLBACK_SECRET: SECRET, TWILIO_ACCOUNT_SID: "AC1", TWILIO_API_KEY_SID: "SK1", TWILIO_API_KEY_SECRET: "s3", VOICE_CALLER_ID: "+40700000000", OPENAI_PROJECT_ID: "proj_1" };
const LIVE = { ...BASE, VOICE_MODEL: "gpt-live-1.2" }, REALTIME = { ...BASE, VOICE_MODEL: "gpt-realtime-2.1" };

const { log, error, warn } = console;
before(async () => {
  if (skip) return;
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  tg = (await import("../dist/telegram.js")).default;
  usage = (await import("../dist/llmUsage.js")).default;
  alert = (await import("../dist/modelAlert.js")).default;
  calls = await import("../dist/callLog.js");
  outbound = (await import("../dist/voiceOutbound.js")).default;
  v = await import("../dist/voice.js");
  origNotify = tg.notify;
  tg.notify = async text => { sent.push(text); return true; };
  console.log = console.error = console.warn = () => {};
});
const wipe = async () => { await alert.ModelAlert.deleteMany({}); await usage.LlmCall.deleteMany({}); await calls.CallLog.deleteMany({}); };
beforeEach(async () => { if (skip) return; sent = []; await wipe(); });
after(async () => {
  Object.assign(console, { log, error, warn });
  globalThis.fetch = real.fetch; https.request = real.request;
  if (skip) return;
  await usage.flush();
  tg.notify = origNotify; await wipe(); await mongoose.disconnect();
});

const until = async (what, ok) => { for (let i = 0; i < 400; i++) { if (await ok()) return; await new Promise(r => setTimeout(r, 10)); } assert.fail(`never happened: ${what}`); };
const rows = async () => { await usage.flush(); return usage.LlmCall.find({}).lean(); };

// --- Refused starts -----------------------------------------------------------

// OpenAI's error body: { error: { message, type, param, code } }.
const answer = (status, message, code = null) => async () => new Response(JSON.stringify({ error: { message, type: "invalid_request_error", param: null, code } }), { status, headers: { "content-type": "application/json" } });
// What /v1/live/sessions and /v1/realtime/calls answered to a model OpenAI doesn't have, on 2026-12-23
// (GEP-321). That the phone line's /accept routes answer the same is assumed: they need a real call.
const REFUSED = {
  live: answer(400, 'Model "gpt-made-up-317" is not supported in realtime mode.', "invalid_model"),
  realtime: answer(400, 'Model "gpt-made-up-317" is not supported in realtime mode. See https://platform.openai.com/docs/models for a list of supported models.', "invalid_model"),
};
const notFound = (model, status) => answer(status, `The model \`${model}\` does not exist or you do not have access to it.`, "model_not_found");

let n = 0;
const mission = () => outbound.saveMission(outbound.missionFrom({ business_name: "Restaurant Bun", phone: "021 312 45 67", goal: "o masă pentru 4" }, { chatId: CHAT, author: "Ana", timezone: "Europe/Bucharest" }));
const signed = m => { const ts = Math.floor(Date.now() / 1000); return Object.entries({ "x-gepetel-mission": m.id, "x-gepetel-ts": String(ts), "x-gepetel-sig": outbound.missionSig(m.id, ts, SECRET) }).map(([name, value]) => ({ name, value })); };
const from = digits => [{ name: "From", value: `<sip:+${digits}@carrier.example>` }];

/** What voice.ts needs from the app; the client is the real SDK over a mocked fetch. */
function deps(fetchImpl) {
  const client = usage.meter(new OpenAI({ apiKey: "sk-test", fetch: fetchImpl, maxRetries: 0 }));
  client.webhooks.verifySignature = async () => {};
  return {
    client, claimQuota: async () => true, ask: async () => "", remember: async () => {},
    lookup: async () => ({ known: true, author: "Ana", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }),
    minutes: { remaining: async () => 300, direct: async () => true, allowance: async () => 10, used: async () => 300, limitNote: async () => {} },
  };
}
const hook = (type, data, d, env) => v.handleWebhook(JSON.stringify({ type, data }), { "webhook-id": `wh_${++n}` }, d, env);

/** The six places a call starts. Each is refused by `openai` and answers { id, status? }. */
const STARTS = {
  "Live, a caller": { api: "live", model: "gpt-live-1.2", chatId: CHAT, start: async openai => {
    const id = `live_${++n}`;
    globalThis.fetch = openai;   // takeLiveCall's own default, as in the relay
    await hook("live.call.incoming", { type: "sip", session_id: id, sip_headers: from("40722123456") }, deps(openai), LIVE);
    return { id };
  } },
  "Live, a call to a business": { api: "live", model: "gpt-live-1.2", chatId: CHAT, start: async openai => {
    const id = `live_${++n}`;
    await v.takeLiveCall(id, signed(mission()), deps(openai), LIVE, openai);
    return { id };
  } },
  "Live, the test page": { api: "live", model: "gpt-live-1.2", chatId: OWNER, page: true, start: async openai => ({ id: "", ...await v.startBrowserCall("v=0", OWNER, deps(openai), LIVE, openai) }) },
  "Realtime, a caller": { api: "realtime", model: "gpt-realtime-2.1", chatId: CHAT, start: async openai => {
    const id = `rtc_${++n}`;
    await hook("realtime.call.incoming", { type: "sip", call_id: id, sip_headers: from("40722123456") }, deps(openai), REALTIME);
    return { id };
  } },
  "Realtime, a call to a business": { api: "realtime", model: "gpt-realtime-2.1", chatId: CHAT, redials: true, start: async openai => {
    const id = `rtc_${++n}`;
    await hook("realtime.call.incoming", { type: "sip", call_id: id, sip_headers: signed(mission()) }, deps(openai), REALTIME);
    return { id };
  } },
  "Realtime, the test page": { api: "realtime", model: "gpt-realtime-2.1", chatId: OWNER, page: true, start: async openai => ({ id: "", ...await v.startBrowserCall("v=0", OWNER, deps(openai), REALTIME, openai) }) },
};

/** Refuse one start; the row it left, once everything it set off is done. */
async function refuse(name, openai) {
  const placed = [];
  globalThis.fetch = async (url, init) => { placed.push(String(url)); return new Response("{}", { status: 201 }); };   // Twilio
  await usage.LlmCall.deleteMany({});
  const r = await STARTS[name].start(openai);
  await until(`${name}: a row`, async () => (await rows()).length > 0);
  const all = await rows();
  assert.equal(all.length, 1, `${name}: one row`);
  return { ...r, row: all[0], placed };
}

for (const [name, s] of Object.entries(STARTS)) {
  test(`${name}: a refused start is one failed row, and a missing model sends one message`, { skip }, async () => {
    const { id, row, placed, ...page } = await refuse(name, REFUSED[s.api]);
    assert.deepEqual({ api: row.api, model: row.model, site: row.site, chatId: row.chatId, ref: row.ref, ok: row.ok, usd: row.usd, source: row.source },
      { api: s.api, model: s.model, site: SITE, chatId: s.chatId, ref: id, ok: false, usd: 0, source: "relay" });
    assert.equal(row.error, "400 invalid_model");
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(`the model ${s.model}*`), sent[0]);
    assert.ok(sent[0].includes(`voice:callStart (${s.api})`), sent[0]);
    assert.match(sent[0], /OpenAI says: 400 Model "gpt-made-up-317" is not supported in realtime mode\./);
    // What the refusal did before is still done.
    if (s.page) {
      assert.equal(page.status, 502);
      assert.match(page.why, s.api === "live" ? /^OpenAI said 400: \{"error"/ : /^OpenAI said 400$/);
    } else {
      const rec = calls.byId(id);
      assert.match(rec.acceptFailed, /^400 .*is not supported in realtime mode/);
      assert.ok(rec.timeline.some(e => e.event === "accept failed" && e.detail === rec.acceptFailed));
    }
    for (const line of [CHAT, OWNER]) assert.equal(v.liveCall(line), "", "the line is free");
    if (s.redials) await until("the redial", () => placed.some(u => /twilio\.com/.test(u)));
    // Refused again: another row, no second message.
    await refuse(name, REFUSED[s.api]);
    assert.equal(sent.length, 1);
  });

  test(`${name}: model_not_found alerts too, on a 404 or a 400; another 400, a call that is gone, a 429, a 5xx and a network error don't`, { skip }, async () => {
    for (const [openai, error] of [
      [answer(400, "Invalid SDP offer.", "invalid_offer"), /^400 invalid_offer/],
      [answer(404, "No session or call found with that id.", "not_found"), /^404 not_found/],
      [answer(429, `Rate limit reached for model ${s.model}`, "rate_limit_exceeded"), /^429 rate_limit_exceeded/],
      [answer(503, "The model is overloaded"), /^503/],
      [async () => new Response("<html>Bad gateway</html>", { status: 502 }), /^502/],
      [async () => { throw new TypeError("fetch failed"); }, /fetch failed|Connection error/],
    ]) {
      // The test page's route answers a network error with its own 500: it still has to be thrown to it.
      const thrown = s.page && /fetch/.test(String(error));
      if (thrown) {
        await usage.LlmCall.deleteMany({});
        await assert.rejects(s.start(openai), /fetch failed/);
        const all = await rows();
        assert.equal(all.length, 1);
        assert.match(all[0].error, error);
      } else assert.match((await refuse(name, openai)).row.error, error);
    }
    assert.deepEqual(sent, []);
    for (const status of [404, 400]) {
      sent = [];
      await alert.ModelAlert.deleteMany({});
      assert.equal((await refuse(name, notFound(s.model, status))).row.error, `${status} model_not_found`);
      assert.equal(sent.length, 1);
    }
  });
}

// --- Which Live model (GEP-354) -------------------------------------------------

const LIVE_MODELS = ["gpt-live-1.2", "gpt-live-1.1"];

test("a refused Live call names the model VOICE_MODEL picked: the row, the message, the call log", { skip }, async () => {
  for (const model of LIVE_MODELS) {
    const env = { ...BASE, VOICE_MODEL: model };
    for (const start of [
      async (openai, id) => { globalThis.fetch = openai; await hook("live.call.incoming", { type: "sip", session_id: id, sip_headers: from("40722123456") }, deps(openai), env); },
      async openai => { await v.startBrowserCall("v=0", OWNER, deps(openai), env, openai); },
    ]) {
      sent = [];
      await wipe();
      const id = `live_${++n}`, asked = [];
      await start(async (url, init) => { asked.push(JSON.parse(init.body).session.model); return REFUSED.live(); }, id);
      await until("a row", async () => (await rows()).length > 0);
      assert.deepEqual(asked, [model]);
      assert.deepEqual((await rows()).map(r => [r.model, r.ok]), [[model, false]]);
      assert.equal(sent.length, 1);
      assert.ok(sent[0].includes(`the model ${model}*`), sent[0]);
      if (calls.byId(id)) assert.equal(calls.byId(id).model, model);
    }
  }
});

test("a leg we dialled runs on a Realtime model while VOICE_MODEL names a Live one", { skip }, async () => {
  const asked = [];
  const openai = async (url, init) => { asked.push([new URL(String(url)).pathname, JSON.parse(init.body).model]); return REFUSED.realtime(); };
  globalThis.fetch = async () => new Response("{}", { status: 201 });   // Twilio
  const id = `rtc_${++n}`;
  await hook("realtime.call.incoming", { type: "sip", call_id: id, sip_headers: signed(mission()) }, deps(openai), { ...BASE, VOICE_MODEL: "gpt-live-1.2" });
  await until("a row", async () => (await rows()).length > 0);
  assert.deepEqual(asked, [[`/v1/realtime/calls/${id}/accept`, "gpt-realtime-2.1"]]);
  assert.equal((await rows())[0].model, "gpt-realtime-2.1");
});

test("a phone call that ran: the session, the call log and the priced row name the model used", { skip }, async () => {
  const server = http.createServer(), wss = new WebSocketServer({ server });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  https.request = o => http.request({ ...o, host: "127.0.0.1", port: server.address().port, createConnection: undefined });
  wss.on("connection", ws => { ws.send(JSON.stringify({ type: "session.input_transcript.delta", event_id: `t${++n}`, delta: "Salut." })); setTimeout(() => ws.close(), 50); });
  try {
    for (const [picked, model] of [...LIVE_MODELS.map(m => [m, m]), [undefined, "gpt-live-1.2"], ["gpt-live-1", "gpt-live-1.2"]]) {
      await wipe();
      const asked = [], id = `live_${++n}`;
      const openai = async (url, init) => { asked.push([String(url).split("/").pop(), JSON.parse(init.body).session?.model]); return new Response("{}", { status: 200 }); };
      await v.takeLiveCall(id, from("40722123456"), deps(openai), { ...BASE, VOICE_MODEL: picked }, openai);
      assert.deepEqual(asked[0], ["accept", model]);
      await until("the minutes", async () => (await rows()).length > 0);
      const [row, ...more] = await rows();
      assert.deepEqual(more, []);
      assert.deepEqual([row.model, row.ref, row.ok, !!row.unpriced], [model, id, true, false]);
      assert.ok(row.usd > 0);
      await until("the call log", async () => (await calls.CallLog.findOne({ model }).lean())?.quality);
      const logged = await calls.CallLog.findOne({ model }).lean();
      assert.equal(logged.quality.model, model);
    }
  } finally {
    https.request = real.request;
    wss.close(); server.close();
  }
});

test("the test page with VOICE_MODEL unset, or still on the retired model, calls the default Live model", { skip }, async () => {
  for (const VOICE_MODEL of [undefined, "gpt-live-1"]) {
    const asked = [];
    await v.startBrowserCall("v=0", OWNER, deps(REFUSED.live), { ...BASE, VOICE_MODEL }, async (url, init) => { asked.push([new URL(url).pathname, JSON.parse(init.body).session.model]); return REFUSED.live(); });
    assert.deepEqual(asked, [["/v1/live/sessions", "gpt-live-1.2"]]);
  }
});

test("a phone call is hung up once the goodbyes are said, whatever trails them, and not when they go on", { skip }, async () => {
  const CALLS = [   // [caption, whose], as in tests/voice.test.mjs; then: is the line cut?
    [[["them", "Mersi mult. Asta a fost tot"], ["us", "Pa,"], ["them", ". Pa-pa"], ["us", "pa."], ["them", "."]], true],
    [[["them", "Thanks a lot, that's all I needed"], ["us", "Bye!"], ["them", ". Bye"], ["us", "."]], true],
    [[["us", "O zi bună, pa!"], ["them", "Stai, încă ceva"]], false],
  ];
  const server = http.createServer(), wss = new WebSocketServer({ server }), sockets = [];
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  https.request = o => http.request({ ...o, host: "127.0.0.1", port: server.address().port, createConnection: undefined });
  wss.on("connection", (ws, req) => {
    sockets.push(ws);
    for (const [who, delta] of CALLS[Number(req.url.match(/live_bye(\d)/)[1])][0]) ws.send(JSON.stringify({ type: `session.${who === "them" ? "input" : "output"}_transcript.delta`, event_id: `t${++n}`, delta }));
  });
  const cut = new Set();
  const openai = async url => { const m = String(url).match(/live_bye(\d)\/hangup$/); if (m) cut.add(Number(m[1])); return new Response("{}", { status: 200 }); };
  try {
    const ended = Promise.all(CALLS.map((_, i) => v.takeLiveCall(`live_bye${i}`, from(`4072212340${i}`), deps(openai), LIVE, openai)));   // each resolves when its call ends
    await until("all three connected", () => sockets.length === CALLS.length);
    await new Promise(r => setTimeout(r, v.GOODBYE_GRACE_MS + 1000));
    assert.deepEqual(CALLS.map((_, i) => cut.has(i)), CALLS.map(([, hangsUp]) => hangsUp));
    sockets.forEach(ws => ws.close());
    await ended;
    // Each call's row is written as it ends: here before the next test wipes, not after.
    const billed = async () => (await rows()).map(r => r.ref).filter(ref => /^live_bye\d$/.test(ref)).sort();
    await until("a row for each call", async () => (await billed()).length >= CALLS.length);
    assert.deepEqual(await billed(), CALLS.map((_, i) => `live_bye${i}`));
  } finally {
    https.request = real.request;
    wss.close(); server.close();
  }
});

test("a call we turn down ourselves writes nothing", { skip }, async () => {
  let rejected = 0;
  const openai = async url => { assert.match(String(url), /\/reject$/); rejected++; return new Response("{}", { status: 200 }); };
  globalThis.fetch = openai;
  for (const [type, data, env] of [["live.call.incoming", { session_id: `live_${++n}` }, LIVE], ["realtime.call.incoming", { call_id: `rtc_${++n}` }, REALTIME]]) {
    await hook(type, { type: "sip", sip_headers: from("40722123456"), ...data }, { ...deps(openai), lookup: async () => ({ known: false, author: "", language: "Romanian", timezone: "UTC", aboutThem: "" }) }, env);
  }
  await until("both turned down", () => rejected === 2);
  assert.deepEqual(await rows(), []);
});

// --- The transcription model of a Realtime call (GEP-318) -------------------------

const HEARS = "gpt-transcribe";
const REAL = Object.entries(STARTS).filter(([, s]) => s.api === "realtime");
const HTML_504 = async () => new Response("<html><title>504 Gateway Time-out</title></html>", { status: 504, headers: { "content-type": "text/html" } });

/** Start a call `start` answers, with client_secrets answered by `secrets`: the rows, and the sessions each was sent. */
async function refusedThenAsked(s, start, secrets, wanted) {
  const asked = [], first = [];
  globalThis.fetch = async () => new Response("{}", { status: 201 });   // Twilio
  const openai = async (url, init) => {
    if (!/\/realtime\/client_secrets$/.test(String(url))) { first.push(init.body instanceof FormData ? JSON.parse(init.body.get("session")) : JSON.parse(init.body)); return start(); }
    asked.push(JSON.parse(init.body).session);
    return secrets();
  };
  await s.start(openai).catch(e => assert.match(String(e), /fetch failed/));
  await until("the rows", async () => (await rows()).length >= wanted);
  await new Promise(r => setTimeout(r, 50));   // anything more would be here by now
  return { asked, first, rows: (await rows()).sort((a, b) => a.api.localeCompare(b.api)) };
}

for (const [name, s] of REAL) {
  test(`${name}: a 504 is asked about once, and a missing transcription model is the one named`, { skip }, async () => {
    for (const [what, start] of [["a 504", HTML_504], ["no answer", async () => { throw new TypeError("fetch failed"); }]]) {
      sent = [];
      await wipe();
      const got = await refusedThenAsked(s, start, notFound(HEARS, 404), 2);
      assert.equal(got.asked.length, 1, what);
      assert.deepEqual(got.asked[0], got.first[0], "the same session");
      assert.equal(got.asked[0].audio.input.transcription.model, HEARS);
      assert.deepEqual(got.rows.map(r => [r.api, r.model, r.site, r.chatId, r.ok]), [["realtime", s.model, SITE, s.chatId, false], ["transcription", HEARS, SITE, s.chatId, false]], what);
      assert.equal(got.rows[1].error, "404 model_not_found");
      assert.equal(sent.length, 1);
      assert.ok(sent[0].includes(`the model ${HEARS}*`), sent[0]);
      assert.ok(!sent[0].includes(s.model), sent[0]);
    }
  });

  test(`${name}: asked again and nothing is wrong, or something else is: no more rows, no message, no secret in the log`, { skip }, async () => {
    const said = [], keep = console.error;
    console.log = console.warn = console.error = (...a) => said.push(a.join(" "));
    try {
      for (const secrets of [async () => new Response(JSON.stringify({ value: "ek_very_secret", expires_at: 1, session: {} }), { status: 200, headers: { "content-type": "application/json" } }), HTML_504, answer(429, "Rate limit reached", "rate_limit_exceeded")]) {
        await wipe();
        const got = await refusedThenAsked(s, HTML_504, secrets, 1);
        assert.equal(got.asked.length, 1);
        assert.deepEqual(got.rows.map(r => r.model), [s.model]);
      }
    } finally { console.log = console.warn = console.error = keep; }
    assert.deepEqual(sent, []);
    assert.ok(said.length > 0);
    assert.ok(!said.join("\n").includes("ek_very_secret"));
  });

  test(`${name}: refused with a 4xx that names the transcription model: that model's row and alert, and nothing to ask`, { skip }, async () => {
    const got = await refusedThenAsked(s, notFound(HEARS, 404), notFound(HEARS, 404), 1);
    assert.deepEqual(got.asked, []);
    assert.deepEqual(got.rows.map(r => [r.api, r.model, r.site]), [["transcription", HEARS, SITE]]);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(`the model ${HEARS}*`), sent[0]);
  });
}

/** A Realtime call over a real socket that hears `events`, then hangs up: what was remembered of it. */
async function realtimeCall(events) {
  const server = http.createServer(), wss = new WebSocketServer({ server });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  https.request = o => http.request({ ...o, host: "127.0.0.1", port: server.address().port, createConnection: undefined });
  wss.on("connection", ws => { for (const ev of events) ws.send(JSON.stringify(ev)); ws.close(); });
  try {
    const id = `rtc_${++n}`;
    let kept = "";
    const d = { ...deps(async () => { throw new Error("not here"); }), remember: async (chatId, callId, text) => { kept = text; } };
    await v.runCall(id, CHAT, { author: "Ana", language: "Romanian", timezone: "Europe/Bucharest", test: true }, d, REALTIME);
    return { id, kept, rows: await rows() };
  } finally {
    https.request = real.request;
    for (const c of wss.clients) c.terminate();
    server.close();
  }
}
const notHeard = error => ({ type: "conversation.item.input_audio_transcription.failed", event_id: "e1", item_id: "i1", content_index: 0, error });
const heard = { type: "conversation.item.input_audio_transcription.completed", event_id: "e2", item_id: "i2", content_index: 0, transcript: "Alo? Da, bună.", languages: [{ code: "ro" }], usage: { type: "duration", seconds: 4 } };

test("a transcription that fails during a call is one failed row, and the call goes on", { skip }, async () => {
  const { id, kept, rows: got } = await realtimeCall([notHeard({ type: "transcription_error", code: "audio_unintelligible", message: "The audio could not be transcribed." }), notHeard(undefined), heard]);
  assert.match(kept, /Alo\? Da, bună\./);
  const lost = got.filter(r => !r.ok), kepts = got.filter(r => r.ok);
  assert.equal(lost.length, 2, "one row each");
  for (const r of got) assert.deepEqual([r.api, r.model, r.site, r.chatId, r.ref], ["transcription", HEARS, "voice:call", CHAT, id]);
  assert.ok(lost.some(r => /^audio_unintelligible/.test(r.error)));
  assert.ok(lost.every(r => r.usd === 0));
  assert.equal(kepts.length, 1);
  assert.ok(Math.abs(kepts[0].usd - 4 / 60 * 0.0045) < 1e-9);
  assert.equal(kepts[0].unpriced, false);
  assert.deepEqual(sent, []);
});

test("the transcription model goes missing during a call: one message, however many times it fails, and the call goes on", { skip }, async () => {
  const gone = { type: "invalid_request_error", code: "model_not_found", message: `The model \`${HEARS}\` does not exist or you do not have access to it.` };
  const { kept, rows: got } = await realtimeCall([notHeard(gone), notHeard(gone), heard]);
  assert.match(kept, /Alo\? Da, bună\./);
  assert.equal(got.filter(r => !r.ok).length, 2);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(`the model ${HEARS}*`), sent[0]);
  assert.ok(sent[0].includes("voice:call (transcription)"), sent[0]);
});

// --- The two calls made with voiceDeps.client -----------------------------------

const luna = output_text => async () => ({ id: "resp_1", output_text, usage: { input_tokens: 100, output_tokens: 10 } });

/**
 * A Live call to a business over a real socket: they reach a phone menu, then
 * hang up. missionDone reads the outcome, as app.ts does. Nothing here runs
 * inside a chat of its own: the rows' chat is what voice.ts gives them.
 */
async function businessCall(create) {
  const client = usage.meter({ responses: { create } });
  const server = http.createServer(), wss = new WebSocketServer({ server });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  // ws dials wss://api.openai.com through https.request: send it here instead.
  https.request = o => http.request({ ...o, host: "127.0.0.1", port: server.address().port, createConnection: undefined });
  const heard = new Promise(r => wss.on("connection", ws => {
    ws.on("message", buf => { const ev = JSON.parse(buf); if (ev.type === "session.commentary.append" && ev.delegation_id === "d1") { r(ev); ws.close(); } });
    ws.send(JSON.stringify({ type: "session.input_transcript.delta", event_id: "e1", delta: "Pentru rezervări apăsați tasta 2." }));
    ws.send(JSON.stringify({ type: "session.delegation.created", event_id: "e2", delegation: { id: "d1" } }));
  }));
  try {
    const m = outbound.testMission({ business_name: "Restaurant Bun", goal: "o masă pentru 4" }, { chatId: CHAT, author: "Ana", timezone: "Europe/Bucharest" });
    let outcome;
    const d = { ...deps(async () => { throw new Error("not here"); }), client, missionDone: async (mm, text) => { outcome = await outbound.extractOutcome(client, mm, text); } };
    const created = async () => new Response(JSON.stringify({ session: { id: `live_${++n}` }, transport: { sdp: "v=0" } }), { status: 201 });
    assert.equal((await v.startBrowserCall("v=0", CHAT, d, LIVE, created, m)).status, 200);
    const said = await heard;
    await until("the outcome", () => outcome);
    return { said, outcome, rows: (await rows()).filter(r => r.api === "responses").sort((a, b) => a.site.localeCompare(b.site)) };
  } finally {
    https.request = real.request;
    wss.close(); server.close();
  }
}

test("the phone menu and the outcome: a priced row each, on the chat the call was made for", { skip }, async () => {
  const { said, outcome, rows: got } = await businessCall(req => luna(req.text.format.name === "menu" ? '{"press":"2","why":"reservations"}' : '{"reached":true,"done":true,"summary":"Booked."}')());
  assert.match(said.content, /pressed 2/i);
  assert.equal(outcome.done, true);
  assert.deepEqual(got.map(r => [r.site, r.chatId, r.model, r.ok]), [
    ["voiceOutbound:extractOutcome", CHAT, "gpt-5.6-luna", true], ["voiceOutbound:resolveHandOff", CHAT, "gpt-5.6-luna", true]]);
  for (const r of got) assert.ok(r.usd > 0 && !r.unpriced);
  assert.deepEqual(sent, []);
});

test("both failing on a missing model: a failed row each, one message, and the call carries on", { skip }, async () => {
  const { said, outcome, rows: got } = await businessCall(async () => { throw Object.assign(new Error("404 The model `gpt-5.6-luna` does not exist"), { status: 404, code: "model_not_found" }); });
  assert.match(said.content, /No lookups on this call/);
  assert.match(outcome.summary, /Couldn't read how the call went/);
  assert.deepEqual(got.map(r => [r.site, r.chatId, r.ok, r.error, r.usd]), [
    ["voiceOutbound:extractOutcome", CHAT, false, "404 model_not_found", 0], ["voiceOutbound:resolveHandOff", CHAT, false, "404 model_not_found", 0]]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /gpt-5\.6-luna\*/);
});

for (const [site, reply, run] of [
  ["resolveHandOff", '{"press":"","why":""}', (c, m) => outbound.resolveHandOff(c, m, "press 1")],
  ["extractOutcome", '{"summary":"ok"}', (c, m) => outbound.extractOutcome(c, m, "a call")],
]) {
  test(`${site} on its own: a missing model sends the alert, named for it`, { skip }, async () => {
    const m = mission();
    await usage.inChat(m.chatId, () => run(usage.meter({ responses: { create: luna(reply) } }), m));
    assert.deepEqual((await rows()).map(r => [r.site, r.ok]), [[`voiceOutbound:${site}`, true]]);
    assert.deepEqual(sent, []);
    await usage.inChat(m.chatId, () => run(usage.meter({ responses: { create: async () => { throw Object.assign(new Error("404 The model gpt-5.6-luna has been deprecated"), { status: 404 }); } } }), m));
    await usage.flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0], new RegExp(`for voiceOutbound:${site}\\.`));
  });
}
