// GEP-317: an OpenAI client that isn't passed straight to meter() makes calls
// that leave no row in llmcalls and reach no alert. voiceDeps.client was one.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const CLIENT = /\bnew\s+(?:\w+\s*\.\s*)?\w*OpenAI\b/g;
const METERED = /\b(?:usage\s*\.\s*)?meter\(\s*$/;

/** The clients in a source file, and which of them are unmetered (by line). */
function clients(code) {
  // Comments out (not the // of a URL), line numbers kept.
  const text = code.replace(/\/\*[\s\S]*?\*\//g, c => c.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const all = [...text.matchAll(CLIENT)];
  return { count: all.length, bare: all.filter(m => !METERED.test(text.slice(0, m.index))).map(m => text.slice(0, m.index).split("\n").length) };
}

const files = fs.readdirSync(src, { recursive: true, withFileTypes: true })
  .filter(f => f.isFile() && /\.[cm]?[jt]s$/.test(f.name))
  .map(f => { const full = path.join(f.parentPath, f.name); return [path.relative(src, full), fs.readFileSync(full, "utf8")]; });

test("every OpenAI client in src/ is created inside meter()", () => {
  assert.ok(files.length > 50, `only ${files.length} files read`);
  assert.deepEqual(files.flatMap(([name, code]) => clients(code).bare.map(line => `${name}:${line}`)), []);
});

test("the SDK is only imported as OpenAI, the name the check looks for", () => {
  const odd = files.flatMap(([name, code]) => code.split("\n")
    .filter(l => /(from|import\(|require\()\s*["']openai(\/[^"']*)?["']/.test(l) && !/^import (type )?OpenAI(, \{ toFile \})? from "openai";/.test(l))
    .map(l => `${name}: ${l.trim()}`));
  assert.deepEqual(odd, []);
});

test("taking meter() off any one of them is caught", () => {
  let tried = 0;
  for (const [name, code] of files) {
    for (const m of code.matchAll(/\b(?:usage\.)?meter\((?=\s*new OpenAI\b)/g)) {
      tried++;
      assert.equal(clients(code.slice(0, m.index) + "(" + code.slice(m.index + m[0].length)).bare.length, 1, name);
    }
  }
  assert.equal(tried, files.reduce((n, [, code]) => n + clients(code).count, 0), "every client was tried");
  assert.ok(tried >= 8, `only ${tried} clients found`);
});
