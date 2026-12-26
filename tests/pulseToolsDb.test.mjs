// The check-ins' list of read-only tools is kept for a day. Kept from before a
// deploy, it is what the OLD rule let through: the browser went on being used
// by the check-ins 16 hours after the fix that took it away (2026-12-25).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { testDbUrl } from "./helpers/testDb.mjs";
const TEST_DB = testDbUrl(); // throws on a URL that is not a throwaway
const skip = TEST_DB ? false : "set TEST_DATABASE_URL (a throwaway DB) to run";
const C = "40799999987@s.whatsapp.net";              // Romania: Europe/Bucharest
const noon = new Date("2026-11-10T10:00:00Z");
let pulse, m, mongoose, server, base, refuse = false, lists = 0;
const looks = [];
const states = () => mongoose.connection.collection("pulsestates");
const wipe = async () => { for (const c of ["mcpconnectors", "pulsestates"]) await mongoose.connection.collection(c).deleteMany({ chat_id: C }); };

before(async () => {
  if (skip) return;
  // One stand-in for both: the connected server, and the model that looks.
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => body += d);
    req.on("end", () => {
      const json = (o, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      const b = body ? JSON.parse(body) : {};
      if (req.url.endsWith("/responses")) {
        looks.push(b);
        const text = '{"items":[]}';
        return json({ id: "r", object: "response", status: "completed", model: b.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
      }
      if (refuse) return json({ error: "down" }, 503);
      if (b.method === "initialize") return json({ jsonrpc: "2.0", id: b.id, result: { serverInfo: { name: "computer" } } });
      if (b.method === "tools/list") {
        lists++;
        return json({ jsonrpc: "2.0", id: b.id, result: { tools: [
          { name: "fetch_url", annotations: { readOnlyHint: true } }, { name: "browse", annotations: { readOnlyHint: false } }] } });
      }
      json({}, 202);
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.OPENAI_API_KEY = "test-not-a-key";
  process.env.OPENAI_BASE_URL = `${base}/v1`;
  process.env.MCP_SECRET_KEY ||= "a-test-key-for-sealing";
  mongoose = (await import("mongoose")).default;
  await mongoose.connect(TEST_DB);
  m = (await import("../dist/mongo.js")).default;
  pulse = await import("../dist/pulse.js");
  await wipe();
});
after(async () => { if (!skip) { await wipe(); await mongoose.disconnect(); server.close(); } });

test("a tool list kept from before this version started isn't trusted: it is listed again", { skip }, async () => {
  const row = await m.addMcpConnector(C, { label: "Computer", server_url: "https://computer.example/mcp", headers: { Authorization: "Bearer k" }, tool_names: ["browse", "fetch_url"] }, { admin: true }, "Ana", "40799999987");
  assert.ok(row, "connected");
  await mongoose.connection.collection("mcpconnectors").updateOne({ chat_id: C }, { $set: { server_url: `${base}/mcp` }, $unset: { server_url_sealed: 1 } });
  const { connector_id } = await mongoose.connection.collection("mcpconnectors").findOne({ chat_id: C });
  const kept = at => states().updateOne({ chat_id: C }, { $set: { tools: { [connector_id]: { at, read: ["fetch_url", "browse"] } } } }, { upsert: true });
  const hourAgo = () => new Date(Date.now() - 3600_000);

  // The server can't be listed and the only list is the old one: not looked at.
  await kept(hourAgo());
  refuse = true;
  await pulse.pulseFor(C, noon);
  assert.equal(looks.length, 0, `handed ${JSON.stringify(looks[0]?.tools?.map(t => t.allowed_tools))}`);

  refuse = false;
  await kept(hourAgo());
  await pulse.pulseFor(C, noon);
  assert.deepEqual(looks.at(-1)?.tools.map(t => t.allowed_tools), [["fetch_url"]], "never the browser");

  // Listed by this version: kept, not listed on every look.
  assert.equal(lists, 1);
  await pulse.pulseFor(C, noon);
  assert.equal(lists, 1);
  assert.equal(looks.length, 2);
});
