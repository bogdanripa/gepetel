// GEP-404: who a reminder set in a group is for. The rules, without a database
// or a model; the whole path is groupRemindersDb.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as rf from "../dist/reminderFor.js";
import turns from "../dist/turn.js";
import backlog from "../dist/creditsBacklog.js";

const G = "120363404000000001@g.us";
const ANA = { author: "Ana Pop", phone: "40711404001", lid: "111404001" }, DAN = { author: "Dan", phone: "40711404002", lid: "111404002" };
const HIDDEN = { author: "Ana Pop", phone: "111404001", lid: "111404001" };
const NUMBER = /4\d{10}/;

/** Runs a tool, keeping what reached it. */
const call = async (name, args, askers = [ANA], { row, title = "", members = ["Ana Pop", "Dan"] } = {}) => {
  const got = [];
  const result = await rf.run(name, args, G, askers, members, {
    run: async (n, a) => { got.push(a); if (a.is_individual && !a.phone_number) throw new Error("phone_number is required when is_individual is true"); return row ?? { _id: "x", __v: 0, reminder_id: "r1", is_individual: false, phone_number: null, ...a }; },
    title: async () => title, timezone: "Europe/Bucharest",
  });
  return { got, result };
};

test("for_me: the sender's number, whatever number the model wrote, and it never comes back", async () => {
  for (const name of ["create_reminder", "create_recurring_reminder", "update_reminder"]) {
    const args = { reminder_id: "r1", title: "Send the form", for_me: true, is_individual: false, phone_number: "+40799999999" };
    const { got, result } = await call(name, args);
    assert.deepEqual([got[0].is_individual, got[0].phone_number, got[0].chat_id, "for_me" in got[0]], [true, "+40711404001", G, false], name);
    assert.equal(args.phone_number, "+40799999999", "the model's own arguments are left alone: they are logged");
    assert.doesNotMatch(JSON.stringify(result), NUMBER);
    assert.deepEqual([result.is_private, result.private_for], [true, "the person asking"]);
    assert.match(result.tell_the_group, /private chat/);
  }
});

test("no number, or a hidden id: a group reminder with their name, and he is told where it goes", async () => {
  for (const who of [HIDDEN, { ...ANA, phone: "" }, { ...ANA, phone: "111404001@lid", lid: "" }]) {
    const { got, result } = await call("create_reminder", { title: "Send the form", for_me: true, is_individual: true, phone_number: "+40799999999" }, [who]);
    assert.deepEqual([got[0].is_individual, got[0].phone_number, got[0].title], [false, undefined, "@Ana Pop: Send the form"]);
    assert.equal(result.is_private, false);
    assert.match(result.tell_the_group, /posted HERE/);
  }
});

test("the name is added once, and only when the title would not tag them", () => {
  assert.equal(rf.named(rf.named("Send the form", "Ana Pop"), "Ana Pop"), "@Ana Pop: Send the form");
  assert.equal(rf.named("Ana: send the form", "Ana Pop", ["Ana Pop", "Dan"]), "Ana: send the form");
  assert.equal(rf.named("Ana: send the form", "Ana Pop", ["Ana Pop", "Ana Radu"]), "@Ana Pop: Ana: send the form", "two Anas: the first name tags nobody");
  assert.equal(rf.named("Banana bread", "Ana"), "@Ana: Banana bread");
  assert.equal(rf.named(rf.named("Send it", "🌻"), "🌻"), "@🌻: Send it");
  assert.equal(rf.named("Send it", ""), "Send it");
  // A name inside another word, or at the start of someone else's, is not theirs.
  assert.equal(rf.named("Danube trip tickets", "Dan"), "@Dan: Danube trip tickets");
  assert.equal(rf.named("Anastasia's gift", "Ana"), "@Ana: Anastasia's gift");
  assert.equal(rf.named("Ana Popescu's cake", "Ana Pop", ["Ana Pop", "Ana Popescu"]), "@Ana Pop: Ana Popescu's cake");
});

test("update to theirs with no number: the name goes on the title it has", async () => {
  const { got } = await call("update_reminder", { reminder_id: "r1", for_me: true }, [HIDDEN], { title: "Send the form" });
  assert.equal(got[0].title, "@Ana Pop: Send the form");
});

test("several people asking: for_me sets nothing", async () => {
  for (const name of ["create_reminder", "create_recurring_reminder", "update_reminder"]) {
    const { got, result } = await call(name, { title: "x", for_me: true }, [ANA, DAN]);
    assert.equal(got.length, 0);
    assert.deepEqual(result, { error: rf.SEVERAL_ASKING });
  }
  const { got } = await call("create_reminder", { title: "Dan: x", is_individual: false }, [ANA, DAN]);
  assert.equal(got.length, 1, "a group reminder still works");
});

test("a time with no zone is the group's clock; one with a zone is left as it is", async () => {
  for (const v of ["2026-12-30T10:00:00", "2026-12-30 10:00", "2026-12-30T10:00:00.000"]) assert.equal(rf.dueDate(v, "Europe/Bucharest").toISOString(), "2026-12-30T08:00:00.000Z", v);
  for (const v of ["2026-12-30T10:00:00+02:00", "2026-12-30T08:00:00Z", "2026-12-30", "tomorrow"]) assert.equal(rf.dueDate(v, "Europe/Bucharest"), v);
  for (const name of ["create_reminder", "create_recurring_reminder", "update_reminder"]) {
    const { got } = await call(name, { title: "x", due_date: "2026-07-30T10:00:00", is_individual: false });
    assert.equal(got[0].due_date.toISOString(), "2026-07-30T07:00:00.000Z", name);
  }
  assert.equal("due_date" in (await call("update_reminder", { reminder_id: "r1", title: "x" })).got[0], false, "no time given: none sent");
});

test("who is the same person", () => {
  assert.equal(rf.onlyAsker([ANA, ANA]).digits, "40711404001");
  assert.equal(rf.onlyAsker([{ author: "Ana Pop", phone: "" }, ANA]).digits, "40711404001", "a line kept without a number");
  assert.equal(rf.onlyAsker([HIDDEN, ANA]).digits, "40711404001", "one id");
  assert.equal(rf.onlyAsker([ANA, { ...DAN, author: "Ana Pop" }]), null, "two members with one name");
  assert.equal(rf.onlyAsker([ANA, { author: "Ana Pop", phone: "111404009", lid: "111404009" }]), null, "nor when the other's number is hidden");
  assert.equal(rf.onlyAsker([{ author: "", phone: "" }, ANA]), null);
  assert.equal(rf.onlyAsker([]), null);
});

test("neither for_me nor a number: refused, without asking for one", async () => {
  for (const phone_number of [undefined, "", "unknown"]) {
    const { result } = await call("create_reminder", { title: "x", is_individual: true, phone_number });
    assert.deepEqual(result, { error: rf.NO_RECIPIENT });
  }
  await assert.rejects(rf.run("update_reminder", {}, G, [ANA], [], { run: async () => { throw new Error("Reminder id r9 not found"); }, title: async () => "" }), /not found/);
});

test("list and search: private or not and whose, no number and no chat id", async () => {
  const rows = [
    { reminder_id: "a", chat_id: "40711404001-1612345678@g.us", title: "Mine", is_individual: true, phone_number: "+40711404001" },
    { reminder_id: "b", title: "Dan's", is_individual: true, phone_number: "40711404002" },
    { reminder_id: "c", title: "All", is_individual: false, phone_number: null },
  ];
  for (const name of ["list_reminders", "search_reminders"]) {
    const { result } = await call(name, {}, [ANA], { row: rows });
    assert.doesNotMatch(JSON.stringify(result), NUMBER);
    assert.deepEqual(result.map(r => [r.reminder_id, r.is_private, r.private_for]), [["a", true, "the person asking"], ["b", true, "another member, not the person asking"], ["c", false, undefined]]);
    assert.match((await call(name, {}, [ANA, DAN], { row: rows })).result[0].private_for, /can't tell/);
  }
});

test("a folded line says who asked only when it was addressed to him", () => {
  const turn = turns.beginTurn(G);
  turns.offerToTurn(G, "Dan: haha", false, "", DAN);
  assert.deepEqual(turn.askers ?? [], []);
  turns.offerToTurn(G, "Dan: @gepetel me too", true, "", DAN);
  assert.deepEqual(turn.askers, [DAN]);
  turns.closeTurn(turn);
  turns.delivered(G);
});

test("the people of a catch-up note", () => {
  assert.deepEqual(backlog.askersOf([{ author: "Dan", authorPhone: "1", authorLid: "2", messageId: "", text: "x", at: new Date() }, { author: "Ana", authorPhone: "", messageId: "", text: "y", at: new Date() }]),
    [{ author: "Dan", phone: "1", lid: "2" }, { author: "Ana", phone: "", lid: "" }]);
});

test("the three tools offer for_me, in groups only", async () => {
  process.env.OPENAI_API_KEY ||= "stub";   // the client is built on import; nothing is called
  const { replayKit } = await import("../dist/oai.js");
  const kit = replayKit();
  const has = tools => tools.filter(t => t.parameters?.properties?.for_me).map(t => t.name).sort();
  assert.deepEqual(has(kit.group), ["create_recurring_reminder", "create_reminder", "update_reminder"]);
  assert.deepEqual(has([...kit.dm, ...kit.dmGroups]), []);
});
