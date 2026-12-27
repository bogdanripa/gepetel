// Which files he can read, and whether one was (GEP-333).
//
// One list for a file posted in a chat (app.ts) and one attached to an email
// (oai.readAttachedFile). Pure: no I/O, nothing unpacked.
//
// OpenAI takes a corrupt file, or slides that are only pictures, and answers
// 200 with a polite sentence ("No content could be read…"), measured
// 2026-12-26. Stored, that sentence would become the file's content. So an
// Office file is checked before it is sent, and the model has a fixed word for
// "nothing there" (NOTHING_READ); its phrasing is never guessed at.
// A workbook posted in a chat is neither sent nor checked here: sheet.ts reads
// its cells, or says it can't.

/** The kinds sent to the model as a file. */
export type DocumentKind = "pdf" | "docx" | "pptx" | "xlsx";
export type ReadableKind = DocumentKind | "image" | "text";
type File = { filename: string; mimetype: string };

/** The type the model is told: ours, never the sender's. */
export const MIME: Record<DocumentKind, string> = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const KINDS = Object.keys(MIME) as DocumentKind[];
/** For what he says about it, and what the tools say to him. */
export const READABLE_NAMES = "PDF, Word (.docx), PowerPoint (.pptx) and Excel (.xlsx) files";

const extensionOf = (filename: string) => (String(filename || "").trim().toLowerCase().match(/\.([a-z0-9]{1,5})$/) || [])[1] || "";

/** How a file can be read by a model, or null (an archive, the old .doc, .ppt
 *  and .xls). A mimetype we know decides; otherwise the extension does, since
 *  files often arrive as application/octet-stream. text/plain is also what a
 *  sender says when it doesn't know, so there a document's extension wins. */
export function readableAs(file: File): ReadableKind | null {
    const mime = String(file.mimetype || "").toLowerCase().split(";")[0].trim();
    const ext = extensionOf(file.filename);
    const byExt = KINDS.find(k => k === ext);
    const byMime = KINDS.find(k => MIME[k] === mime) || (mime.includes("pdf") ? "pdf" : undefined);
    if (byMime) return byMime;
    if (/^image\/(png|jpe?g|webp|gif)$/.test(mime)) return "image";
    if (byExt && mime === "text/plain") return byExt;
    if (/^text\//.test(mime) || ["application/json", "application/xml"].includes(mime)) return "text";
    if (byExt) return byExt;
    if (["png", "jpg", "jpeg", "webp", "gif"].includes(ext)) return "image";
    if (["txt", "csv", "json", "xml", "html", "htm", "md", "ics", "eml"].includes(ext)) return "text";
    return null;
}

/** What is read of a file posted in a chat. Pictures and text files sent as
 *  documents stay unread there. */
export function documentKind(file: File): DocumentKind | null {
    const kind = readableAs(file);
    return kind === "image" || kind === "text" ? null : kind;
}

/** The file as the model is given it: our mimetype, and a name that ends in
 *  the matching extension (a file can arrive with no name, or a wrong one). */
export function inputFile(data: Buffer, filename: string, kind: DocumentKind) {
    const name = String(filename || "").trim() || "document";
    return {
        type: "input_file",
        filename: extensionOf(name) === kind ? `${name.slice(0, -kind.length - 1).slice(0, 110)}.${kind}` : `${name.slice(0, 110)}.${kind}`,
        file_data: `data:${MIME[kind]};base64,${data.toString("base64")}`,
    };
}

// ── Is it a whole Office file? ──────────────────────────────────────────────

const FOLDER: Record<Exclude<DocumentKind, "pdf">, string> = { docx: "word", pptx: "ppt", xlsx: "xl" };
const END = 22;   // the end-of-central-directory record, without its comment

/** Where the zip's list of files is, or null. */
function directoryOf(data: Buffer): { from: number; to: number } | null {
    const mark = Buffer.from("PK\x05\x06", "latin1"), lowest = Math.max(0, data.length - END - 0xffff);
    for (let at = data.lastIndexOf(mark); at >= lowest; at = at > 0 ? data.lastIndexOf(mark, at - 1) : -1) {
        if (at + END > data.length || at + END + data.readUInt16LE(at + 20) > data.length) continue;
        let size = data.readUInt32LE(at + 12), from = data.readUInt32LE(at + 16);
        // Zip64, which some writers use at any size: the real numbers are in a second record.
        if ((size === 0xffffffff || from === 0xffffffff) && at >= 20 && data.readUInt32LE(at - 20) === 0x07064b50) {
            const second = Number(data.readBigUInt64LE(at - 12));
            if (second + 56 > data.length || data.readUInt32LE(second) !== 0x06064b50) continue;
            size = Number(data.readBigUInt64LE(second + 40));
            from = Number(data.readBigUInt64LE(second + 48));
        }
        if (from + size <= at) return { from, to: from + size };
    }
    return null;
}

/** One file in the zip, as its list says: nothing is unpacked. */
export type ZipEntry = { name: string; flags: number; method: number; crc: number; packed: number; at: number };

/** The files in the zip, in order; none when it isn't a whole zip. */
export function* zipEntries(data: Buffer): Generator<ZipEntry> {
    const dir = data.length < END || data.readUInt32LE(0) !== 0x04034b50 ? null : directoryOf(data);
    if (!dir) return;
    for (let at = dir.from; at + 46 <= dir.to && data.readUInt32LE(at) === 0x02014b50;) {
        const extra = at + 46 + data.readUInt16LE(at + 28), next = extra + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
        let packed = data.readUInt32LE(at + 20), start = data.readUInt32LE(at + 42);
        // Zip64: whichever of the numbers is all ones is in the extra field instead, in this order.
        for (let x = extra; x + 4 <= Math.min(extra + data.readUInt16LE(at + 30), dir.to); x += 4 + data.readUInt16LE(x + 2)) {
            if (data.readUInt16LE(x) !== 1) continue;
            let from = x + 4;
            const long = () => { from += 8; return from <= dir.to ? Number(data.readBigUInt64LE(from - 8)) : NaN; };
            if (data.readUInt32LE(at + 24) === 0xffffffff) long();
            if (packed === 0xffffffff) packed = long();
            if (start === 0xffffffff) start = long();
            break;
        }
        yield {
            name: data.toString("utf8", at + 46, Math.min(extra, dir.to)), flags: data.readUInt16LE(at + 8), method: data.readUInt16LE(at + 10),
            crc: data.readUInt32LE(at + 16), packed, at: start,
        };
        at = next;
    }
}

/** A complete zip that lists something under word/, ppt/ or xl/, to match the
 *  kind. False for a truncated file, a wrong extension, and one with a password
 *  (those aren't zips). Only the list of names is read, so a zip bomb costs
 *  nothing. The folder and not "word/document.xml": some apps write document2.xml.
 *  Also false for a good workbook with its parts at the top of the zip, which
 *  sheet.ts reads: only a file about to be sent to the model is checked (GEP-344). */
export function officeLooksWhole(data: Buffer, kind: Exclude<DocumentKind, "pdf">): boolean {
    const inFolder = new RegExp(`^${FOLDER[kind]}[\\\\/]`, "i");
    for (const { name } of zipEntries(data)) if (inFolder.test(name)) return true;
    return false;
}

/** Not worth a paid call: an Office file that isn't one. */
export const hopeless = (data: Buffer, kind: DocumentKind) => kind !== "pdf" && !officeLooksWhole(data, kind);

// ── What came back ──────────────────────────────────────────────────────────

/** A document's text, and whether there is more in the file than this. */
export type DocumentRead = { text: string; partial: boolean };
export const MAX_TEXT = 6000;
export const NOTHING_READ_RULE = "If you were given no content to read (the file is empty, can't be opened, or has nothing readable in it), answer exactly NOTHING_READ and nothing else.";
/** From the start and in order: told only to fit the space, it skipped rows of a
 *  long sheet and filled in the next ones by pattern, with wrong seats against
 *  real ticket numbers (GEP-339, 2026-12-26). A row left out is safe; a made-up
 *  one is not. */
export const PARTIAL_RULE = "If it doesn't all fit, copy from the start, in order, and stop where the space runs out. Never skip ahead to a later part, and never continue a pattern: every row is either copied from the file, cell by cell, or left out. If you left out or shortened any of its text or rows, or were given only part of the file, end with one last line: PARTIAL: <where you stopped and what is missing; for a workbook, also the name of every sheet you didn't reach>. Otherwise write no such line.";

/** Did it answer that there was nothing to read? */
export const nothingRead = (answer: string) => !answer.trim() || /^[\s"'`*[(]*NOTHING_READ/.test(answer);

/** The model's answer as a document's text; null when it read nothing. */
export function documentRead(answer: string, incomplete = false): DocumentRead | null {
    if (nothingRead(answer)) return null;
    // Looked for before the cut, which would take it off.
    const whole = answer.trim(), text = whole.replace(/(?:^|\n)[ \t*_]*PARTIAL:[^\n]*$/, "").trim();
    if (!text) return null;
    return { text: text.slice(0, MAX_TEXT), partial: incomplete || text.length > MAX_TEXT || text !== whole };
}

export default { readableAs, documentKind, inputFile, zipEntries, officeLooksWhole, hopeless, nothingRead, documentRead, MIME, READABLE_NAMES, NOTHING_READ_RULE, PARTIAL_RULE, MAX_TEXT };
