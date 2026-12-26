// An Excel workbook read by code (src/sheet.ts, GEP-340): what is kept is what
// the file stores, or nothing. The *-openpyxl and *-libreoffice fixtures were
// written by those programs (openpyxl 3.1; LibreOffice converting the first);
// the other workbooks are built here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workbook, zip, DOCX, LOCKED } from "./helpers/zip.mjs";

const { readWorkbook, MAX_UNPACKED } = await import("../dist/sheet.js");
const fixture = name => readFileSync(new URL(`./fixtures/${name}.xlsx`, import.meta.url));
const HEAD = "Spreadsheet:\nTAB NAME: S1\n";
/** The rows of a one-sheet workbook. */
const rowsOf = (data, options) => {
  const read = readWorkbook(workbook([data], options));
  assert.ok(read?.text.startsWith(HEAD), JSON.stringify(read));
  return read.text.slice(HEAD.length).split("\n");
};
const text = s => `<c t="inlineStr"><is><t>${s}</t></is></c>`;
const row = (...cells) => `<row>${cells.join("")}</row>`;

test("seats that repeat every 40 rows: each kept row is the file's, from the first, with no gap", () => {
  const read = readWorkbook(fixture("seats-openpyxl"));
  const lines = read.text.split("\n");
  assert.deepEqual(lines.slice(0, 3), ["Spreadsheet:", "TAB NAME: Tickets", "Row,Ticket,Seat"]);
  const kept = lines.slice(3);
  assert.ok(kept.length > 300, `${kept.length} rows`);
  kept.forEach((line, at) => { const i = at + 1; assert.equal(line, `${i},T-${20000 + i * 7},${String.fromCharCode(65 + i % 20)}${i % 40 + 1}`); });
  assert.equal(read.partial, true);
  assert.ok(read.text.length <= 6000);
});

test("a short workbook from a real program comes back whole", () => {
  const sheet = (one, two, error) => `Spreadsheet:
TAB NAME: Comenzi
Produs,Dată,Ora,Preț,TVA,Total,Notă
Brânză de țară,2026-03-14,09:30,612.3,19%,${one},"moale, ""de Sibiu"""
Ceai,2026-03-15T18:45,,0.3,5.5%,${two}
Livrare rapidă,26:30:00,TRUE,${error},rând 1 rând 2
TAB NAME: Prețuri vechi (hidden)
Ceai,7`;
  // openpyxl writes formulas without results; LibreOffice calculates them.
  const none = "(not calculated)";
  assert.deepEqual(readWorkbook(fixture("orders-openpyxl")), { text: sheet(none, none, none), partial: false });
  assert.deepEqual(readWorkbook(fixture("orders-libreoffice")), { text: sheet("728.637", "0.3165", "#DIV/0!"), partial: false });
});

test("dates, times and lengths of time, by the cell's format", () => {
  const show = (format, value, options) => rowsOf(row(`<c s="1"><v>${value}</v></c>`), { styles: [0, format], ...options })[0];
  for (const [format, value, expected] of [
    [14, 46095, "2026-03-14"], [22, 46096.78125, "2026-03-15T18:45"], [20, 0.3958333333333333, "09:30"], [21, 0.5000115740740741, "12:00:01"],
    [46, 1.1041666666666667, "26:30:00"], [47, 0.000966435185185185, "00:01:23.500"], [45, 0.00381944444444444, "00:05:30"],
    ["dd/mm/yyyy", 46095, "2026-03-14"], ["mmm-yy", 46082, "2026-03-01"], ['[$-409]d" of "mmmm;@', 46095, "2026-03-14"], ["mmmm", 46095, "2026-03-14"], ["mmmm h:mm", 46095.5, "2026-03-14T12:00"],
    ["yyyy\\-mm\\-dd\\ h:mm:ss", 46095.99999999, "2026-03-15T00:00"], ["h:mm AM/PM", 0.75, "18:00"], ["[mm]:ss", 0.0625, "01:30:00"],
    [14, 1, "1900-01-01"], [14, 59, "1900-02-28"], [14, 60, "1900-02-29"], [14, 61, "1900-03-01"], [14, 0, "0"], [14, -5, "-5"], [14, 2958465, "9999-12-31"], [14, 2958466, "2958466"],
    // Not dates, whatever letters they hold.
    ['0.00" days"', 3, "3"], ["[Red]0.00", 3.5, "3.5"], ["#,##0.00\\ [$USD]", 1234.5, "1234.5"], ["General", 46095, "46095"], ["0.00E+00", 1200, "1200"], ['0;"day"', 7, "7"], ["_d0", 7, "7"],
    [9, 0.19, "19%"], [10, 0.123456, "12.3456%"], ["0.0%", 0.07, "7%"], ['0"%"', 5, "5"],
  ]) assert.equal(show(format, value), expected, `${format} ${value}`);
  assert.equal(show(14, 46095, { date1904: true }), "2030-03-15");
  assert.equal(show(14, 0, { date1904: true }), "1904-01-01");
  assert.equal(show("[h]:mm", -0.5, { date1904: true }), "-12:00:00");
  assert.deepEqual(rowsOf(row('<c t="d"><v>2026-03-14T00:00:00</v></c>')), ["2026-03-14T00:00:00"]);
});

test("numbers, formulas, booleans, errors and empty cells", () => {
  const one = cell => rowsOf(row("<c><v>1</v></c>", cell))[0].slice(2);
  for (const [cell, expected] of [
    ["<c><v>612.29999999999995</v></c>", "612.3"], ["<c><v>-0.30000000000000004</v></c>", "-0.3"], ["<c><v>12345678901234567890</v></c>", "12345678901234567890"], ["<c><v>1.5E3</v></c>", "1500"],
    ["<c><f>1+1</f><v>2</v></c>", "2"], ["<c><f>1+1</f></c>", "(not calculated)"], ["<c><f>1+1</f><v></v></c>", "(not calculated)"], ['<c><f t="shared" si="0"/><v/></c>', "(not calculated)"],
    ['<c t="str"><f>A1</f><v>da</v></c>', "da"], ['<c t="str"><f>A1</f></c>', "(not calculated)"], ['<c t="b"><v>1</v></c>', "TRUE"], ['<c t="b"><v>0</v></c>', "FALSE"], ['<c t="e"><v>#N/A</v></c>', "#N/A"],
  ]) assert.equal(one(cell), expected, cell);
  assert.deepEqual(rowsOf(row('<c t="str"><f>A1</f><v></v></c>', "<c><v>1</v></c>")), [",1"], "a formula whose result is an empty text");
  assert.deepEqual(rowsOf('<row r="1"/><row r="2"><c r="A2" s="0"/></row><row r="3"><c r="B3"><v>1</v></c><c r="E3"><v>2</v></c><c r="F3"/></row><row r="9"><c r="AA9"><v>3</v></c></row>'), [",1,,,2", `${",".repeat(26)}3`], "columns stay aligned; empty rows are left out");
});

test("text: shared, rich, inline, quoted, escaped", () => {
  const strings = ["<t>unu</t>", '<r><t xml:space="preserve">Ana </t></r><r><rPr><b/></rPr><t>are</t></r><rPh sb="0" eb="1"><t>NO</t></rPh>', "<t/>", "<t>a &amp; b &lt;c&gt; &#259;&#x21B; &amp;amp;</t>", "<t>x_x000D_\ny_x005F_x0041_</t>", "<t><![CDATA[<5 & up]]></t>"];
  assert.deepEqual(rowsOf(row(...[5, 1, 2, 0, 3, 4, 1].map(i => `<c t="s"><v>${i}</v></c>`)), { strings }), ["<5 & up,Ana are,,unu,a & b <c> ăț &amp;,x y_x0041_,Ana are"]);
  assert.deepEqual(rowsOf(row(text("Popescu, Ana"), text('5" țeavă'), text("Iași"), '<c t="inlineStr"><is><r><t>a</t></r><r><t>b</t></r></is></c>')), ['"Popescu, Ana","5"" țeavă",Iași,ab']);
});

test("sheets in the workbook's order, hidden ones marked, empty ones named", () => {
  const cell = v => row(`<c><v>${v}</v></c>`);
  assert.deepEqual(readWorkbook(workbook([{ name: "B & \"co\"", data: cell(1) }, { name: "Gol", data: "" }, { name: "A", state: "veryHidden", data: cell(2) }, { name: "Grafic", xml: "<chartsheet/>" }])),
    { text: 'Spreadsheet:\nTAB NAME: B & "co"\n1\nTAB NAME: Gol\nTAB NAME: A (hidden)\n2\nTAB NAME: Grafic', partial: false });
});

/** A workbook whose xl/workbook.xml is this. */
const listing = (inside, sheets, options) => workbook(sheets, { ...options, parts: { "xl/workbook.xml": `<workbook xmlns:r="v" xmlns:x14="w">${inside}</workbook>` } });

test("the 1904 date system, also when Excel's own x14:workbookPr follows (GEP-341)", () => {
  const day = row('<c s="0"><v>41331</v></c>'), sheets = '<sheets><sheet name="S1" sheetId="1" r:id="s0"/></sheets>';
  const later = '<extLst><ext uri="{7523E5D3}"><x14:workbookPr defaultImageDpi="32767"/></ext></extLst>';
  for (const [before, expected] of [['<workbookPr date1904="1"/>', "2017-02-27"], ["<workbookPr/>", "2013-02-26"], ["", "2013-02-26"]])
    assert.deepEqual(readWorkbook(listing(before + sheets + later, [day], { styles: [14] })), { text: HEAD + expected, partial: false }, before);
});

test("old macro modules, listed as sheets with no id, are left out; an id that leads nowhere is a broken file (GEP-341)", () => {
  const read = extra => readWorkbook(listing(`<sheets>${extra}<sheet name="S1" sheetId="1" r:id="s0"/></sheets>`, [row("<c><v>1</v></c>")]));
  for (const id of [' r:id=""', ""]) assert.deepEqual(read(`<sheet name="Module1" sheetId="2" state="veryHidden"${id}/>`), { text: `${HEAD}1`, partial: false });
  assert.equal(read('<sheet name="Module1" sheetId="2" r:id="nowhere"/>'), null);
});

test("a styles part that lists no cell formats is read as if there were none (GEP-341)", () => {
  for (const styles of ["<styleSheet/>", '<styleSheet><cellXfs count="0"/></styleSheet>'])
    assert.deepEqual(rowsOf(row('<c s="0"><v>612.29999999999995</v></c>', "<c><v>2</v></c>"), { styles: [0], parts: { "xl/styles.xml": styles } }), ["612.3,2"]);
});

test("other writers: a prefix on every tag, other part names, nothing compressed", () => {
  const parts = {
    "_rels/.rels": '<x:Relationships xmlns:x="u"><x:Relationship Id="a" Type="http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument" Target="/xl/workbook2.xml"/></x:Relationships>',
    "xl/workbook2.xml": '\ufeff<?xml version="1.0"?>\n<!-- a > b --><x:workbook xmlns:x="u" xmlns:r="v"><x:sheets><x:sheet name=\'Foaie\' r:id="q"/></x:sheets></x:workbook>\n',
    "xl/_rels/workbook2.xml.rels": '<Relationships><Relationship Id="q" Type="t/worksheet" Target="../XL\\worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": '<x:worksheet xmlns:x="u"><x:sheetData><x:row r="1" ><x:c r="A1" ><x:v>7</x:v ></x:c></x:row></x:sheetData></x:worksheet>',
  };
  for (const deflate of [true, false]) assert.deepEqual(readWorkbook(workbook([""], { parts, deflate })), { text: "Spreadsheet:\nTAB NAME: Foaie\n7", partial: false });
});

test("whole rows only, and partial only when something is left", () => {
  const room = 6000 - HEAD.length, fill = n => row(text("a".repeat(n)));
  const read = (...sheets) => readWorkbook(workbook(sheets));
  assert.deepEqual(read(fill(room)), { text: HEAD + "a".repeat(room), partial: false });
  assert.deepEqual(read(fill(room), "", row("<c/>")), { text: HEAD + "a".repeat(room), partial: false }, "only empty sheets are left");
  assert.deepEqual(read(fill(room), "", row("<c><v>1</v></c>")), { text: HEAD + "a".repeat(room), partial: true }, "a later sheet has content");
  assert.deepEqual(read(row("<c><v>1</v></c>") + fill(room) + row("<c><v>2</v></c>")), { text: `${HEAD}1`, partial: true }, "nothing after the row that didn't fit");
  assert.equal(read(fill(room + 1)), null, "no row fits, so there is nothing to keep");
});

test("what can't be read is null", () => {
  const ok = row("<c><v>1</v></c>"), sheet = xml => workbook([{ xml }]);
  const damaged = Buffer.from(workbook([ok], { deflate: false }));
  damaged[damaged.indexOf("<v>1</v>") + 3] = 0x32;
  for (const [why, data] of [
    ["no values", workbook([""])], ["only formulas nobody calculated", workbook([row("<c><f>1+1</f></c>")])], ["no sheets", workbook([])],
    ["not a workbook", DOCX], ["a password", LOCKED], ["empty", Buffer.alloc(0)], ["cut short", workbook([ok]).subarray(0, 700)], ["a cell changed in transit", damaged],
    ["no relationships", workbook([ok], { parts: { "_rels/.rels": null } })], ["a sheet that isn't there", workbook([ok], { parts: { "xl/worksheets/sheet1.xml": null } })],
    ["broken XML: cut", sheet(`<worksheet><sheetData>${ok}`)], ["broken XML: mismatched", sheet(`<worksheet><sheetData>${ok}</worksheet></sheetData>`)],
    ["broken XML: after the cells", sheet(`<worksheet><sheetData>${ok}</sheetData><x a=></worksheet>`)], ["two roots", sheet(`<worksheet><sheetData>${ok}</sheetData></worksheet><a/>`)],
    ["a bare &", workbook([row(text("a & b"))])], ["not UTF-8", sheet(Buffer.from([0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e]))],
    ["an entity of its own", sheet(`<!DOCTYPE a [<!ENTITY e "x">]><worksheet><sheetData>${row(text("&e;"))}</sheetData></worksheet>`)], ["an unknown entity", workbook([row(text("&constructor;"))])],
    ["a shared string that isn't there", workbook([row('<c t="s"><v>1</v></c>')], { strings: ["<t>a</t>"] })], ["a style that isn't there", workbook([row('<c s="4"><v>1</v></c>')], { styles: [0] })],
    ["a number that isn't one", workbook([row("<c><v>abc</v></c>")])], ["a column past Excel's last", workbook(['<row><c r="XFE1"><v>1</v></c></row>'])],
  ]) assert.equal(readWorkbook(data), null, why);
});

test("a zip bomb is refused, and awkward files take no time", () => {
  const quick = (why, data, expected) => {
    const from = performance.now(), read = readWorkbook(data);
    assert.ok(performance.now() - from < 5000, `${why}: ${performance.now() - from} ms`);
    assert.deepEqual(read, expected, why);
  };
  const ok = row("<c><v>1</v></c>");
  const bomb = Buffer.from(workbook([ok + " ".repeat(MAX_UNPACKED)]));
  assert.ok(bomb.length < 100_000);
  quick("one part over the cap", bomb, null);
  const parts = Object.fromEntries([1, 2, 3].map(i => [`xl/worksheets/sheet${i}.xml`, `<worksheet>${" ".repeat(MAX_UNPACKED / 2)}</worksheet>`]));
  quick("parts over it together", workbook(["", "", ""], { parts }), null);
  quick("one long text in every cell", workbook([row("<c><v>1</v></c>") + row('<c t="s"><v>0</v></c>'.repeat(16000))], { strings: [`<t>${"a ".repeat(5_000_000)}</t>`] }), { text: `${HEAD}1`, partial: true });
  quick("a million empty rows", workbook([ok + '<row r="2" spans="1:3" s="1"/>'.repeat(1_000_000)]), { text: `${HEAD}1`, partial: false });
  quick("a tag that never ends", workbook([{ xml: `<worksheet ${"a".repeat(1_000_000)}` }]), null);
});
