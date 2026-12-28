// Gepetel's own Google account and the sheets' store against a real database,
// and the whole path through the running app: webhook in, a stub gateway, a
// stub model and a stand-in Google around it. Needs a throwaway database —
// npm run test:db.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { testDbUrl } from "./helpers/testDb.mjs";
import { fakeGoogle } from "./helpers/fakeGoogle.mjs";
import { nextCall } from "./helpers/howDoI.mjs";
const TEST_DB = testDbUrl();
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const A = "120363399000000001@g.us", B = "120363399000000002@g.us", PHONE = "40711399399", BOT = "40750271099";
const CLIENT = "123-abc.apps.googleusercontent.com";
const LIST = { title: "Lista A", columns: ["Ce", "Cine"], rows: [["zacuscă", "Ana"]] };
let mongoose, db, S, acc, sealed;

const clean = async () => {
  for (const [c, k] of [["groupsheets", "chat_id"], ["groups", "chatId"], ["messagearchives", "chatId"], ["messages", "chatId"], ["interactions", "chatId"]]) await db.collection(c).deleteMany({ [k]: { $in: [A, B] } });
  await db.collection("botaccounts").deleteMany({});
  acc.forgetCached();
};
before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB; process.env.MCP_SECRET_KEY = "test-key";
  mongoose = (await import("mongoose")).default;
  await import("../dist/mongo.js");
  await mongoose.connection.asPromise();
  db = mongoose.connection.db;
  S = await import("../dist/groupSheets.js"); acc = await import("../dist/googleAccount.js"); sealed = (await import("../dist/secrets.js")).default;
  await clean();
});
after(async () => { if (!skip) { await clean(); await mongoose.disconnect(); } });

const signIn = async g => {
  await acc.setClient(CLIENT, "s3cret");
  const url = new URL(await acc.startLogin());
  return { url, done: () => acc.finishLogin(url.searchParams.get("state"), "code", g.fetch) };
};

test("signing in: only the drive.file scope, a one-time state, both secrets sealed", { skip }, async () => {
  const g = fakeGoogle();
  assert.equal(await acc.ready(), false);
  await assert.rejects(acc.setClient("nope", "x"));
  const { url, done } = await signIn(g);
  assert.equal(url.searchParams.get("scope"), acc.SCOPE);
  assert.equal(url.searchParams.get("access_type"), "offline");
  await assert.rejects(acc.finishLogin("own-someone-elses", "code", g.fetch), /expired/);
  assert.deepEqual(await done(), { email: "gepetel.bot@example.com" });
  await assert.rejects(done(), /expired/, "used once");
  assert.equal(await acc.ready(), true);
  const row = JSON.stringify(await db.collection("botaccounts").findOne({}));
  assert.ok(!/s3cret|rt-1/.test(row), row);
  assert.match(await acc.accessToken(false, g.fetch), /^at-/);
  await clean();
});

test("an API that is off, or a permission left unticked, connects nothing", { skip }, async () => {
  for (const [change, why] of [[g => { g.fail = { re: /spreadsheets\/none/, status: 403, message: "Google Sheets API has not been used in project 1 before or it is disabled." }; }, /Sheets API/], [g => { g.fail = { re: /about/, status: 403 }; }, /Drive API/], [g => { g.scope = "openid"; }, /unticked/]]) {
    const g = fakeGoogle(); change(g);
    await assert.rejects((await signIn(g)).done(), why);
    assert.equal(await acc.ready(), false);
  }
  await clean();
});

test("a login Google takes back turns sheets off; a passing failure doesn't", { skip }, async () => {
  const g = fakeGoogle();
  await (await signIn(g)).done();
  g.refreshError = "temporarily_unavailable";
  await assert.rejects(acc.accessToken(true, g.fetch));
  assert.equal(await acc.ready(), true);
  g.refreshError = "invalid_grant";
  await assert.rejects(acc.accessToken(true, g.fetch));
  assert.deepEqual([await acc.ready(), (await acc.status()).broken], [false, true]);
  await clean();
});

test("the store: every read and write is one group's, behind the wall too", { skip }, async () => {
  const wall = (await import("../dist/wall.js")).default;
  await S.store.add(A, { sheet_id: "ida", title: "Lista A", access: "view", account: "x" });
  assert.deepEqual(await S.store.list(B), []);
  await S.store.set(B, "ida", { title: "furat" });
  await S.store.remove(B, "ida");
  await S.hold(A, true); await S.hold(A, true);
  assert.deepEqual([await wall.inGroup(A, () => S.store.held(A)), await S.store.held(B)], [true, false]);
  await S.hold(A, false);
  assert.equal(await S.store.held(A), false);
  assert.equal((await wall.inGroup(A, () => S.store.list(A)))[0].title, "Lista A");
  await assert.rejects(wall.inGroup(B, () => S.store.list(A)));
  await clean();
});

test("the app: a sheet is made in the group that asked, listed to it only, and out of the next group's reach", { skip, timeout: 60_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gsheets-")), stateFile = path.join(dir, "google.json");
  const files = () => Object.values(fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {});
  const requests = [], posts = [];
  let asking = null, seq = 0, output = "";
  const listen = h => new Promise(r => { const s = http.createServer((q, w) => { let b = ""; q.on("data", d => { b += d; }); q.on("end", () => h(q, w, b ? JSON.parse(b) : null)); }).listen(0, "127.0.0.1", () => r(s)); });
  const json = (w, o) => { w.writeHead(200, { "content-type": "application/json" }); w.end(JSON.stringify(o)); };
  const until = async (what, f, ms = 15_000) => { for (const end = Date.now() + ms; ;) { const v = await f(); if (v) return v; if (Date.now() > end) assert.fail(`timed out: ${what}\n${output.slice(-3000)}`); await new Promise(r => setTimeout(r, 50)); } };
  const gateway = await listen((q, w, b) => {
    if (q.method === "GET" && q.url.startsWith("/groups/")) return json(w, { name: "G", participants: [PHONE, BOT].map(id => ({ id })), participants_count: 2 });
    if (q.url.split("?")[0].endsWith("/messages") && b?.type) posts.push(b);
    json(w, { messages: [{ id: `o-${++seq}` }] });
  });
  const model = await listen((q, w, b) => {
    requests.push(b);
    const mine = asking && !asking.id && (JSON.stringify(b?.input || "").includes(asking.mark) || (b?.input || []).some(i => i.call_id && i.call_id === asking.topicId));
    const call = mine ? nextCall(b, asking.tool, asking.args) : null, callId = `c-${++seq}`;
    if (call) asking[call.name === asking.tool ? "id" : "topicId"] = callId;
    json(w, { id: `r-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: call ? [{ type: "function_call", id: `f-${seq}`, call_id: callId, ...call }]
        : [{ type: "message", id: `m-${seq}`, role: "assistant", content: [{ type: "output_text", text: "ok, that is all", annotations: [] }] }] });
  });
  const probe = await listen(() => {}), port = probe.address().port; await new Promise(r => probe.close(r));
  const base = `http://127.0.0.1:${port}`;
  const app = spawn(process.execPath, ["--import", new URL("./helpers/fakeGoogle.mjs", import.meta.url).href, "dist/app.js"], { env: {
    PATH: process.env.PATH, HOME: process.env.HOME, HOST: "127.0.0.1", PORT: String(port), GEPETEL_DATABASE_URL: TEST_DB, MCP_SECRET_KEY: "test-key", CRON_SECRET: "pw", FAKE_GOOGLE_STATE: stateFile,
    WA_PROVIDER: "wa-gateway", WA_GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`, WA_GATEWAY_TOKEN: "t", OPENAI_API_KEY: "stub", OPENAI_BASE_URL: `http://127.0.0.1:${model.address().port}` } });
  for (const s of [app.stdout, app.stderr]) s.on("data", d => { output += d; });
  t.after(() => { app.kill(); for (const s of [gateway, model]) { s.close(); s.closeAllConnections(); } fs.rmSync(dir, { recursive: true, force: true }); });
  await until("the app", () => fetch(`${base}/api/health`).then(r => r.ok, () => false), 30_000);
  await db.collection("groups").insertMany([A, B].map(chatId => ({ chatId, name: "G", botPresent: true, participants: [PHONE, BOT].map(d => `${d}@s.whatsapp.net`), numParticipants: 2 })));

  const send = async (chat, tool, args) => {
    const mark = `(ask ${++seq})`, from = requests.length, said = posts.length, mine = asking = { mark, tool, args, id: null };
    const r = await fetch(`${base}/wa`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t", "x-webhook-secret": "t" }, body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value: { contacts: [{ wa_id: PHONE, profile: { name: "Ana" } }], messages: [{ id: `sheets-in-${++seq}`, from: PHONE, ...(chat.endsWith("@g.us") ? { group_id: chat } : {}), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: `@gepetel lista ${mark}` } }] } }] }] }) });
    assert.equal(r.status, 200);
    await until("the reply", () => posts.slice(said).some(p => p.type === "text" && (p.to === chat || !chat.endsWith("@g.us") && String(p.to).startsWith(chat))));
    const turn = requests.slice(from), main = turn.find(q => (q.tools || []).some(x => x.name === "how_do_i"));
    const got = mine.id && turn.flatMap(q => Array.isArray(q.input) ? q.input : []).find(i => i.type === "function_call_output" && i.call_id === mine.id);
    return { main, result: got ? JSON.parse(got.output) : null };
  };
  const auth = { authorization: `Basic ${Buffer.from("x:pw").toString("base64")}` };
  const form = (action, body = {}, headers = auth) => fetch(`${base}/google-account/${action}`, { method: "POST", redirect: "manual", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });

  // Signed out: nothing about sheets anywhere.
  const off = await send(A, "create_sheet", LIST);
  assert.equal(off.result, null);
  assert.ok(!JSON.stringify(off.main).includes("create_sheet"));

  // The owner's page, behind the password, and not from another site's form.
  assert.equal((await fetch(`${base}/google-account`)).status, 401);
  assert.equal((await form("connect", {}, {})).status, 401);
  assert.equal((await form("disconnect", {}, { ...auth, "sec-fetch-site": "cross-site" })).status, 403);
  assert.match(await (await form("client", { client_id: CLIENT, client_secret: "s3cret" })).text(), /Saved/);
  const to = new URL((await form("connect")).headers.get("location"));
  assert.equal(to.host, "accounts.google.com");
  assert.match(await (await fetch(`${base}/oauth/callback?state=own-forged&code=x`)).text(), /Not connected/);
  assert.match(await (await fetch(`${base}/oauth/callback?state=${to.searchParams.get("state")}&code=x`)).text(), /gepetel\.bot@example\.com/);
  const shown = await (await fetch(`${base}/google-account`, { headers: auth })).text();
  assert.ok(/Signed in as/.test(shown) && !/s3cret|rt-1/.test(shown));

  const made = await send(A, "create_sheet", { ...LIST, chat_id: B });
  assert.equal(made.result.created, true);
  assert.equal((await db.collection("groupsheets").findOne({})).chat_id, A);
  assert.deepEqual(files().map(f => [f.title, f.role]), [["Lista A", "reader"]]);

  const other = await send(B, "read_sheet", { sheet: made.result.link, chat_id: A });
  assert.ok(other.result.error);
  assert.ok(!/Lista A|SHEETID/.test(JSON.stringify([other.result, other.main.instructions, other.main.input.filter(i => i.role === "developer")])));
  const again = await send(A, "update_sheet", { add_rows: [["țuică", "Dan"]] });
  assert.ok(JSON.stringify(again.main).includes(made.result.link), "his own group's sheet is in front of him");
  assert.equal(again.result.updated, true);
  assert.deepEqual(files()[0].rows, [["Ce", "Cine"], ["zacuscă", "Ana"], ["țuică", "Dan"]]);

  // In private, a member adds to their group's sheet; a group they left is out of reach.
  const own = await send(PHONE, "update_group_sheet", { add_rows: [["bere", "Ana"]] });
  assert.equal(own.result?.updated, true, JSON.stringify(own.result));
  assert.ok(own.main.instructions.includes(made.result.link) || JSON.stringify(own.main.input).includes(made.result.link), "the sheet is named with its group");
  assert.deepEqual(files()[0].rows.at(-1), ["bere", "Ana"]);
  await db.collection("groups").updateOne({ chatId: A }, { $set: { participants: [`${BOT}@s.whatsapp.net`] } });
  const left = await send(PHONE, "read_group_sheet", { group_chat_id: A });
  assert.ok(left.result?.error);
  assert.ok(!JSON.stringify([left.main, left.result]).includes("Lista A"));
});
