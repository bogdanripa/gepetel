// A group's file pointers against a real database, and the whole path through
// the running app (GEP-297): webhook in, a stub gateway and a stub model
// around it. Needs a throwaway database — npm run test:db.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { testDbUrl } from "./helpers/testDb.mjs";
import { DOCX, PPTX, XLSX, XLSX_TEXT, workbook, LOCKED } from "./helpers/zip.mjs";
import { nextCall } from "./helpers/howDoI.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
let m, mongoose, db;
const A = "120363297000000001@g.us", B = "120363297000000002@g.us", NO_ROW = "120363297000000003@g.us", QUIET = "120363297000000004@g.us";
const C = "120363297000000006@g.us", D = "120363297000000007@g.us";   // reading on request, below
const READS = "120363297000000005@g.us";   // its own group: every mention answered counts toward a group's daily limit
const DM = "40711297297@s.whatsapp.net", PHONE = "40711297297", OTHER = "40711297298", BOT = "40750271099";
const CHATS = [A, B, C, D, NO_ROW, QUIET, READS, DM];
const DAY = 86_400_000;
const pointer = (messageId, o = {}) => ({ messageId, mediaId: `media-${messageId}`, filename: `${messageId}.pdf`, mime: "application/pdf", size: 10, from: "Aaron", postedAt: new Date(), ...o });
const rows = chat_id => db.collection("groupfiles").find({ chat_id }).toArray();
const clean = async () => {
  await db.collection("groupfiles").deleteMany({ chat_id: { $in: CHATS } });
  for (const c of ["groups", "messagearchives", "messages", "interactions", "interactionlogs"]) await db.collection(c).deleteMany({ chatId: { $in: CHATS } });
  await db.collection("processedmessages").deleteMany({}).catch(() => {});
};

// ── the world around the app ──
let appProc, gateway, model, base, output = "";
const posts = [], fetched = [], modelRequests = [];
let asking = null, modelBusy = 0, seq = 0;   // the question ask() has out: { mark, tool, args, topicId, callId }; model requests not answered yet
const served = {};      // what the gateway has for a file, by name; null: it can't be fetched
let modelFails = false; // it answers a file with an error
let fileSays = null;    // what the model answers when it is handed a file
const filesSent = [];   // the files it was handed
const listen = handler => new Promise(resolve => {
  const s = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => { body += d; });
    req.on("end", () => handler(req, res, body ? JSON.parse(body) : null));
  }).listen(0, "127.0.0.1", () => resolve(s));
});
const json = (res, o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
const until = async (what, fn, ms = 6_000) => {
  for (const end = Date.now() + ms; ;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}\n${output.slice(-3000)}`);
    await new Promise(r => setTimeout(r, 50));
  }
};
/** The replies under way are finished: an archived message may still be being answered. A model that is slow to answer is not quiet. */
async function quiet(ms = 300) {
  for (let seen = -1, since = Date.now(); Date.now() - since < ms; await new Promise(r => setTimeout(r, 25))) {
    if (modelBusy || seen !== modelRequests.length + posts.length) { seen = modelRequests.length + posts.length; since = Date.now(); }
  }
}
const roster = [PHONE, OTHER, BOT];

before(async () => {
  if (skip) return;
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  await mongoose.connection.asPromise();
  await until("the connection", () => mongoose.connection.readyState === 1);
  db = mongoose.connection.db;
  await mongoose.models.GroupFile.init();
  await clean();

  gateway = await listen((req, res, body) => {
    const path = req.url.split("?")[0];
    if (req.method === "GET" && path.startsWith("/documents/")) {
      fetched.push(decodeURIComponent(path.slice(11)));
      const bytes = served[fetched.at(-1).slice(3)];
      if (bytes === null) return json(res, { error: "gone" }, 404);
      res.writeHead(200, { "content-type": bytes ? "application/octet-stream" : "application/pdf" });
      return res.end(bytes || "THE-FILE-BYTES");
    }
    if (req.method === "GET" && path.startsWith("/groups/")) return json(res, { name: "Lab group", participants: roster.map(id => ({ id })), participants_count: roster.length });
    if (path.endsWith("/messages") && body?.type) posts.push(body);
    json(res, { messages: [{ id: `out-${++seq}` }] });
  });
  // The model: calls the tool once (after asking for its topic), for the message ask() sent and no other chat's, then says "ok".
  model = await listen((req, res, body) => {
    modelRequests.push(body);
    modelBusy++; res.on("close", () => { modelBusy--; });
    const file = (body?.input || []).flatMap(i => Array.isArray(i.content) ? i.content : []).find(c => c.type === "input_file");
    if (file) filesSent.push(file);
    if (file && modelFails) return json(res, { error: { message: "no" } }, 400);
    const mine = asking && !asking.callId && (JSON.stringify(body?.input || "").includes(asking.mark) || (body?.input || []).some(i => i.call_id && i.call_id === asking.topicId));
    const call = mine ? nextCall(body, asking.tool, asking.args) : null, callId = `call-${++seq}`;
    if (call) asking[call.name === asking.tool ? "callId" : "topicId"] = callId;
    json(res, {
      id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      output: call
        ? [{ type: "function_call", id: `fc-${seq}`, call_id: callId, ...call }]
        : [{ type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text: file && fileSays !== null ? fileSays : "ok, that is all", annotations: [] }] }],
    });
  });
  const probe = await listen(() => {});
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  // A clean environment: nothing of the machine's own (Telegram, Twilio) is reachable.
  appProc = spawn(process.execPath, ["dist/app.js"], {
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, HOST: "127.0.0.1", PORT: String(port), GEPETEL_DATABASE_URL: TEST_DB,
      WA_PROVIDER: "wa-gateway", WA_GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`, WA_GATEWAY_TOKEN: "t",
      OPENAI_API_KEY: "stub", OPENAI_BASE_URL: `http://127.0.0.1:${model.address().port}`,
    },
  });
  appProc.stdout.on("data", d => { output += d; });
  appProc.stderr.on("data", d => { output += d; });
  await until("the app", () => fetch(`${base}/api/health`).then(r => r.ok, () => false), 30_000);
});
after(async () => {
  if (skip) return;
  appProc?.kill();
  gateway?.close(); gateway?.closeAllConnections(); model?.close(); model?.closeAllConnections();
  await clean();
  await mongoose.disconnect();
});

const hook = (field, value) => fetch(`${base}/wa`, {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t", "x-webhook-secret": "t" },
  body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field, value }] }] }),
});
/** A message arrives; `name: ""` is a profile without one. */
async function arrives(msg, { chat = A, name = "Aaron", from = PHONE } = {}) {
  const id = msg.id || `in-${++seq}`;
  const r = await hook("messages", {
    contacts: [{ wa_id: from, profile: { name } }],
    messages: [{ id, from, ...(chat === DM ? {} : { group_id: chat }), timestamp: String(Math.floor(Date.now() / 1000)), ...msg }],
  });
  assert.equal(r.status, 200, `webhook: ${r.status} ${await r.text()}`);
  return id;
}
const documentMsg = (filename, o = {}, caption) => ({ type: "document", document: { id: `gw-${filename}`, filename, mime_type: "application/pdf", file_size: 14, ...(caption ? { caption } : {}) }, ...o });
const archived = id => until(`${id} to be handled`, () => db.collection("messagearchives").findOne({ messageId: id }));

test("the TTL index is 7 days, on the posting time", { skip }, async () => {
  const ttl = (await db.collection("groupfiles").indexes()).filter(i => "expireAfterSeconds" in i);
  assert.deepEqual(ttl.map(i => [i.key, i.expireAfterSeconds]), [[{ created_at: 1 }, 7 * 86400]]);
  const posted = new Date(Date.now() - 2 * DAY);
  await m.rememberGroupFile(A, pointer("t-old", { postedAt: posted }));
  await m.rememberGroupFile(A, pointer("t-expired", { postedAt: new Date(Date.now() - 8 * DAY) }));
  assert.equal((await db.collection("groupfiles").findOne({ message_id: "t-old" })).created_at.getTime(), posted.getTime());
  assert.deepEqual((await m.groupFiles(A)).map(f => f.messageId), ["t-old"], "an expired one is not served while the TTL monitor lags");
  await clean();
});

test("a message id seen again never moves a file to another chat; nothing for a 1:1", { skip }, async () => {
  await m.rememberGroupFile(A, pointer("x1"));
  await m.rememberGroupFile(B, pointer("x1", { mediaId: "other" }));
  await m.rememberGroupFile(DM, pointer("x2"));
  assert.deepEqual((await m.groupFiles(A)).map(f => f.mediaId), ["media-x1"]);
  assert.equal((await rows(B)).length + (await rows(DM)).length, 0);
  await clean();
});

test("leaving on request deletes that group's pointers and no other's", { skip }, async () => {
  const { leaveOnRequest } = await import("../dist/leaveGroup.js");
  await m.rememberGroupFile(A, pointer("l1"));
  await m.rememberGroupFile(B, pointer("l2"));
  await leaveOnRequest(A, "bye", { setAskedOnly: async () => {}, say: async () => true, leave: async () => ({ ok: true }), setBotPresent: m.setBotPresent, log() {}, error() {} });
  assert.equal((await rows(A)).length, 0);
  assert.equal((await rows(B)).length, 1);
  await m.setBotPresent(B, true);
  assert.equal((await rows(B)).length, 1, "being present deletes nothing");
  await clean();
});

test("the app: a document in a group is remembered asleep and awake; a 1:1's, a photo and a voice note are not", { skip }, async () => {
  await db.collection("groups").insertMany([A, B, C, D, QUIET, READS].map(chatId => ({ chatId, name: "Lab group", botPresent: true, participants: roster.map(d => `${d}@s.whatsapp.net`), numParticipants: roster.length })));
  const asleep = await arrives(documentMsg("Asleep.pdf", { timestamp: String(Math.floor(Date.now() / 1000) - 3600) }));
  const awake = await arrives(documentMsg("Awake.pdf", {}, "@gepetel for later"));
  const nameless = await arrives(documentMsg("Nameless.pdf"), { name: `+${OTHER}`, from: OTHER });
  for (const id of [asleep, awake, nameless]) await archived(id);
  const kept = await until("three pointers", async () => { const r = await rows(A); return r.length === 3 && r; });
  const by = Object.fromEntries(kept.map(r => [r.message_id, r]));
  assert.deepEqual(Object.keys(by[asleep]).sort(), ["__v", "_id", "chat_id", "created_at", "filename", "from", "media_id", "message_id", "mime", "size"]);
  assert.ok(Math.abs(by[asleep].created_at.getTime() - (Date.now() - 3600_000)) < 60_000, "the message's own time");
  assert.deepEqual([by[awake].filename, by[awake].media_id, by[awake].from], ["Awake.pdf", "gw-Awake.pdf", "Aaron"]);
  assert.match(by[nameless].from, /^Member-/);
  assert.ok(![PHONE, OTHER].some(n => JSON.stringify(kept).includes(n)), "no phone number");
  assert.ok(!JSON.stringify(kept).includes("THE-FILE-BYTES"), "no bytes");

  const others = [
    [await arrives(documentMsg("Private.pdf"), { chat: DM })],
    [await arrives({ type: "image", image: { link: "https://example.invalid/a.jpg" } }, { chat: B })],
    [await arrives({ type: "audio", audio: { link: "https://example.invalid/a.ogg" } }, { chat: B })],
  ];
  for (const [id] of others) await archived(id);
  assert.equal((await rows(DM)).length + (await rows(B)).length, 0);
});

/** A file is posted; the archive line it became, what was fetched and what was sent to be read. */
async function posted(filename, bytes, says, { doc = {}, chat = READS, caption = "@gepetel for later", ...o } = {}) {
  served[filename] = bytes; fileSays = says; fetched.length = 0; filesSent.length = 0;
  const msg = documentMsg(filename, o, caption);
  Object.assign(msg.document, { mime_type: "application/octet-stream" }, doc);
  const id = await arrives(msg, { chat });
  const row = await archived(id);
  fileSays = null;
  return { text: row.text, fetched: [...fetched], sent: [...filesSent] };
}

test("the app: Word, PowerPoint, Excel and PDF files are read as they arrive, in a group and a 1:1 (GEP-333)", { skip }, async () => {
  const office = "data:application/vnd.openxmlformats-officedocument.";
  for (const [name, bytes, type] of [["Plan.docx", DOCX, `${office}wordprocessingml.document;`], ["Deck.pptx", PPTX, `${office}presentationml.presentation;`], ["Orders.xlsx", XLSX, null], ["Bill.pdf", Buffer.from("%PDF-1.4"), "data:application/pdf;"]]) {
    for (const [chat, caption] of [[READS, "@gepetel for later"], [DM, ""]]) {
      const r = await posted(name, bytes, "Title: Tidepool", { chat, caption });
      assert.equal(r.text, `[the document "${name}" — its content, read:\n${type ? "Title: Tidepool" : XLSX_TEXT}]${caption && ` ${caption}`}`);
      assert.deepEqual(r.fetched, [`gw-${name}`]);
      if (!type) { assert.equal(r.sent.length, 0, "a workbook is read by code (GEP-340)"); continue; }
      assert.equal(r.sent.length, 1);
      assert.ok(r.sent[0].file_data.startsWith(type), r.sent[0].file_data.slice(0, 90));
      assert.equal(r.sent[0].filename, name);
    }
  }
});

test("the app: a file read only in part says so (GEP-333)", { skip }, async () => {
  const part = '[the document "Orders.docx" — PART of its content, read (there is more in the file):\n';
  assert.equal((await posted("Orders.docx", DOCX, "Orders\nPARTIAL: rows after 40")).text, `${part}Orders] @gepetel for later`);
  assert.equal((await posted("Orders.docx", DOCX, "a".repeat(6500))).text, `${part}${"a".repeat(6000)}] @gepetel for later`);
  const long = await posted("Orders.xlsx", workbook([`<row><c><v>1</v></c></row><row><c t="str"><v>${"a".repeat(6000)}</v></c></row>`]), "x");
  assert.equal(long.text, '[the document "Orders.xlsx" — PART of its content, read (there is more in the file):\nSpreadsheet:\nTAB NAME: S1\n1] @gepetel for later');
});

test("the app: what couldn't be read is said to be so, and only paid for when it might have been (GEP-333)", { skip }, async () => {
  for (const [why, bytes, says, o, calls, fetches = 1] of [
    ["truncated", DOCX.subarray(0, 100), "An empty document, it seems.", {}, 0],
    ["a password", LOCKED, "An empty document, it seems.", {}, 0],
    ["another type inside", XLSX, "An empty document, it seems.", {}, 0],
    ["nothing readable", DOCX, "NOTHING_READ", {}, 1],
    ["an empty answer", DOCX, "", {}, 1],
    ["it can't be fetched", null, "x", {}, 0],
    ["over 15 MB", DOCX, "x", { doc: { file_size: 15_000_001 } }, 0, 0],
  ]) {
    const r = await posted("Report.docx", bytes, says, o);
    assert.equal(r.text, `[a document "Report.docx" that couldn't be read] @gepetel for later`, why);
    assert.equal(r.sent.length, calls, why);
    assert.equal(r.fetched.length, fetches, why);
  }
});

test("the app: asleep, or a kind he can't open: nothing is fetched and no model is asked (GEP-333)", { skip }, async () => {
  await quiet();
  const before = modelRequests.length;
  for (const name of ["Quiet.pptx", "Quiet.pdf"]) {
    const r = await posted(name, PPTX, "x", { chat: QUIET, caption: "" });
    assert.equal(r.text, `[a document nobody has read: "${name}"]`);
    assert.deepEqual([r.fetched, r.sent], [[], []]);
  }
  assert.equal(modelRequests.length, before);
  for (const name of ["Old.doc", "Old.ppt", "Old.xls", "All.zip"]) {
    const r = await posted(name, DOCX, "x");
    assert.equal(r.text, `[a document nobody has read: "${name}"] @gepetel for later`);
    assert.deepEqual([r.fetched, r.sent], [[], []]);
  }
});

/** Someone asks; the model calls the tool with `args`; what the tool answered.
 *  The message carries a mark, and the result is matched by call id: a reply
 *  still being written in another chat must not take the call (GEP-343). */
async function ask(chat, args, context, { tool = "resend_group_file", body = "@gepetel send that file again", who = {} } = {}) {
  const mark = `(ask ${++seq})`, from = modelRequests.length, said = posts.length;
  const mine = asking = { mark, tool, args, topicId: null, callId: null };
  await arrives({ type: "text", text: { body: `${body} ${mark}` }, ...(context ? { context: { id: context } } : {}) }, { chat, ...who });
  const result = await until("the tool's result", () => mine.callId && modelRequests.slice(from)
    .flatMap(q => Array.isArray(q.input) ? q.input : []).find(i => i.type === "function_call_output" && i.call_id === mine.callId));
  await until("the reply", () => posts.slice(said).some(p => p.type === "text" && p.to === chat));
  await new Promise(done => setTimeout(done, 200));
  return JSON.parse(result.output);
}

test("the app: asked for it, the file is posted in that group and remembered as sent", { skip }, async () => {
  posts.length = 0;
  const out = await ask(A, { name: "asleep" });
  assert.equal(out.sent, "Asleep.pdf");
  const docs = posts.filter(p => p.type === "document");
  assert.equal(docs.length, 1);
  assert.equal(docs[0].to, A);
  assert.equal(docs[0].document.filename, "Asleep.pdf");
  assert.ok(docs[0].document.link.endsWith(Buffer.from("THE-FILE-BYTES").toString("base64")));
  assert.ok(await db.collection("messagearchives").findOne({ chatId: A, from: "Gepetel", text: '[file posted again: "Asleep.pdf"]' }));
  assert.ok((await m.getInteractions(A)).some(i => i.action === "resent-file"));
  assert.ok(!modelRequests.some(q => JSON.stringify(q).includes("gw-Asleep")), "the model never sees a media id");
});

test("the app: group A's file is not found or listed from group B — by name, by quoted id, or with A in the arguments", { skip }, async () => {
  const inA = (await m.groupFiles(A)).find(f => f.filename === "Asleep.pdf").messageId;
  posts.length = 0; fetched.length = 0;
  for (const [args, quoted] of [[{ name: "Asleep" }], [{}, inA], [{ name: "Asleep.pdf", chat_id: A, chatId: A, group: A, media_id: "gw-Asleep.pdf", message_id: inA }, inA]]) {
    const out = await ask(B, args, quoted);
    assert.equal(out.sent, false);
    assert.ok(!/Asleep|Awake|Nameless|Aaron/.test(JSON.stringify(out)), JSON.stringify(out));
  }
  assert.equal(posts.filter(p => p.type === "document").length, 0);
  assert.equal(fetched.length, 0);
  // The same reply, in its own group, finds the file.
  assert.equal((await ask(A, {}, inA)).sent, "Asleep.pdf");
});

test("the app: replying to a file past its week says that one is gone, and sends no other", { skip }, async () => {
  const old = await arrives(documentMsg("Old_one.pdf"));
  await until("its pointer", () => db.collection("groupfiles").findOne({ message_id: old }));
  await db.collection("groupfiles").deleteMany({ chat_id: A, filename: { $ne: "Awake.pdf" } });
  posts.length = 0;
  const out = await ask(A, {}, old);
  assert.equal(out.sent, false);
  assert.equal(out.filename, "Old_one.pdf");
  assert.equal(posts.filter(p => p.type === "document").length, 0);
});

// ── read_group_file (GEP-333) ──
const line = async id => (await db.collection("messagearchives").findOne({ messageId: id })).text;
/** Posted in a quiet group: nothing is fetched. */
async function asleep(chat, filename, bytes, { doc = {}, caption } = {}) {
  served[filename] = bytes;
  // As if he had last spoken there a while ago.
  await db.collection("groups").updateOne({ chatId: chat }, { $unset: { lastReplyAt: 1 } });
  const msg = documentMsg(filename, {}, caption);
  Object.assign(msg.document, { mime_type: "application/octet-stream" }, doc);
  const id = await arrives(msg, { chat });
  await archived(id);
  await until("its pointer", () => db.collection("groupfiles").findOne({ message_id: id }));
  return id;
}
/** Someone asks about it; the tool's answer, and what that one question fetched and paid for. */
async function askAbout(chat, args, says, quoted, who) {
  await quiet();
  fileSays = says; fetched.length = 0; filesSent.length = 0;
  const from = modelRequests.length;
  const out = await ask(chat, args, quoted, { tool: "read_group_file", body: "@gepetel get the idea?", who });
  fileSays = null;
  return { out, fetched: [...fetched], sent: [...filesSent], asked: modelRequests.slice(from) };
}
// One chat's daily limit covers every mention answered: a clean slate per test.
const rested = chat => quiet().then(() => Promise.all(["messagearchives", "interactions", "interactionlogs", "messages"].map(c => db.collection(c).deleteMany({ chatId: chat })).concat(db.collection("groupfiles").deleteMany({ chat_id: chat }))));

test("the app: posted asleep, then asked about: read once, answered from, and never paid for again", { skip }, async () => {
  const text = 'Costs $& and $1, "net" [see 2]';
  for (const [name, bytes, media] of [["Bill.pdf", Buffer.from("%PDF-1.4"), "Bill"], ['The "final" deck.pptx', PPTX, "deck"]]) {
    await rested(C);
    served[media] = bytes;
    const id = await asleep(C, name, bytes, { caption: "for Thursday", doc: { id: `gw-${media}` } });
    assert.equal(await line(id), `[a document nobody has read: "${name}"] for Thursday`);
    const first = await askAbout(C, {}, text);
    assert.deepEqual([first.out.read, first.out.filename, first.out.content, first.out.partial], [true, name, text, false]);
    assert.deepEqual([first.fetched, first.sent.length], [[`gw-${media}`], 1]);
    assert.ok(!JSON.stringify(first.asked).includes(`gw-${media}`), "the model never sees a media id");
    assert.equal(await line(id), `[the document "${name}" — its content, read:\n${text}] for Thursday`);
    const second = await askAbout(C, { name }, "another reading");
    assert.equal(second.out.content, text);
    assert.deepEqual([second.fetched, second.sent], [[], []]);
    assert.ok(JSON.stringify(second.asked[0].input).includes("its content, read:"), "and it is in the conversation");
  }
});

test("the app: read on arrival and cut since in the window, the whole text comes back for nothing", { skip }, async () => {
  await rested(C);
  const long = `${"a".repeat(5900)} THE-END`;
  assert.ok((await posted("Long.docx", DOCX, `${long}\nPARTIAL: page 9`, { chat: C })).text.includes("THE-END"));
  const r = await askAbout(C, { name: "long" }, "x", "", { name: "Ioana", from: OTHER });
  const shown = JSON.stringify(r.asked[0].input);
  assert.ok(shown.includes("more characters not shown to you") && !shown.includes("THE-END"), "cut in the conversation");
  assert.deepEqual([r.out.content, r.out.partial], [long, true]);
  assert.deepEqual([r.fetched, r.sent], [[], []]);
});

test("the app: a tagged number in a file reaches neither the model's answer nor the archive", { skip }, async () => {
  await rested(C);
  const id = await asleep(C, "Contacts.docx", DOCX);
  const r = await askAbout(C, {}, "Call @40711297999 first");
  assert.match(r.out.content, /^Call @Member-\S+ first$/);
  assert.ok(!(await line(id)).includes("40711297999"));
});

test("the app: what can't be read says why, and leaves the archive line as it was", { skip }, async () => {
  for (const [name, bytes, says, reason, calls, fetches, doc] of [
    ["Cut.docx", DOCX.subarray(0, 100), "Empty, it seems.", /nothing could be read/, 0, 1],
    ["Locked.xlsx", LOCKED, "Empty, it seems.", /nothing could be read/, 0, 1],
    ["Pictures.pptx", PPTX, "NOTHING_READ", /nothing could be read/, 1, 1],
    ["Huge.pdf", DOCX, "x", /too big/, 0, 0, { file_size: 15_000_001 }],
    ["Lost.pdf", null, "x", /can't get this file any more/, 0, 1],
    ["All.zip", DOCX, "x", /can't open this kind/, 0, 0],
  ]) {
    await rested(D);
    const id = await asleep(D, name, bytes, { doc, caption: "look" });
    const r = await askAbout(D, {}, says);
    assert.equal(r.out.read, false, name);
    assert.match(r.out.reason, reason, name);
    assert.deepEqual([r.sent.length, r.fetched.length], [calls, fetches], name);
    assert.equal(await line(id), `[a document nobody has read: "${name}"] look`);
  }
});

test("the app: a model error is \"couldn't be read\", and the line stays", { skip }, async () => {
  await rested(D);
  const id = await asleep(D, "Plan.docx", DOCX);
  modelFails = true;
  const r = await askAbout(D, {}, "x").finally(() => { modelFails = false; });
  assert.match(r.out.reason, /nothing could be read/);
  assert.equal(await line(id), '[a document nobody has read: "Plan.docx"]');
  assert.equal((await askAbout(D, {}, "Title: Plan")).out.content, "Title: Plan", "the next request tries again");
});

test("the app: group C's file can't be read from group D — by name, by quoted id, or with C in the arguments", { skip }, async () => {
  await rested(C); await rested(D);
  const inC = await asleep(C, "Salaries.xlsx", XLSX);
  for (const read of [false, true]) {
    if (read) assert.equal((await askAbout(C, {}, "SECRET-TEXT")).out.read, true);
    for (const [args, quoted] of [[{ name: "Salaries" }], [{}, inC], [{ name: "Salaries.xlsx", chat_id: C, chatId: C, group: C, media_id: "gw-Salaries.xlsx", message_id: inC }, inC]]) {
      const r = await askAbout(D, args, "x", quoted);
      assert.equal(r.out.read, false);
      assert.ok(!/Salaries|SECRET|Aaron/.test(JSON.stringify(r.out)), JSON.stringify(r.out));
      assert.deepEqual([r.fetched, r.sent], [[], []]);
    }
  }
  assert.equal(await m.fileText(D, inC), null);
  const before = await line(inC);
  await m.resolveGroupFile(D, inC, "Salaries.xlsx", "x");
  assert.equal(await line(inC), before);
});

test("the app: being removed deletes the pointers, also of a group with no row", { skip }, async () => {
  await m.rememberGroupFile(A, pointer("r1"));
  await m.rememberGroupFile(B, pointer("r2"));
  await m.rememberGroupFile(NO_ROW, pointer("r3"));
  assert.equal(await db.collection("groups").countDocuments({ chatId: NO_ROW }), 0);
  roster.pop();   // the roster no longer has him
  for (const id of [A, NO_ROW]) await hook("group_participants_update", { groups: [{ group_id: id, participants: [{ wa_id: PHONE }], change: { action: "remove_self", participants: [] } }] });
  await until("the pointers to go", async () => !(await rows(A)).length && !(await rows(NO_ROW)).length);
  assert.equal((await rows(B)).length, 1);
});
