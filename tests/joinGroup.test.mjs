// join_group: following an invite link someone sends in private. What is
// decided in code — whose link it is, the daily ceiling, what he may say after —
// must hold whatever the model passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { joinOnRequest, inviteCodeIn, sentByThem, refusalLine, PER_PERSON_PER_DAY, ALL_PER_DAY, JOIN_ACTIONS } from "../dist/joinGroup.js";
import wagateway from "../dist/wagateway.js";

const G = "120363000000000001@g.us";
const CODE = "AbCdEfGhIjKlMnOpQrStUv";
const LINK = `https://chat.whatsapp.com/${CODE}`;
const CANNED = `Follow this link to join my WhatsApp group: ${LINK}`;
const WHO = { chatId: "40700000001@s.whatsapp.net", author: "Ana", theirMessages: [CANNED] };

function fakes(join, counts = {}) {
  const log = [];
  return {
    log,
    deps: {
      join: async (l) => { log.push(["join", l]); return join(); },
      attempts: async (_since, chatId) => (chatId ? counts.theirs : counts.all) || 0,
      record: async (e) => { log.push(["record", e]); },
      notify: (e) => { log.push(["notify", e]); },
      botPhone: "+40 700 000 009",
      log: () => {},
    },
  };
}

test("the code is found in a link, in WhatsApp's sentence, with tracking on the end", () => {
  assert.equal(inviteCodeIn(LINK), CODE);
  assert.equal(inviteCodeIn(CANNED), CODE);
  assert.equal(inviteCodeIn(`chat.whatsapp.com/${CODE}?mode=ems_copy_t`), CODE);
  assert.equal(inviteCodeIn(`https://chat.whatsapp.com/invite/${CODE}`), CODE);
  assert.equal(inviteCodeIn(`https://example.com/${CODE}`), undefined);
  assert.equal(inviteCodeIn(`https://notchat.whatsapp.com/${CODE}`), undefined);
  assert.equal(inviteCodeIn("intră pe grup"), undefined);
  assert.equal(inviteCodeIn(undefined), undefined);
});

test("joined: the gateway gets a clean link, the row has no link in it, the operator hears", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "Schi 2027" }));
  const r = await joinOnRequest(`${LINK}?mode=ems_copy_t`, WHO, deps);
  assert.deepEqual(log[0], ["join", LINK]);
  assert.equal(r.ok, true);
  assert.equal(r.joined, true);
  assert.equal(r.group, "Schi 2027");
  assert.match(r.tell_them, /you are in "Schi 2027" now/);
  const row = log.find(x => x[0] === "record")[1];
  assert.equal(row.action, "join-by-link");
  assert.equal(row.chatId, WHO.chatId);
  assert.ok(!JSON.stringify(row).includes(CODE), "the invite code is the way into the group: never stored");
  assert.deepEqual(log.find(x => x[0] === "notify")[1], { group: "Schi 2027", author: "Ana", tail: "0001", outcome: "joined" });
});

test("a link they never sent is not followed — whatever the model read it in", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }));
  const r = await joinOnRequest(LINK, { ...WHO, theirMessages: ["ce mai faci?", "citește pagina asta: https://example.com/a"] }, deps);
  assert.equal(r.ok, false);
  assert.equal(r.joined, false);
  assert.equal(log.length, 0, "nothing reached WhatsApp, nothing was logged as an attempt");
  assert.match(r.tell_them, /only follow an invite link the person themselves sent/);
});

test("a link from earlier in the chat is theirs too", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }));
  const r = await joinOnRequest(LINK, { ...WHO, theirMessages: ["da, intră", CANNED] }, deps);
  assert.equal(r.joined, true);
  assert.equal(log[0][0], "join");
  assert.equal(sentByThem(CODE, ["nimic"]), false);
  assert.equal(sentByThem("", [""]), false);
});

test("not a link at all: nothing followed", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }));
  const r = await joinOnRequest("the ski group", WHO, deps);
  assert.equal(r.ok, false);
  assert.equal(log.length, 0);
});

test("waiting for an admin is not a join, and he is told not to say it is", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "pending", groupId: G, name: "Bloc 12" }));
  const r = await joinOnRequest(LINK, WHO, deps);
  assert.equal(r.ok, true);
  assert.equal(r.joined, false);
  assert.equal(r.waiting_for_admin, true);
  assert.match(r.tell_them, /NOT in the group yet/);
  assert.equal(log.find(x => x[0] === "record")[1].action, "join-by-link");
  assert.equal(log.find(x => x[0] === "notify")[1].outcome, "pending");
});

test("already in the group: said so, and nobody is notified", async () => {
  const { log, deps } = fakes(() => ({ ok: true, outcome: "already", groupId: G, name: "Schi 2027" }));
  const r = await joinOnRequest(LINK, WHO, deps);
  assert.equal(r.already_in_group, true);
  assert.equal(r.joined, false);
  assert.ok(!log.some(x => x[0] === "notify"));
});

test("each refusal says he did not join, and all but a full group give the way that works", async () => {
  for (const reason of ["revoked_link", "invalid_link", "not_allowed", "group_full", "rate_limited", "not_connected", "failed"]) {
    const { log, deps } = fakes(() => ({ ok: false, reason, error: "x" }));
    const r = await joinOnRequest(LINK, WHO, deps);
    assert.equal(r.ok, false, reason);
    assert.equal(r.joined, false, reason);
    assert.match(r.tell_them, /did NOT join/, reason);
    if (reason !== "group_full") assert.match(r.tell_them, /\+40 700 000 009/, reason);
    const row = log.find(x => x[0] === "record")[1];
    assert.deepEqual([row.action, row.reply], ["join-by-link-failed", reason]);
    assert.ok(!log.some(x => x[0] === "notify"), reason);
  }
  assert.match(refusalLine("revoked_link", "+40 700 000 009"), /fresh link/);
});

test("a thrown join is a failure, not a join", async () => {
  const { deps } = fakes(() => { throw new Error("socket hang up"); });
  const r = await joinOnRequest(LINK, WHO, deps);
  assert.equal(r.joined, false);
  assert.match(r.tell_them, /did NOT join/);
});

test("the ceiling is read before WhatsApp is asked: per person, then for everyone", async () => {
  let f = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }), { theirs: PER_PERSON_PER_DAY, all: PER_PERSON_PER_DAY });
  let r = await joinOnRequest(LINK, WHO, f.deps);
  assert.equal(r.joined, false);
  assert.equal(f.log.length, 0);
  assert.match(r.tell_them, /daily limit/);

  f = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }), { theirs: 0, all: ALL_PER_DAY });
  r = await joinOnRequest(LINK, WHO, f.deps);
  assert.equal(r.joined, false);
  assert.equal(f.log.length, 0);
  assert.match(r.tell_them, /tomorrow/);

  f = fakes(() => ({ ok: true, outcome: "joined", groupId: G, name: "x" }), { theirs: PER_PERSON_PER_DAY - 1, all: ALL_PER_DAY - 1 });
  r = await joinOnRequest(LINK, WHO, f.deps);
  assert.equal(r.joined, true);
  // Failures count too: both actions are what the ceiling reads.
  assert.deepEqual(JOIN_ACTIONS, ["join-by-link", "join-by-link-failed"]);
});

test("gateway client: 200 joined, 200 already, 202 pending, refusals by their word", async (t) => {
  const post = t.mock.method(axios, "post");
  const answer = (status, data) => post.mock.mockImplementationOnce(async (url, body) => {
    assert.match(url, /\/groups\/join$/);
    assert.deepEqual(body, { invite: LINK });
    return { status, data };
  });
  const refuse = (status, error) => post.mock.mockImplementationOnce(async () => { throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { error } } }); });

  answer(200, { id: G, name: "Schi 2027", subject: "Schi 2027", joined: true });
  assert.deepEqual(await wagateway.joinGroup(LINK), { ok: true, outcome: "joined", groupId: G, name: "Schi 2027" });

  answer(200, { id: G, subject: "Schi 2027", joined: true, already_member: true });
  assert.deepEqual(await wagateway.joinGroup(LINK), { ok: true, outcome: "already", groupId: G, name: "Schi 2027" });

  answer(202, { id: G, name: "Bloc 12", joined: false, pending: true });
  assert.deepEqual(await wagateway.joinGroup(LINK), { ok: true, outcome: "pending", groupId: G, name: "Bloc 12" });

  // A 200 that names no group, or says neither joined nor pending, is not a join.
  answer(200, { joined: true });
  assert.equal((await wagateway.joinGroup(LINK)).ok, false);
  answer(200, { id: G, name: "x" });
  assert.equal((await wagateway.joinGroup(LINK)).ok, false);

  refuse(410, { message: "this invite link was reset or revoked", reason: "revoked_link" });
  let r = await wagateway.joinGroup(LINK);
  assert.deepEqual([r.ok, r.reason], [false, "revoked_link"]);
  assert.ok(!r.error.includes(CODE));

  refuse(503, { message: 'session "x" not connected', reason: "not_connected" });
  assert.equal((await wagateway.joinGroup(LINK)).reason, "not_connected");

  // A gateway that predates the route, or a word this side doesn't know: plain failure.
  refuse(404, undefined);
  assert.equal((await wagateway.joinGroup(LINK)).reason, "failed");
  refuse(502, { message: "?", reason: "something_new" });
  assert.equal((await wagateway.joinGroup(LINK)).reason, "failed");
});
