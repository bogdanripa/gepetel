// GEP-364: pictures made and changed in a private chat, through the real reply
// loop and a real database, with the model, the image API and WhatsApp stubbed.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { getTestServer } from "@google-cloud/functions-framework/testing";
import { testDbUrl } from "./helpers/testDb.mjs";
import { nextCall, offered } from "./helpers/howDoI.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const DM = "40711364364@s.whatsapp.net", G = "120363364000000001@g.us";
const b64 = s => Buffer.from(s).toString("base64"), uri = s => `data:image/png;base64,${b64(s)}`;
let m, oai, whapi, mongoose, db, api, send, seq = 0;
let script, outputs, tools, paid, sent, imageFails, refused, says;
let server, base, texts, sendText;

before(async () => {
  if (skip) return;
  api = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", d => chunks.push(d));
    req.on("end", () => {
      const raw = Buffer.concat(chunks), json = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url.includes("/images/")) {
        paid.push({ url: req.url, raw: raw.toString("latin1") });
        return imageFails ? json(400, { error: { message: "refused by the safety system" } }) : json(200, { data: [{ b64_json: b64(`picture ${paid.length}`) }] });
      }
      const q = JSON.parse(raw.toString() || "{}");
      for (const i of Array.isArray(q.input) ? q.input : []) if (i.type === "function_call_output") outputs.push(JSON.parse(i.output));
      tools.push(...offered(q));
      const next = script.length ? nextCall(q, ...script[0]) : null;
      if (next?.name === script[0]?.[0]) script.shift();
      json(200, {
        id: `resp-${++seq}`, object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        output: [next ? { type: "function_call", id: `fc-${seq}`, call_id: `call-${seq}`, ...next }
          : { type: "message", id: `msg-${seq}`, role: "assistant", content: [{ type: "output_text", text: says, annotations: [] }] }],
      });
    });
  });
  await new Promise(r => api.listen(0, "127.0.0.1", r));
  process.env.GEPETEL_DATABASE_URL = TEST_DB;
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  delete process.env.TELEGRAM_BOT_TOKEN;
  process.env.K_SERVICE = "test";   // the app does not listen or start its minute tick
  delete process.env.WA_GATEWAY_TOKEN;
  delete process.env.WA_PROVIDER;   // whapi, whose send is stubbed below
  mongoose = (await import("mongoose")).default;
  m = (await import("../dist/mongo.js")).default;
  oai = (await import("../dist/oai.js")).default;
  whapi = (await import("../dist/whapi.js")).default;
  send = whapi.sendWhatsAppImage;
  whapi.sendWhatsAppImage = async (to, image, caption) => { sent.push({ to, image, caption }); return refused ? null : `img-${sent.length}`; };
  sendText = whapi.sendWhatsAppMessage;
  whapi.sendWhatsAppMessage = async (to, text) => { texts.push({ to, text }); return true; };
  Object.assign(whapi, { sendTypingIndicator: async () => {}, markAsRead: async () => {} });
  await import("../dist/app.js");
  server = getTestServer("app");
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (let i = 0; i < 100 && mongoose.connection.readyState !== 1; i++) await new Promise(r => setTimeout(r, 100));
  db = mongoose.connection.db;
});
const clean = async () => { for (const c of ["groups", "messagearchives", "interactions", "messages", "dmquotas"]) await db.collection(c).deleteMany({ chatId: { $in: [DM, G] } }); };
beforeEach(async () => { if (skip) return; script = []; outputs = []; tools = []; paid = []; sent = []; texts = []; imageFails = refused = false; says = "ok"; await clean(); });
after(async () => {
  if (skip) return;
  await clean();
  whapi.sendWhatsAppImage = send;
  whapi.sendWhatsAppMessage = sendText;
  server.close(); server.closeAllConnections();
  api.close(); api.closeAllConnections();
  await mongoose.disconnect();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});
const ask = (message, ...calls) => { script = calls; return oai.generateReply("Ana", message, [], "Europe/Bucharest", DM); };
const last = () => outputs.at(-1);
const askGroup = (...calls) => { script = calls; return oai.generateGroupReply(G, "Office", 2, [], "Ana: @gepetel draw a cat", 0, true, undefined, "40711364364"); };

test("a new picture is sent and becomes the last one: the next change is made to it, not to their older photo", { skip }, async () => {
  await m.setLastImage(DM, uri("their old photo"));
  await ask("Make me a picture of a chessboard", ["generate_image", { prompt: "a chessboard on a table" }]);
  assert.match(last(), /sent to the chat/);
  assert.deepEqual(sent.map(s => [s.to, s.image]), [[DM, b64("picture 1")]]);
  assert.equal(await m.getLastImage(DM), uri("picture 1"));
  await ask("now make the table red", ["edit_image", { prompt: "make the table red" }]);
  assert.match(paid[1].url, /images\/edits/);
  assert.ok(paid[1].raw.includes("picture 1") && !paid[1].raw.includes("their old photo"));
  assert.equal(sent.length, 2);
  assert.equal(await m.getLastImage(DM), uri("picture 2"), "and the changed one is the last now");
});

test("a photo they sent is changed", { skip }, async () => {
  await m.setLastImage(DM, uri("their photo"));
  await ask("make the sky blue", ["edit_image", { prompt: "make the sky blue" }]);
  assert.ok(paid[0].raw.includes("their photo"));
  assert.equal(sent.length, 1);
});

test("nothing to change: he is told to ask for it, and no image call is paid for", { skip }, async () => {
  await ask("make the sky blue", ["edit_image", { prompt: "make the sky blue" }]);
  assert.match(last().error, /Ask them to send it/);
  assert.equal(paid.length + sent.length, 0);
});

for (const [tool, what] of [["generate_image", "made"], ["edit_image", "changed"]]) {
  test(`${tool}: a failed image call and a refused send both reach the model as failures, and the last picture stays`, { skip }, async () => {
    await m.setLastImage(DM, uri("their photo"));
    imageFails = true;
    await ask("please", [tool, { prompt: "x" }]);
    assert.match(last().error, new RegExp(`could not be ${what}`));
    assert.equal(sent.length, 0);
    imageFails = false; refused = true;
    await ask("please", [tool, { prompt: "x" }]);
    assert.equal(sent.length, 1);
    assert.match(last().error, /did not accept/);
    assert.equal(await m.getLastImage(DM), uri("their photo"));
  });
}

test("on a phone call the picture tools are not there", { skip }, async () => {
  await oai.generateReply("Ana", "hi", [], "Europe/Bucharest", DM, [], null, { chatId: DM, pending: [], pendingAddressed: [], merged: [], mergedAddressed: [], sawMention: false, quotedIds: [], closed: false, voice: true });
  assert.ok(tools.includes("set_reminder"));
  assert.ok(!tools.includes("generate_image") && !tools.includes("edit_image"));
});

test("in a group a picture is made as before, and the last picture stays the one a member sent", { skip }, async () => {
  await m.setLastImage(G, uri("a member's photo"));
  await askGroup(["generate_image", { prompt: "a cat" }]);
  assert.deepEqual(sent.map(s => s.to), [G]);
  assert.match(last(), /sent to the chat/);
  assert.equal(await m.getLastImage(G), uri("a member's photo"));
});

// GEP-397: the tool's own words, repeated as the answer.
const STRAY = "[Image generated and sent.]";
for (const [tool, stray] of [["generate_image", STRAY], ["edit_image", "[Edited image sent.]"], ["generate_image", "[generated image]"]]) {
  test(`${tool}, then "${stray}": the picture and no text, in private and in a group`, { skip }, async () => {
    for (const id of [DM, G]) await m.setLastImage(id, uri("a photo"));
    says = stray;
    assert.equal((await ask("please", [tool, { prompt: "x" }])).answer, "");
    assert.equal((await askGroup([tool, { prompt: "x" }])).answer, "no answer");
    assert.deepEqual(sent.map(s => s.to), [DM, G]);
  });
}

test("a line of his own next to it stays, and so does \"Done.\"", { skip }, async () => {
  for (const [said, left] of [[`${STRAY}\nHere's your chessboard.`, "Here's your chessboard."], ["Done.", "Done."]]) {
    says = said;
    assert.equal((await ask("please", ["generate_image", { prompt: "x" }])).answer, left);
    assert.equal((await askGroup(["generate_image", { prompt: "x" }])).answer, left);
  }
});

test("no picture went out (none asked for, or it failed): the answer is not changed", { skip }, async () => {
  says = STRAY;
  assert.equal((await ask("hi")).answer, STRAY);
  assert.equal((await askGroup()).answer, STRAY);
  imageFails = true;
  assert.equal((await ask("please", ["generate_image", { prompt: "x" }])).answer, STRAY);
  assert.equal((await askGroup(["generate_image", { prompt: "x" }])).answer, STRAY);
  imageFails = false; refused = true;
  assert.equal((await ask("please", ["generate_image", { prompt: "x" }])).answer, STRAY);
});

/** A private message through the webhook and the whole reply: the "Empty answer" errors it logged. */
async function arrives(body, ...calls) {
  script = calls;
  const errors = [], real = console.error;
  console.error = (...a) => { errors.push(a.join(" ")); real(...a); };
  try {
    const r = await fetch(`${base}/wa`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value: {
        contacts: [{ wa_id: DM.split("@")[0], profile: { name: "Ana" } }],
        messages: [{ id: `pic-in-${++seq}`, from: DM.split("@")[0], timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }],
      } }] }] }),
    });
    assert.equal(r.status, 200);
    let over;
    for (let i = 0; i < 200 && !over; i++) { over = await db.collection("interactions").findOne({ chatId: DM, action: "replied" }); await new Promise(r => setTimeout(r, 50)); }
    assert.equal(over?.reply, "", "the turn ended, with nothing to say");
  } finally { console.error = real; }
  assert.deepEqual(texts, [], "no text went out");
  return errors.filter(e => e.includes("Empty answer"));
}

// GEP-400: an empty answer is a problem only when nothing went out in the turn.
test("an empty answer after a picture that went out logs no error; after one that failed or was refused, one", { skip }, async () => {
  says = "";
  const draw = ["generate_image", { prompt: "a chessboard" }];
  assert.deepEqual(await arrives("Make me a picture of a chessboard", draw), []);
  assert.equal(sent.length, 1);
  for (const how of ["fails", "refused"]) {
    await clean();
    imageFails = how === "fails"; refused = how === "refused";
    const errors = await arrives("Make me a picture of a chessboard", draw);
    assert.equal(errors.length, 1, how);
    assert.ok(errors[0].includes(DM) && !errors[0].includes("chessboard"));
  }
});
