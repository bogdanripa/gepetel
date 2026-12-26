// A small zip, stored (not compressed), for tests that need an Office file.
// The checksums are left at 0: nothing here unpacks it.
export function zip(names, { comment = "", body = "x" } = {}) {
  const files = [], list = [];
  let at = 0;
  for (const name of names) {
    const n = Buffer.from(name), b = Buffer.from(body);
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(b.length, 18); local.writeUInt32LE(b.length, 22); local.writeUInt16LE(n.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt32LE(b.length, 20); entry.writeUInt32LE(b.length, 24); entry.writeUInt16LE(n.length, 28); entry.writeUInt32LE(at, 42);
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
export const XLSX = zip(["[Content_Types].xml", "xl/workbook.xml"]);
/** What Word and Excel save when a password is set: not a zip at all. */
export const LOCKED = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(2048)]);
