// OpenAI shut gpt-5-nano down on 2026-12-11 and every call that named it failed
// in silence (GEP-309). Nothing may ask for it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// The one line each file may have: the alias for installed Mac agents, and the
// price old llmcalls rows still need.
const ALLOWED = {
  "src/device/llm.ts": /^const RETIRED = new Map.*\["gpt-5-nano", "gpt-5\.6-luna"\]/,
  "src/llmUsage.ts": /^\s*"gpt-5-nano": \{ text_in:/,
};

test("no source file names gpt-5-nano, but for the alias and the price row", () => {
  const found = [];
  let read = 0;
  for (const dir of ["src", "agent/src"]) {
    for (const f of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue;
      const full = path.join(f.parentPath, f.name), rel = path.relative(root, full).split(path.sep).join("/");
      read++;
      fs.readFileSync(full, "utf8").split("\n").forEach((line, i) => {
        if (line.includes("gpt-5-nano") && !ALLOWED[rel]?.test(line)) found.push(`${rel}:${i + 1} ${line.trim()}`);
      });
    }
  }
  assert.ok(read > 50, `only ${read} files read`);
  assert.deepEqual(found, []);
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
