// GEP-284: a catch-up answer quotes the request it answers — which id, the
// name fallback, the provider body shape, and the retry unquoted. Model and
// provider mocked; no Mongo.
import { test } from "node:test";
import assert from "node:assert/strict";

const b = (await import("../dist/creditsBacklog.js")).default;
const gw = await import("../dist/wagateway.js");
const G = "120363000000000001@g.us", DM = "40712345678@s.whatsapp.net";
const item = (author, text, messageId = "") => ({ author, authorPhone: "", messageId, text, at: new Date() });
const quiet = async (fn) => {
  const keep = console.error; console.error = () => {};
  try { return await fn(); } finally { console.error = keep; }
};

// A turn with the generator answering `answer` and a provider that records
// every send; `fail(quotedId)` makes a send fail.
function deps({ answer = "Reminders are set every alternate day at 6 PM.", canQuote = true, fail = () => false } = {}) {
  const sent = [], logged = [];
  return {
    sent, logged,
    leftGroup: async () => false,
    dailyLimitReached: async () => false,
    timezone: async () => "UTC",
    generate: async () => ({ answer }),
    canQuote: () => canQuote,
    send: async (chatId, isGroup, text, quotedId) => {
      sent.push({ chatId, text, quotedId });
      return !fail(quotedId);
    },
    log: async (chatId, isGroup, action, reply) => { logged.push({ action, reply }); },
  };
}

test("AC1: a group catch-up with one item quotes its messageId, answer unchanged", async () => {
  const d = deps();
  assert.equal(await b.catchUpTurn(G, true, [item("Aaron", "@gepetel remind me", "wamid.A1")], d), "replied");
  assert.deepEqual(d.sent, [{ chatId: G, text: "Reminders are set every alternate day at 6 PM.", quotedId: "wamid.A1" }]);
  assert.equal(d.logged[0].reply, "Reminders are set every alternate day at 6 PM.");
});

test("AC2: with several items the latest one with a messageId is quoted", () => {
  assert.equal(b.quoteTarget([item("A", "1", "id1"), item("B", "2", "id2"), item("C", "3", "")]), "id2");
  assert.equal(b.quoteTarget([item("A", "1", "id1"), item("B", "2", "id2")]), "id2");
  assert.equal(b.quoteTarget([item("A", "1"), item("B", "2")]), "");
  assert.equal(b.quoteTarget([]), "");
});

test("AC3: no messageId in a group → prefixed with the latest requester, sent unquoted", async () => {
  const d = deps();
  await b.catchUpTurn(G, true, [item("Mira", "x"), item("Aaron", "@gepetel what is the update")], d);
  assert.equal(d.sent.length, 1);
  assert.equal(d.sent[0].quotedId, undefined);
  assert.equal(d.sent[0].text, "@Aaron, Reminders are set every alternate day at 6 PM.");
  assert.equal(d.logged[0].reply, d.sent[0].text, "the log records what went out");
});

test("AC3: no prefix when the answer already names the requester (full name or a word of it, any case)", () => {
  const its = [item("Aaron Smith", "q")];
  assert.equal(b.withRequester("Aaron, it's done.", true, its), "Aaron, it's done.");
  assert.equal(b.withRequester("done, @aaron smith", true, its), "done, @aaron smith");
  assert.equal(b.withRequester("Done.", true, its), "@Aaron Smith, Done.");
  // A word inside another word is not a mention.
  assert.equal(b.withRequester("Aaronson is not him.", true, [item("Aaron", "q")]), "@Aaron, Aaronson is not him.");
  // Nobody named, or a Member-xxx handle (scrubbed on the way out): nothing to add.
  assert.equal(b.withRequester("Done.", true, [item("", "q")]), "Done.");
  assert.equal(b.withRequester("Done.", true, [item("Member-a1b", "q")]), "Done.");
});

test("AC3: a provider that can't quote falls back to the name", async () => {
  const d = deps({ canQuote: false });
  await b.catchUpTurn(G, true, [item("Aaron", "q", "wamid.A1")], d);
  assert.deepEqual(d.sent.map(s => [s.text, s.quotedId]), [["@Aaron, Reminders are set every alternate day at 6 PM.", undefined]]);
});

test("AC4: a quoted send that fails is retried once unquoted, with the fallback; the answer is delivered", async () => {
  const d = deps({ fail: q => !!q });
  assert.equal(await quiet(() => b.catchUpTurn(G, true, [item("Aaron", "q", "wamid.gone")], d)), "replied");
  assert.deepEqual(d.sent.map(s => [s.text, s.quotedId]), [
    ["Reminders are set every alternate day at 6 PM.", "wamid.gone"],
    ["@Aaron, Reminders are set every alternate day at 6 PM.", undefined],
  ]);
  assert.equal(d.logged[0].reply, "@Aaron, Reminders are set every alternate day at 6 PM.");
  // A send that throws is a failure too: still exactly one retry.
  const t = deps();
  t.send = async (c, g, text, quotedId) => { t.sent.push({ text, quotedId }); if (quotedId) throw new Error("400"); return true; };
  await quiet(() => b.catchUpTurn(G, true, [item("Aaron", "q", "wamid.x")], t));
  assert.equal(t.sent.length, 2);
  assert.equal(t.sent[1].quotedId, undefined);
});

test("AC5: a 1:1 quotes the same way; without an id it is sent plain", async () => {
  const d = deps();
  await b.catchUpTurn(DM, false, [item("Ana", "remind me", "wamid.D1")], d);
  assert.deepEqual(d.sent.map(s => [s.text, s.quotedId]), [["Reminders are set every alternate day at 6 PM.", "wamid.D1"]]);
  const p = deps();
  await b.catchUpTurn(DM, false, [item("Ana", "remind me")], p);
  assert.deepEqual(p.sent.map(s => [s.text, s.quotedId]), [["Reminders are set every alternate day at 6 PM.", undefined]]);
  // And a failed quote in a 1:1 retries plain, no name.
  const f = deps({ fail: q => !!q });
  await quiet(() => b.catchUpTurn(DM, false, [item("Ana", "x", "wamid.D2")], f));
  assert.equal(f.sent[1].text, "Reminders are set every alternate day at 6 PM.");
});

test("a stale catch-up sends nothing, quoted or not", async () => {
  const d = deps({ answer: "no answer" });
  assert.equal(await b.catchUpTurn(G, true, [item("Aaron", "q", "wamid.A1")], d), "stale");
  assert.equal(d.sent.length, 0);
});

test("wa-gateway body: a quote is Meta's context.message_id", () => {
  const p = gw.textPayload(G, "hello", [], "wamid.Q");
  assert.deepEqual(p.context, { message_id: "wamid.Q" });
  assert.deepEqual(p.text, { body: "hello" });
  assert.equal(p.to, G);
  assert.equal(p.type, "text");
});

test("AC6: wa-gateway body without a quote carries no context (every other send)", () => {
  for (const q of [undefined, "", "  "]) {
    const p = gw.textPayload(DM, "hello", ["40712345678"], q);
    assert.equal("context" in p, false);
    assert.deepEqual(p, { to: "40712345678", recipient_type: "individual", type: "text", text: { body: "hello" }, mentions: ["40712345678"] });
  }
  assert.equal(gw.default.supportsQuotes(), true);
});
