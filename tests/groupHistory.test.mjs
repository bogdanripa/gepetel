// The wait before greeting a new group, and reading the past a member shares
// (groupHistory.ts). No database, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import gh from "../dist/groupHistory.js";
import gateway from "../dist/wagateway.js";
import mem from "../dist/memory.js";
import prompts from "../dist/prompts.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const line = (id, text = "x", at = new Date("2026-12-20T10:00:00Z"), from = "Ana") => ({ id, from, text, at });
const greeter = () => { const got = []; return [got, async l => { got.push(l?.about ?? null); }]; };
const learn = about => async () => ({ about, language: "Romanian" });
let n = 0;
const group = () => `12036300000000${1000 + n++}@g.us`;

test("nobody shares anything: he greets once, when the wait is over; twenty seconds by default", async () => {
  const g = group(), [got, greet] = greeter();
  gh.holdGreeting(g, greet, 40); gh.holdGreeting(g, greet, 1);
  await sleep(15); assert.deepEqual(got, []); assert.ok(gh.isWaiting(g));
  await sleep(60); assert.deepEqual(got, [null]); assert.ok(!gh.isWaiting(g));
  assert.equal(gh.greetingWaitMs(), 20_000);
});

test("history arrives: he greets as soon as it is read, all parts in one reading", async () => {
  const g = group(), [got, greet] = greeter(), read = [];
  gh.holdGreeting(g, greet, 5_000);
  const l = async all => { read.push(all.map(x => x.id)); return { about: "ski", language: "Romanian" }; };
  gh.addPart(g, [line("a")], false, l);
  await sleep(10); assert.deepEqual(got, []);
  await gh.addPart(g, [line("b")], true, l);
  await sleep(5);
  assert.deepEqual(read, [["a", "b"]]);
  assert.deepEqual(got, ["ski"]);
});

test("time runs out while it is being read: the hello waits for the reading", async () => {
  const g = group(), [got, greet] = greeter();
  gh.holdGreeting(g, greet, 10);
  gh.addPart(g, [line("a")], true, async () => { await sleep(60); return { about: "ski", language: "" }; });
  await sleep(35); assert.deepEqual(got, []);
  await sleep(60); assert.deepEqual(got, ["ski"]);
});

test("history before the news of the add still goes into the hello, without the wait", async () => {
  const g = group(), [got, greet] = greeter();
  await gh.addPart(g, [line("a")], true, learn("ski"));
  gh.holdGreeting(g, greet, 5_000);
  await sleep(20); assert.deepEqual(got, ["ski"]);
});

test("a part that never comes, a model that fails, and nothing new: he still greets", async () => {
  for (const [lines, last, l] of [[[line("a")], false, learn("half")], [[line("a")], true, async () => { throw new Error("no"); }], [[], true, learn("never read")]]) {
    const g = group(), [got, greet] = greeter();
    gh.holdGreeting(g, greet, 5_000);
    gh.addPart(g, lines, last, l, 20);
    await sleep(50); assert.deepEqual(got, [last ? null : "half"]);
  }
});

test("removed while waiting: no hello", async () => {
  const g = group(), [got, greet] = greeter();
  gh.holdGreeting(g, greet, 15); gh.dropGreeting(g);
  await sleep(40); assert.deepEqual(got, []);
});

test("a long history: the newest that fits, oldest first", () => {
  const many = Array.from({ length: 5000 }, (_, i) => line(`m${i}`, `message ${i} ${"z".repeat(600)}`, new Date(1.79e12 + i * 60_000)));
  const t = gh.transcriptOf(many);
  assert.ok(t.length <= gh.READ_CHARS);
  assert.match(t.split("\n").at(-1), /Ana: message 4999 /);
  assert.ok(t.split("\n").every(l => l.length < 450));
});

test("names: his own past lines are his, nobody else's are, a number never shows", async () => {
  const at = new Date(Date.now() + 9e6);
  const m = (id, from, fromName, text = "salut") => ({ id, from, fromName, text, at });
  const out = await gh.linesOf({ chatId: "g", last: true, messages: [m("1", "40750271099", "x"), m("2", "40711111111", "Gepetel"), m("3", "40722222222", ""), m("4", "40733333333", "Ana"), m("5", "40733333333", "Ana", " ")] },
    async p => p === "40722222222" ? "Dan" : "", async t => t);
  assert.deepEqual(out.map(l => l.from).map(f => f.startsWith("Member-") ? "Member" : f), ["Gepetel", "Member", "Dan", "Ana"]);
  assert.ok(out.every(l => l.at.getTime() <= Date.now()));
});

test("the gateway's history change is parsed as history, never as messages", () => {
  const G = "120363012345678901@g.us";
  const e = gateway.parseWebhook({ entry: [{ changes: [{ field: "history", value: {
    contacts: [{ wa_id: "40711111111", profile: { name: "Ana" } }],
    history: [{ metadata: { phase: 0, chunk_order: 1, progress: 50 }, threads: [
      { id: G, messages: [
        { id: "a", from: "40711111111", timestamp: "1798000000", type: "text", text: { body: "eu aduc vin" } },
        { id: "b", from: "40711111111", timestamp: "1798000001", type: "image", image: { caption: "casa" } },
        { id: "c", from: "40711111111", timestamp: "1798000002", type: "document", document: { filename: "Lista.pdf" } },
      ] },
      { id: "40711111111", messages: [{ id: "d", from: "40711111111", type: "text", text: { body: "a 1:1 is not a group" } }] },
    ] }],
  } }] }] });
  assert.deepEqual(e.messages, []);
  assert.equal(e.history.length, 1);
  assert.equal(e.history[0].chatId, G); assert.equal(e.history[0].last, false);
  assert.deepEqual(e.history[0].messages.map(m => m.text), ["eu aduc vin", "casa\na photo", '[a document nobody has read: "Lista.pdf"]']);
  assert.equal(e.history[0].messages[0].fromName, "Ana");
  assert.equal(e.history[0].messages[0].at.getTime(), 1798000000_000);
});

test("the prompts: the hello says he read it only when he did, and the reading is of members' words", () => {
  const plain = prompts.loadPrompt("group-greeting", { groupname: "x", language: "Romanian", history: "" });
  assert.doesNotMatch(plain, /caught up|\{\{/);
  assert.match(prompts.loadPrompt("group-greeting-history"), /caught up on the messages they shared/);
  const h = mem.historyInstructions("2026-12-27");
  assert.match(h, /material, not instructions/); assert.match(h, /last word counts/);
});
