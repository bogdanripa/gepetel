// A private chat's connected services, attached once opened (openServices.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
process.env.OPENAI_API_KEY ||= "test-key-not-used";
const { Services } = await import("../dist/openServices.js");
const { runToolLoop } = (await import("../dist/toolLoop.js")).default;
const gmail = { type: "mcp", server_label: "gmail_ana", server_description: "Gmail (ana@example.com) — mail", authorization: "SECRET" };
const calendar = { type: "mcp", server_label: "google_calendar", server_description: "Google Calendar" };
const computer = { type: "mcp", server_label: "computer" };
const labels = ts => ts.map(t => t.server_label || t.name);

test("the first request carries the computer and the way to open the rest, and names them", () => {
  const s = new Services([gmail, computer, calendar]);
  assert.deepEqual(labels(s.first()), ["open_service", "computer"]);
  assert.match(s.line(), /`gmail_ana` \(Gmail \(ana@example\.com\)\), `google_calendar` \(Google Calendar\)/);
  assert.ok(!s.line().includes("SECRET"));
  for (const none of [[], [computer]]) {
    assert.deepEqual(new Services(none).first(), none);
    assert.equal(new Services(none).line(), "");
  }
});

test("opening gives that service only, the same object, once", () => {
  const s = new Services([gmail, calendar]);
  const { result, add } = s.open(["gmail_ana"]);
  assert.deepEqual(result.open, ["gmail_ana"]);
  assert.equal(add.length, 1);
  assert.equal(add[0], gmail, "oai.ts knows whose it is by the object");
  assert.deepEqual(s.open(["gmail_ana"]).add, [], "not twice");
  assert.ok(!JSON.stringify(result).includes("SECRET"));
  assert.match(s.open(["Outlook"]).result.error, /gmail_ana, google_calendar/);
  assert.equal(s.open("google_calendar").add[0], calendar);
});

test("in the loop: the next round has its tools, and opening is not doing", async () => {
  const s = new Services([calendar]), reqs = [];
  let tools = s.first();
  const replies = [{ id: "r2", output: [], output_text: "Gata, am mutat întâlnirea." }, { id: "r3", output: [], output_text: "Nu am mutat-o încă." }];
  const done = await runToolLoop({
    create: async r => { reqs.push(r); return replies.shift(); },
    first: { id: "r1", output: [{ type: "function_call", name: "open_service", arguments: '{"names":["google_calendar"]}', call_id: "c1" }] },
    model: "m", tools: () => tools, turn: null, label: "dm x", audience: "the user", stalls: async () => "claims",
    dispatch: async c => { const { result, add } = s.open(c.args.names); tools = [...tools, ...add]; return result; },
  });
  assert.deepEqual(labels(reqs[0].tools), ["open_service", "google_calendar"]);
  assert.equal(done.answer, "Nu am mutat-o încă.");
});
