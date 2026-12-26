// Workbooks read in a child process (src/sheetProcess.ts, GEP-341): whatever
// the file does, the app goes on, and the next workbook is read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { workbook, XLSX, XLSX_TEXT } from "./helpers/zip.mjs";

const { readWorkbookApart, TIME_LIMIT } = await import("../dist/sheetProcess.js");
const READ = { text: XLSX_TEXT, partial: false };
const ONE = "<row><c><v>1</v></c></row>";
/** Unpacks to a path of 28 million folders: over the memory limit (GEP-342). */
const longTarget = () => workbook([ONE], { parts: { "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="s0" Type="t/worksheet" Target="${"a/".repeat(28_000_000)}"/></Relationships>` } });

const folder = t => {
  const dir = mkdtempSync(path.join(tmpdir(), "sheet-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** An entry file that does this instead of reading a workbook. */
const entry = (t, code) => {
  const file = path.join(folder(t), "entry.mjs");
  writeFileSync(file, code);
  return file;
};
/** What `read` gives, how long it took, and the longest the main thread was held up meanwhile. */
const timed = async read => {
  const from = performance.now();
  let last = from, held = 0;
  const tick = () => { const now = performance.now(); held = Math.max(held, now - last); last = now; };
  const timer = setInterval(tick, 20);
  try { const got = await read(); tick(); return { got, held, took: performance.now() - from }; } finally { clearInterval(timer); }
};

test("a workbook is read, and one that can't be parsed is null", async () => {
  assert.deepEqual(await readWorkbookApart(XLSX), READ);
  assert.equal(await readWorkbookApart(Buffer.from("not a zip")), null);
});

test("10 million rows: null at the time limit, the main thread goes on, and the next one is read", async () => {
  // They take 8.5 s on the Pi but some 3 s on a fast machine, hence the lower limit.
  const rows = workbook([ONE + "<row/>".repeat(10_000_000)]);
  const { got, held, took } = await timed(() => readWorkbookApart(rows, { timeLimit: 1000 }));
  assert.equal(got, null);
  assert.ok(took >= 990 && took < 3000, `${took} ms`);
  assert.ok(held < 500, `held up for ${held} ms`);
  assert.deepEqual(await readWorkbookApart(XLSX), READ);
});

test("the limit is 5 seconds from the start of the process; waiting for another doesn't count", async t => {
  assert.equal(TIME_LIMIT, 5000);
  const { got, took } = await timed(async () => {
    const stuck = readWorkbookApart(XLSX, { entry: entry(t, "for (;;);") });
    // Were the wait counted, this one would be over its limit before it began.
    const next = readWorkbookApart(XLSX, { timeLimit: 4000 });
    return Promise.all([stuck, next]);
  });
  assert.deepEqual(got, [null, READ]);
  assert.ok(took >= 4990 && took < 9000, `${took} ms`);
});

test("one at a time", async t => {
  const file = entry(t, `const from = Date.now(); setTimeout(() => console.log(JSON.stringify({ text: from + " " + Date.now(), partial: false })), 200);`);
  const spans = (await Promise.all([1, 2, 3].map(() => readWorkbookApart(XLSX, { entry: file })))).map(r => r.text.split(" ").map(Number));
  for (const i of [1, 2]) assert.ok(spans[i][0] >= spans[i - 1][1], JSON.stringify(spans));
});

test("a 54 KB file that aborts the child: null, the app goes on, and no core file", t => {
  const dir = folder(t), file = path.join(dir, "hostile.xlsx"), app = path.join(dir, "app.mjs");
  writeFileSync(file, longTarget());
  writeFileSync(app, `import { readFileSync } from "node:fs";
    import { readWorkbookApart } from ${JSON.stringify(new URL("../dist/sheetProcess.js", import.meta.url).href)};
    const hostile = await readWorkbookApart(readFileSync("hostile.xlsx"));
    console.log(JSON.stringify([hostile, await readWorkbookApart(readFileSync("good.xlsx"))]));`);
  writeFileSync(path.join(dir, "good.xlsx"), XLSX);
  // With core files allowed here, as in the container: else their absence proves nothing.
  const run = spawnSync("/bin/sh", ["-c", 'ulimit -c unlimited && exec "$0" "$@"', process.execPath, app], { cwd: dir, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [null, READ]);
  assert.match(run.stderr, /workbook not read: ended with SIGABRT/, "it was the memory limit, not the time limit");
  assert.deepEqual(readdirSync(dir).sort(), ["app.mjs", "good.xlsx", "hostile.xlsx"]);
});

test("the child gets no core files, whatever the system does with them, and none of the app's environment", async t => {
  process.env.SHEET_TEST_KEY = "secret";
  t.after(() => { delete process.env.SHEET_TEST_KEY; });
  const file = entry(t, `import { readFileSync } from "node:fs";
    const core = readFileSync("/proc/self/limits", "utf8").match(/^Max core file size +(\\S+) +(\\S+)/m);
    console.log(JSON.stringify({ text: JSON.stringify({ env: Object.keys(process.env), core: core.slice(1), args: process.execArgv }), partial: false }));`);
  const { env, core, args } = JSON.parse((await readWorkbookApart(XLSX, { entry: file })).text);
  assert.deepEqual(env.filter(name => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name)), [], "only what sh sets itself");
  assert.deepEqual(core, ["0", "0"]);
  assert.deepEqual(args, ["--max-old-space-size=512"]);
});

test("null unless the child ends with 0 and writes a result", async t => {
  const good = JSON.stringify(JSON.stringify(READ));
  for (const [why, code, data = XLSX] of [
    ["another exit code", `process.stdout.write(${good}); process.exitCode = 3;`], ["no output", ""], ["not JSON", 'console.log("{")'], ["not a result", 'console.log(\'{"text":1}\')'],
    ["too much output, without an end", 'const more = () => process.stdout.write("x".repeat(65536), more); more();'],
    ["ends before it took the file (EPIPE)", "process.exit(1)", Buffer.alloc(15 * 1024 * 1024)],
  ]) {
    const { got, took } = await timed(() => readWorkbookApart(data, { entry: entry(t, code) }));
    assert.equal(got, null, why);
    assert.ok(took < TIME_LIMIT - 500, `${why}: ${took} ms`);
  }
  assert.equal(await readWorkbookApart(XLSX, { entry: "/nowhere.js" }), null, "no such entry");
  assert.deepEqual(await readWorkbookApart(XLSX), READ, "and the next one is read");
});

test("a process that can't be started is null, and the next one is read", async t => {
  const node = process.execPath;
  t.after(() => { process.execPath = node; });
  process.execPath = "/nowhere/node";
  assert.equal(await readWorkbookApart(XLSX), null);
  process.execPath = node;
  assert.deepEqual(await readWorkbookApart(XLSX), READ);
});

test("the child's file is found with only dist/, as in the image, from any folder", t => {
  const dir = folder(t), dist = path.join(dir, "srv", "dist"), away = path.join(dir, "away");
  cpSync(fileURLToPath(new URL("../dist", import.meta.url)), dist, { recursive: true });
  mkdirSync(away);
  writeFileSync(path.join(dir, "srv", "package.json"), '{"type":"module"}');
  const code = `const { readWorkbookApart } = await import(${JSON.stringify(pathToFileURL(path.join(dist, "sheetProcess.js")).href)});
    console.log(JSON.stringify(await readWorkbookApart(Buffer.from(${JSON.stringify(XLSX.toString("base64"))}, "base64"))));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: away, encoding: "utf8" });
  assert.deepEqual(JSON.parse(run.stdout || "0"), READ, run.stderr);
});
