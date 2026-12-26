// An Excel workbook (.xlsx) read by code, cell by cell (GEP-340).
//
// The model copied a long sheet in order, but wrote some cells from a similar
// row nearby wherever rows repeat a pattern (rosters, seat lists): 19 of 151
// rows wrong in one call, and nothing marks a wrong cell. Measured 2026-12-26,
// also when it was given the rows as plain text. So what is kept of a workbook
// is what the file stores, and whatever can't be parsed is null: "couldn't be
// read", never a guess and never the model.
//
// Pure. The files come from strangers and this runs on a Raspberry Pi: what is
// unpacked is capped, XML has no entities but its own, and every pass over the
// text is linear.
import zlib from "node:zlib";
import { MAX_TEXT, zipEntries, type DocumentRead, type ZipEntry } from "./readable.js";

/** All that may be unpacked of one workbook. */
export const MAX_UNPACKED = 64 * 1024 * 1024;
const MAX_SHEETS = 1000;
const MAX_COLUMNS = 16384;   // Excel's own
const NOT_CALCULATED = "(not calculated)";
/** Longer than any row that fits; the rest of such a text is never needed. */
const TOO_LONG = MAX_TEXT + 1;

const broken = (what: string): never => { throw new Error(`not a readable workbook: ${what}`); };

// ── The zip ─────────────────────────────────────────────────────────────────

const partName = (name: string) => name.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();

/** Reads parts by name; undefined when there is no such part. */
function opener(data: Buffer) {
    const entries = new Map<string, ZipEntry>();
    for (const e of zipEntries(data)) entries.set(partName(e.name), e);
    let left = MAX_UNPACKED;
    return (name: string): string | undefined => {
        const e = entries.get(partName(name));
        if (!e) return undefined;
        if (e.flags & 1) broken("encrypted");
        if (!(e.at + 30 <= data.length) || data.readUInt32LE(e.at) !== 0x04034b50) broken("no such file in the zip");
        const from = e.at + 30 + data.readUInt16LE(e.at + 26) + data.readUInt16LE(e.at + 28);
        if (!(from + e.packed <= data.length)) broken("cut short");
        const packed = data.subarray(from, from + e.packed);
        // Past the cap zlib stops and throws, whatever size the zip claims.
        const bytes = e.method === 8 ? zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, left) }) : e.method === 0 ? packed : broken("unknown compression");
        left -= bytes.length;
        if (left < 0) broken("too big");
        if (zlib.crc32(bytes) !== e.crc) broken("damaged");
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    };
}

// ── XML ─────────────────────────────────────────────────────────────────────

const ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
const unescape = (s: string) => !s.includes("&") ? s : s.replace(/&([^;&]*)(;?)/g, (_, name, end) => {
    const known = end && ENTITIES.get(name);
    if (known) return known;
    const code = !end ? NaN : /^#\d{1,7}$/.test(name) ? parseInt(name.slice(1), 10) : /^#x[0-9a-f]{1,6}$/i.test(name) ? parseInt(name.slice(2), 16) : NaN;
    return code <= 0x10ffff ? String.fromCodePoint(code) : broken("an unknown entity");
});
const local = (name: string) => name.slice(name.indexOf(":") + 1);

type XmlEvent = { type: "open" | "close" | "text"; name: string; parent: string; text: string };

/** The XML, a piece at a time, so that a reader can stop early. Names come
 *  without their prefix (some writers say <x:row>). `text` is the text, or a
 *  tag's attributes as written. Throws on XML that isn't well formed. */
function* xml(source: string): Generator<XmlEvent> {
    const TAG = /<([^\s<>\/=!?]+)((?:\s+[^\s<>\/="']+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
    const open: string[] = [];
    const top = (back = 1) => local(open[open.length - back] || "");
    let at = 0, roots = 0;
    const skip = (end: string) => { const to = source.indexOf(end, at); if (to < 0) broken("cut short"); at = to + end.length; return to; };
    while (at < source.length) {
        const from = at, next = source.indexOf("<", at);
        if (next !== at) {
            at = next < 0 ? source.length : next;
            const text = source.slice(from, at);
            if (open.length) yield { type: "text", name: top(), parent: top(2), text: unescape(text) };
            else if (text.trim()) broken("text outside the XML");
        } else if (source.startsWith("<?", at)) skip("?>");
        else if (source.startsWith("<!--", at)) skip("-->");
        else if (source.startsWith("<![CDATA[", at) && open.length) {
            const to = skip("]]>");
            yield { type: "text", name: top(), parent: top(2), text: source.slice(from + 9, to) };
        } else if (source.startsWith("</", at)) {
            const to = skip(">"), name = source.slice(from + 2, to).trimEnd();
            if (!open.length || name !== open[open.length - 1]) broken("tags don't match");
            yield { type: "close", name: local(name), parent: top(2), text: "" };
            open.pop();
        } else {
            // Also where a <!DOCTYPE lands, with any entities it declares: Office never writes one.
            TAG.lastIndex = at;
            const tag = TAG.exec(source) || broken("a bad tag");
            if (!open.length && roots++) broken("two roots");
            at = TAG.lastIndex;
            const event = { name: local(tag[1]), parent: top(), text: tag[2] };
            yield { type: "open", ...event };
            if (tag[3]) yield { type: "close", ...event, text: "" };
            else open.push(tag[1]);
        }
    }
    if (open.length || !roots) broken("cut short");
}

function attributes(written: string): Record<string, string> {
    const all: Record<string, string> = Object.create(null);
    for (const [, name, a, b] of written.matchAll(/([^\s="']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) all[local(name)] = unescape(a ?? b);
    return all;
}
const isTrue = (value?: string) => value === "1" || value === "true";

/** What a part points to: its relationships, by id. */
function relations(read: (name: string) => string | undefined, part: string) {
    const slash = part.lastIndexOf("/") + 1, folder = part.slice(0, slash);
    const all = new Map<string, { type: string; target: string }>();
    for (const e of xml(read(`${folder}_rels/${part.slice(slash)}.rels`) ?? broken("no relationships"))) {
        if (e.type !== "open" || e.name !== "Relationship") continue;
        const { Id = "", Type = "", Target = "", TargetMode } = attributes(e.text);
        if (TargetMode === "External") continue;
        const path: string[] = [];
        for (const step of (/^[\\/]/.test(Target) ? Target : folder + Target).split(/[\\/]/)) {
            if (step === "..") path.pop(); else if (step && step !== ".") path.push(step);
        }
        all.set(Id, { type: Type.slice(Type.lastIndexOf("/") + 1), target: path.join("/") });
    }
    return all;
}

// ── Values ──────────────────────────────────────────────────────────────────

/** Text as one cell on one line. _x000D_ is how Excel writes a character XML can't hold. */
const clean = (text: string) => text
    .replace(/_x([0-9a-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\u0000-\u001f\u2028\u2029]+/g, " ").trim().slice(0, TOO_LONG);

/** 15 digits, which is what Excel keeps: 612.3, not 612.29999999999995. */
const tidy = (n: number) => String(Number(n.toPrecision(15)));

type Format = { date: boolean; time: boolean; elapsed: boolean; fraction: boolean; percent: boolean };
/** Excel's numbered formats that are never spelled out in the file. 27-36 and
 *  50-58 are East Asian dates, some of them times in one language only. */
const BUILT_IN: Record<number, string> = {
    9: "0%", 10: "0.00%", 18: "h:mm", 19: "h:mm:ss", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm", 32: "h:mm", 33: "h:mm:ss", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss.0",
    ...Object.fromEntries([14, 15, 16, 17, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58].map(id => [id, "yyyy-mm-dd"])),
};

function formatOf(code: string): Format {
    const bare = code.replace(/"[^"]*"|\\.|[_*]./g, "").split(";")[0].toLowerCase();   // no literal text; the format for positive numbers
    const elapsed = /\[(h+|m+|s+)\]/.test(bare);
    const letters = bare.replace(/\[[^\]]*\]|am\/pm|a\/p|general/g, "");
    const time = elapsed || /[hs]/.test(letters);
    return {
        elapsed, time,
        date: !elapsed && (/[yd]|mmm/.test(letters) || (!time && letters.includes("m"))),   // else the m is minutes
        fraction: /s\.0/.test(bare.replace(/\]/g, "")),
        percent: letters.includes("%"),
    };
}

/** The format of each cell style, in the order cells refer to them. Null when
 *  the file has no styles, or a styles part that lists none. */
function formats(source: string | undefined): Format[] | null {
    if (source === undefined) return null;
    const codes = new Map<number, string>(), known = new Map<number, Format>(), ids: number[] = [];
    for (const e of xml(source)) {
        if (e.type !== "open") continue;
        if (e.name === "numFmt" && e.parent === "numFmts") { const a = attributes(e.text); codes.set(Number(a.numFmtId), a.formatCode || ""); }
        if (e.name === "xf" && e.parent === "cellXfs") ids.push(Number(attributes(e.text).numFmtId || 0));
    }
    return !ids.length ? null : ids.map(id => {
        if (!known.has(id)) known.set(id, formatOf(codes.get(id) ?? BUILT_IN[id] ?? ""));
        return known.get(id)!;
    });
}

const two = (n: number) => String(n).padStart(2, "0");

/** A stored number that the file shows as a date, a time or a length of time. */
function dateText(serial: number, format: Format, from1904: boolean): string {
    const unit = format.fraction ? 1 : 1000;   // ms; rounded, because 14:30 is stored as 14:29:59.9999
    const ms = Math.round(Math.abs(serial) * 86_400_000 / unit) * unit;
    const clock = (t: number, seconds: boolean) => {
        const s = Math.floor(t / 1000);
        return `${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}${seconds || s % 60 || t % 1000 ? `:${two(s % 60)}` : ""}${t % 1000 ? `.${String(t % 1000).padStart(3, "0")}` : ""}`;
    };
    if (format.elapsed) return `${serial < 0 ? "-" : ""}${clock(ms, true)}`;
    const day = Math.floor(ms / 86_400_000), time = ms % 86_400_000;
    if (serial < 0 || serial >= 2_958_466) return tidy(serial);   // after 9999: Excel shows no date either
    if (!format.date) return clock(time, false);
    // Day 0 of the 1900 system is no date: a time on its own, or an empty cell read as 0.
    if (!from1904 && day === 0) return time ? clock(time, false) : tidy(serial);
    // 1900 has a 29 February in Excel, so days before it count from a day later.
    const date = !from1904 && day === 60 ? "1900-02-29"
        : new Date(Date.UTC(from1904 ? 1904 : 1899, from1904 ? 0 : 11, from1904 ? 1 : day < 60 ? 31 : 30) + day * 86_400_000).toISOString().slice(0, 10);
    return format.time ? `${date}T${clock(time, false)}` : date;
}

function numberText(raw: string, format: Format | null, from1904: boolean): string {
    const n = Number(raw);
    if (!Number.isFinite(n)) return broken("a number that isn't one");
    if (format?.date || format?.time) return dateText(n, format, from1904);
    if (format?.percent) return `${tidy(n * 100)}%`;
    return /^-?\d+$/.test(raw) ? raw : tidy(n);   // a long whole number keeps all its digits
}

// ── The workbook ────────────────────────────────────────────────────────────

/** Shared strings, read only as far as the cells ask. */
function sharedStrings(source: string | undefined) {
    const strings: string[] = [];
    const more = (function* () {
        let text = "";
        for (const e of xml(source ?? broken("no shared strings"))) {
            if (e.name === "si" && e.type === "open") text = "";
            else if (e.name === "si" && e.type === "close") yield clean(text);
            // <t> directly, or in a run of rich text; not the reading aid in <rPh>.
            else if (e.type === "text" && e.name === "t" && (e.parent === "si" || e.parent === "r")) text += e.text;
        }
    })();
    return (index: number): string => {
        while (strings.length <= index) {
            const next = more.next();
            strings.push(next.done ? broken("no such shared string") : next.value);
        }
        return strings[index] ?? broken("no such shared string");
    };
}

/** "C12" → 2. */
function columnOf(ref: string): number {
    const letters = /^([A-Za-z]{1,3})\d+$/.exec(ref)?.[1].toUpperCase() ?? broken("a bad cell name");
    let n = 0;
    for (const c of letters) n = n * 26 + c.charCodeAt(0) - 64;
    return n - 1;
}

type Row = { text: string; value: boolean };

/** The rows of a sheet that have something in them, each as one line. */
function* rows(source: string, shared: (index: number) => string, styles: Format[] | null, from1904: boolean): Generator<Row> {
    let cells: string[] = [], column = -1, size = 0, value = false;
    let cell: Record<string, string> = {}, v: string | null = null, inline = "", formula = false;
    const text = (): string => {
        const type = cell.t || "n", raw = (v ?? "").trim();
        if (type === "inlineStr") return clean(inline);
        if (type === "str" && v !== null) return clean(v);   // "" is a result too
        if (!raw) return formula ? NOT_CALCULATED : "";
        if (type === "s") return shared(/^\d+$/.test(raw) ? Number(raw) : broken("a bad shared string"));
        if (type === "b") return isTrue(raw) ? "TRUE" : "FALSE";
        if (type !== "n") return clean(raw);   // an error (#N/A), or a date already written as ISO
        return numberText(raw, styles && (styles[Number(cell.s || 0)] ?? broken("no such style")), from1904);
    };
    for (const e of xml(source)) {
        if (e.name === "row" && e.parent === "sheetData") {
            if (e.type === "open") { cells = []; column = -1; size = 0; value = false; }
            if (e.type === "close" && size) yield { text: Array.from(cells, c => c ?? "").join(","), value };
        } else if (e.name === "c" && e.parent === "row") {
            if (e.type === "open") {
                cell = attributes(e.text); v = null; inline = ""; formula = false;
                column = cell.r ? columnOf(cell.r) : column + 1;
                if (column >= MAX_COLUMNS) broken("too many columns");
            } else if (e.type === "close" && size < TOO_LONG) {   // else the row is too long already
                const t = text();
                if (!t) continue;
                cells[column] = /[",]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
                size += t.length;
                value ||= t !== NOT_CALCULATED;
            }
        } else if (e.name === "f" && e.parent === "c") formula = true;
        else if (e.name === "v" && e.parent === "c") v = (v ?? "") + (e.type === "text" ? e.text : "");
        else if (e.type === "text" && e.name === "t" && (e.parent === "is" || e.parent === "r")) inline += e.text;
    }
}

function workbookText(data: Buffer): DocumentRead | null {
    const read = opener(data);
    const part = [...relations(read, "").values()].find(r => r.type === "officeDocument")?.target ?? broken("no workbook");
    const links = relations(read, part);
    const linked = (type: string) => { const r = [...links.values()].find(r => r.type === type); return r && read(r.target); };

    let from1904 = false;
    const sheets: { name: string; target: string }[] = [];
    for (const e of xml(read(part) ?? broken("no workbook"))) {
        if (e.type !== "open") continue;
        const a = attributes(e.text);
        // Not Excel's own <x14:workbookPr> in extLst, which comes later and says nothing of dates.
        if (e.name === "workbookPr" && e.parent === "workbook") from1904 = isTrue(a.date1904);
        if (e.name !== "sheet" || e.parent !== "sheets") continue;
        if (!a.id) continue;   // an old macro module, which Excel lists as a sheet with r:id=""
        if (sheets.length === MAX_SHEETS) broken("too many sheets");
        sheets.push({ name: `${clean(a.name || "")}${a.state && a.state !== "visible" ? " (hidden)" : ""}`, target: links.get(a.id)?.target ?? broken("no such sheet") });
    }
    const shared = sharedStrings(linked("sharedStrings")), styles = formats(linked("styles"));

    let text = "Spreadsheet:", value = false;
    const fits = (line: string) => {
        if (text.length + 1 + line.length > MAX_TEXT) return false;
        text += `\n${line}`;
        return true;
    };
    // Whole rows, in order. The first line that doesn't fit ends the text, and
    // it is partial if a row is left, here or in a later sheet.
    let full = false;
    for (const sheet of sheets) {
        full ||= !fits(`TAB NAME: ${sheet.name}`);
        for (const row of rows(read(sheet.target) ?? broken("no such sheet"), shared, styles, from1904)) {
            if (full || !fits(row.text)) return value ? { text, partial: true } : null;
            value ||= row.value;
        }
    }
    return value ? { text, partial: false } : null;
}

/** A workbook's cells as text. Null when it can't be parsed, is over a cap, or
 *  has no value in it (or none in the rows that fit). */
export function readWorkbook(data: Buffer): DocumentRead | null {
    try { return workbookText(data); } catch { return null; }
}

export default { readWorkbook, MAX_UNPACKED };
