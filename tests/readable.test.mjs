// Which files he can read, whether one was read, and what is sent to do it
// (GEP-333). The model is a stub on this machine: what it is asked, and what
// becomes of each kind of answer. Arrival in a chat: tests/groupFilesDb.test.mjs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { zip, DOCX, PPTX, XLSX, XLSX_TEXT, workbook, LOCKED } from "./helpers/zip.mjs";

const r = (await import("../dist/readable.js")).default;
const u = (await import("../dist/util.js")).default;
const OFFICE = "application/vnd.openxmlformats-officedocument.";
const TYPES = {
  pdf: ["application/pdf", Buffer.from("%PDF-1.4")],
  docx: [`${OFFICE}wordprocessingml.document`, DOCX],
  pptx: [`${OFFICE}presentationml.presentation`, PPTX],
  xlsx: [`${OFFICE}spreadsheetml.sheet`, XLSX],
};

test("each type is known by its mimetype, and by its extension when the mimetype says nothing", () => {
  for (const [kind, [mimetype]] of Object.entries(TYPES)) {
    for (const f of [{ filename: "", mimetype }, { filename: "x.bin", mimetype: `${mimetype.toUpperCase()}; name=x` },
      ...["application/octet-stream", "application/zip", "", undefined, "text/plain"].map(m => ({ filename: `Plan v1.2.${kind.toUpperCase()}`, mimetype: m }))]) {
      assert.equal(r.readableAs(f), kind, JSON.stringify(f));
      assert.equal(r.documentKind(f), kind);
    }
  }
  assert.equal(r.readableAs({ filename: "a.pdf", mimetype: TYPES.docx[0] }), "docx", "a mimetype we know decides");
});

test("archives and the older Office types are not read; pictures and text only from an email", () => {
  for (const f of [["a.zip", "application/zip"], ["a.zip", "application/octet-stream"], ["a.doc", "application/msword"], ["a.ppt", "application/vnd.ms-powerpoint"], ["a.xls", "application/vnd.ms-excel"], ["a.dwg", ""], ["docx", ""], ["", ""]])
    assert.equal(r.readableAs({ filename: f[0], mimetype: f[1] }), null, f.join(" "));
  for (const f of [["scan.jpg", "image/jpeg", "image"], ["export.csv", "text/csv", "text"], ["notes.txt", "text/plain", "text"], ["invite.ics", "application/octet-stream", "text"]]) {
    assert.equal(r.readableAs({ filename: f[0], mimetype: f[1] }), f[2]);
    assert.equal(r.documentKind({ filename: f[0], mimetype: f[1] }), null, "in a chat it stays unread");
  }
});

test("a whole Office file is told from a broken one without unpacking it", () => {
  assert.ok(r.officeLooksWhole(DOCX, "docx") && r.officeLooksWhole(PPTX, "pptx") && r.officeLooksWhole(XLSX, "xlsx"));
  assert.ok(r.officeLooksWhole(zip(["word/document.xml"], { comment: "made by PK\x05\x06 someone" }), "docx"), "a comment after the list");
  assert.ok(r.officeLooksWhole(zip(["xl/workbook.xml"], { body: "y".repeat(200_000) }), "xlsx"));
  for (const [why, data, kind] of [
    ["truncated", DOCX.subarray(0, DOCX.length >> 1), "docx"], ["its last bytes missing", DOCX.subarray(0, -1), "docx"], ["its start missing", DOCX.subarray(40), "docx"],
    ["a password", LOCKED, "docx"], ["another Office type", XLSX, "docx"], ["a plain zip", zip(["a.txt", "notes/word/x.xml"]), "docx"],
    ["no files in it", zip([]), "docx"], ["empty", Buffer.alloc(0), "xlsx"], ["a PDF", TYPES.pdf[1], "pptx"], ["zeros", Buffer.alloc(100_000), "pptx"],
  ]) assert.equal(r.officeLooksWhole(data, kind), false, why);
  const lies = Buffer.from(DOCX); lies.writeUInt32LE(0x7fffffff, lies.length - 6);
  assert.equal(r.officeLooksWhole(lies, "docx"), false, "a list said to lie outside the file");
});

test("a zip64 file counts as whole, and one whose second record lies does not throw", () => {
  const end = DOCX.subarray(-22), size = end.readUInt32LE(12), from = end.readUInt32LE(16);
  const record = Buffer.alloc(56), locator = Buffer.alloc(20), last = Buffer.from(end);
  record.writeUInt32LE(0x06064b50, 0); record.writeBigUInt64LE(BigInt(size), 40); record.writeBigUInt64LE(BigInt(from), 48);
  locator.writeUInt32LE(0x07064b50, 0); locator.writeBigUInt64LE(BigInt(DOCX.length - 22), 8);
  last.writeUInt32LE(0xffffffff, 12); last.writeUInt32LE(0xffffffff, 16);
  assert.equal(r.officeLooksWhole(Buffer.concat([DOCX.subarray(0, -22), record, locator, last]), "docx"), true);
  locator.writeBigUInt64LE(2n ** 60n, 8);
  assert.equal(r.officeLooksWhole(Buffer.concat([DOCX.subarray(0, -22), record, locator, last]), "docx"), false);
});

test("what came back: nothing, all of it, or a part", () => {
  for (const nothing of ["", "  \n", "NOTHING_READ", "`NOTHING_READ`.", "NOTHING_READ\nThe file is empty.", "PARTIAL: everything"]) assert.equal(r.documentRead(nothing), null, nothing);
  assert.deepEqual(r.documentRead(" Invoice: 104 RON\n"), { text: "Invoice: 104 RON", partial: false });
  assert.deepEqual(r.documentRead("Report\nPARTIAL: rows after 40\n"), { text: "Report", partial: true });
  assert.deepEqual(r.documentRead("Report\nPARTIAL: refunds are allowed\nThe end"), { text: "Report\nPARTIAL: refunds are allowed\nThe end", partial: false }, "only a last line counts");
  assert.deepEqual(r.documentRead("Report", true), { text: "Report", partial: true }, "the answer was cut short");
  assert.deepEqual(r.documentRead("a".repeat(6000)), { text: "a".repeat(6000), partial: false });
  assert.deepEqual(r.documentRead("a".repeat(6001)), { text: "a".repeat(6000), partial: true });
  assert.deepEqual(r.documentRead("Sheet Tickets\n1 | T-20007 | B2\nPARTIAL: stopped after row 1 of Tickets; sheets not reached: Prices, Notes"), { text: "Sheet Tickets\n1 | T-20007 | B2", partial: true });
  assert.deepEqual(r.documentRead(`${"a".repeat(7000)}\nPARTIAL: the rest`), { text: "a".repeat(6000), partial: true });
});

test("the markers: a PDF read whole is written as it always was", () => {
  assert.equal(u.documentMark("Factura.pdf", { text: "Invoice: 104 RON", partial: false }), '[the document "Factura.pdf" — its content, read:\nInvoice: 104 RON]');
  assert.equal(u.documentMark("a.xlsx", { text: "Sheet", partial: true }), '[the document "a.xlsx" — PART of its content, read (there is more in the file):\nSheet]');
  assert.equal(u.documentMark("a.docx", null), `[a document "a.docx" that couldn't be read]`);
});

// ── through the code that calls the model ──
let oai, model, asked = [], answer = "", extra = {};
before(async () => {
  model = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => { body += d; });
    req.on("end", () => {
      asked.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "r1", object: "response", status: "completed", model: "stub", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: answer, annotations: [] }] }], ...extra }));
    });
  });
  await new Promise(done => model.listen(0, "127.0.0.1", done));
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${model.address().port}`;
  oai = (await import("../dist/oai.js")).default;
});
after(() => { model.close(); model.closeAllConnections(); });
const said = (text, more = {}) => { asked = []; answer = text; extra = more; };
const fileSent = () => asked[0].input[0].content.find(c => c.type === "input_file");
const words = () => asked[0].input[0].content.find(c => c.type === "input_text").text;

test("each type is sent with its own mimetype and extension, whatever the sender called it", async () => {
  for (const [kind, [mimetype, data]] of Object.entries(TYPES)) {
    said("Title: x");
    if (kind === "xlsx") {   // read by code (sheet.test.mjs): no call
      assert.deepEqual(await oai.readDocument(data, "un fișier", kind), { text: XLSX_TEXT, partial: false });
      assert.equal(await oai.readDocument(zip(["xl/workbook.xml"]), "un fișier", kind), null, "and none when it can't be parsed");
      assert.equal(asked.length, 0);
    } else {
      assert.deepEqual(await oai.readDocument(data, "un fișier", kind), { text: "Title: x", partial: false });
      assert.equal(fileSent().filename, `un fișier.${kind}`);
      assert.equal(fileSent().file_data, `data:${mimetype};base64,${data.toString("base64")}`);
      assert.match(words(), /NOTHING_READ/);
      assert.match(words(), /PARTIAL:/);
    }
    said("It says 104 RON");
    assert.equal(await oai.readAttachedFile({ filename: `Plan.${kind.toUpperCase()}`, mimetype: "application/octet-stream", data }, "How much?"), "It says 104 RON");
    assert.equal(fileSent().filename, `Plan.${kind}`);
    assert.ok(fileSent().file_data.startsWith(`data:${mimetype};base64,`));
    assert.match(words(), /How much\?/);
    assert.equal(/can't see those/.test(words()), kind !== "pdf", "pictures and charts are missing from Office files only");
  }
});

test("a long file is copied from the start and stopped, never skipped through or filled in (GEP-339)", async () => {
  said("Table: Tickets\n1 | T-20007 | B2");
  assert.deepEqual(await oai.readDocument(DOCX, "a.docx", "docx"), { text: "Table: Tickets\n1 | T-20007 | B2", partial: false }, "a short file comes back whole");
  assert.match(words(), /copy from the start, in order, and stop where the space runs out/);
  assert.match(words(), /Never skip ahead/);
  assert.match(words(), /never continue a pattern: every row is either copied from the file, cell by cell, or left out/);
  assert.match(words(), /PARTIAL: <where you stopped[^>]*every sheet you didn't reach>\. Otherwise write no such line\./);
  assert.match(words(), /rows of any long table or sheet here and not among the key details/);
  said("Table: Tickets\n1 | T-20007 | B2\nPARTIAL: stopped after row 1; not reached: Prices");
  assert.deepEqual(await oai.readDocument(DOCX, "a.docx", "docx"), { text: "Table: Tickets\n1 | T-20007 | B2", partial: true });
});

test("a truncated file, one with a password and a wrong extension are not read, and cost no call", async () => {
  said("The document is empty, sorry!");
  for (const [data, kind] of [[DOCX.subarray(0, 100), "docx"], [XLSX.subarray(0, XLSX.length >> 1), "xlsx"], [LOCKED, "xlsx"], [PPTX, "xlsx"], [DOCX, "xlsx"], [Buffer.from("%PDF-1.4"), "pptx"]]) {
    assert.equal(await oai.readDocument(data, `a.${kind}`, kind), null);
    assert.equal(await oai.readAttachedFile({ filename: `a.${kind}`, mimetype: "", data }, "?"), "");
  }
  assert.equal(await oai.readAttachedFile({ filename: "a.zip", mimetype: "application/zip", data: DOCX }, "?"), "");
  assert.equal(asked.length, 0);
});

test("a workbook at the top of the zip, not under xl/, is read in a chat and still refused in an email (GEP-344)", async () => {
  const rels = (type, target) => `<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`;
  const data = workbook([""], { parts: {
    "xl/workbook.xml": null, "xl/_rels/workbook.xml.rels": null, "xl/worksheets/sheet1.xml": null,
    "_rels/.rels": rels("officeDocument", "workbook.xml"),
    "workbook.xml": '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Orders" sheetId="1" r:id="r1"/></sheets></workbook>',
    "_rels/workbook.xml.rels": rels("worksheet", "sheet1.xml"),
    "sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Tidepool</t></is></c><c r="B1"><v>104</v></c></row></sheetData></worksheet>',
  } });
  assert.ok([...r.zipEntries(data)].every(e => !e.name.startsWith("xl/")));
  said("It says 104 RON");
  assert.deepEqual(await oai.readDocument(data, "a.xlsx", "xlsx"), { text: XLSX_TEXT, partial: false });
  assert.equal(await oai.readAttachedFile({ filename: "a.xlsx", mimetype: "", data }, "?"), "");
  assert.equal(asked.length, 0);
});

test("NOTHING_READ, an empty answer and an answer cut short", async () => {
  for (const nothing of ["NOTHING_READ", ""]) {
    said(nothing);
    assert.equal(await oai.readDocument(PPTX, "a.pptx", "pptx"), null);
    assert.equal(await oai.readAttachedFile({ filename: "a.pptx", mimetype: "", data: PPTX }, "?"), "");
    assert.equal(asked.length, 2);
  }
  said("Report", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
  assert.deepEqual(await oai.readDocument(DOCX, "a.docx", "docx"), { text: "Report", partial: true });
});
