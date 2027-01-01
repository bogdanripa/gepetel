// OpenAI shut gpt-5-nano down on 2026-12-11 and every call that named it failed
// in silence (GEP-309). gpt-image-2 stops on 2027-02-10 and gpt-4o-transcribe on
// 2027-02-26 (GEP-318). Nothing may ask for any of them again.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// "gpt-image-2" and not "gpt-image-2.6-flare", which replaced it.
const RETIRED = /gpt-5-nano|gpt-image-2(?!\.)|gpt-4o-transcribe/;
// The lines a file may have: the alias for installed Mac agents, and the prices
// old llmcalls rows still need.
const ALLOWED = {
  "src/device/llm.ts": /^const RETIRED = new Map.*\["gpt-5-nano", "gpt-5\.6-luna"\]/,
  "src/llmUsage.ts": /^\s*"(gpt-5-nano|gpt-image-2|gpt-4o-transcribe)": \{ (text|audio)_in:/,
};

test("no source file names a retired model, but for the alias and the price rows", () => {
  const found = [];
  let read = 0;
  for (const dir of ["src", "agent/src"]) {
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const full = path.join(f.parentPath, f.name), rel = path.relative(root, full).split(path.sep).join("/");
      read++;
      fs.readFileSync(full, "utf8").split("\n").forEach((line, i) => {
        if (RETIRED.test(line) && !ALLOWED[rel]?.test(line)) found.push(`${rel}:${i + 1} ${line.trim()}`);
      });
    }
  }
  assert.ok(read > 50, `only ${read} files read`);
  assert.deepEqual(found, []);
});

test("pictures: the model and settings the trial picked, for a new one and for an edit", async () => {
  process.env.OPENAI_API_KEY ||= "test-key-unused";
  const { newPictureRequest, editPictureRequest } = await import("../dist/oai.js");
  assert.deepEqual(newPictureRequest("a cat"), { model: "gpt-image-2.6-flare", prompt: "a cat", size: "1024x1024", quality: "high", n: 1 });
  const file = {};
  assert.deepEqual(editPictureRequest(file, "a hat"), { model: "gpt-image-2.6-flare", image: file, prompt: "a hat", quality: "medium" });
});

test("detectPushback's request names luna and carries the post and what followed", async () => {
  process.env.OPENAI_API_KEY ||= "test-key-unused";
  const { pushbackRequest } = await import("../dist/oai.js");
  const r = pushbackRequest("A post.", [{ from: "Ana", text: "nobody asked" }]);
  assert.equal(r.model, "gpt-5.6-luna");
  assert.deepEqual(r.reasoning, { effort: "medium" });
  assert.match(r.instructions, /unprompted post/);
  assert.match(r.input[0].content, /A post\.[\s\S]*Ana: nobody asked/);
});

test("annoyedWithHim's request names luna, and says whose line the message replies to (GEP-417)", async () => {
  process.env.OPENAI_API_KEY ||= "test-key-unused";
  const { annoyedRequest } = await import("../dist/oai.js");
  const content = (...a) => annoyedRequest(...a).input[0].content;
  assert.equal(annoyedRequest("hi").model, "gpt-5.6-luna");
  assert.match(annoyedRequest("hi").instructions, /annoyed WITH GEPETEL/);
  assert.equal(content("stop it"), "The member's message:\nstop it");
  assert.match(content("stop it", { from: "Gepetel", text: "Reminder" }), /^Gepetel's line it replies to:\nReminder\n\nThe member's message:\nstop it$/);
  assert.match(content("stop it", { from: "Ana", text: "hm" }), /^Another member's line it replies to:\nhm/);
});
