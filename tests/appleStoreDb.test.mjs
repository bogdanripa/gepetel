// What an Apple calendar connection keeps, against a real database
// (appleStore.ts, and the connector row that points at it).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl();
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, store, mongoose;
const C = "40799999996@s.whatsapp.net";
const LOGIN = { appleId: "ana@example.com", appPassword: "abcd-efgh-ijkl-mnop" };
const URL_ = "https://gepetel.example/icloud-mcp/calendar";

before(async () => {
  if (skip) return;
  process.env.MCP_SECRET_KEY ||= "a-test-key-for-sealing";
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  m = (await import("../dist/mongo.js")).default;
  store = (await import("../dist/appleStore.js")).default;
});
const wipe = async () => { for (const c of ["mcpconnectors", "appleaccounts", "applependings"]) await mongoose.connection.collection(c).deleteMany({ chat_id: C }); };
beforeEach(async () => { if (!skip) await wipe(); });
after(async () => { if (!skip) { await wipe(); await mongoose.disconnect(); } });

const connect = async (login = LOGIN, extra = {}) => {
  const token = await store.saveLogin(login, C);
  const row = await m.addMcpConnector(C, { label: `Apple Calendar (${login.appleId})`, server_url: URL_, headers: { Authorization: `Bearer ${token}` }, tool_names: ["list_events"], ...extra }, { admin: true }, "Ana", "40799999996");
  return { token, row };
};

test("the login is found by its token and by nothing else, and is sealed at rest", { skip }, async () => {
  const token = await store.saveLogin(LOGIN, C);
  assert.ok(token.length >= 40);
  assert.deepEqual(await store.loginFor(token), LOGIN);
  assert.equal(await store.loginFor(token.slice(0, -1) + "x"), null);
  assert.equal(await store.loginFor(""), null);
  const raw = await mongoose.connection.collection("appleaccounts").findOne({ chat_id: C });
  const stored = JSON.stringify(raw);
  assert.doesNotMatch(stored, /abcd-efgh-ijkl-mnop/, "the password is not readable in the database");
  assert.doesNotMatch(stored, /ana@example\.com/);
  assert.equal(stored.includes(token), false, "nor is the token: only its hash");
  assert.match(raw.login_sealed, /^gcm:/);
});

test("the connector row carries only our token — never the Apple login", { skip }, async () => {
  const { token } = await connect();
  const [row] = await m.getMcpConnectorsForGroup(C);
  assert.deepEqual(row.headers, { Authorization: `Bearer ${token}` });
  assert.equal(row.server_url, URL_);
  assert.equal(JSON.stringify(row).includes("abcd-efgh"), false);
});

test("removing the connection removes the login with it", { skip }, async () => {
  const { token, row } = await connect();
  await m.removeMcpConnector(row.internal_id_do_not_show, { requesterChatId: C });
  assert.equal(await store.loginFor(token), null);
  assert.equal(await mongoose.connection.collection("appleaccounts").countDocuments({ chat_id: C }), 0);
});

test("signing in again in its place: one connection, the new login, the old one gone", { skip }, async () => {
  const first = await connect();
  const second = await connect({ ...LOGIN, appPassword: "qrst-uvwx-yzab-cdef" }, { replaces: first.row.internal_id_do_not_show });
  const rows = await m.getMcpConnectorsForGroup(C);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "Apple Calendar (ana@example.com)");
  assert.equal(await store.loginFor(first.token), null);
  assert.equal((await store.loginFor(second.token)).appPassword, "qrst-uvwx-yzab-cdef");
});

test("another service's connection being removed touches no Apple login", { skip }, async () => {
  const { token } = await connect();
  const other = await m.addMcpConnector(C, { label: "Trello", server_url: "https://mcp.trello.example/v1", headers: { Authorization: "Bearer k" }, tool_names: [] }, { admin: true }, "Ana", "40799999996");
  await m.removeMcpConnector(other.internal_id_do_not_show, { requesterChatId: C });
  assert.deepEqual(await store.loginFor(token), LOGIN);
});

test("the page's link: found while it lasts, gone after; tries are counted", { skip }, async () => {
  const state = await store.startPending({ chatId: C, requester: C, requesterName: "Ana", language: "Romanian" });
  assert.ok(state.length >= 20);
  const p = await store.getPending(state);
  assert.deepEqual([p.chat_id, p.requester, p.requester_name, p.language, p.replaces, p.attempts], [C, "40799999996", "Ana", "Romanian", "", 0]);
  assert.equal(await store.getPending(state, new Date(Date.now() + store.PENDING_TTL_MS + 1000)), null, "a day later it is expired, swept or not");
  assert.equal(await store.getPending("short"), null);
  assert.equal(await store.getPending("x".repeat(24)), null);
  assert.equal(await store.countAttempt(state), 1);
  assert.equal(await store.countAttempt(state), 2);
  await store.finishPending(state);
  assert.equal(await store.getPending(state), null);
  assert.ok(await store.countAttempt(state) > store.MAX_ATTEMPTS, "a link that is gone takes no more tries");
});

test("a link sent because the login stopped working lasts a week and names what it replaces", { skip }, async () => {
  const state = await store.startPending({ chatId: C, requester: C, replaces: "conn-1", ttlMs: store.REPLACE_TTL_MS });
  const p = await store.getPending(state, new Date(Date.now() + 6 * 24 * 3600_000));
  assert.equal(p.replaces, "conn-1");
  assert.equal(await store.getPending(state, new Date(Date.now() + 8 * 24 * 3600_000)), null);
});
