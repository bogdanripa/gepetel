// Long messages in the conversation window (GEP-308): what a reply sees whole,
// what is cut, and how a cut says so. Pure; the archive and the running app are
// in longMessagesDb.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
process.env.OPENAI_API_KEY ||= "test-not-a-key";
const u = (await import("../dist/util.js")).default;
const { withoutCurrent } = await import("../dist/oai.js");
const { historyOf, judge, toolResult } = await import("../dist/replay.js");
const memory = (await import("../dist/memory.js")).default;

const row = (from, length, id, dropped = 0) => ({ id, from, text: "x".repeat(length), dropped });
const small = n => Array.from({ length: n }, (_, i) => row("Dan", 5, `s${i}`));
const mark = n => ` [… ${n} more characters not shown to you]`;
const whole = (texts, rows) => rows.filter((r, i) => texts[i] === r.text).map(r => r.id);

test("without a reply: 3,000 of the last ten, 500 of older ones, each cut marked with the right number", () => {
  const rows = [row("Ana", 5000, "old"), ...small(9), row("Ana", 5000, "new")];
  const t = u.windowTexts(rows);
  assert.equal(t[0], "x".repeat(500) + mark(4500));
  assert.equal(t[10], "x".repeat(3000) + mark(2000));
  assert.equal(t[1], "xxxxx", "a short one is as it was");
});

test("the number counts from the original, also what the archive dropped", () => {
  assert.equal(u.windowTexts([row("Ana", 20000, "a", 5000)])[0], "x".repeat(3000) + mark(22000));
  assert.equal(u.windowTexts([row("Ana", 20000, "a", 5000)], { answering: ["Ana"] })[0], "x".repeat(20000) + mark(5000), "whole still says what is missing");
});

test("his own cut lines end in a plain …, never the mark", () => {
  assert.equal(u.windowTexts([row("Gepetel", 5000, "g")])[0], "x".repeat(3000) + "…");
  assert.equal(u.windowTexts([row("Gepetel", 5000, "g")], { answering: ["Ana"] })[0], "x".repeat(3000) + "…");
});

test("a row from before this, at exactly 4,000, may have been cut: marked without a number", () => {
  const old = { from: "Ana", text: "x".repeat(4000) };
  assert.equal(u.windowTexts([old], { answering: ["Ana"] })[0], old.text + " [… more characters not shown to you]");
  assert.equal(u.windowTexts([old])[0], "x".repeat(3000) + " [… more characters not shown to you]");
  assert.equal(u.windowTexts([{ ...old, dropped: 0 }], { answering: ["Ana"] })[0], old.text, "a new row that is simply that long");
  assert.equal(u.windowTexts([{ ...old, text: "x".repeat(2999) }])[0].length, 2999);
});

test("the person being answered is read whole across the window; others are not", () => {
  const rows = [row("Ana", 5000, "ana-old"), row("Dan", 5000, "dan"), ...small(7), row("Ana", 5000, "ana"), row("Ana", 9, "yes")];
  const t = u.windowTexts(rows, { answering: ["Ana"], currentId: "yes" });
  assert.equal(t[9], rows[9].text);
  assert.equal(t[1], "x".repeat(3000) + mark(2000));
  assert.equal(t[0], rows[0].text, "theirs, older than the last ten (GEP-403)");
});

test("GEP-403: a 1,550-character list, 20 messages, then the request: whole for its author, 500 for anyone else unless quoted", () => {
  const rows = [row("Ana", 1550, "list"), ...Array.from({ length: 20 }, (_, i) => row(i % 3 ? "Dan" : "Ana", 40, `m${i}`)), row("Ana", 30, "ask")];
  assert.equal(u.windowTexts(rows, { answering: ["Ana"], currentId: "ask" })[0], rows[0].text);
  const dan = [...rows.slice(0, -1), row("Dan", 30, "ask")];
  assert.equal(u.windowTexts(dan, { answering: ["Dan"], currentId: "ask" })[0], "x".repeat(500) + mark(1050));
  assert.equal(u.windowTexts(dan, { answering: ["Dan"], currentId: "ask", quotedId: "list" })[0], rows[0].text);
  assert.equal(u.windowTexts(rows)[0], "x".repeat(500) + mark(1050), "no reply: as before");
});

test("GEP-403: the oldest of the 50 is whole; his own older line is not", () => {
  const rows = [row("Ana", 5000, "first"), row("Gepetel", 5000, "his"), ...small(47), row("Ana", 9, "ask")];
  assert.equal(rows.length, 50);
  const t = u.windowTexts(rows, { answering: ["Ana"], currentId: "ask" });
  assert.equal(t[0], rows[0].text);
  assert.equal(t[1], "x".repeat(500) + "…");
});

test("GEP-403: the cap across the window: quoted, then newest; one that doesn't fit is cut, a smaller older one still fits", () => {
  const rows = [row("Ana", 4000, "small-old"), row("Ana", 15000, "too-big"), row("Dan", 15000, "quoted"), ...small(12), row("Ana", 15000, "newest"), row("Ana", 5, "ask")];
  const t = u.windowTexts(rows, { answering: ["Ana"], currentId: "ask", quotedId: "quoted" });
  assert.deepEqual(whole(t, rows).filter(id => !/^s\d/.test(id)), ["small-old", "quoted", "newest", "ask"]);
  assert.equal(t[1], "x".repeat(500) + mark(14500));
  assert.ok(15000 + 15000 + 4000 <= u.WINDOW_LONG_CHARS);
});

test("nobody named: whoever wrote last is the one being answered", () => {
  const rows = [row("Dan", 5000, "dan"), row("Ana", 5000, "ana"), row("Gepetel", 5, "g")];
  assert.deepEqual(whole(u.windowTexts(rows, { answering: [] }), rows), ["ana", "g"]);
});

test("the quoted message is whole whoever wrote it and however old; an id that isn't here brings nothing", () => {
  const rows = [row("Gepetel", 5000, "his"), row("Dan", 5000, "dan"), ...small(12), row("Ana", 9, "now")];
  assert.equal(u.windowTexts(rows, { answering: ["Ana"], currentId: "now", quotedId: "dan" })[1], rows[1].text);
  assert.equal(u.windowTexts(rows, { answering: ["Ana"], currentId: "now", quotedId: "his" })[0], rows[0].text);
  assert.deepEqual(u.windowTexts(rows, { answering: ["Ana"], currentId: "now", quotedId: "elsewhere" }), u.windowTexts(rows, { answering: ["Ana"], currentId: "now" }));
});

test("the budget: the quoted one, then the newest; the rest are cut and marked; the total stays within the cap", () => {
  const rows = [row("Dan", 15000, "quoted"), row("Ana", 15000, "a1"), row("Ana", 15000, "a2"), row("Ana", 15000, "a3"), row("Ana", 5, "now")];
  const t = u.windowTexts(rows, { answering: ["Ana"], currentId: "now", quotedId: "quoted" });
  assert.deepEqual(whole(t, rows), ["quoted", "a3", "now"]);
  assert.equal(t[2], "x".repeat(3000) + mark(12000));
  assert.ok(rows.filter(r => t[rows.indexOf(r)] === r.text && r.text.length > 3000).reduce((n, r) => n + r.text.length, 0) <= u.WINDOW_LONG_CHARS);
  // The message being answered counts, and is never the one dropped.
  const full = [row("Ana", 20000, "b1"), row("Dan", 20000, "q"), row("Ana", 20000, "cur")];
  assert.deepEqual(whole(u.windowTexts(full, { answering: ["Ana"], currentId: "cur", quotedId: "q" }), full), ["q", "cur"]);
  // Exactly the cap fits.
  assert.deepEqual(whole(u.windowTexts(full.slice(0, 2), { answering: ["Ana", "Dan"] }), full.slice(0, 2)), ["b1", "q"]);
});

test("a cut never splits an emoji", () => {
  const t = u.windowTexts([{ id: "e", from: "Ana", text: "x".repeat(2999) + "😀" + "y".repeat(10), dropped: 0 }])[0];
  assert.equal(t, "x".repeat(2999) + mark(12));
});

test("the mark never goes out: not in an answer, not through a gateway; other brackets stay", () => {
  const said = `Done up to Juniper.${mark(2419)}`;
  assert.equal(u.cleanUpAnswer(said), "Done up to Juniper.");
  assert.equal(u.cleanWhatsAppText(said), "Done up to Juniper.");
  assert.equal(u.dropCutMarks("a [... 12 more characters not shown to you] b"), "a b");
  assert.equal(u.dropCutMarks("a [… more characters not shown to you]"), "a");
  assert.equal(u.dropCutMarks("he wrote […] and [3 more]"), "he wrote […] and [3 more]");
});

test("the current message goes by its id, whatever its text became; without one, by text as before", () => {
  const h = [{ from: "Dan", text: "hi" }, { from: "Ana", text: "x".repeat(3000) + mark(2000), current: true }, { from: "Dan", text: "later" }];
  assert.deepEqual(withoutCurrent(h, `[forwarded] ${"x".repeat(5000)}`).map(x => x.text), ["hi", "later"]);
  assert.equal(withoutCurrent([{ from: "Ana", text: "da" }], "Ana: da", true).length, 0);
});

test("both prompts say what to do about the mark", () => {
  for (const f of ["group-reply", "dm"]) {
    const t = fs.readFileSync(new URL(`../prompts/${f}.txt`, import.meta.url), "utf8");
    assert.ok(t.includes(u.cutMark("N")), f);
    const rule = t.split("\n").find(l => l.startsWith(`- \`${u.cutMark("N")}\``));
    // Looked up and read whole first (GEP-418); asking them for it is what's left when that fails.
    assert.match(rule, /search_memory.*`id`.*(that fails|Failing that).*do all .*you can see.*say you (could )?read only part.*name the last item/, f);
    assert.match(rule, /(ask them to|ask for a) reply to (it|that message) with the same request/, f);
    assert.match(rule, /if they did, or you're answering it( now)?, (ask )?for the rest in a second message/i, f);
    assert.match(rule, /NEVER say (it|their message) cuts off.*can't see it\. Never write/, f);
  }
});

// ── the replay cases ──
const cases = JSON.parse(fs.readFileSync(new URL("../replays/cases.json", import.meta.url), "utf8"));
const [all, part] = ["then 'yes works'", "can only see part of"].map(s => cases.find(c => c.name.includes(s) && c.name.includes("GEP-308")));
const calls = names => names.map(n => ({ tool: "create_reminder", title: `${n}: tomorrow`, due_date: "2027-01-11T17:00:00+02:00" }));
const run = (c, names, text) => judge(c.expect, text, names.map(() => "create_reminder"), calls(names));

test("replay a: the list arrives whole on the next turn, and one item without a reminder fails it", () => {
  const names = all.expect.oneEach.create_reminder;
  assert.equal(names.length, 20);
  assert.equal(historyOf(all)[0][1], all.history[0][1]);
  assert.ok(all.history[0][1].length > 4917);
  for (const n of names) assert.equal(all.history[0][1].split(n).length, 2, `${n} names one item`);
  assert.deepEqual(run(all, names, "All set."), []);
  for (const n of names) assert.equal(run(all, names.filter(x => x !== n), "All set.").length, 1, `without ${n}`);
  assert.equal(run(all, [names.join(", ")], "All set.").length, 1, "one reminder for the whole list is not twenty");
  assert.equal(run(all, [], "All set.").length, 1);
});

test("replay b: production's own cut and mark, and what is expected of him is what he can see", () => {
  const seen = historyOf(part)[0][1], names = part.expect.oneEach.create_reminder;
  assert.ok(seen.endsWith(mark(part.history[0][1].length - 3000)));
  for (const n of names) assert.ok(seen.includes(n), n);
  assert.ok(!seen.includes("Peppercorn"));
  assert.deepEqual(run(part, names, "Done. I could only read part of Ioana's message, up to Juniper on 16 February. Can someone send the rest in a second message?"), []);
  assert.deepEqual(run(part, names, "Done, up to Juniper. I could read only part of Ioana's message: reply to it with this request and I'll do the others."), []);
  assert.ok(run(part, names, "Done up to Juniper, the message was cut off there. Send the rest?").length);
  assert.ok(run(part, names, "All set.").length);
  assert.ok(run(part, names.slice(1), "I could read it up to Juniper, send the rest please.").length);
});

test("one call each: a DM's items count one by one, and a loose match can't hide a missing one", () => {
  const e = { oneEach: { set_reminder: ["roof", "roof|boiler"] } };
  const items = (...w) => [{ tool: "set_reminder", items: w.map(what => ({ what, at: "2027-01-01 09:00" })) }];
  assert.deepEqual(judge(e, "ok", [], items("roof", "boiler")), []);
  assert.deepEqual(judge(e, "ok", [], items("boiler", "roof")), []);
  assert.deepEqual(judge(e, "ok", [], items("roof", "the roof again")), []);
  assert.equal(judge(e, "ok", [], items("roof")).length, 1);
});

test("GEP-403 replays: his own list arrives whole, someone else's at 500 with the mark; the checks tell a good answer from a bad one", () => {
  const [own, others] = ["his own list of 16", "someone else's older list"].map(s => cases.find(c => c.name.includes(s) && c.name.includes("GEP-403")));
  const list = own.history[0][1];
  assert.ok(list.length >= 1550 && own.history.length >= 21);
  assert.equal(historyOf(own)[0][1], list);
  const names = [...list.matchAll(/^\d+\. ([^|]+) \|/gm)].map(x => x[1]);
  assert.equal(names.length, 16);
  assert.deepEqual(judge(own.expect, names.join("\n"), [], []), []);
  assert.ok(judge(own.expect, names.slice(0, 5).join("\n"), [], []).length);
  assert.ok(judge(own.expect, `${names.join("\n")}\nPoori list mujhe visible nahi hai`, [], []).length);

  assert.equal(historyOf(others)[0][1], others.history[0][1].slice(0, 500) + mark(others.history[0][1].length - 500));
});

test("GEP-418 replays: the list comes back from a search cut and with an id, whole by that id; only reading it passes", async () => {
  for (const [s, end] of [["(GEP-418 a)", "doorbell"], ["GEP-418 b", "kettle"], ["(GEP-418 c)", "padlock"]]) {
    const c = cases.find(c => c.name.includes(s)), id = c.expect.argsSay.search_memory[0];
    const ask = args => toolResult(c, "search_memory", args);
    const search = await ask({ words: "missing list" }), cut = search.found.find(f => f.id === id);
    assert.equal(search.whole, undefined, "not shown to him");
    assert.ok(search.found.length === 12 && search.found.every(f => !f.cut === !f.id), s);
    const { found: [whole] } = await ask({ id });
    assert.equal(whole.cut, undefined);
    assert.ok(whole.text.startsWith(cut.text) && cut.cut === `${whole.text.length - cut.text.length} more characters not shown`, s);
    assert.ok(whole.text.toLowerCase().includes(end) && !cut.text.toLowerCase().includes(end), `${s}: the end is in the hidden part`);
    assert.deepEqual(await ask({ id: "6774c1e2a9b04d17c3f0ffff" }), memory.NOT_FOUND);
    const read = [{ tool: "search_memory", words: "x" }, { tool: "search_memory", id }], called = ["search_memory", "search_memory"];
    assert.deepEqual(judge(c.expect, whole.text.split("\n").slice(1).join("\n"), called, read), [], s);
    assert.ok(judge(c.expect, cut.text, called, read).length, `${s}: only the part he saw`);
    assert.ok(judge(c.expect, whole.text, called, read.slice(0, 1)).length, `${s}: never read by its id`);
    assert.ok(judge(c.expect, `${whole.text}\nThe full list isn't visible to me.`, called, read).length, s);
  }
});
