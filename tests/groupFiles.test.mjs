// Posting a group's file again (GEP-297): which file is meant, and what is said
// when it can't go out. The database half is in groupFilesDb.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { pickFile, resendGroupFile, newState, MAX_FILE_BYTES } from "../dist/groupFiles.js";

const T0 = Date.parse("2026-12-21T04:10:00Z");
let n = 0;
const file = (filename, o = {}) => ({ messageId: `m${++n}`, mediaId: `media-${n}`, filename, mime: "application/pdf", size: 1000, from: "Aaron", postedAt: new Date(T0 + n * 60_000), ...o });
const names = p => p.none ? "none" : p.file ? p.file.filename : p.several.map(f => f.filename);
const pick = (files, name, quoted = [], postedBy = "") => names(pickFile(files, { name, postedBy }, quoted));

test("an exact name beats a partial one: Exp_2 is Exp_2.pdf, not Exp_2LCD.pdf", () => {
  const files = [file("Exp_2.pdf"), file("Exp_2LCD.pdf")];
  assert.equal(pick(files, "Exp_2"), "Exp_2.pdf");
  assert.equal(pick(files, "exp 2.PDF"), "Exp_2.pdf");
  assert.equal(pick(files, "Exp2"), "Exp_2.pdf");
  assert.equal(pick(files, "2lcd"), "Exp_2LCD.pdf");
  assert.equal(pick(files, "LCD"), "Exp_2LCD.pdf");
  assert.deepEqual(pick(files, "exp"), ["Exp_2LCD.pdf", "Exp_2.pdf"]);
});

test("case, accents, separators and extension don't matter", () => {
  const files = [file("Fișă de lucru-3.docx"), file("Orar_2027.pdf")];
  for (const said of ["fisa_de_lucru 3", "FIȘĂ DE LUCRU-3.DOCX", "fisa de lucru 3.pdf"]) assert.equal(pick(files, said), "Fișă de lucru-3.docx", said);
  assert.equal(pick(files, "orar"), "Orar_2027.pdf");
  assert.equal(pick([file("Lab_3.1.pdf"), file("Lab_3.pdf")], "Lab 3.1"), "Lab_3.1.pdf");
});

test("Lab 1 is not Lab 10", () => {
  assert.equal(pick([file("Lab_10.pdf")], "Lab 1"), "none");
  assert.equal(pick([file("Lab_1_final.pdf"), file("Lab_10.pdf")], "lab 1"), "Lab_1_final.pdf");
});

test("words in another order still find it", () => {
  assert.equal(pick([file("DSP_manual_lab.pdf"), file("Notes.pdf")], "the lab DSP pdf"), "DSP_manual_lab.pdf");
});

test("the same name twice: the newest, unless they reply to the older one", () => {
  const old = file("Notes.pdf"), recent = file("notes.pdf");
  assert.equal(pickFile([old, recent], { name: "notes" }).file, recent);
  assert.equal(pickFile([old, recent], {}).file, recent);
  assert.equal(pickFile([old, recent], { name: "notes" }, [old.messageId]).file, old);
});

test("no name: the only one, or a list; a kind of file narrows it", () => {
  const pdf = file("A.pdf"), sheet = file("B.xlsx", { mime: "application/vnd.ms-excel" });
  assert.equal(pick([pdf], ""), "A.pdf");
  assert.deepEqual(pick([pdf, sheet], ""), ["B.xlsx", "A.pdf"], "newest first");
  assert.equal(pick([pdf, sheet], "the PDF"), "A.pdf");
  assert.deepEqual(pick([pdf, sheet], "the file"), ["B.xlsx", "A.pdf"]);
  assert.equal(pick([], ""), "none");
});

test("replying to a file's own message means that file, unless they name another", () => {
  const a = file("Exp_1.pdf"), b = file("Exp_2.pdf"), lcd = file("Exp_2LCD.pdf");
  const all = [a, b, lcd];
  assert.equal(pick(all, "", [a.messageId]), "Exp_1.pdf");
  assert.equal(pick(all, "pdf", [a.messageId]), "Exp_1.pdf");
  assert.equal(pick(all, "Exp_2", [lcd.messageId]), "Exp_2.pdf");
  assert.equal(pick(all, "exp", [lcd.messageId]), "Exp_2LCD.pdf");
  assert.equal(pick([a], "Exp_9", [a.messageId]), "none", "never another file than the one named");
  assert.equal(pick([a], "", ["someone's text message"]), "Exp_1.pdf");
});

// GEP-304: the kind of file, as people inflect it.
const INFLECTED = ["PDF-ul", "PDFul", "pdfu", "PDFs", "the PDFs", "PDF\u2019s", "pdf-urile", "pdfuri", "PDF\u2011ului", "documentele", "documents", "docs", "fișierele", "fişierului", "atașamentul", "attachments"];
test("an inflected kind of file means what the plain word does", () => {
  const a = file("Unit_4_notes.pdf"), b = file("Unit_5_notes.pdf");
  for (const said of ["", "PDF", "the PDF", "files", "fișierul", ...INFLECTED]) {
    assert.equal(pick([a], said), "Unit_4_notes.pdf", said);
    assert.deepEqual(pick([a, b], said), ["Unit_5_notes.pdf", "Unit_4_notes.pdf"], said);
    assert.equal(pick([a, b], said, [a.messageId]), "Unit_4_notes.pdf", `${said}, replying`);
  }
});

test("each kind, with its endings, finds only its own", () => {
  const all = ["A.pdf", "B.xls", "C.ppt", "D.zip", "E.docx", "F.csv", "G.rar"].map(f => file(f, { mime: "" }));
  for (const f of all.filter(f => f.filename !== "E.docx")) {
    const k = f.filename.slice(2);
    for (const end of ["", "s", "ul", "-ul", "-ului", "urile", "-uri"]) assert.equal(pick(all, k + end), f.filename, k + end);
  }
  assert.equal(pick(all, "docx-ul"), "E.docx");
  assert.equal(pick([file("A.pdf")], "zip-ul"), "none");
  for (const said of ["xls", "XLS-ul", "xlsx-ul"]) assert.equal(pick([file("A.pdf"), file("Buget.xlsx")], said), "Buget.xlsx", said);
  assert.equal(pick([file("New.xlsx"), file("Old.xls")], "xls-ul"), "Old.xls");
});

test("an inflected kind beside a name still finds the name", () => {
  const files = [file("Unit_4_notes.pdf"), file("Unit_5_notes.pdf")];
  for (const said of ["PDF-ul Unit 4", "Unit 4 PDFs", "documentul unit 4"]) assert.equal(pick(files, said), "Unit_4_notes.pdf", said);
  assert.equal(pick(files, "PDF-ul Unit 6"), "none");
});

test("a real filename that looks like an inflected kind is still a filename", () => {
  const files = [file("Documentele necesare.pdf"), file("PDFs.pdf"), file("Google docs export.pdf"), file("B.pdf")];
  assert.equal(pick(files, "documentele"), "Documentele necesare.pdf");
  assert.equal(pick(files, "PDFs"), "PDFs.pdf");
  assert.equal(pick(files, "the docs"), "Google docs export.pdf");
  for (const said of ["Doc S", "Doc-S", "PDF U", "pdfuseful", "documentary", "docusign"]) assert.equal(pick([file("Doc A.pdf")], said), "none", said);
});

test("whose file", () => {
  const files = [file("A.pdf", { from: "Aaron" }), file("B.pdf", { from: "Bianca Pop" })];
  assert.equal(pick(files, "", [], "@bianca"), "B.pdf");
  assert.equal(pick(files, "", [], "Aaron K"), "A.pdf");
  assert.equal(pick(files, "", [], "Carla"), "none");
});

// ── the tool ──
/** Every failure that knows the file: its language, name, sender, and the date when there is one. */
const asksForAll = (out, when = true) => {
  assert.match(out.reason, /in the language of the message you are answering/);
  assert.match(out.reason, /must name the file and say who posted it/);
  if (when) assert.match(out.reason, /the day and the time in posted_at/);
  else assert.match(out.reason, /when is not known, so don't guess/);
  assert.ok(out.filename && out.posted_by);
  assert.equal("posted_at" in out, when);
};
const G = "120363297297297297@g.us";
function rig(files, o = {}) {
  const sent = [], fetched = [], logs = [];
  return {
    sent, fetched, logs,
    deps: {
      files: async c => { assert.equal(c, G); return files; },
      gone: async () => o.gone || null,
      fetch: async id => { fetched.push(id); return o.fetch ? o.fetch(id) : { data: Buffer.from("SECRET-CONTENTS"), mimetype: "application/pdf" }; },
      send: async (c, data, filename, mime) => { sent.push([c, filename, mime]); return o.send ?? true; },
      when: d => d.toISOString(),
      log: l => logs.push(l),
    },
  };
}

test("sent: under its original name, and the model sees no id", async () => {
  const f = file("Exp_2.pdf"), r = rig([f]);
  const out = await resendGroupFile(G, { name: "exp 2" }, newState(), r.deps);
  assert.equal(out.sent, "Exp_2.pdf");
  assert.deepEqual(r.sent, [[G, "Exp_2.pdf", "application/pdf"]]);
  assert.ok(!JSON.stringify(out).includes(f.mediaId) && !JSON.stringify(out).includes(f.messageId));
  assert.ok(!r.logs.join().includes("SECRET"));
});

for (const [what, o, size, reason, sends] of [
  ["the fetch returns null", { fetch: () => null }, 1000, /can't get this file any more/, 0],
  ["the fetch throws", { fetch: () => { throw new Error("x"); } }, 1000, /can't get this file any more/, 0],
  ["it is over 15 MB", {}, MAX_FILE_BYTES + 1, /too big/, 0],
  ["it turns out to be over 15 MB", { fetch: () => ({ data: Buffer.alloc(MAX_FILE_BYTES + 1), mimetype: "application/pdf" }) }, 0, /too big/, 0],
  ["the send returns false", { send: false }, 1000, /NOT posted/, 1],
]) test(`not sent, and says why, when ${what}`, async () => {
  const f = file("Exp_2.pdf", { size }), r = rig([f], o);
  const out = await resendGroupFile(G, {}, newState(), r.deps);
  assert.equal(out.sent, false);
  assert.match(out.reason, reason);
  asksForAll(out);
  assert.deepEqual([out.filename, out.posted_by, out.posted_at], ["Exp_2.pdf", "Aaron", f.postedAt.toISOString()]);
  assert.equal(r.sent.length, sends);
  if (size > MAX_FILE_BYTES) assert.equal(r.fetched.length, 0, "not fetched for nothing");
});

test("several fit: nothing is sent, at most 5 names, newest first", async () => {
  const r = rig([1, 2, 3, 4, 5, 6, 7].map(i => file(`Doc ${i}.pdf`)));
  const out = await resendGroupFile(G, {}, newState(), r.deps);
  assert.equal(out.sent, false);
  assert.deepEqual(out.which, ["Doc 7.pdf", "Doc 6.pdf", "Doc 5.pdf", "Doc 4.pdf", "Doc 3.pdf"]);
  assert.equal(out.and_more, 2);
  assert.equal(r.sent.length, 0);
});

test("one request: each file once, at most 5 files", async () => {
  const r = rig([1, 2, 3, 4, 5, 6].map(i => file(`Doc ${i}.pdf`))), state = newState();
  await resendGroupFile(G, { name: "Doc 1" }, state, r.deps);
  assert.equal((await resendGroupFile(G, { name: "doc_1.pdf" }, state, r.deps)).sent, "Doc 1.pdf");
  assert.equal(r.sent.length, 1);
  for (const i of [2, 3, 4, 5]) assert.equal((await resendGroupFile(G, { name: `Doc ${i}` }, state, r.deps)).sent, `Doc ${i}.pdf`);
  const sixth = await resendGroupFile(G, { name: "Doc 6" }, state, r.deps);
  assert.equal(sixth.sent, false);
  assert.match(sixth.reason, /At most 5/);
  assert.equal(sixth.filename, "Doc 6.pdf");
  asksForAll(sixth);
  assert.equal(r.sent.length, 5);
});

test("no pointer: he doesn't have it, and names nobody", async () => {
  const out = await resendGroupFile(G, { name: "Thesis" }, newState(), rig([file("A.pdf")]).deps);
  assert.equal(out.sent, false);
  assert.match(out.reason, /don't have that file/);
  assert.match(out.reason, /in the language of the message you are answering/);
  assert.match(out.reason, /don't guess who posted it or when/);
  assert.ok(!/must name|say who posted/.test(out.reason));
  assert.ok(!("posted_by" in out) && !("posted_at" in out));
});

test("replying to a file past its week never brings back another one", async () => {
  const r = rig([file("A.pdf")], { gone: { filename: "Old.pdf", from: "Dan", postedAt: null } });
  const out = await resendGroupFile(G, {}, newState(["old-message"]), r.deps);
  assert.equal(out.sent, false);
  assert.equal(out.filename, "Old.pdf");
  asksForAll(out, false);
  assert.equal(r.sent.length, 0);
  const dated = rig([file("A.pdf")], { gone: { filename: "Old.pdf", from: "Dan", postedAt: new Date(T0) } });
  asksForAll(await resendGroupFile(G, {}, newState(["old-message"]), dated.deps));
});

test("the live replay of a file that can't be fetched is given what the code really answers", async () => {
  const c = JSON.parse(fs.readFileSync(new URL("../replays/cases.json", import.meta.url), "utf8")).find(c => c.name.includes("be fetched any more"));
  const canned = c.toolResults.resend_group_file, r = rig([file("Unit_4_notes.pdf", { from: "Dan" })], { fetch: () => null });
  assert.deepEqual(await resendGroupFile(G, {}, newState(), { ...r.deps, when: () => canned.posted_at }), canned);
});

test("a stranger's mime type can't shape the data: URL", async () => {
  const r = rig([file("A.pdf", { mime: "text/html;base64,PHA+" })]);
  await resendGroupFile(G, {}, newState(), r.deps);
  assert.equal(r.sent[0][2], "application/pdf");
});

test("offered in groups only, with no chat or id among its parameters", async () => {
  process.env.OPENAI_API_KEY ||= "test";   // the client is built on import; nothing is called
  const kit = (await import("../dist/oai.js")).replayKit();
  const tool = kit.group.find(t => t.name === "resend_group_file");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["name", "posted_by"]);
  assert.ok(![...kit.dm, ...kit.dmGroups].some(t => t.name === "resend_group_file"));
});

test("replying to an expired file with \"PDF-ul\" never sends the other PDF still around", async () => {
  const gone = { filename: "Old.pdf", from: "Aaron", postedAt: null };
  const run = async (name, files = [file("Other.pdf"), file("Z.zip", { mime: "" })], old = gone) => {
    const r = rig(files, { gone: old });
    return [await resendGroupFile(G, { name }, newState(["expired"]), r.deps), r.sent.length];
  };
  for (const name of ["", "PDF", "PDF-ul", "documentul"]) {
    const [out, sends] = await run(name);
    assert.equal(sends, 0, name);
    assert.equal(out.filename, "Old.pdf", name);
  }
  assert.equal((await run("zip-ul"))[0].sent, "Z.zip", "another kind than the one replied to");
  assert.equal((await run("Other"))[0].sent, "Other.pdf");
  assert.equal((await run("Docs.pdf", [file("Docs.pdf")]))[0].sent, "Docs.pdf", "a filename, though its words are generic");
  assert.equal((await run("PDF-ul", undefined, { ...gone, filename: "Old" }))[1], 0);
});
