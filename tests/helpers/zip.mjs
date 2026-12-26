// A small zip for tests that need an Office file. A file in it is a name (its
// content is `body`) or [name, content]. Stored, or compressed with `deflate`.
import zlib from "node:zlib";
export function zip(names, { comment = "", body = "x", deflate = false } = {}) {
  const files = [], list = [];
  let at = 0;
  for (const file of names) {
    const [name, content] = Array.isArray(file) ? file : [file, body];
    const n = Buffer.from(name), whole = Buffer.from(content), b = deflate ? zlib.deflateRawSync(whole) : whole;
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(b.length, 18); local.writeUInt16LE(n.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt32LE(b.length, 20); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(at, 42);
    local.writeUInt32LE(whole.length, 22); entry.writeUInt32LE(whole.length, 24);
    entry.writeUInt16LE(deflate ? 8 : 0, 10); entry.writeUInt32LE(zlib.crc32(whole), 16);
    files.push(local, n, b); list.push(entry, n);
    at += 30 + n.length + b.length;
  }
  const dir = Buffer.concat(list), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(names.length, 8); end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...files, dir, end, Buffer.from(comment)]);
}
export const DOCX = zip(["[Content_Types].xml", "_rels/.rels", "word/document2.xml"]);
export const PPTX = zip(["[Content_Types].xml", "ppt/presentation.xml"]);
/** A workbook. A sheet is its <sheetData> content, or { name, state, data, xml };
 *  `styles` are format codes (or built-in ids), in the order cells refer to them. */
export function workbook(sheets, { strings, styles, date1904, parts = {}, deflate = true } = {}) {
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const rels = list => `<Relationships>${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
  const all = sheets.map((s, i) => ({ name: `S${i + 1}`, ...(typeof s === "string" ? { data: s } : s) }));
  const escaped = s => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  const files = {
    "[Content_Types].xml": "<Types/>",
    "_rels/.rels": rels([["rId1", "officeDocument", "xl/workbook.xml"]]),
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="${REL}">${date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>${all.map((s, i) => `<sheet name="${escaped(s.name)}" sheetId="${i + 1}"${s.state ? ` state="${s.state}"` : ""} r:id="s${i}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": rels([...all.map((_, i) => [`s${i}`, "worksheet", `worksheets/sheet${i + 1}.xml`]), ...(strings ? [["ss", "sharedStrings", "sharedStrings.xml"]] : []), ...(styles ? [["st", "styles", "/xl/styles.xml"]] : [])]),
    ...Object.fromEntries(all.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, s.xml ?? `<worksheet><sheetData>${s.data}</sheetData></worksheet>`])),
    ...(strings ? { "xl/sharedStrings.xml": `<sst>${strings.map(s => `<si>${s}</si>`).join("")}</sst>` } : {}),
    ...(styles ? { "xl/styles.xml": `<styleSheet><numFmts>${styles.map((f, i) => typeof f === "string" ? `<numFmt numFmtId="${200 + i}" formatCode="${escaped(f)}"/>` : "").join("")}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${styles.map((f, i) => `<xf numFmtId="${typeof f === "string" ? 200 + i : f}"/>`).join("")}</cellXfs></styleSheet>` } : {}),
    ...parts,
  };
  return zip(Object.entries(files).filter(([, content]) => content !== null), { deflate });
}
export const XLSX = workbook([{ name: "Orders", data: '<row r="1"><c r="A1" t="inlineStr"><is><t>Tidepool</t></is></c><c r="B1"><v>104</v></c></row>' }]);
export const XLSX_TEXT = "Spreadsheet:\nTAB NAME: Orders\nTidepool,104";
/** What Word and Excel save when a password is set: not a zip at all. */
export const LOCKED = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(2048)]);
