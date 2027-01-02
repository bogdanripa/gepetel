// The group prompt carries what every reply needs; the rest is asked for (groupHowTo.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
process.env.OPENAI_API_KEY ||= "test-key-not-used";
const howTo = (await import("../dist/groupHowTo.js")).default;
const p = (await import("../dist/prompts.js")).default;
const { runToolLoop } = (await import("../dist/toolLoop.js")).default;
const all = (await import("../dist/oai.js")).replayKit().group;
const names = ts => ts.map(t => t.name);

test("the always-sent part stays within its budget", () => {
  // 14 KB in August, 50 KB in December, and nobody saw the bill. A rule for one
  // kind of request belongs in prompts/group-how/.
  const text = p.loadPrompt("group-reply", { topics: howTo.menu(all), businesscalls: "", groupname: "x", numberofparticipants: "3" });
  assert.ok(text.length <= howTo.BASE_MAX_CHARS, `${text.length} characters, over ${howTo.BASE_MAX_CHARS}: move what only some replies need to prompts/group-how/`);
  const tools = JSON.stringify(howTo.always(all)).length;
  assert.ok(tools <= howTo.TOOLS_MAX_CHARS, `${tools} characters of always-sent tools, over ${howTo.TOOLS_MAX_CHARS}: put the new one behind a topic in groupHowTo.ts`);
  assert.ok(!text.includes("{{"));
});

test("every tool is reachable, and every topic names real tools and has its text", () => {
  const behind = Object.values(howTo.TOPICS).flatMap(t => t.tools), have = names(all);
  assert.deepEqual(behind.filter(t => !have.includes(t) && t !== "get_poll_results"), []);
  assert.equal(new Set(behind).size, behind.length, "one topic each");
  assert.deepEqual([...names(howTo.always(all)).filter(n => n !== "how_do_i"), ...behind.filter(t => have.includes(t))].sort(), [...have].sort());
  assert.deepEqual(fs.readdirSync(new URL("../prompts/group-how/", import.meta.url)).map(f => f.replace(".txt", "")).sort(), Object.keys(howTo.TOPICS).sort());
  for (const [k, t] of Object.entries(howTo.TOPICS)) for (const n of t.tools) assert.ok(p.loadPrompt(`group-how/${k}`, { pollvotes: "get_poll_results" }).includes(n), `${k} explains ${n}`);
});

test("asking gives the text once and the tools once", () => {
  const h = new howTo.HowTo(all, { pollvotes: "VOTES", businesscalls: "" });
  const r = h.ask(["polls", "money"]);
  assert.match(r.instructions.polls, /VOTES/);
  assert.match(r.instructions.money, /record_expense/);
  const [item] = h.items();
  assert.equal(item.type, "additional_tools");
  assert.ok(names(item.tools).includes("create_poll") && names(item.tools).includes("record_expense"));
  assert.deepEqual(h.items(), []);
  assert.ok(h.ask(["polls"]).already_given);
  assert.deepEqual(h.items(), []);
  assert.match(h.ask(["nonsense"]).error, /polls/);
});

test("in the loop: the tools follow the answer, `tools` never changes, and asking is not doing", async () => {
  const h = new howTo.HowTo(all), reqs = [], fixed = howTo.always(all);
  const replies = [{ id: "r2", output: [], output_text: "Gata, e pus." }, { id: "r3", output: [], output_text: "Nu e pus încă." }];
  const done = await runToolLoop({
    create: async r => { reqs.push(r); return replies.shift(); },
    first: { id: "r1", output: [{ type: "function_call", name: "how_do_i", arguments: '{"topics":["polls"]}', call_id: "c1" }] },
    model: "m", tools: () => fixed, turn: null, label: "group x", audience: "the group",
    extraItems: () => h.items(), dispatch: async c => h.ask(c.args.topics), stalls: async () => "claims",
  });
  assert.deepEqual(reqs[0].input.map(i => i.type), ["function_call_output", "additional_tools"]);
  assert.equal(reqs[0].tools, fixed);
  assert.equal(reqs.length, 2, "a reply that only asked, and says it is done, is sent back to do it");
  assert.equal(done.answer, "Nu e pus încă.");
});

test("asked where personal data goes, he has the facts and doesn't search for them (GEP-424)", () => {
  const text = new howTo.HowTo(all, { pollvotes: "", businesscalls: "" }).ask(["about_me"]).instructions.about_me;
  const part = text.slice(text.indexOf("WHAT HAPPENS TO DATA"), text.indexOf("WHEN SOMEONE IS UNEASY"));
  for (const fact of [/OpenAI, through its paid API, which does not train/, /pictures and files you read/, /30 days/, /\S+\/privacy\.html/, /never search the web/, /Never a verdict/]) assert.match(part, fact);
  assert.match(part, /Only if they ask how long (a|the) picture itself is kept: [^.]*copy of the picture itself is deleted after about two days\./);
  assert.doesNotMatch(part, /Bogdan|creator|built you/, "who reads the chats is GEP-425");
  assert.match(howTo.TOPICS.about_me.when, /personal data/);
  const always = p.loadPrompt("group-reply", { topics: howTo.menu(all), businesscalls: "", groupname: "x", numberofparticipants: "3" });
  assert.match(always.split("\n").find(l => l.includes("topic `about_me`")), /data or photos given to you.*never a web search/);
  // No budget was raised to fit it.
  assert.deepEqual([howTo.BASE_MAX_CHARS, howTo.TOOLS_MAX_CHARS], [15_000, 10_000]);
});
