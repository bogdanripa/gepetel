// "Write me privately" in a group (GEP-264): the recipient is always the
// verified author, never a LID-derived number, at most once per 6 hours, and a
// failed send is never reported as sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import ph from "../dist/privateHello.js";

const { recipientFor, helloText, writePrivately, HELLO_EVERY_MS, KIND } = ph;
const NOW = new Date("2026-12-15T03:02:00Z");

// The 6-hour claim the way attention.claimSent keeps it, in memory.
function fakes({ sendOk = true } = {}) {
  const sent = new Map(), log = [];
  return {
    log, sent,
    deps: {
      claim: async (chat, now) => {
        const at = sent.get(chat);
        if (at && now.getTime() - at.getTime() < HELLO_EVERY_MS) return false;
        sent.set(chat, now); return true;
      },
      release: async (chat) => { sent.delete(chat); log.push(["release", chat]); },
      say: async (chat, text) => { log.push(["say", chat, text]); return { ok: sendOk, archived: sendOk ? text : "" }; },
      log: async (e) => { log.push(["log", e.chatId, e.action]); },
      language: (d) => d.startsWith("972") ? "Hebrew" : d.startsWith("40") ? "Romanian" : "English",
    },
  };
}

test("the recipient is the verified author's 1:1 chat", () => {
  assert.deepEqual(recipientFor("972501234567"), { chat: "972501234567@s.whatsapp.net", digits: "972501234567" });
  assert.deepEqual(recipientFor("+40 712 000 000", "81656102801535"), { chat: "40712000000@s.whatsapp.net", digits: "40712000000" });
});

test("an unresolved LID, a @lid id or no number: nothing to write to", () => {
  assert.ok("refuse" in recipientFor("139556506575001", "139556506575001"), "from == from_lid: the gateway passed the LID through");
  assert.ok("refuse" in recipientFor("139556506575001@lid"));
  assert.ok("refuse" in recipientFor(""));
  assert.ok("refuse" in recipientFor(undefined));
});

test("it writes to the author, whatever else is in play — the tool takes no recipient", async () => {
  const { deps, log } = fakes();
  const r = await writePrivately({ authorPhone: "972501234567", authorLid: "81656102801535", author: "Avi", groupName: "Smart agents" }, deps);
  assert.equal(r.sent, true);
  assert.equal(r.result.sent_privately, true);
  const says = log.filter(x => x[0] === "say");
  assert.equal(says.length, 1);
  assert.equal(says[0][1], "972501234567@s.whatsapp.net");
  assert.match(says[0][2], /Smart agents/, "the hello names the group");
  assert.match(says[0][2], /[֐-׿]/, "in Hebrew, from a +972 number");
  assert.deepEqual(log.find(x => x[0] === "log"), ["log", "972501234567@s.whatsapp.net", KIND]);
});

test("a second request within 6 hours sends nothing and says it already wrote", async () => {
  const { deps, log } = fakes();
  const x = { authorPhone: "40712000000", groupName: "Prieteni" };
  assert.equal((await writePrivately({ ...x, now: NOW }, deps)).sent, true);
  const again = await writePrivately({ ...x, now: new Date(NOW.getTime() + 5 * 3600_000) }, deps);
  assert.equal(again.sent, false);
  assert.equal(again.result.already_wrote, true);
  assert.match(again.result.tell_the_group, /already wrote/);
  assert.equal(log.filter(x => x[0] === "say").length, 1);
  const later = await writePrivately({ ...x, now: new Date(NOW.getTime() + 6 * 3600_000 + 1000) }, deps);
  assert.equal(later.sent, true, "after 6 hours, one more");
  // Someone else in the same window is not held back by it.
  assert.equal((await writePrivately({ authorPhone: "40722000000", groupName: "Prieteni", now: NOW }, deps)).sent, true);
});

test("an unresolved LID: nothing is sent, the turn isn't spent, the group gets the old fallback", async () => {
  const { deps, log, sent } = fakes();
  const r = await writePrivately({ authorPhone: "139556506575001", authorLid: "139556506575001", groupName: "G" }, deps);
  assert.equal(r.sent, false);
  assert.equal(r.result.sent_privately, false);
  assert.match(r.result.tell_the_group, /group info/);
  assert.match(r.result.tell_the_group, /Do not say you wrote/);
  assert.equal(log.length, 0);
  assert.equal(sent.size, 0);
});

test("a failed send is reported as failed and gives the 6-hour turn back", async () => {
  const { deps, log, sent } = fakes({ sendOk: false });
  const r = await writePrivately({ authorPhone: "40712000000", groupName: "G", now: NOW }, deps);
  assert.equal(r.sent, false);
  assert.equal(r.result.sent_privately, false);
  assert.match(r.result.tell_the_group, /didn't go through/);
  assert.ok(log.some(x => x[0] === "release"));
  assert.ok(!log.some(x => x[0] === "log"), "nothing logged as sent");
  assert.equal(sent.size, 0);
});

test("the hello: in their language, naming the group, with a fallback", () => {
  assert.match(helloText("Romanian", "Noi doi"), /„Noi doi”/);
  assert.match(helloText("Klingon", "X"), /^Hi! You asked me in "X"/);
  assert.match(helloText("English", ""), /the group/);
  for (const l of ["English", "Romanian", "Hebrew", "Spanish", "French", "German", "Italian", "Portuguese", "Russian"]) assert.ok(helloText(l, "G").length < 200, l);
});
