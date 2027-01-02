// The tool loop shared by the 1:1 and group replies, against a stubbed model.
import { test } from "node:test";
import assert from "node:assert/strict";

const { runToolLoop, MAX_TOOL_ROUNDS } = (await import("../dist/toolLoop.js")).default;
const turns = (await import("../dist/turn.js")).default;

const call = (name, args, id) => ({ type: "function_call", name, arguments: JSON.stringify(args), call_id: id });
const quiet = fn => async (...a) => { const l = console.log, w = console.warn; console.log = console.warn = () => {}; try { return await fn(...a); } finally { console.log = l; console.warn = w; } };

function stub(responses) {
  const reqs = [];
  return { reqs, create: async req => { reqs.push(req); const r = responses.shift(); if (r instanceof Error) throw r; return r; } };
}
const base = (s, extra = {}) => ({ create: s.create, model: "m", tools: () => ["t"], turn: null, label: "dm x", audience: "the user", ...extra });

test("runs a call, hands its output back, returns the text", quiet(async () => {
  const s = stub([{ id: "r2", output: [], output_text: "done it" }]);
  const seen = [];
  const r = await runToolLoop(base(s, {
    first: { id: "r1", output: [call("add", { a: 1 }, "c1")] },
    dispatch: async c => { seen.push(c.name, c.args); return { ok: true }; },
  }));
  assert.deepEqual(seen, ["add", { a: 1 }]);
  assert.equal(r.answer, "done it");
  assert.equal(r.responseId, "r2");
  assert.equal(s.reqs[0].previous_response_id, "r1");
  assert.deepEqual(s.reqs[0].input[0], { type: "function_call_output", call_id: "c1", output: '{"ok":true}' });
  assert.equal(s.reqs[0].tool_choice, "auto");
}));

test("every later round asks for the same cache as the first call", quiet(async () => {
  // A round without the key misses the cache the first call wrote (2026-12-27).
  const s = stub([{ id: "r2", output: [call("x", {}, "c2")] }, { id: "r3", output: [], output_text: "ok" }]);
  await runToolLoop(base(s, { cacheKey: "gepetel-group", first: { id: "r1", output: [call("x", {}, "c1")] }, dispatch: async () => 1 }));
  assert.deepEqual(s.reqs.map(r => r.prompt_cache_key), ["gepetel-group", "gepetel-group"]);
}));

test("a throwing tool is an error for the model, not for the reply", quiet(async () => {
  const s = stub([{ id: "r2", output: [], output_text: "" }]);
  const r = await runToolLoop(base(s, {
    first: { id: "r1", output: [call("x", {}, "c1")] }, emptyAnswer: "no answer",
    dispatch: async () => { throw new Error("nope"); },
  }));
  assert.equal(JSON.parse(s.reqs[0].input[0].output).error, "nope");
  assert.equal(r.answer, "no answer");
}));

test("past the round cap no call runs and the model must answer in text", quiet(async () => {
  const again = i => ({ id: `r${i}`, output: [call("x", {}, `c${i}`)] });
  const s = stub([...Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => again(i + 2)), { id: "last", output: [], output_text: "gave up" }]);
  let ran = 0;
  const r = await runToolLoop(base(s, { first: again(1), dispatch: async () => { ran++; return 1; } }));
  assert.equal(ran, MAX_TOOL_ROUNDS);
  assert.equal(s.reqs.at(-1).tool_choice, "none");
  assert.match(JSON.parse(s.reqs.at(-1).input[0].output).error, /NOT executed. Tell the user/);
  assert.equal(r.answer, "gave up");
}));

test("what arrives while writing is folded in, once more, as one message", quiet(async () => {
  const turn = turns.beginTurn("c_loop");
  turns.offerToTurn("c_loop", "Ana: and me");
  const s = stub([{ id: "r2", output: [], output_text: "both" }]);
  const r = await runToolLoop(base(s, { first: { id: "r1", output: [], output_text: "draft" }, turn, dispatch: async () => 0 }));
  assert.match(s.reqs[0].input[0].content, /Ana: and me/);
  assert.match(s.reqs[0].input[1].content, /NOT been sent/);
  assert.equal(r.answer, "both");
  assert.equal(turns.hasLiveTurn("c_loop"), false);
}));

test("a model call that throws still closes the turn", quiet(async () => {
  const turn = turns.beginTurn("c_loop2");
  const s = stub([new Error("500")]);
  await assert.rejects(runToolLoop(base(s, { first: { id: "r1", output: [call("x", {}, "c1")] }, turn, dispatch: async () => 0 })), /500/);
  assert.equal(turns.hasLiveTurn("c_loop2"), false);
}));

test("a huge thread starts fresh next time", quiet(async () => {
  const s = stub([]);
  const r = await runToolLoop(base(s, { first: { id: "r1", output: [], output_text: "hi", usage: { input_tokens: 200_000 } }, dispatch: async () => 0 }));
  assert.equal(r.responseId, "");
}));

test("a turn that did nothing but says it's on it gets one round to do it", quiet(async () => {
  const s = stub([
    { id: "r2", output: [call("look", {}, "c1")] },
    { id: "r3", output: [], output_text: "Your parcel is in Leipzig, due Tuesday." },
  ]);
  const asked = [];
  const r = await runToolLoop(base(s, {
    first: { id: "r1", output: [], output_text: "I'm checking your order now." },
    stalls: async a => { asked.push(a); return true; },
    dispatch: async () => ({ status: "in transit" }),
  }));
  assert.deepEqual(asked, ["I'm checking your order now."]);
  assert.match(s.reqs[0].input[0].content, /NOT been sent/);
  // The note is the system's, and says so: sent as a user line it was once
  // answered ("You're right — I didn't actually perform any action") to
  // someone whose first message had been "how do I add you to a group?".
  assert.equal(s.reqs[0].input[0].role, "developer");
  assert.match(s.reqs[0].input[0].content, /the person did not write this/);
  assert.match(s.reqs[0].input[0].content, /Do not reply to this note/);
  assert.equal(r.answer, "Your parcel is in Leipzig, due Tuesday.");
}));

test("a turn that did nothing and says it is DONE gets one round to do it or take it back", quiet(async () => {
  const s = stub([
    { id: "r2", output: [call("set_reminder", {}, "c1")] },
    { id: "r3", output: [], output_text: "Acum e setat: sâmbătă la 09:00, tenisul Anei la Ilinca." },
  ]);
  const r = await runToolLoop(base(s, {
    first: { id: "r1", output: [], output_text: "Ai dreptate. Am corectat și reminderul: mâine la 09:00." },
    stalls: async () => "claims",
    dispatch: async () => ({ ok: true }),
  }));
  assert.equal(s.reqs[0].input[0].role, "developer");
  assert.match(s.reqs[0].input[0].content, /you called no tool in this turn/);
  assert.match(s.reqs[0].input[0].content, /a text you wrote FOR them/);
  assert.equal(r.answer, "Acum e setat: sâmbătă la 09:00, tenisul Anei la Ilinca.");
}));

test("the stall check is asked once, and never of a turn that did work", quiet(async () => {
  let n = 0;
  const s1 = stub([{ id: "r2", output: [], output_text: "still on it" }]);
  const r1 = await runToolLoop(base(s1, { first: { id: "r1", output: [], output_text: "on it" }, stalls: async () => { n++; return true; }, dispatch: async () => 0 }));
  assert.equal(n, 1);
  assert.equal(r1.answer, "still on it");
  const s2 = stub([{ id: "r2", output: [], output_text: "checking now" }]);
  await runToolLoop(base(s2, { first: { id: "r1", output: [call("x", {}, "c1")] }, stalls: async () => { n++; return true; }, dispatch: async () => 0 }));
  assert.equal(n, 1);
}));

// previous_response_id carries the conversation over, not the instructions.
// Measured on the live API (2026-11-22): the round after a tool call, sent
// without them, answered a Romanian question in English with no persona.
test("the prompt goes with every later round: after a tool, and after a late message", quiet(async () => {
  const turn = turns.beginTurn("c_instr");
  const s = stub([
    { id: "r2", output: [], output_text: "one" },
    { id: "r3", output: [], output_text: "both" },
  ]);
  let prompt = "RULES v1";
  const r = await runToolLoop(base(s, {
    turn,
    first: { id: "r1", output: [call("look", {}, "c1")] },
    instructions: () => prompt,
    dispatch: async () => ({ ok: true }),
    // something lands while the first answer is being written
    onResponse: out => { if (out.id === "r2") { turns.offerToTurn("c_instr", "Ana: and the other one?"); prompt = "RULES v2"; } },
  }));
  assert.equal(s.reqs.length, 2);
  assert.equal(s.reqs[0].instructions, "RULES v1", "the round that reads the tool's result");
  assert.equal(s.reqs[1].instructions, "RULES v2", "read when the round is sent, so a change made mid-reply holds");
  assert.equal(r.answer, "both");
}));

test("the round a stall note opens is written under the prompt too", quiet(async () => {
  const s = stub([{ id: "r2", output: [], output_text: "Here is how." }]);
  await runToolLoop(base(s, {
    first: { id: "r1", output: [], output_text: "Checking now." },
    instructions: () => "RULES",
    stalls: async () => true,
    dispatch: async () => 0,
  }));
  assert.equal(s.reqs[0].instructions, "RULES");
  assert.equal(s.reqs[0].input[0].role, "developer");
}));

test("without a prompt to resend, a round is sent as before", quiet(async () => {
  const s = stub([{ id: "r2", output: [], output_text: "ok" }]);
  await runToolLoop(base(s, { first: { id: "r1", output: [call("x", {}, "c1")] }, dispatch: async () => 1 }));
  assert.ok(!("instructions" in s.reqs[0]));
}));

// GEP-244: a specific product link in the answer must have come from a tool or
// search this turn; otherwise it goes out as the shop's search link.
test("a product link a tool returned goes out as is; one it made up becomes a search link", quiet(async () => {
  const s = stub([{ id: "r2", output: [], output_text: "Kettle: https://www.amazon.com/Some-Kettle/dp/B00PNQXCY1\nScale: https://www.amazon.com/dp/B0SCALE123" }]);
  const r = await runToolLoop(base(s, {
    first: { id: "r1", output: [call("read_url", { url: "x" }, "c1")] },
    dispatch: async () => ({ text: "Kettle ₹479 https://www.amazon.com/Some-Kettle/dp/B00PNQXCY1?utm_source=x&ref=sr_1_1" }),
  }));
  assert.equal(r.answer, "Kettle: https://www.amazon.com/Some-Kettle/dp/B00PNQXCY1\nScale: https://www.amazon.com/s?k=Scale");
}));

test("web search url_citation annotations count as tool results; the message text does not vouch for itself", quiet(async () => {
  const text = "Grinder: https://www.amazon.in/dp/B0GRIND123 and kettle: https://www.amazon.in/dp/B0KETTL123";
  const r = await runToolLoop(base(s0(), {
    first: { id: "r1", output: [
      { type: "web_search_call", id: "ws1", status: "completed" },
      { type: "message", content: [{ type: "output_text", text, annotations: [{ type: "url_citation", url: "https://www.amazon.in/dp/B0GRIND123?utm_source=openai" }] }] },
    ], output_text: text },
    dispatch: async () => 0,
  }));
  assert.equal(r.answer, "Grinder: https://www.amazon.in/dp/B0GRIND123 and kettle: https://www.amazon.in/s?k=Grinder+and+kettle");
}));
function s0() { return stub([]); }

test("a product link the person sent may be echoed back", quiet(async () => {
  const r = await runToolLoop(base(s0(), {
    first: { id: "r1", output: [], output_text: "That one: https://www.amazon.de/dp/B0PASTED12" },
    knownUrls: ["https://www.amazon.de/dp/B0PASTED12"],
    dispatch: async () => 0,
  }));
  assert.equal(r.answer, "That one: https://www.amazon.de/dp/B0PASTED12");
}));

test("called by name and about to say nothing: one more look, and silence still stands if it stays", quiet(async () => {
  const silent = { id: "r1", output: [], output_text: "no answer" };
  const opts = { emptyAnswer: "no answer", lookAgainWhenSilent: true, dispatch: async () => ({ ok: true }) };
  const s = stub([{ id: "r2", output: [call("create_reminder", {}, "c1")] }, { id: "r3", output: [], output_text: "set" }]);
  assert.equal((await runToolLoop(base(s, { ...opts, first: silent }))).answer, "set");
  assert.equal(s.reqs[0].input[0].role, "developer");
  assert.match(s.reqs[0].input[0].content, /calls you by name/);

  const still = stub([{ id: "r2", output: [], output_text: "no answer" }]);
  assert.equal((await runToolLoop(base(still, { ...opts, first: silent }))).answer, "no answer");
  assert.equal(still.reqs.length, 1, "only once");

  const not = stub([]);
  assert.equal((await runToolLoop(base(not, { ...opts, lookAgainWhenSilent: false, first: silent }))).answer, "no answer");

  // After a tool ran (he left, he wrote to them privately), silence is the answer.
  const acted = stub([silent]);
  await runToolLoop(base(acted, { ...opts, first: { id: "r0", output: [call("leave_group", {}, "c1")] } }));
  assert.equal(acted.reqs.length, 1);
}));

test("callsHim: his name in their own words, not in a quote, a picture or a catch-up note", async () => {
  const { callsHim } = (await import("../dist/toolLoop.js")).default;
  assert.ok(callsHim("Vlad: @gepetel poti seta un reminder pt boarding?"));
  assert.ok(callsHim('Vlad: [replying to Mara: "la 18:15"] gepetel, ne amintești?'));
  assert.ok(!callsHim('Vlad: [replying to Gepetel: "Sunt Gepetel, un asistent AI."] haha'));
  assert.ok(!callsHim("Vlad: la 18:15"));
  assert.ok(!callsHim("[catch-up] Vlad: @gepetel?"));
});
