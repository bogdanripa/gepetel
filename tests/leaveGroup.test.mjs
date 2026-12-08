// leave_group (GEP-198): the order is the design — quiet mode, goodbye,
// leave, botPresent:false — and a failed leave must never read as a leave.
import { test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
import { leaveOnRequest, COULD_NOT_LEAVE } from "../dist/leaveGroup.js";
import wagateway from "../dist/wagateway.js";

const G = "120363000000000001@g.us";

function fakes(leave) {
  const log = [];
  return {
    log,
    deps: {
      setAskedOnly: async (c) => { log.push(["asked-only", c]); },
      say: async (c, t) => { log.push(["say", c, t]); return true; },
      leave: async (c) => { log.push(["leave", c]); return leave(); },
      setBotPresent: async (c, v) => { log.push(["botPresent", c, v]); },
      log: () => {}, error: () => {},
    },
  };
}

test("goodbye goes out before the leave, botPresent false after, nothing sent after", async () => {
  const { log, deps } = fakes(() => ({ ok: true }));
  const r = await leaveOnRequest(G, "Sorry for the noise — leaving now.", deps);
  assert.deepEqual(log.map(x => x[0]), ["asked-only", "say", "leave", "botPresent"]);
  assert.deepEqual(log[1], ["say", G, "Sorry for the noise — leaving now."]);
  assert.deepEqual(log[3], ["botPresent", G, false]);
  assert.equal(r.left, true);
  assert.equal(r.result.left, true);
  // The last thing that touched the group was the flag, not a send.
  assert.equal(log.filter(x => x[0] === "say").length, 1);
});

test("not a member any more counts as left", async () => {
  const { log, deps } = fakes(() => ({ ok: false, notMember: true, error: "404" }));
  const r = await leaveOnRequest(G, "bye", deps);
  assert.equal(r.left, true);
  assert.deepEqual(log.at(-1), ["botPresent", G, false]);
});

test("a failed leave leaves him quiet, present, and told not to claim it", async () => {
  const { log, deps } = fakes(() => ({ ok: false, notMember: false, error: "502" }));
  const r = await leaveOnRequest(G, "bye", deps);
  assert.equal(r.left, false);
  assert.equal(r.result.left, false);
  assert.equal(r.result.tell_the_group, COULD_NOT_LEAVE);
  assert.ok(!log.some(x => x[0] === "botPresent"));
  assert.equal(log[0][0], "asked-only");
});

test("a thrown leave is a failure, not a leave", async () => {
  const { deps } = fakes(() => { throw new Error("socket hang up"); });
  const r = await leaveOnRequest(G, "bye", deps);
  assert.equal(r.left, false);
});

test("a goodbye that fails to send does not stop the leave", async () => {
  const { log, deps } = fakes(() => ({ ok: true }));
  deps.say = async (c, t) => { log.push(["say", c, t]); return false; };
  const r = await leaveOnRequest(G, "bye", deps);
  assert.equal(r.left, true);
  assert.deepEqual(log.map(x => x[0]), ["asked-only", "say", "leave", "botPresent"]);
});

test("wa-gateway provider: 200 left, 404 not a member, else a failure", async (t) => {
  const real = axios.post;
  t.after(() => { axios.post = real; });
  const calls = [];
  const answer = (fn) => { axios.post = async (url, body, cfg) => { calls.push(url); return fn(); }; };
  answer(() => ({ data: { id: G, left: true } }));
  assert.deepEqual(await wagateway.leaveGroup(G), { ok: true });
  assert.match(calls.at(-1), /\/groups\/120363000000000001@g\.us\/leave$/);
  answer(() => { throw Object.assign(new Error("nf"), { response: { status: 404, data: { error: { message: "not a member of this group" } } } }); });
  const nm = await wagateway.leaveGroup(G);
  assert.equal(nm.ok, false); assert.equal(nm.notMember, true);
  answer(() => { throw Object.assign(new Error("bad"), { response: { status: 502, data: { error: { message: "x" } } } }); });
  const bad = await wagateway.leaveGroup(G);
  assert.equal(bad.ok, false); assert.equal(bad.notMember, false);
  answer(() => ({ data: {} }));
  assert.equal((await wagateway.leaveGroup(G)).ok, false);
  const before = calls.length;
  assert.equal((await wagateway.leaveGroup("40712345678@s.whatsapp.net")).ok, false);
  assert.equal(calls.length, before, "a non-group id never reaches the gateway");
});

// GEP-217: GET /groups/:id answers 404 "not a member of this group" for a group
// he has left (wa-gateway GEP-216). Every other lookup failure is a 404 too, so
// only that message reads as "not a member"; the rest stays null (inconclusive).
test("wa-gateway getGroupInfo: 404 'not a member' is notMember; any other failure is null", async (t) => {
  const real = axios.get;
  t.after(() => { axios.get = real; });
  const answer = (fn) => { axios.get = async () => fn(); };
  const fail = (status, message) => () => { throw Object.assign(new Error("x"), { response: { status, data: { error: { message } } } }); };

  answer(() => ({ data: { participants: [{ id: "40711111111@s.whatsapp.net" }], name: "G" } }));
  assert.deepEqual(await wagateway.getGroupInfo(G), { participants: ["40711111111@s.whatsapp.net"], name: "G" });

  answer(fail(404, "not a member of this group"));
  assert.deepEqual(await wagateway.getGroupInfo(G), { participants: [], name: "", notMember: true });

  for (const [status, message] of [[404, "group not found"], [404, undefined], [401, "not a member of this group"], [500, "x"], [502, "not a member of this group"]]) {
    answer(fail(status, message));
    assert.equal(await wagateway.getGroupInfo(G), null, `${status} ${message}`);
  }
  answer(() => { throw new Error("ECONNRESET"); });
  assert.equal(await wagateway.getGroupInfo(G), null);
});
