// GEP-272: the out-of-credits catch-up against a real (throwaway) Mongo —
// recording, the atomic claim, requeue, the runner, and its trigger on
// GEP-271's outage close. The model is mocked; Telegram is mocked. Never
// touches OpenAI. Run with npm run test:db.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let b, o, m, tg, turns, mongoose, groups, origNotify;

const H = 3600_000;
const DM = "40700000101@s.whatsapp.net";
const G1 = "120363000000000101@g.us";
const G2 = "120363000000000102@g.us";
const LEFT = "120363000000000103@g.us";
const item = (author, text, at = new Date()) => ({ author, authorPhone: "", messageId: "", text, at });
const empty = () => Object.assign(new Error("429 You exceeded your current quota, please check your plan and billing details."),
  { status: 429, code: "insufficient_quota", type: "insufficient_quota", error: { code: "insufficient_quota", type: "insufficient_quota" } });

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;   // connects
  b = (await import("../dist/creditsBacklog.js")).default;
  o = (await import("../dist/creditsOutage.js")).default;
  tg = (await import("../dist/telegram.js")).default;
  turns = (await import("../dist/turn.js")).default;
  for (let i = 0; i < 50 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  await b.CreditsBacklog.init();
  groups = mongoose.connection.db.collection("groups");
  origNotify = tg.notify;
  tg.notify = async () => true;
});
beforeEach(async () => {
  if (skip) return;
  await b.CreditsBacklog.deleteMany({});
  await o.CreditOutage.deleteMany({});
  await groups.deleteMany({ chatId: { $in: [G1, G2, LEFT] } });
  b._reset();
  o._reset();
  o._resetListeners();
});
after(async () => {
  if (skip) return;
  tg.notify = origNotify;
  await b.CreditsBacklog.deleteMany({});
  await o.CreditOutage.deleteMany({});
  await groups.deleteMany({ chatId: { $in: [G1, G2, LEFT] } });
  await mongoose.disconnect();
});

const quiet = async (fn) => {
  const keep = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = keep; }
};
const pendingOf = async (chatId) => ((await b.CreditsBacklog.findOne({ chatId }).lean())?.items || []).map(i => i.text);

// A mocked app: catchUpTurn with a fake generator, recording what it did.
function fakeApp({ answers = {}, throwFor = {}, left = [] } = {}) {
  const calls = [], sent = [], logged = [];
  const deps = {
    leftGroup: async (chatId) => left.includes(chatId) || await m.botLeftGroup(chatId),
    dailyLimitReached: async () => false,
    timezone: async () => "UTC",
    generate: async (chatId, isGroup, note) => {
      calls.push({ chatId, isGroup, note });
      if (throwFor[chatId]) throw throwFor[chatId]();
      return { answer: answers[chatId] ?? "Sorry, I was out of credits for a while — done." };
    },
    send: async (chatId, isGroup, answer) => { sent.push({ chatId, answer }); },
    log: async (chatId, isGroup, action, reply, items) => { logged.push({ chatId, action, reply, n: items.length }); },
  };
  const runner = {
    turn: (chatId, isGroup, items) => b.catchUpTurn(chatId, isGroup, items, deps),
    isLive: chatId => turns.hasLiveTurn(chatId),
    gapMs: 0,
    liveWaitMs: 50,
    livePollMs: 5,
  };
  return { calls, sent, logged, deps, runner, run: () => b.runCatchUp(runner) };
}

test("AC2: five failures in one chat keep only the latest 3 ($slice, not read-modify-write)", { skip }, async () => {
  for (let i = 1; i <= 5; i++) await b.record(G1, true, [item("Ana", `m${i}`)]);
  assert.deepEqual(await pendingOf(G1), ["m3", "m4", "m5"]);
  assert.ok(b.hasPending.has(G1));
  // Concurrent records still end at 3, and nothing collides on the unique chatId.
  await Promise.all([1, 2, 3, 4, 5].map(i => b.record(G2, true, [item("Dan", `c${i}`)])));
  assert.equal((await pendingOf(G2)).length, 3);
  assert.equal(await b.CreditsBacklog.countDocuments({ chatId: G2 }), 1);
});

test("AC2: an item older than 24h is dropped at claim", { skip }, async () => {
  await b.record(DM, false, [item("Ana", "old", new Date(Date.now() - 25 * H)), item("Ana", "new")]);
  const got = await quiet(() => b.claim(DM));
  assert.deepEqual(got.map(i => i.text), ["new"]);
});

test("the claim is atomic: concurrent claims (Promise.all) give the items to exactly one", { skip }, async () => {
  await b.record(G1, true, [item("Ana", "a"), item("Dan", "b")]);
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => b.claim(G1)));
  assert.deepEqual(results.map(r => r.length).sort(), [0, 0, 0, 0, 2]);
  assert.equal(b.hasPending.has(G1), false);
  assert.deepEqual(await pendingOf(G1), []);
});

test("requeue merges with anything recorded meanwhile and keeps the latest 3", { skip }, async () => {
  const t0 = Date.now() - 10 * 60_000;
  await b.record(G1, true, [item("A", "q1", new Date(t0)), item("B", "q2", new Date(t0 + 1000))]);
  const claimed = await b.claim(G1);
  await b.record(G1, true, [item("C", "new1"), item("D", "new2")]);
  await quiet(() => b.requeue(G1, true, claimed));
  const texts = await pendingOf(G1);
  assert.equal(texts.length, 3);
  assert.ok(texts.includes("q2"), "the newest requeued item survives");
  assert.ok(b.hasPending.has(G1));
});

test("AC3: each chat with pending items gets exactly one turn; a second run and a 'restart' give none", { skip }, async () => {
  await b.record(DM, false, [item("Ana", "remind me at 5")]);
  await b.record(G1, true, [item("Dan", "@Gepetel when is it?")]);
  await b.record(G2, true, [item("Mira", "@Gepetel and me?")]);
  const app = fakeApp();
  const tally = await quiet(() => app.run());
  assert.equal(tally.replied, 3);
  assert.deepEqual(app.calls.map(c => c.chatId).sort(), [DM, G1, G2].sort());
  assert.equal(app.sent.length, 3);
  assert.ok(app.logged.every(l => l.action === "catch-up-after-credits" && l.n === 1));
  assert.match(app.calls.find(c => c.chatId === G1).note, /Dan, \d\d:\d\d UTC: @Gepetel when is it\?/);

  await quiet(() => app.run());              // a second close
  b._reset();                                // a restart: fresh in-process state, same Mongo
  await quiet(() => app.run());
  assert.equal(app.calls.length, 3, "no second turn anywhere");
});

test("AC3: concurrent runs (Promise.all) in one process and across 'processes' still give one turn per chat", { skip }, async () => {
  for (const c of [G1, G2, DM]) await b.record(c, c !== DM, [item("Ana", `hi ${c}`)]);
  const a = fakeApp(), other = fakeApp();
  await quiet(() => Promise.all([a.run(), a.run()]));
  assert.equal(a.calls.length, 3);
  for (const c of [G1, G2, DM]) await b.record(c, c !== DM, [item("Ana", `again ${c}`)]);
  // A second process: its own runner, its own `running` flag — only the claim protects it.
  const mod2 = { ...b };
  const p1 = b.runCatchUp(a.runner);
  b._reset();                                 // lets a second runner start in this process, as another process would
  const p2 = mod2.runCatchUp(other.runner);
  await quiet(() => Promise.all([p1, p2]));
  assert.equal(a.calls.length - 3 + other.calls.length, 3, "each chat answered once between the two");
});

test("AC3: the trigger is GEP-271's atomic close — first success after an outage runs the catch-up once, concurrent successes don't repeat it", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel remind us")]);
  await b.record(DM, false, [item("Ana", "and the venue?")]);
  const app = fakeApp();
  const runs = [];
  o.whenClosed(() => { const p = app.run(); runs.push(p); return p; });
  await quiet(() => o.failure(empty(), { id: G1, name: "Hack" }));
  await quiet(() => Promise.all([o.success(), o.success(), o.success()]));
  await quiet(() => Promise.all(runs));
  assert.equal(runs.length, 1, "one listener call for one close");
  assert.equal(app.calls.length, 2);
  await quiet(() => o.success());             // a later success: nothing open, nothing runs
  o._reset();
  await quiet(() => o.success());             // after a restart: still nothing
  assert.equal(runs.length, 1);
});

test("a chat with a live non-message turn is not claimed: its items stay pending; the others run", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel remind us")]);
  await b.record(G2, true, [item("Mira", "@Gepetel and me?")]);
  const live = turns.beginTurn(G1);           // e.g. a follow-up turn, which knows nothing of caughtUp
  const app = fakeApp();
  const tally = await quiet(() => app.run());
  assert.equal(tally.deferred, 1);
  assert.deepEqual(app.calls.map(c => c.chatId), [G2], "no catch-up turn races the live one");
  assert.deepEqual(await pendingOf(G1), ["@Gepetel remind us"], "never claimed: still in Mongo");
  assert.ok(b.hasPending.has(G1), "the next message there still finds them");
  assert.deepEqual(turns.pullPending(live), [], "nothing was folded into the live turn");
  turns.closeTurn(live); turns.delivered(G1);
  // Once that turn is over, the next run takes them.
  const again = fakeApp();
  await quiet(() => again.run());
  assert.deepEqual(again.calls.map(c => c.chatId), [G1]);
  assert.deepEqual(await pendingOf(G1), []);
});

test("a chat whose live turn ends within the wait gets its own catch-up turn after it", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel remind us")]);
  const live = turns.beginTurn(G1);
  const app = fakeApp();
  setTimeout(() => { turns.closeTurn(live); turns.delivered(G1); }, 15);
  const tally = await quiet(() => app.run());
  assert.equal(tally.deferred, 0);
  assert.deepEqual(app.calls.map(c => c.chatId), [G1]);
  assert.deepEqual(await pendingOf(G1), []);
});

test("AC4: a live message claims its chat's items before the runner gets there", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel remind us")]);
  await b.loadPending();
  assert.ok(b.hasPending.has(G1));
  const caught = await b.claim(G1);           // what processIncomingMessage does after beginTurn
  assert.equal(caught.length, 1);
  const app = fakeApp();
  await quiet(() => app.run());
  assert.equal(app.calls.length, 0, "the runner finds the chat empty");
});

test("AC6: a catch-up turn failing out of credits again requeues its items and stops the loop", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "first")]);
  await new Promise(r => setTimeout(r, 5));
  await b.record(G2, true, [item("Mira", "second")]);
  const app = fakeApp({ throwFor: { [G1]: empty } });
  const tally = await quiet(() => app.run());
  assert.equal(tally.stopped, true);
  assert.deepEqual(app.calls.map(c => c.chatId), [G1], "stopped before the next chat");
  assert.deepEqual(await pendingOf(G1), ["first"], "back to pending");
  assert.deepEqual(await pendingOf(G2), ["second"], "untouched");
  assert.ok(b.hasPending.has(G1));
});

test("any other failure drops the chat's items and goes on — never a retry", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "first")]);
  await new Promise(r => setTimeout(r, 5));
  await b.record(G2, true, [item("Mira", "second")]);
  const app = fakeApp({ throwFor: { [G1]: () => new Error("boom") } });
  const tally = await quiet(() => app.run());
  assert.equal(tally.dropped, 1);
  assert.equal(tally.replied, 1);
  assert.deepEqual(await pendingOf(G1), []);
});

test("AC7: a group with botPresent:false gets no turn; its items are dropped", { skip }, async () => {
  await groups.insertOne({ chatId: LEFT, name: "Gone", participants: [], botPresent: false });
  await b.record(LEFT, true, [item("Dan", "@Gepetel hello?")]);
  const app = fakeApp();
  await quiet(() => app.run());
  assert.equal(app.calls.length, 0);
  assert.equal(app.sent.length, 0);
  assert.deepEqual(app.logged.map(l => l.action), ["silent:catch-up-left-group"]);
  assert.deepEqual(await pendingOf(LEFT), []);
});

test("AC5: a model answer of 'no answer' sends nothing and logs silent:catch-up-stale — in a group and in a 1:1", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel when?")]);
  await b.record(DM, false, [item("Ana", "never mind, found it")]);
  const app = fakeApp({ answers: { [G1]: "no answer", [DM]: "No answer." } });
  const tally = await quiet(() => app.run());
  assert.equal(tally.stale, 2);
  assert.equal(app.sent.length, 0);
  assert.deepEqual(app.logged.map(l => l.action), ["silent:catch-up-stale", "silent:catch-up-stale"]);
});

test("a group over its daily limit gets no turn and no warning", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "@Gepetel when?")]);
  const app = fakeApp();
  app.deps.dailyLimitReached = async () => true;
  await quiet(() => app.run());
  assert.equal(app.calls.length, 0);
  assert.equal(app.sent.length, 0);
  assert.deepEqual(app.logged.map(l => l.action), ["silent:catch-up-daily-limit"]);
});

test("startup: pending and no outage open → runs after the delay; outage open → waits for the close", { skip }, async () => {
  await b.record(G1, true, [item("Dan", "x")]);
  b._reset();
  let ran = 0;
  await quiet(() => b.startup(async () => true, async () => { ran++; }, 10));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(ran, 0, "outage open: nothing");
  assert.ok(b.hasPending.has(G1), "the hint is loaded either way");
  await quiet(() => b.startup(async () => false, async () => { ran++; }, 10));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(ran, 1);
  await b.CreditsBacklog.deleteMany({});
  b._reset();
  await quiet(() => b.startup(async () => false, async () => { ran++; }, 10));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(ran, 1, "nothing pending: nothing runs");
});
