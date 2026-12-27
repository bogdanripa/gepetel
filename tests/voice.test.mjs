// Phone calls (voice.ts): the parts that decide and assemble, with no call,
// no socket and no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import OpenAI from "openai";
import v from "../dist/voice.js";
import { CALLING_CODES } from "../dist/util.js";

test("numbers: +40, 0040, 40 and the national 07 form are one person", () => {
  for (const raw of ["+40722123456", "0040722123456", "40722123456", "0722123456", "+40 722 123 456", "tel:+40722123456", "sip:+40722123456@sip.example.com;user=phone"]) {
    assert.equal(v.normalizeNumber(raw), "40722123456", raw);
  }
  assert.equal(v.normalizeNumber("0722123456", "39"), "39722123456");
  assert.equal(v.normalizeNumber("anonymous"), "");
  assert.equal(v.normalizeNumber("sip:anonymous@anonymous.invalid"), "");
  assert.equal(v.normalizeNumber("123"), "");
});

test("caller: P-Asserted-Identity wins over From; From is used when it's alone", () => {
  const from = { name: "From", value: '"Ana" <sip:+40722000111@pstn.twilio.com>;tag=abc' };
  const pai = { name: "P-Asserted-Identity", value: "<sip:+40733000222@pstn.twilio.com>" };
  assert.equal(v.callerDigits([from, pai, { name: "To", value: "<sip:proj@sip.api.openai.com>" }]), "40733000222");
  assert.equal(v.callerDigits([from]), "40722000111");
  assert.equal(v.callerDigits([{ name: "from", value: "<sip:0722000111@x>" }]), "40722000111");
  assert.equal(v.callerDigits([{ name: "From", value: "<sip:anonymous@anonymous.invalid>" }]), "");
  assert.equal(v.callerDigits([]), "");
});

test("decide: off, unknown, not allowed, busy and over the limit are turned away", () => {
  const ok = { enabled: true, digits: "40722000111", allowed: true, knownUser: true, busy: false, quotaAllowed: true };
  assert.deepEqual(v.decide(ok), { accept: true });
  assert.equal(v.decide({ ...ok, enabled: false }).accept, false);
  assert.equal(v.decide({ ...ok, digits: "" }).status, 403);
  assert.equal(v.decide({ ...ok, allowed: false }).status, 403);
  assert.equal(v.decide({ ...ok, knownUser: false }).status, 403);
  assert.equal(v.decide({ ...ok, busy: true }).status, 486);
  assert.equal(v.decide({ ...ok, quotaAllowed: false }).status, 486);
});

test("instructions: the phone prompt, their name and language, now, and their card", () => {
  const s = v.instructions({ author: "Ana Pop", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "[About them] likes tea", now: new Date("2026-11-17T10:00:00Z") });
  assert.match(s, /phone call with Ana Pop/);
  assert.match(s, /Speak Romanian/);
  assert.match(s, /ask_gepetel/);
  assert.match(s, /end_call/);
  assert.match(s, /\[Context\] Right now it is/);
  assert.match(s, /likes tea/);
  assert.doesNotMatch(s, /\{\{/);
});

test("ask note: says it's read aloud and carries the call so far", () => {
  const n = v.askNote("ce am mâine?", [{ who: "them", text: "salut" }, { who: "gepetel", text: "Salut, spune" }]);
  assert.match(n, /phone call/);
  assert.match(n, /Them: salut/);
  assert.match(n, /You: Salut, spune/);
  assert.ok(n.endsWith("\nce am mâine?"));
});

test("transcript: a header with the length, both sides, and the newest kept when long", () => {
  const start = new Date("2026-11-17T10:00:00Z"), end = new Date("2026-11-17T10:04:10Z");
  const t = v.transcript([{ who: "them", text: "ce am mâine?" }, { who: "gepetel", text: "O ședință la 10." }], start, end, "Europe/Bucharest");
  assert.match(t, /^\[Phone call with them, .*4 min\]/);
  assert.match(t, /Them: ce am mâine\?\nYou: O ședință la 10\./);
  const long = v.transcript(Array.from({ length: 400 }, (_, i) => ({ who: "them", text: `line ${i}` })), start, end, "UTC", 200);
  assert.match(long, /line 399$/);
  assert.ok(long.length < 300);
  assert.match(v.transcript([], start, end, "UTC"), /nothing was said/);
});

// Signed the way OpenAI signs (standard webhooks), checked by the SDK the
// handler uses — so a bad signature is refused before anything is read.
function sign(secret, id, ts, body) {
  const key = Buffer.from(secret.replace("whsec_", ""), "base64");
  return "v1," + crypto.createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
}

test("webhook: a bad signature is a 400, a good one for another event is a 200 and takes no call", async () => {
  const secret = "whsec_" + Buffer.from("test-secret-0123456789").toString("base64");
  const client = new OpenAI({ apiKey: "sk-test" });
  let asked = 0;
  const deps = { client, lookup: async () => { asked++; return { known: true, author: "", language: "Romanian", timezone: "UTC", aboutThem: "" }; }, claimQuota: async () => true, ask: async () => "", remember: async () => {} };
  const env = { VOICE_ENABLED: "1", OPENAI_WEBHOOK_SECRET: secret, VOICE_MODEL: "gpt-realtime-2.1" };
  const body = JSON.stringify({ object: "event", id: "evt_1", type: "live.call.incoming", created_at: 1, data: { session_id: "rtc_1", sip_headers: [] } });
  const ts = String(Math.floor(Date.now() / 1000));
  assert.equal(await v.handleWebhook(body, { "webhook-id": "wh_1", "webhook-timestamp": ts, "webhook-signature": "v1,AAAA" }, deps, env), 400);
  assert.equal(await v.handleWebhook(body, { "webhook-id": "wh_2", "webhook-timestamp": ts, "webhook-signature": sign(secret, "wh_2", ts, body) }, deps, env), 200);
  assert.equal(asked, 0);
});

// --- Calling back after a WhatsApp call -------------------------------------

const SECRET = "test-callback-secret";

test("call-back: a signed x-gepetel-for names the person; anything else is ignored", () => {
  const now = 1_800_000_000;
  const sig = v.callbackSig("40722123456", now, SECRET);
  const hs = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
  assert.equal(v.callbackFor(hs({ "X-Gepetel-For": "40722123456", "X-Gepetel-Ts": String(now), "X-Gepetel-Sig": sig }), SECRET, now + 30), "40722123456");
  // Lower-case names, as a carrier may send them.
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456", "x-gepetel-ts": String(now), "x-gepetel-sig": sig }), SECRET, now), "40722123456");
  // Expired, other number, wrong secret, no secret, tampered, missing.
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456", "x-gepetel-ts": String(now), "x-gepetel-sig": sig }), SECRET, now + 121), "");
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722999999", "x-gepetel-ts": String(now), "x-gepetel-sig": sig }), SECRET, now), "");
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456", "x-gepetel-ts": String(now), "x-gepetel-sig": sig }), "other", now), "");
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456", "x-gepetel-ts": String(now), "x-gepetel-sig": sig }), "", now), "");
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456", "x-gepetel-ts": String(now + 1), "x-gepetel-sig": sig }), SECRET, now), "");
  assert.equal(v.callbackFor(hs({ "x-gepetel-for": "40722123456" }), SECRET, now), "");
});

test("call-back: the TwiML dials OpenAI over TLS with the signed headers, XML-escaped", () => {
  const ts = 1_800_000_000;
  const xml = v.callbackTwiml("proj_abc123", "40722123456", ts, SECRET);
  assert.match(xml, /^<Response><Dial><Sip>sip:proj_abc123@sip\.api\.openai\.com;transport=tls\?x-gepetel-for=40722123456&amp;x-gepetel-ts=1800000000&amp;x-gepetel-sig=[0-9a-f]{32}<\/Sip><\/Dial><\/Response>$/);
  assert.ok(!/&(?!amp;)/.test(xml), "no bare & in XML");
  // Round trip: the headers it sends are the ones callbackFor accepts.
  const q = new URLSearchParams(xml.match(/\?([^<]+)</)[1].replace(/&amp;/g, "&"));
  const hs = [...q].map(([name, value]) => ({ name, value }));
  assert.equal(v.callbackFor(hs, SECRET, ts + 5), "40722123456");
  // The URI stays under Twilio's 255 characters for a realistic project id.
  assert.ok(xml.match(/<Sip>(.*)<\/Sip>/)[1].length < 255);
  assert.throws(() => v.callbackTwiml("proj<x>", "40722123456", ts, SECRET));
  assert.throws(() => v.callbackTwiml("proj_abc", "4072&2", ts, SECRET));
});

test("call-back: rung only for a known person with minutes left, not busy, not twice in two minutes, never for a group call", () => {
  const base = { configured: true, group: false, digits: "40722123456", direct: true, knownUser: true, busy: false, now: 1_000_000, free: 120, remainingS: 600 };
  assert.deepEqual(v.decideCallback(base), { ring: true });
  assert.equal(v.decideCallback({ ...base, configured: false }).ring, false);
  assert.equal(v.decideCallback({ ...base, group: true }).ring, false);
  assert.equal(v.decideCallback({ ...base, digits: "" }).ring, false);
  // Not direct: rung back all the same — the call-back is what proves the number.
  assert.deepEqual(v.decideCallback({ ...base, direct: false }), { ring: true });
  assert.equal(v.decideCallback({ ...base, knownUser: false }).ring, false);
  assert.equal(v.decideCallback({ ...base, busy: true }).ring, false);
  assert.equal(v.decideCallback({ ...base, lastAt: base.now - 60_000 }).ring, false);
  assert.deepEqual(v.decideCallback({ ...base, lastAt: base.now - 121_000 }), { ring: true });
});

test("call-back: off unless voice and every Twilio setting is there", () => {
  const full = { VOICE_ENABLED: "1", TWILIO_ACCOUNT_SID: "AC1", TWILIO_API_KEY_SID: "SK1", TWILIO_API_KEY_SECRET: "s", VOICE_CALLER_ID: "+40700000000", OPENAI_PROJECT_ID: "proj_1", VOICE_CALLBACK_SECRET: "x" };
  assert.equal(v.callbackConfigured(full), true);
  assert.equal(v.callbackConfigured({ ...full, VOICE_ENABLED: "" }), false);
  for (const k of Object.keys(full).filter(k => k !== "VOICE_ENABLED")) assert.equal(v.callbackConfigured({ ...full, [k]: "" }), false, k);
});

test("call-back: rings through Twilio's Calls API once, then leaves the next WhatsApp call alone", async () => {
  const env = { VOICE_ENABLED: "1", TWILIO_ACCOUNT_SID: "AC1", TWILIO_API_KEY_SID: "SK1", TWILIO_API_KEY_SECRET: "s3", VOICE_CALLER_ID: "+40700000000", OPENAI_PROJECT_ID: "proj_1", VOICE_CALLBACK_SECRET: SECRET };
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, text: async () => "" }; };
  const knownUser = async (c) => c !== "40733000000@s.whatsapp.net";
  const minutes = { remaining: async () => 300, direct: async () => false, used: async () => 0, limitNote: async () => {} };
  assert.equal(await v.callBack("40722123456", { knownUser, fetchImpl, env, minutes }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.twilio.com/2010-04-01/Accounts/AC1/Calls.json");
  assert.equal(calls[0].init.headers.Authorization, "Basic " + Buffer.from("SK1:s3").toString("base64"));
  const body = new URLSearchParams(String(calls[0].init.body));
  // Dial first: OpenAI is the call's To; their number is rung by the TwiML.
  assert.match(body.get("To"), /^sip:proj_1@sip\.api\.openai\.com;transport=tls\?x-gepetel-for=40722123456&/);
  assert.equal(body.get("From"), "+40700000000");
  assert.match(body.get("Twiml"), /<Number statusCallbackEvent="answered" statusCallback="[^"]*\/voice\/answered\?k=cb_40722123456&amp;/);
  assert.match(body.get("Twiml"), />\+40722123456<\/Number>/);
  // Again a moment later: handled (left alone), no second ring.
  assert.equal(await v.callBack("40722123456", { knownUser, fetchImpl, env, minutes }), true);
  assert.equal(calls.length, 1);
  // Someone with no 1:1 chat: not handled here, so they get the usual note.
  assert.equal(await v.callBack("40733000000", { knownUser, fetchImpl, env, minutes }), false);
  // Voice off: not handled here either.
  assert.equal(await v.callBack("40722123456", { knownUser, fetchImpl, env: { ...env, VOICE_ENABLED: "" }, minutes }), false);
  // No call minutes at all: nobody is rung back.
  assert.equal(await v.callBack("40744000000", { knownUser, fetchImpl, env }), false);
  assert.equal(calls.length, 1);
});

test("call-back: the greeting knows it is one", () => {
  assert.match(v.greeting("Romanian", true), /WhatsApp/);
  assert.doesNotMatch(v.greeting("Romanian", false), /WhatsApp/);
});

test("browser test call: session config is the phone call's, call id from Location, transcript marked as a test", () => {
  const cfg = v.sessionConfig({ author: "Ana", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, { VOICE_VOICE: "cedar" });
  assert.equal(cfg.type, "realtime");
  assert.equal(cfg.audio.output.voice, "cedar");
  assert.deepEqual(cfg.tools.map(t => t.name), ["ask_gepetel", "end_call"]);
  assert.match(cfg.instructions, /Right now it is/);
  assert.equal(v.callIdFromLocation("/v1/realtime/calls/rtc_123abc"), "rtc_123abc");
  assert.equal(v.callIdFromLocation("https://api.openai.com/v1/realtime/calls/rtc_9?x=1"), "rtc_9");
  assert.equal(v.callIdFromLocation(null), "");
  assert.equal(v.callIdFromLocation("/v1/realtime/calls/<script>"), "");
  const t = v.transcript([{ who: "them", text: "salut" }], new Date(0), new Date(60000), "UTC");
  assert.match(v.markTest(t, true), /^\[Test call from the admin page/);
  assert.equal(v.markTest(t, false), t);
});

test("browser test call: refuses a non-SDP body, no creator, or someone already on a call — before calling OpenAI", async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched++; return new Response("v=0", { status: 201, headers: { location: "/v1/realtime/calls/rtc_x" } }); };
  const deps = { lookup: async () => ({ known: false, author: "", language: "Romanian", timezone: "UTC", aboutThem: "" }) };
  assert.equal((await v.startBrowserCall("hello", "1@s.whatsapp.net", deps, {}, fetchImpl)).status, 400);
  assert.equal((await v.startBrowserCall("v=0", "", deps, {}, fetchImpl)).status, 400);
  assert.equal((await v.startBrowserCall("v=0", "1@s.whatsapp.net", deps, {}, fetchImpl)).status, 404);
  assert.equal(fetched, 0);
});

test("transcription gets the caller's usual language as a hint, not a lock, so switching languages still works", () => {
  const h = v.transcriptionHint("Romanian");
  assert.match(h, /Romanian/);
  assert.match(h, /switch/);
  assert.match(h, /never translate/);
  const cfg = v.sessionConfig({ author: "B", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, {});
  const tr = cfg.audio.input.transcription;
  assert.equal(tr.language, undefined);
  assert.match(tr.prompt, /Romanian/);
  assert.deepEqual(tr, { model: "gpt-transcribe", prompt: h, keywords: ["Gepetel"], languages: ["ro", "en"] });
});

// The list OpenAI's error gives (GEP-348). One value outside it and the call doesn't start.
const ACCEPTED = "af ar az be bg bs ca cs cy da de el en es et fa fi fr gl he hi hr hu hy id is it ja kk kn ko lt lv mi mk mr ms ne nl no pl pt ro ru sk sl sr sv sw ta th tl tr uk ur vi zh".split(" ");

test("the languages a call is transcribed in are codes OpenAI takes, or left out", () => {
  const of = language => v.sessionConfig({ author: "B", language, timezone: "Europe/Bucharest", aboutThem: "" }, {}).audio.input.transcription;
  for (const [name, codes] of [
    ["Romanian", ["ro", "en"]], ["română", ["ro", "en"]], ["română".normalize("NFD"), ["ro", "en"]], [" ROMANIAN ", ["ro", "en"]],
    ["", ["ro", "en"]], ["English", ["en"]], ["german", ["de", "en"]], ["Deutsch", ["de", "en"]], ["Norwegian", ["no", "en"]], ["Filipino", ["tl", "en"]], ["日本語", ["ja", "en"]],
    ["Klingon", undefined], ["Romanian or English", undefined], ["xx", undefined], ["constructor", undefined],
  ]) {
    const tr = of(name);
    assert.deepEqual(tr.languages, codes, name);
    assert.equal("languages" in tr, !!codes, `${name}: no key at all when there is nothing to say`);
  }
  // Every language a phone prefix can give a person (util.ts), and every code's own name.
  const names = [...Object.values(CALLING_CODES).map(c => c.language), ...ACCEPTED.map(c => new Intl.DisplayNames(["en"], { type: "language" }).of(c))];
  for (const name of names) for (const code of of(name).languages || []) assert.ok(ACCEPTED.includes(code), `${name}: ${code}`);
});

test("a phone line's noise doesn't cut him off: semantic VAD at medium eagerness, near-field noise reduction", () => {
  const cfg = v.sessionConfig({ author: "B", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, {});
  assert.deepEqual(cfg.audio.input.turn_detection, { type: "semantic_vad", eagerness: "medium" });
  assert.deepEqual(cfg.audio.input.noise_reduction, { type: "near_field" });
});

test("narrator: says each step as it happens, a timed line when quiet, nothing over speech or after the answer", () => {
  let now = 0, speaking = false;
  const said = [];
  const n = new v.Narrator((what, fallback) => said.push([fallback ? "fallback" : "step", what]), () => speaking, () => now);
  n.start();
  now = 1000; n.step({ phase: "start", kind: "list", server: "google_calendar_x_gmail_com" });
  now = 1500; n.step({ phase: "start", kind: "mcp", server: "google_calendar_x_gmail_com", name: "search_events", args: { query: "dentist" } });
  assert.deepEqual(said, []);                                   // too soon after the lead-in
  now = 3200; n.tick();
  // Connecting to the calendar is never what's said; looking in it is.
  assert.deepEqual(said, [["step", 'looking in their calendar for "dentist"']]);
  now = 4000; n.step({ phase: "start", kind: "mcp", server: "google_calendar_x_gmail_com", name: "list_events", args: { startTime: "2026-11-19T00:00:00" } });
  speaking = true; now = 6500; n.tick();                        // model talking: wait
  speaking = false; now = 9600; n.tick();
  assert.deepEqual(said[1], ["step", "looking in their calendar for 2026-11-19"]);
  now = 20000; n.tick();                                        // quiet: one timed line
  assert.equal(said[2][0], "fallback");
  const took = n.finish();
  now = 40000; n.tick();
  assert.equal(said.length, 3);
  assert.match(took, /^40\.0s|^20\.0s/);
  assert.match(took, /list_events/);
});

test("progress lines are in their language and never the answer", () => {
  const t = v.progressInstructions("Romanian", "searching their mail for \"factura\"", false);
  assert.match(t, /Romanian/);
  assert.match(t, /factura/);
  assert.match(t, /Don't answer yet/);
  assert.match(v.progressInstructions("English", "", true), /still running/);
});

test("the Live API: the session body, the hand-off request, and transcript deltas", () => {
  const body = v.liveSessionBody({ author: "Bogdan", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, "v=0 offer", { VOICE_VOICE: "verse" });
  assert.equal(body.session.model, "gpt-live-1.2");
  assert.equal(body.session.audio.output.voice, "verse");
  assert.deepEqual(body.session.delegation, { type: "client" });
  assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0 offer" });
  assert.match(body.session.instructions, /delegate/);
  assert.equal(body.session.audio.format, undefined);
  const lines = [];
  v.addDelta(lines, "gepetel", "Salut, ");
  v.addDelta(lines, "gepetel", "ce faci?");
  v.addDelta(lines, "them", "Ce am ");
  v.addDelta(lines, "them", "mâine?");
  assert.deepEqual(lines, [{ who: "gepetel", text: "Salut, ce faci?" }, { who: "them", text: "Ce am mâine?" }]);
  assert.equal(v.delegatedRequest(lines, 0), "Ce am mâine?");
  assert.equal(v.delegatedRequest(lines, 2), "Ce am mâine?");       // nothing new: the last thing they said
  assert.equal(v.isLiveModel("gpt-live-1.2"), true);
  assert.equal(v.isLiveModel("gpt-live-1"), false, "retired");
  assert.equal(v.isLiveModel("gpt-realtime-2.1"), false);
});

// --- The Live API on the phone ------------------------------------------------

test("phone calls: a Live model by default, Realtime only when VOICE_MODEL says so; exactly one API decides", () => {
  assert.equal(v.phoneUsesLive({}), true);
  assert.equal(v.phoneUsesLive({ VOICE_MODEL: "gpt-live-1.1" }), true);
  assert.equal(v.phoneUsesLive({ VOICE_MODEL: "gpt-realtime-2.1" }), false);
  assert.equal(v.webhookRoute("live.transport.incoming", "sip", {}), "live");
  assert.equal(v.webhookRoute("live.call.incoming", "sip", {}), "live");
  assert.equal(v.webhookRoute("realtime.call.incoming", "sip", {}), "realtime-fallback");
  assert.equal(v.webhookRoute("something.else", "sip", {}), null);
  assert.equal(v.webhookRoute("live.transport.incoming", "webrtc", {}), null);
  assert.equal(v.webhookRoute("realtime.call.incoming", "sip", { VOICE_MODEL: "gpt-realtime-2.1" }), "realtime");
  assert.equal(v.webhookRoute("live.transport.incoming", "sip", { VOICE_MODEL: "gpt-realtime-2.1" }), null);
});

test("VOICE_MODEL picks among the Live models: the phone goes to Live, and the session asks for that model", () => {
  const who = { author: "Bogdan", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" };
  for (const model of ["gpt-live-1.2", "gpt-live-1.1"]) {
    const env = { VOICE_MODEL: model };
    assert.equal(v.phoneUsesLive(env), true, model);
    assert.equal(v.webhookRoute("live.transport.incoming", "sip", env), "live", model);
    assert.equal(v.webhookRoute("realtime.call.incoming", "sip", env), "realtime-fallback", model);
    assert.equal(v.liveAcceptBody(who, env).session.model, model);
    assert.equal(v.liveSessionBody(who, "v=0", env).session.model, model);
    // Legs we dial still run on Realtime, which has no Live models.
    assert.equal(v.sessionConfig(who, env).model, "gpt-realtime-2.1", model);
  }
  for (const env of [{}, { VOICE_MODEL: "" }]) {
    assert.equal(v.liveAcceptBody(who, env).session.model, "gpt-live-1.2");
    assert.equal(v.sessionConfig(who, env).model, "gpt-realtime-2.1");
  }
  assert.equal(v.sessionConfig(who, { VOICE_MODEL: "gpt-realtime-2.1-mini" }).model, "gpt-realtime-2.1-mini");
});

test("VOICE_MODEL still naming the retired gpt-live-1: every call runs on the new default, and the log says so once", t => {
  const warn = t.mock.method(console, "warn", () => {});
  const who = { author: "Bogdan", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, env = { VOICE_MODEL: "gpt-live-1" };
  for (let i = 0; i < 2; i++) {
    assert.equal(v.phoneUsesLive(env), true);
    assert.equal(v.webhookRoute("live.transport.incoming", "sip", env), "live");
    assert.equal(v.liveModel(env), "gpt-live-1.2");
    assert.equal(v.liveAcceptBody(who, env).session.model, "gpt-live-1.2");
    assert.equal(v.liveSessionBody(who, "v=0", env).session.model, "gpt-live-1.2");
    assert.equal(v.sessionConfig(who, env).model, "gpt-realtime-2.1");
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /VOICE_MODEL names gpt-live-1,.*calls run on gpt-live-1\.2/);
});

test("src/ names gpt-live-1 twice: its price, and the old name that is replaced", () => {
  const dir = new URL("../src/", import.meta.url), found = [];
  for (const f of fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith(".ts")))
    for (const line of fs.readFileSync(new URL(f, dir), "utf8").split("\n")) if (/["'`]gpt-live-1["'`]/.test(line)) found.push(`${f}: ${line.trim().split(/ = |: /)[0]}`);
  assert.deepEqual(found.sort(), ['llmUsage.ts: "gpt-live-1"', "voice.ts: const RETIRED_LIVE_MODEL"]);
});

test("phone calls: the Live accept carries the call instructions, ballad, client delegation, no audio format", () => {
  const who = { author: "Bogdan", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" };
  const b = v.liveAcceptBody(who, {});
  assert.equal(b.session.type, "live");
  assert.equal(b.session.model, "gpt-live-1.2");
  assert.equal(b.session.audio.output.voice, "ballad");
  assert.equal(b.session.audio.output.format, undefined);
  assert.equal(b.session.delegation.type, "client");
  assert.match(b.session.instructions, /Gepetel/);
  assert.match(b.session.instructions, /Ge-Pe-Tel/);
  assert.equal(v.liveAcceptBody(who, { VOICE_VOICE: "verse" }).session.audio.output.voice, "verse");
  assert.equal(v.liveSessionBody(who, "v=0", {}).session.audio.output.voice, "ballad");
});

test("goodbye: said at the end of a line, Romanian and English, not mid-sentence", () => {
  for (const s of ["Bine, mersi, la revedere!", "Pa!", "Gata, pa pa", "Mulțumesc, o zi bună!", "Noapte bună", "Ne auzim!", "Te pup, pa", "Ok, bye!", "Thanks, talk to you later.", "Take care!", "See you", "Have a good one!", "Numai bine!"])
    assert.equal(v.isGoodbye(s), true, s);
  for (const s of ["Ce am mâine în calendar?", "Salut, ce faci?", "Pune-mi un reminder", "Spune-mi ce zi bună e pentru ședință și apoi mai vorbim despre buget și restul lucrurilor din calendar", "Hello there", "Papa a sunat", "", "Bine"])
    assert.equal(v.isGoodbye(s), false, s);
});

/** Play a call's captions in, as runLiveCall does: would the line be cut once it goes quiet? */
function hangsUp(captions) {
  const lines = [];
  let theyByeAt = -1, timer = false;
  for (const [who, text] of captions) {
    if (who === "gepetel") { v.addDelta(lines, who, text); timer = true; continue; }
    const heard = v.hearThem(lines, text, theyByeAt);
    theyByeAt = heard.theyByeAt;
    if (heard.timer !== "keep") timer = heard.timer === "restart";
  }
  return { cut: timer && v.goodbyeSaid(lines, theyByeAt), lines };
}

test("hanging up: their captions trailing his goodbye don't leave the line open, new words do (GEP-355)", () => {
  const ro = hangsUp([["them", "Mersi mult. Asta a fost tot"], ["gepetel", "Pa,"], ["them", ". Pa-pa"], ["gepetel", "pa."], ["them", "."]]);
  assert.equal(ro.cut, true);
  assert.deepEqual(ro.lines.map(l => l.text), ["Mersi mult. Asta a fost tot", "Pa,", ". Pa-pa.", "pa."], "the last '.' is on their line, not a new one");
  const en = [["them", "Thanks a lot, that's all I needed"], ["gepetel", "Bye!"], ["them", ". Bye"]];
  assert.equal(hangsUp(en).cut, true);
  for (const who of ["gepetel", "them"]) assert.equal(hangsUp([...en, [who, "."]]).cut, true, who);
  assert.equal(hangsUp([["them", "Mersi, pa"], ["gepetel", "Cu drag."], ["them", " "]]).cut, true, "his line after their goodbye");

  assert.equal(hangsUp([["gepetel", "O zi bună, pa!"], ["them", "Stai, încă ceva"]]).cut, false);
  assert.equal(hangsUp([["gepetel", "O zi bună, pa!"], ["them", "."], ["them", " Stai"]]).cut, false);
  assert.equal(hangsUp([["gepetel", "Pa!"], ["them", "Pa"], ["them", ", stai, încă ceva"]]).cut, false, "their goodbye went on");
  assert.equal(hangsUp([["them", "Ce am mâine?"], ["gepetel", "Ai o ședință la zece."], ["them", "."]]).cut, false, "mid-call");
  assert.deepEqual(hangsUp([["them", "."]]), { cut: false, lines: [] }, "nothing said yet");
});

test("the name is spoken as three syllables and written back as Gepetel", () => {
  assert.match(v.greeting("Romanian", false, "Body"), /Salut Body, Ge-Pe-Tel aici/);
  assert.doesNotMatch(v.greeting("Romanian", true), /\bGepetel\b/);
  assert.equal(v.writtenName("Hei, eu sunt Ge-Pe-Tel! Jeh-Peh-Tel here. Ge Pe Tel."), "Hei, eu sunt Gepetel! Gepetel here. Gepetel.");
  assert.equal(v.writtenName("Gepetel e tot Gepetel"), "Gepetel e tot Gepetel");
  const t = v.transcript([{ who: "gepetel", text: "Ge-Pe-Tel aici" }], new Date(0), new Date(60000), "Europe/Bucharest");
  assert.match(t, /You: Gepetel aici/);
  assert.match(v.transcriptionHint("Romanian"), /Gepetel/);
});

test("the opening: 'Salut Body, Gepetel aici' on pickup; on a call-back he waits, then 'am văzut că m-ai sunat', and a silent line gets 'Alo, vorbesc cu Body?'", () => {
  const pick = v.greeting("Romanian", false, "Body Ripa");
  assert.match(pick, /"Salut Body, Ge-Pe-Tel aici"/);
  assert.match(pick, /"Hey Body, this is Jeh-Peh-Tel"/);
  assert.match(pick, /nothing more/);
  assert.match(v.greeting("Romanian", true, "Body"), /Salut Body, Ge-Pe-Tel aici, am văzut că m-ai sunat/);
  assert.match(v.silentLine("Romanian", "Body"), /Alo, vorbesc cu Body\?/);
  assert.match(v.silentLine("English", "Body"), /Hello\? Is this Body\?/);
  assert.match(v.silentLine("Romanian", ""), /"Alo\?"/);
  assert.equal(v.firstName("Anca Ripa"), "Anca");
  assert.equal(v.firstName("+40722 123"), "");
  assert.ok(v.CALLBACK_WAIT_MS >= 3000 && v.CALLBACK_WAIT_MS <= 6000);
  const cb = v.liveSession({ author: "Body", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "", calledBack: true }, {});
  assert.match(cb.instructions, /am văzut că m-ai sunat/);
  const plain = v.liveSession({ author: "Body", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" }, {});
  assert.doesNotMatch(plain.instructions, /am văzut că m-ai sunat/);
});

test("during a call, what goes to WhatsApp is split off and the voice is told whether it really went", () => {
  assert.deepEqual(v.splitForChat("Mâine e deschis de la 11 la 23."), { spoken: "Mâine e deschis de la 11 la 23.", chat: "" });
  const s = v.splitForChat("E deschis de la 11. Ți-am trimis linkul.\n[[whatsapp]]\nTârgul de Crăciun Craiova: https://example.ro");
  assert.equal(s.spoken, "E deschis de la 11. Ți-am trimis linkul.");
  assert.match(s.chat, /^Târgul de Crăciun Craiova: https/);
  assert.match(v.spokenAfterSend(s.spoken, s.chat, true), /just sent/);
  assert.match(v.spokenAfterSend(s.spoken, s.chat, false), /FAILED/);
  assert.equal(v.spokenAfterSend("x", "", false), "x");
  assert.match(v.askNote("ce program are?", []), /\[\[whatsapp\]\]/);
});

test("a dialled leg's session starts deaf to turns (ring tone), with the same turn detection once they answer", () => {
  const who = { author: "Body", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" };
  assert.deepEqual(v.sessionConfig(who, {}).audio.input.turn_detection, v.TURN_DETECTION);
  const d = v.sessionConfig({ ...who, calledBack: true, dialled: true }, {}).audio.input.turn_detection;
  assert.equal(d.create_response, false);
  assert.equal(d.interrupt_response, false);
  assert.equal(d.eagerness, v.TURN_DETECTION.eagerness);
  assert.deepEqual(v.SILENCE_LADDER_MS, [1500, 8000, 14000]);
  assert.match(v.stillThereLine("Romanian"), /Alo\? Mă auziți\?/);
  assert.match(v.silentByeLine("Romanian"), /Revin mai târziu/);
});

test("a Live SIP session maps to the realtime id of the same pending call", () => {
  assert.equal(v.realtimeIdFor("live_u0_EmjcMp3oN6odfZqQB4bH10d7BeubS836"), "rtc_u0_EmjcMp3oN6odfZqQB4bH10d7BeubS836");
  assert.equal(v.realtimeIdFor("live_u2_EmjcLp3oMjZQdyOpohbLB3ww1pJrYAfw"), "rtc_u2_EmjcLp3oMjZQdyOpohbLB3ww1pJrYAfw");
  assert.equal(v.realtimeIdFor("rtc_u0_x"), "");
  assert.equal(v.realtimeIdFor("live_<x>"), "");
});

test("end_call is honoured only after a goodbye (he once hung up right after asking a question)", () => {
  assert.equal(v.mayHangUp([{ who: "them", text: "Alo?" }, { who: "gepetel", text: "Bună! Gepetel aici. Cum ți se pare?" }]), false);
  assert.equal(v.mayHangUp([{ who: "gepetel", text: "Mulțumesc, o seară bună, pa!" }]), true);
  assert.equal(v.mayHangUp([{ who: "them", text: "Bine, mersi, pa-pa" }, { who: "gepetel", text: "Cu drag" }]), true);
  assert.equal(v.mayHangUp([]), false);
});

test("a goodbye said since they last spoke counts, and so does their asking to end the call (2026-12-07)", () => {
  const call = [
    { who: "them", text: "Just say hi on me on WhatsApp and end this call." },
    { who: "gepetel", text: "Okay, I'll send that hello on WhatsApp and then wrap up this call." },
    { who: "them", text: "Gepetel, come stai oggi?" },
    { who: "gepetel", text: "Hi from you. Take care, and goodbye for now." },
    { who: "gepetel", text: "Quick update on that WhatsApp message." },
  ];
  assert.equal(v.mayHangUp(call), true);
  assert.equal(v.mayHangUp(call.slice(0, 3)), true, "they asked to end it, a line of noise after");
  assert.equal(v.mayHangUp([{ who: "gepetel", text: "Take care!" }, { who: "them", text: "Wait, one more thing" }, { who: "gepetel", text: "Sure, go ahead." }]), false, "a goodbye before they spoke again is spent");
  assert.equal(v.asksToEndCall("Poți să închizi acum"), true);
  assert.equal(v.asksToEndCall("Can you end this call?"), true);
  assert.equal(v.asksToEndCall("What did the call say?"), false);
});

test("the call-back greeting is said once, as the first words", () => {
  assert.match(v.greeting("English", true, "Ana Pop"), /once/);
  assert.match(v.greeting("English", true, "Ana Pop"), /never repeated/);
});

// "When I call him, I can hardly hear him" (2026-11-22). Nothing sets the
// level of a call: the audio goes from the phone network to the voice model
// and there is no volume setting on that side (only the voice, and on one
// model its speed). What is left is how he is told to speak — the prompt said
// "relaxed" and nothing about a phone line — and what he does when told he
// can't be heard: on that call "zi mai tare" was handed to the text brain as
// if it were something to look up, and nothing changed.
test("being heard: he speaks up on a phone line, and 'louder' is his to fix, not something to look up", () => {
  const who = { author: "Ana Pop", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "" };
  const s = v.instructions(who);
  assert.match(s, /Being heard:/);
  assert.match(s, /speak UP/);
  assert.doesNotMatch(s, /How you sound:[^\n]*relaxed/, "a relaxed voice is a quiet one");
  assert.match(s, /mai tare/);
  assert.match(s, /do not call ask_gepetel for it/i);
  assert.match(s, /for the rest of the call/);
  const live = v.liveSession(who, {}).instructions;
  assert.match(live, /Being heard:/);
  assert.match(live, /Never hand off a remark about how you sound/);
});

// "You should be able to call someone if they ask you to. Like a reminder.
// Call me at 9 to …" (the owner, 2026-11-23).
const CALL_ENV = { VOICE_ENABLED: "1", TWILIO_ACCOUNT_SID: "AC1", TWILIO_API_KEY_SID: "SK1", TWILIO_API_KEY_SECRET: "s3", VOICE_CALLER_ID: "+40700000000", OPENAI_PROJECT_ID: "proj_1", VOICE_CALLBACK_SECRET: SECRET };

test("a call they asked for: who may be rung, and why not", () => {
  const ok = { configured: true, digits: "40722555001", group: false, remainingS: 120, busy: false };
  assert.deepEqual(v.decideCallThem(ok), { called: true });
  assert.match(v.decideCallThem({ ...ok, configured: false }).why, /not set up/);
  assert.match(v.decideCallThem({ ...ok, group: true }).why, /group/);
  assert.match(v.decideCallThem({ ...ok, digits: "" }).why, /no phone number/);
  assert.match(v.decideCallThem({ ...ok, remainingS: 0 }).why, /no call minutes/);
  assert.match(v.decideCallThem({ ...ok, busy: true }).why, /already on a call/);
});

test("a call they asked for: only the number of the chat that asked, and what it is for waits for the leg", async () => {
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return { ok: true, text: async () => "" }; };
  const remaining = async () => 300;
  const r = await v.callThem("40722555002@s.whatsapp.net", "să iau pastilele", { remaining, env: CALL_ENV, fetchImpl });
  assert.deepEqual(r, { called: true });
  assert.equal(sent.length, 1);
  const body = new URLSearchParams(String(sent[0].init.body));
  assert.match(body.get("To"), /^sip:proj_1@sip\.api\.openai\.com;transport=tls\?x-gepetel-for=40722555002&/);
  assert.match(body.get("Twiml"), />\+40722555002<\/Number>/);
  assert.equal(body.get("From"), "+40700000000");
  // The leg, once announced, is told what the call is for — once.
  assert.equal(v.takeAskedReason("40722555002"), "să iau pastilele");
  assert.equal(v.takeAskedReason("40722555002"), "");
  // A group, a chat with no number behind it, no minutes, calls off: nothing is dialled.
  assert.equal((await v.callThem("120363000000000001@g.us", "x", { remaining, env: CALL_ENV, fetchImpl })).called, false);
  assert.equal((await v.callThem("231090816073921@lid", "x", { remaining, env: CALL_ENV, fetchImpl })).called, false);
  assert.equal((await v.callThem("40722555003@s.whatsapp.net", "x", { remaining: async () => 0, env: CALL_ENV, fetchImpl })).called, false);
  assert.equal((await v.callThem("40722555003@s.whatsapp.net", "x", { remaining, env: { ...CALL_ENV, VOICE_ENABLED: "" }, fetchImpl })).called, false);
  assert.equal(sent.length, 1);
  // Twilio refuses: not called, and no reason left behind for the next leg.
  const refused = await v.callThem("40722555004@s.whatsapp.net", "x", { remaining, env: CALL_ENV, fetchImpl: async () => ({ ok: false, status: 500, text: async () => "no" }) });
  assert.deepEqual(refused, { called: false, why: "the call could not be placed" });
  assert.equal(v.takeAskedReason("40722555004"), "");
  // Too old to be this call's reason.
  await v.callThem("40722555005@s.whatsapp.net", "old", { remaining, env: CALL_ENV, fetchImpl });
  assert.equal(v.takeAskedReason("40722555005", Date.now() + v.ASKED_CALL_TTL_MS + 1000), "");
});

test("a call they asked for: he says why he is calling, not 'saw you called'", () => {
  const who = { author: "Ana Pop", language: "Romanian", timezone: "Europe/Bucharest", aboutThem: "", calledBack: true, dialled: true };
  const asked = v.sessionConfig({ ...who, reason: "să iau pastilele" }, {}).instructions;
  assert.match(asked, /\[This call\] YOU are phoning THEM/);
  assert.match(asked, /«să iau pastilele»/);
  assert.match(asked, /Ana/);
  assert.doesNotMatch(asked, /am văzut că m-ai sunat/);
  // A missed call rung back is still that.
  assert.match(v.sessionConfig(who, {}).instructions, /am văzut că m-ai sunat/);
  assert.match(v.askedCallOpening("English", "", "x".repeat(900)), /«x{300}»/, "a long reason is cut, not sent whole");
});

test("narrator: connecting to their services is never said — a question about the world hears no \"calendar\" or \"mail\"", () => {
  let now = 0;
  const said = [];
  const n = new v.Narrator((what, fallback) => said.push([fallback ? "fallback" : "step", what]), () => false, () => now);
  n.start();
  for (const server of ["computer", "gmail_x_example_com", "google_calendar_x_example_com", "gmail_work_example_com"]) { now += 100; n.step({ phase: "start", kind: "list", server }); }
  now = 3500; n.tick();
  assert.deepEqual(said, [["fallback", ""]], "a timed 'still on it', naming nothing");
  now = 5000; n.step({ phase: "start", kind: "search" });
  now = 8000; n.tick();
  assert.deepEqual(said[1], ["step", "searching the web"]);
  const took = n.finish();
  assert.match(took, /list gmail_x_example_com/, "the record still shows where the time went");
});

test("still on it, with nothing looked at yet: no place is named", () => {
  const quiet = v.progressInstructions("Romanian", "", true);
  assert.match(quiet, /Don't name any place/);
  assert.doesNotMatch(quiet, /Încă mă uit prin calendar/);
  assert.match(v.progressInstructions("Romanian", "searching their mail", true), /last step: searching their mail/);
});

test("the note a request carries says what was just answered, when it waited behind another", () => {
  const plain = v.askNote("Când am zborul?", []);
  assert.match(plain, /\]\nCând am zborul\?$/);
  const note = v.askNote("Și de la ce terminal?", [], "[They said the request below while…]");
  assert.match(note, /\]\n\[They said the request below while…\]\nȘi de la ce terminal\?$/);
});

test("the call note says where a message to them goes only when they ask for one", () => {
  assert.equal(v.toThem("Just say hi to me on WhatsApp and end this call."), true);
  assert.equal(v.toThem("Trimite-mi adresa"), true);
  assert.equal(v.toThem("Scrie-mi un mesaj cu linkul"), true);
  assert.equal(v.toThem("Când a cumpărat Microsoft GitHub?"), false);
  assert.match(v.askNote("text me the address", []), /not sending it/);
  assert.doesNotMatch(v.askNote("when is my flight?", []), /not sending it/);
});
