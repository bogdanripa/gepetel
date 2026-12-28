// GEP-272: the pure rules of the out-of-credits catch-up — what is recorded,
// what is kept, what the note says — and turn.ts remembering which folded
// lines were addressed. No Mongo, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const b = (await import("../dist/creditsBacklog.js")).default;
const turns = (await import("../dist/turn.js")).default;
const H = 3600_000;
const item = (author, text, at = new Date()) => ({ author, authorPhone: "", messageId: "", text, at });

test("AC1: shouldRecord — 1:1 yes, group mentioned/repliedToBot yes, follow-up window no, plain 429 no", () => {
  assert.equal(b.shouldRecord({ isGroup: false, mentioned: true, outOfCredits: true }), true);
  // util.addressing makes a 1:1 always mentioned; even if not, a 1:1 is recorded.
  assert.equal(b.shouldRecord({ isGroup: false, mentioned: false, outOfCredits: true }), true);
  // In a group, "mentioned" is by name (GEP-270) or a reply to him.
  assert.equal(b.shouldRecord({ isGroup: true, mentioned: true, outOfCredits: true }), true);
  // Reached the model only through the follow-up window.
  assert.equal(b.shouldRecord({ isGroup: true, mentioned: false, outOfCredits: true }), false);
  // A plain rate limit never reaches the out-of-credits branch; if it did, nothing.
  assert.equal(b.shouldRecord({ isGroup: false, mentioned: true, outOfCredits: false }), false);
  assert.equal(b.shouldRecord({ isGroup: true, mentioned: true, outOfCredits: false }), false);
});

test("AC2: keepLatest keeps the latest 3 of 5, in order", () => {
  const five = [1, 2, 3, 4, 5].map(i => item("A", `m${i}`));
  assert.deepEqual(b.keepLatest(five).map(i => i.text), ["m3", "m4", "m5"]);
  assert.equal(b.MAX_ITEMS, 3);
});

test("AC2: fresh drops anything older than 24h", () => {
  const now = Date.parse("2026-12-17T12:00:00Z");
  const items = [item("A", "old", new Date(now - 25 * H)), item("B", "edge", new Date(now - 24 * H)), item("C", "new", new Date(now - 1 * H))];
  assert.deepEqual(b.fresh(items, now).map(i => i.text), ["edge", "new"]);
});

test("AC5: the note lists each item's author, time (in the chat's zone) and text", () => {
  const now = new Date("2026-12-17T09:00:00Z");
  const note = b.catchUpNote([
    item("Aaron", "@Gepetel remind every other day before 31 dec to register for the hackathon", new Date("2026-12-17T05:29:00Z")),
    item("Mira", "and the  venue?\nthanks", new Date("2026-12-16T23:10:00Z")),
  ], "UTC", { now });
  assert.match(note, /- Aaron, 05:29 UTC: @Gepetel remind every other day before 31 dec/);
  assert.match(note, /- Mira, yesterday 23:10 UTC: and the venue\? thanks/, "multi-line text folded to one line, older day marked");
  assert.match(note, /out of credits/);
  assert.match(note, /answer exactly: no answer/);
  assert.doesNotMatch(note, /\{\{/, "every placeholder filled");
  const bucharest = b.catchUpNote([item("Ana", "x", new Date("2026-12-17T05:29:00Z"))], "Europe/Bucharest", { now });
  assert.match(bucharest, /- Ana, 07:29 Europe\/Bucharest: x/);
});

test("a note folded into a live reply never asks for 'no answer' (it would silence that reply)", () => {
  const note = b.catchUpNote([item("Ana", "x")], "UTC", { live: true });
  assert.doesNotMatch(note, /answer exactly: no answer/);
  assert.match(note, /leave it out/);
  // In a group the newest message may be one he would stay quiet on; a
  // request that still stands must not vanish into that silence.
  assert.match(note, /still stands gets its answer in this reply even if the newest message alone would need no reply/);
});

test("both endings of the note come from prompts/, not from code", () => {
  const read = f => fs.readFileSync(new URL(`../prompts/${f}.txt`, import.meta.url), "utf8").trim();
  assert.ok(b.catchUpNote([item("Ana", "x")], "UTC").endsWith(read("catch-up-credits-stale")));
  assert.ok(b.catchUpNote([item("Ana", "x")], "UTC", { live: true }).endsWith(read("catch-up-credits-live")));
  const src = fs.readFileSync(new URL("../src/creditsBacklog.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /has moved on/, "no prompt text left in creditsBacklog.ts");
});

test("isStale: empty or 'no answer' (any case) is silence", () => {
  assert.equal(b.isStale(""), true);
  assert.equal(b.isStale("  "), true);
  assert.equal(b.isStale("No answer"), true);
  assert.equal(b.isStale("no answer."), true);
  assert.equal(b.isStale("Sorry, was out of credits — reminder set."), false);
});

test("itemsFromLines splits 'Author: text' on the first ': ' and skips our own notes", () => {
  const at = new Date("2026-12-17T05:00:00Z");
  const got = b.itemsFromLines(["Ana: time: 10:00?", "[note] While you were answering…", "", "Dan: ok"], at);
  assert.deepEqual(got.map(i => [i.author, i.text]), [["Ana", "time: 10:00?"], ["Dan", "ok"]]);
  assert.equal(got[0].at, at);
});

test("turn.ts: the mention flag survives pullPending and closeTurn (unusedAddressed / mergedAddressed)", () => {
  const t = turns.beginTurn("c_addr");
  turns.offerToTurn("c_addr", "Ana: @Gepetel first", true);
  turns.offerToTurn("c_addr", "Dan: chatter", false);
  assert.deepEqual(turns.pullPending(t), ["Ana: @Gepetel first", "Dan: chatter"]);
  turns.offerToTurn("c_addr", "Dan: more chatter", false);
  turns.offerToTurn("c_addr", "Mira: Gepetel, and me?", true);
  const r = turns.closeTurn(t);
  turns.delivered("c_addr");
  assert.deepEqual(r.unused, ["Dan: more chatter", "Mira: Gepetel, and me?"]);
  assert.deepEqual(r.unusedAddressed, ["Mira: Gepetel, and me?"]);
  assert.deepEqual(r.mergedAddressed, ["Ana: @Gepetel first", "Mira: Gepetel, and me?"]);
  assert.equal(r.sawMention, true);
});

// ── The daily limit (GEP-374) ───────────────────────────────────────────────
const limited = (author, text, at) => ({ ...item(author, text, at), reason: "limit" });
const prompt = f => fs.readFileSync(new URL(`../prompts/${f}.txt`, import.meta.url), "utf8").trim();

test("GEP-374: the limit note, in both forms, says nothing of credits, a balance or an outage", () => {
  for (const live of [false, true]) {
    const note = b.catchUpNote([limited("Dan", "@Gepetel pin the sheet", new Date("2026-12-27T11:36:00Z"))], "UTC", { live, now: new Date("2026-12-27T12:00:00Z") });
    assert.match(note, /daily message limit was reached/);
    assert.match(note, /- Dan, 11:36 UTC: @Gepetel pin the sheet/);
    assert.doesNotMatch(note, /credit|balance|outage|sorry|\{\{/i);
    assert.ok(note.endsWith(prompt(live ? "catch-up-credits-live" : "catch-up-credits-stale")));
  }
});

test("GEP-374: the credits note is the template as it was, reason given or not", () => {
  const at = new Date("2026-12-17T05:29:00Z"), now = new Date("2026-12-17T09:00:00Z");
  const want = prompt("catch-up-credits").replace("{{items}}", "- Ana, 05:29 UTC: x").replace("{{stale}}", prompt("catch-up-credits-stale"));
  assert.equal(b.catchUpNote([item("Ana", "x", at)], "UTC", { now }), want);
  assert.equal(b.catchUpNote([{ ...item("Ana", "x", at), reason: "credits" }], "UTC", { now }), want);
});

test("GEP-374: a chat with both kinds lists each under its own reason, in one note", () => {
  for (const live of [false, true]) {
    const note = b.catchUpNote([limited("Dan", "pin"), item("Ana", "remind"), limited("Mira", "poll")], "UTC", { live });
    const [credits, limit] = note.split("daily message limit was reached:");
    assert.match(credits, /- Ana, .*: remind/);
    assert.doesNotMatch(credits, /Dan|Mira/);
    assert.match(limit, /- Dan, .*: pin\n- Mira, .*: poll/);
    assert.doesNotMatch(note, /\{\{/);
  }
});
