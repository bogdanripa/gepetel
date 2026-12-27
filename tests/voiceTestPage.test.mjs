// The admin's test-call page (voiceTestPage.ts): its own script, run over a
// stand-in for the few page elements the model picker touches.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { voiceTestPage, TEST_MODELS } from "../dist/voiceTestPage.js";

const html = voiceTestPage("Bogdan");
const picker = html.match(/<select id="model">(.*?)<\/select>/)[1];
const options = [...picker.matchAll(/<option(?: value="([^"]*)")?( selected)?>([^<]*)<\/option>/g)].map(m => ({ value: m[1] || m[3], selected: !!m[2] }));

/** The page after its script has run, with `model` picked. */
function pick(model) {
  const els = {};
  const el = id => els[id] ||= { id, value: "", options: [], style: {}, textContent: "", appendChild(o) { this.options.push(o.textContent); }, set innerHTML(_) { this.options = []; } };
  el("model").value = options.find(o => o.selected).value;
  const document = { getElementById: el, createElement: () => ({}) };
  const ctx = vm.createContext({ document, window: { addEventListener() {} }, addEventListener() {}, navigator: {}, location: {}, setInterval() {}, setTimeout() {}, performance });
  for (const [, js] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(js, ctx);
  el("model").value = model;
  el("model").onchange();
  return { voices: el("voice").options, speedOff: el("speed").disabled };
}

test("the page offers the two Live models, gpt-live-1.2 first picked, not the retired one, and only models the server takes", () => {
  for (const m of ["gpt-live-1.2", "gpt-live-1.1"]) assert.ok(options.some(o => o.value === m), m);
  assert.deepEqual(options.filter(o => o.selected).map(o => o.value), ["gpt-live-1.2"]);
  assert.ok(!options.some(o => o.value === "gpt-live-1") && !TEST_MODELS.includes("gpt-live-1"));
  assert.deepEqual(options.map(o => o.value).filter(m => m !== "grok-voice"), TEST_MODELS);
});

test("any Live model gives the Live voices, ballad first, and turns speed off; the others don't", () => {
  for (const m of ["gpt-live-1.2", "gpt-live-1.1"]) assert.deepEqual(pick(m), { voices: ["ballad", "verse", "cedar", "ash", "echo"], speedOff: true }, m);
  assert.deepEqual(pick("gpt-realtime-2.1"), { voices: ["verse", "cedar", "ash", "echo", "ballad"], speedOff: false });
  assert.equal(pick("grok-voice").speedOff, false);
});
