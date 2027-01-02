// The private prompt carries what every reply needs; the rest is asked for (dmHowTo.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
process.env.OPENAI_API_KEY ||= "test-key-not-used";
const dm = (await import("../dist/dmHowTo.js")).default;
const p = (await import("../dist/prompts.js")).default;
const kit = (await import("../dist/oai.js")).replayKit();
const all = [...kit.dm, ...kit.dmGroups], vars = { botPhone: "+40 700 000 000" };
const names = ts => ts.map(t => t.name);

test("the always-sent part stays within its budget", () => {
  // 13 KB in August, 67 KB in December. A rule for one kind of request belongs in prompts/dm-how/.
  const text = p.loadPrompt("dm", { author: "Ana", groups: "", howto: dm.block(all, vars) });
  assert.ok(text.length <= dm.BASE_MAX_CHARS, `${text.length} characters, over ${dm.BASE_MAX_CHARS}: move what only some replies need to prompts/dm-how/`);
  const tools = JSON.stringify(dm.always(all)).length;
  assert.ok(tools <= dm.TOOLS_MAX_CHARS, `${tools} characters of always-sent tools, over ${dm.TOOLS_MAX_CHARS}: put the new one behind a topic in dmHowTo.ts`);
  assert.ok(!text.includes("{{"));
});

test("every topic has its text, and every tool behind one is explained there and nowhere twice", () => {
  const behind = Object.values(dm.TOPICS).flatMap(t => t.tools);
  assert.equal(new Set(behind).size, behind.length, "one topic each");
  // Offered in production only, with a connected mailbox or a check-in about a plan.
  assert.deepEqual(behind.filter(t => !names(all).includes(t)).sort(), ["send_email_attachment", "set_check_ins", "track_plan"]);
  assert.deepEqual(fs.readdirSync(new URL("../prompts/dm-how/", import.meta.url)).map(f => f.replace(".txt", "")).sort(), Object.keys(dm.TOPICS).sort());
  for (const [k, t] of Object.entries(dm.TOPICS)) for (const n of t.tools) {
    if (["set_check_ins", "create_scheduled_task", "delete_scheduled_task"].includes(n)) continue;   // said by the tool's own description
    assert.ok(p.loadPrompt(`dm-how/${k}`, vars).includes(n), `${k} explains ${n}`);
  }
});

test("asking brings a topic's text and tools; a phone call has them all from the start", () => {
  const h = dm.asking(all, vars), r = h.ask(["groups"]);
  assert.match(r.instructions.groups, /\+40 700 000 000/);
  assert.ok(names(h.items()[0].tools).includes("join_group"));
  const call = dm.block(all, vars, true);
  assert.ok(!call.includes("how_do_i(") && !call.includes("{{"));
  for (const t of ["set_reminder", "send_email", "join_group", "call_business"]) assert.ok(call.includes(t), t);
});

test("pictures are made without their computer, and what must be exactly right is not a picture (GEP-364)", () => {
  const h = dm.asking(all, vars), text = h.ask(["pictures"]).instructions.pictures, tools = h.items()[0].tools;
  assert.deepEqual(names(tools), ["generate_image", "edit_image"]);
  assert.match(tools[1].description, /one you made/);
  assert.match(kit.group.find(t => t.name === "edit_image").description, /someone sent/, "a group's own is unchanged");
  assert.match(text, /never use it, mention it or offer to pair one/);
  assert.match(text, /exactly right/);
  assert.match(p.loadPrompt("dm-computer"), /never made here: that is `how_do_i`, topic `pictures`/);
});

test("in private too, pictures and files are said to go to OpenAI (GEP-424)", () => {
  const text = dm.asking(all, vars).ask(["about_me"]).instructions.about_me;
  assert.match(text, /Only if they ask how long (a|the) picture itself is kept: [^.]*copy of the picture itself is deleted after about two days\./);
  assert.match(text, /OpenAI, through its paid API, which does not train on them\), and so do the pictures and files you read/);
});
