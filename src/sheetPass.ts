// The quiet pass (GEP-375): a group asked him to keep a sheet up to date, so a
// few times a day he reads what people posted since the last time and adds it,
// without anybody naming him and without a word in the chat.
//
// The model only proposes. It has no tools: it answers with rows to add and
// cells to set, each resting on one message, and `allowed` decides which of
// them may be written. A prompt can be argued with; this can't.
//
// What must stay true, whatever fails:
//   - no two passes over the same messages: a pass is an atomic claim on the
//     sheet's own row, on `pass_at`;
//   - no message skipped: the "read up to here" mark moves only when a pass has
//     finished, or, with an error in the log, after three failures;
//   - nothing written over somebody's change: the last read, the compare and
//     the write run under the lock live turns use too (groupSheets.locked);
//   - no new messages, no cost: no claim, no Google call, no model call;
//   - what a message answers is shown too (GEP-385), but only to be understood:
//     those lines have no number, so no entry can rest on one, and the batch,
//     the mark and the tries never count them.
//
// Everything outside is injected, so it is tested with a stub model and a
// Google in memory (tests/sheetPass.test.mjs, tests/sheetPassDb.test.mjs).
import mongoose from "mongoose";
import OpenAI from "openai";
import usage, { LlmCall, meter } from "./llmUsage.js";
import MODELS from "./models.js";
import outage from "./creditsOutage.js";
import account from "./googleAccount.js";
import wall from "./wall.js";
import m from "./mongo.js";
import p from "./prompts.js";
import u from "./util.js";
import { GroupSheet, SheetError, cellAt, clean, contentsOf, editsOf, startOf, live as sheetsLive, locked, lookAlikes, norm, plain, tooPrivate, writeBatch, store as sheetStore,
    type Cell, type Contents, type Google, type SheetRow } from "./groupSheets.js";

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const EVERY_MS = 4 * HOUR, TICK_MS = 5 * 60_000;
/** A message this new may still be in a live turn's hands, or be followed by an earlier one still being written. */
export const SETTLED_MS = 2 * 60_000;
export const MAX_MESSAGES = 200, MAX_CHARS = 60_000, MESSAGE_CHARS = 2000;
/** The lines that are only there to understand the new ones: his posts among them, and the last few before. */
export const BEFORE = 10, BEFORE_MS = DAY, CONTEXT_CHARS = 500, CONTEXT_MAX_CHARS = 15_000;
export const TRIES = 3, IDLE_MS = 30 * DAY;
/** All passes together, in 24 hours; and more than the dearest single pass. */
export const CEILING_USD = 0.50, PASS_USD = 0.02;
const MAX_OUTPUT = 8000;
/** What a pass is called in `llmcalls` and on /usage. The ceiling is counted by it. */
export const SITE = "sheetPass:pass";

export type Line = { id: any; from: string; text: string; at: Date; quoted?: { from: string; text: string } };
export type Answer = { add_rows: { cells: Cell[]; message: number }[]; set_cells: { cell: string; value: Cell; message: number }[] };
export type Kept = SheetRow & {
    chat_id: string; created_at?: Date; read_at?: Date; read_id?: any; pass_at?: Date;
    tries?: number; tries_to_at?: Date; tries_to_id?: any; kept_change_at?: Date;
};

// ── What the model is asked ─────────────────────────────────────────────────

const cell = { anyOf: [{ type: "string" }, { type: "number" }] };
const entry = (properties: any) => ({ type: "array", items: { type: "object", additionalProperties: false, required: [...Object.keys(properties), "message"], properties: { ...properties, message: { type: "integer" } } } });
export const SCHEMA = {
    type: "object", additionalProperties: false, required: ["add_rows", "set_cells"],
    properties: { add_rows: entry({ cells: { type: "array", items: cell } }), set_cells: entry({ cell: { type: "string" }, value: cell }) },
};

/** How many columns the header names. */
const widthOf = (rows: string[][]) => { let n = (rows[0] || []).length; while (n && !rows[0][n - 1].trim()) n--; return n; };
const letter = (i: number) => String.fromCharCode(65 + i);

const inOrder = (a: Line, b: Line) => +a.at - +b.at || (String(a.id) < String(b.id) ? -1 : 1);
/** The context that fits, from lines in any order: past the limit the oldest are left out. */
export function contextOf(lines: Line[]): Line[] {
    const all = [...lines].sort(inOrder);
    let chars = 0, i = all.length;
    while (i && (chars += all[i - 1].text.length) <= CONTEXT_MAX_CHARS) i--;
    return all.slice(i);
}

/**
 * The sheet and the messages, one JSON object per line: a line break in a message can't start one that looks like
 * someone else's. Only `messages` are numbered. A context line says so in a field, which nobody can type.
 */
export function inputOf(title: string, rows: string[][], messages: Line[], context: Line[] = []): string {
    const width = widthOf(rows);
    const sheet = rows.map((r, i) => JSON.stringify({ row: i + 1, ...Object.fromEntries(Array.from({ length: width }, (_, c) => [letter(c), r[c] ?? ""])) }));
    const said = [...messages.map((x, i) => ({ x, mark: { n: i + 1 } })), ...context.map(x => ({ x, mark: { context: true } }))].sort((a, b) => inOrder(a.x, b.x))
        .map(({ x, mark }) => JSON.stringify({ ...mark, from: x.from, at: `${x.at.toISOString().slice(0, 16).replace("T", " ")} UTC`, ...(x.quoted ? { replies_to: x.quoted } : {}), text: x.text }));
    return `[The sheet: ${JSON.stringify(title)}]\n${sheet.join("\n")}\n\n[The messages]\n${said.join("\n")}`;
}

/** The model's answer, or an error: a cut or unreadable one is a failed pass, never "nothing to do". */
export function answerOf(res: any): Answer {
    if (res?.status && res.status !== "completed") throw new Error(`the model's answer is ${res.status}`);
    let a: any = null;
    try { a = JSON.parse(res?.output_text || ""); } catch { /* said below */ }
    if (!Array.isArray(a?.add_rows) || !Array.isArray(a?.set_cells)) throw new Error("the model's answer can't be read");
    return a;
}

// ── What may be written ─────────────────────────────────────────────────────

const HANDLE = /@?\bMember-[0-9a-z]{3}(?![\p{L}\p{N}_-])/giu;
// One that starts like a phone number may have " - " between its parts; elsewhere that is a range.
const PHONE = /(?<!\d)(?:(?:\+\d|0)(?:[ .()/-]{0,3}\d){8,14}|\+?(?:\((?=\d{1,5}\)))?\d(?:[ .()/-]{0,2}\d){8,14})(?!\d)/g;
const DATE = /(?<![\d./-])(?:(?:0?[1-9]|[12]\d|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:20\d\d(?!\d)|\d\d(?![./-]?\d))|20\d\d-\d\d-\d\d(?!\d))/g;
/** `v` without what `re` finds in `look`, a copy of the same length. */
function cut(v: string, look: string, re: RegExp): string {
    let out = "", at = 0;
    for (const x of look.matchAll(re)) { out += v.slice(at, x.index); at = x.index + x[0].length; }
    return out + v.slice(at);
}
/** Where phone numbers are looked for: a date is none, nor a part of one. */
const undated = (v: string) => plain(v).replace(DATE, x => "_".repeat(x.length));
/** The cell without a phone number or a Member-xxx handle: anyone with the link can read it. */
export function unnamed(v: Cell): Cell {
    const was = String(v);
    let now = cut(was, plain(was), HANDLE);
    now = cut(now, undated(now), PHONE);
    // Only then across line breaks: two numbers on two lines are two, not one and a rest.
    now = cut(now, undated(now).replace(/\n/g, " "), PHONE);
    return now === was ? v : now.replace(/\(\s*\)/g, "").replace(/\s+/g, " ").replace(/^[\s,;:\p{Pd}\p{Cf}]+|[\s,;:\p{Pd}\p{Cf}]+$/gu, "");
}
const wordsOf = (v: unknown) => norm(v).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && /\p{L}/u.test(w));
/** Is one of the sender's names a whole word in one of these cells? */
function names(from: string, cells: string[]): boolean {
    if (u.isAnonymousHandle(from)) return false;
    const there = new Set(cells.flatMap(wordsOf));
    return wordsOf(from).some(w => there.has(w));
}
const same = (r: unknown[]) => { const x = r.map(norm); while (x.length && !x[x.length - 1]) x.pop(); return JSON.stringify(x); };

export type Edits = {
    cells: { at: { row: number; col: number }; ref: string; was: string; value: Cell; message: number }[];
    add: { cells: Cell[]; message: number }[];
    refused: string[];   // why, never what: these go to the log
};
/**
 * The entries of the model's answer that may be written, over `rows` as they
 * are now. `open`: people can type in the sheet, or could at some time, so
 * their cells can't be told from his and no filled one is touched.
 * A refused entry never stops the others.
 */
export function allowed(answer: Answer, rows: string[][], messages: Line[], open: boolean): Edits {
    const width = widthOf(rows), cells = new Map<string, Edits["cells"][number]>(), add: Edits["add"] = [], refused: string[] = [];
    const sender = (n: unknown) => Number.isInteger(n) ? messages[Number(n) - 1]?.from : undefined;

    for (const x of answer.set_cells) {
        const at = cellAt(x?.cell), from = sender(x?.message), row = at && rows[at.row], given = clean(x?.value), value = unnamed(given);
        const no = (why: string) => { refused.push(`cell: ${why}`); };
        if (from === undefined) { no("rests on no message"); continue; }
        if (!at || !row || at.row === 0 || at.col >= width || !row.some(c => c.trim())) { no("not a cell of an entry"); continue; }
        if (tooPrivate([given])) { no("an account, card or ID number"); continue; }
        const was = row[at.col] ?? "";
        if (value === "" && given !== "") { no("only a phone number or a handle"); continue; }
        if (!was.trim()) {
            if (value === "") { no("nothing to fill in"); continue; }
        } else {
            if (String(value) === was) { no("already so"); continue; }
            if (open) { no("filled, in a sheet people can edit"); continue; }
            if (!names(from, row)) { no("filled, and the sender isn't named in that row"); continue; }
            // Taking oneself off clears the name. What is needed, and how much, stays.
            if (value === "" && !names(from, [was])) { no("clears a cell that isn't the sender's name"); continue; }
        }
        cells.set(`${at.row}:${at.col}`, { at, ref: `${letter(at.col)}${at.row + 1}`, was, value, message: x.message });   // the later word wins
    }

    const there = new Set(rows.map(same)), mine = new Set<string>();
    // The sheet as it will be: with this answer's cells, and the rows it adds so far.
    const after = applied(rows, { cells: [...cells.values()], add: [], refused: [] });
    for (const x of answer.add_rows) {
        const no = (why: string) => { refused.push(`row: ${why}`); };
        if (sender(x?.message) === undefined) { no("rests on no message"); continue; }
        if (!Array.isArray(x.cells)) { no("not a list of cells"); continue; }
        const given = x.cells.map(clean);
        if (tooPrivate(given)) { no("an account, card or ID number"); continue; }
        const r = given.map(unnamed);
        while (r.length && r[r.length - 1] === "") r.pop();
        if (r.every(c => c === "")) { no("empty"); continue; }
        if (r.length > width) { no("more cells than columns"); continue; }
        // Twice in one answer is one entry only when it rests on one message:
        // two people with no known name can bring the same thing.
        const key = same(r);
        if (there.has(key) || mine.has(`${x.message} ${key}`)) { no("already in the sheet"); continue; }
        // The same thing from the same person in another amount: nobody is here to
        // settle which one holds, and two rows would both be shopped for (GEP-384).
        after.push(r.map(String));
        if (lookAlikes(after, [after.length - 1]).length) { after.pop(); no("looks like a row that is there"); continue; }
        mine.add(`${x.message} ${key}`);
        add.push({ cells: r, message: x.message });
    }
    return { cells: [...cells.values()], add, refused };
}

/** The rows as they are once the edits are in. What replays judge. */
export function applied(rows: string[][], e: Edits): string[][] {
    const out = rows.map(r => [...r]);
    for (const x of e.cells) { while (out[x.at.row].length <= x.at.col) out[x.at.row].push(""); out[x.at.row][x.at.col] = String(x.value); }
    return [...out, ...e.add.map(x => x.cells.map(String))];
}

// ── The records ─────────────────────────────────────────────────────────────

const Archive = () => mongoose.models.MessageArchive;
const lineOf = (r: any, max: number): Line => ({ id: r._id, from: r.from || "", text: u.shownText({ from: r.from || "", text: r.text || "", dropped: r.dropped }, max), at: r.createdAt });
const mineOf = (r: Kept) => ({ chat_id: r.chat_id, sheet_id: r.sheet_id });
export const store = {
    /** Every kept sheet, longest without a pass first. Outside any group. */
    kept: (): Promise<Kept[]> => GroupSheet.find({ keep: true }).sort({ pass_at: 1, _id: 1 }).lean() as any,
    get: (r: Kept): Promise<Kept | null> => GroupSheet.findOne(mineOf(r)).lean() as any,
    /** Take this pass, or null when someone else has it, or it was turned off or on again. Where it starts
     *  is written down too: this pass moves `rows_at`, and a failed one must begin in the same place. */
    claim: (r: Kept, start: Date, end: Line, now: Date): Promise<Kept | null> => GroupSheet.findOneAndUpdate(
        { ...mineOf(r), keep: true, pass_at: r.pass_at ?? null, read_at: r.read_at ?? null },
        { $set: { pass_at: now, read_at: start, ...(r.tries ? {} : { tries_to_at: end.at, tries_to_id: end.id }) }, $inc: { tries: 1 } },
        { new: true }).lean() as any,
    /** A change to a sheet whose pass is still `r`'s: after an off and on in between it finds nothing. */
    async change(r: Kept, update: any): Promise<void> { await GroupSheet.updateOne({ ...mineOf(r), keep: true, pass_at: r.pass_at ?? null }, update); },
    /** What people posted in this chat after the mark, oldest first, with what each one replies to if this chat's
     *  archive still has it. Not his own lines, and not reactions. */
    async after(chatId: string, at: Date, id: any, until: Date): Promise<Line[]> {
        const from = id ? { $or: [{ createdAt: { $gt: at } }, { createdAt: at, _id: { $gt: id } }] } : { createdAt: { $gte: at } };
        const rows: any[] = await Archive().find({ $and: [{ chatId, from: { $ne: "Gepetel" }, text: { $not: /^\[reacted with / } }, from, { createdAt: { $lte: until } }] })
            .sort({ createdAt: 1, _id: 1 }).limit(MAX_MESSAGES).lean();
        const ids = [...new Set(rows.map(r => r.quotedId).filter(Boolean))];
        const under = new Map<string, Line>((ids.length ? await Archive().find({ chatId, messageId: { $in: ids } }).lean() : []).map((q: any) => [q.messageId, lineOf(q, CONTEXT_CHARS)]));
        return rows.map(r => {
            const q = under.get(r.quotedId);
            return { ...lineOf(r, MESSAGE_CHARS), ...(q ? { quoted: { from: q.from, text: q.text } } : {}) };
        });
    },
    /** What the new messages may be answering: his posts between the first and the last of them, and the last lines
     *  of anyone before the first. Not reactions. */
    async around(chatId: string, first: Line, last: Line): Promise<Line[]> {
        const said = { chatId, text: { $not: /^\[reacted / } };
        const before = { $or: [{ createdAt: { $lt: first.at, $gte: new Date(+first.at - BEFORE_MS) } }, { createdAt: first.at, _id: { $lt: first.id } }] };
        const after = { $or: [{ createdAt: { $gt: first.at } }, { createdAt: first.at, _id: { $gt: first.id } }] };
        const until = { $or: [{ createdAt: { $lt: last.at } }, { createdAt: last.at, _id: { $lt: last.id } }] };
        const newest = { createdAt: -1, _id: -1 } as const;
        const rows: any[] = [
            ...await Archive().find({ $and: [said, before] }).sort(newest).limit(BEFORE).lean(),
            // More than this can't be shown: no line is empty.
            ...await Archive().find({ $and: [{ ...said, from: "Gepetel" }, after, until] }).sort(newest).limit(CONTEXT_MAX_CHARS).lean(),
        ];
        return rows.map(r => lineOf(r, CONTEXT_CHARS));
    },
    /** What the passes cost since then, from their own rows. */
    async spent(since: Date): Promise<number> {
        await usage.flush();
        const [r] = await LlmCall.aggregate([{ $match: { at: { $gt: since }, source: "relay", site: SITE } }, { $group: { _id: null, usd: { $sum: "$usd" } } }]);
        return r?.usd || 0;
    },
};

let openai: OpenAI | null = null;
const client = () => (openai ||= meter(new OpenAI({ apiKey: process.env.OPENAI_API_KEY })));
/** The request of a pass. Replays send this same one. */
export const requestOf = (input: string): any => ({
    model: MODELS.sheet(), instructions: p.loadPrompt("sheet-pass"), input: [{ role: "user", content: input }],
    text: { format: { type: "json_schema", name: "sheet_pass", strict: true, schema: SCHEMA } }, max_output_tokens: MAX_OUTPUT, store: false,
});
async function ask(input: string): Promise<Answer> {
    return answerOf(await client().responses.create(requestOf(input), {
    // One retry: with at most two asks, never over the 4 calls a pass may make.
        maxRetries: 1, timeout: 120_000,
    }));
}

export type Deps = {
    now(): Date; store: typeof store; google: Google; ask(input: string): Promise<Answer>;
    held(chatId: string): Promise<boolean>; left(chatId: string): Promise<boolean>; signedIn(): Promise<boolean>; outage(): Promise<boolean | null>; priced(): boolean;
    wrote(r: Kept, at: Date): Promise<void>; record(e: any): Promise<void>; log(line: string): void; error(line: string): void;
};
export const live: Deps = {
    now: () => new Date(), store, google: sheetsLive.google, ask,
    held: c => sheetStore.held(c), left: c => m.botLeftGroup(c), signedIn: () => account.ready(), outage: () => outage.isOpen(), priced: () => usage.priced(MODELS.sheet()),
    wrote: (r, at) => sheetStore.set(r.chat_id, r.sheet_id, { rows_at: at }),
    record: e => m.logInteraction(e), log: l => console.log(l), error: l => console.error(l),
};

// ── One pass ────────────────────────────────────────────────────────────────

const isOpen = (r: Kept) => r.access === "edit" || !!r.was_open;
const DONE = { tries: 1, tries_to_at: 1, tries_to_id: 1 };

/** The messages for one pass: whole messages, from the oldest, while they fit. The rest waits. */
export function batchOf(lines: Line[]): Line[] {
    let chars = 0, n = 0;
    while (n < lines.length && n < MAX_MESSAGES && ((chars += lines[n].text.length + (lines[n].quoted?.text.length || 0)) <= MAX_CHARS || !n)) n++;
    return lines.slice(0, n);
}

/** Read, ask, check, write. Null when somebody turned it off, held it or removed him meanwhile, and nothing was written. */
async function work(r: Kept, batch: Line[], d: Deps): Promise<Edits | "partial" | "stopped" | "held"> {
    const context = contextOf(await d.store.around(r.chat_id, batch[0], batch[batch.length - 1]));
    let c: Contents = await contentsOf(d.google, r.sheet_id);
    for (let go = 1; ; go++) {
        if (c.partial) return "partial";
        if (!widthOf(c.rows)) throw new Error("the sheet has no header row");
        const answer = await d.ask(inputOf(r.title, c.rows, batch, context));
        const out = await locked(r.sheet_id, async (): Promise<Edits | Contents | "stopped" | "held"> => {
            const now = await d.store.get(r);
            if (!now?.keep || +(now.pass_at || 0) !== +(r.pass_at || 0)) return "stopped";
            if (await d.held(r.chat_id) || await d.left(r.chat_id)) return "held";
            const edits = allowed(answer, c.rows, batch, isOpen(now));
            if (!edits.cells.length && !edits.add.length) return edits;
            const again = await contentsOf(d.google, r.sheet_id);
            if (again.mark !== c.mark) return again;
            const q = editsOf(c.tabId, edits.cells, edits.add.map(x => x.cells));
            await writeBatch(d.google, r.sheet_id, [...q.cells, ...q.add]);
            await d.wrote(r, d.now());
            return edits;
        });
        if (typeof out === "string" || "refused" in out) return out;
        if (go === 2) throw new Error("the sheet kept changing while it was being read");
        c = out;
    }
}

/** One kept sheet, if it is due and there is something new. Runs inside its group's wall. */
export async function pass(asked: Kept, d: Deps): Promise<string> {
    const r = await d.store.get(asked), now = d.now(), who = `[sheets] ${asked.chat_id}`;
    if (!r?.keep || (r.pass_at && +now - +r.pass_at < EVERY_MS)) return "not due";
    if (await d.held(r.chat_id) || await d.left(r.chat_id) || !await d.signedIn() || await d.outage() !== false) return "skipped";
    const off = async (x: Kept, why: string, say = d.log) => { await d.store.change(x, { $set: { keep: false }, $unset: DONE }); say(`${who}: "${r.title}" is no longer kept up to date — ${why}`); return "off"; };
    if (r.kept_change_at && +now - +r.kept_change_at > IDLE_MS) return off(r, "30 days without a change");

    const start = r.read_at || startOf(r, now);
    const batch = batchOf(await d.store.after(r.chat_id, start, r.read_at ? r.read_id : null, new Date(+now - SETTLED_MS)));
    if (!batch.length) return "nothing new";
    const end = batch[batch.length - 1], mine = await d.store.claim(r, start, end, now);
    if (!mine) return "taken";

    /** Past the first batch that was tried, not past what came after it. */
    const giveUp = async (why: string) => {
        await d.store.change(mine, { $set: { read_at: mine.tries_to_at || end.at, read_id: mine.tries_to_id || end.id }, $unset: DONE });
        d.error(`${who}: pass over "${r.title}" failed ${TRIES} times, moving past those messages — ${why}`);
        return "given up";
    };
    const giveBack = () => d.store.change(mine, { $inc: { tries: -1 } });
    // Each earlier claim ended in neither an answer nor an error: the process died in it.
    if ((mine.tries || 0) > TRIES) return giveUp("it never got to an end");

    let did: Awaited<ReturnType<typeof work>>;
    try { did = await work(mine, batch, d); }
    catch (e: any) {
        const why = String(e?.message || e).slice(0, 300);
        if (e instanceof SheetError && e.status === 404) return off(mine, "Google doesn't have it any more");
        if (u.isOutOfCredits(e)) { await giveBack(); d.error(`${who}: pass over "${r.title}" stopped, out of credits`); return "no credits"; }
        if ((mine.tries || 0) >= TRIES) return giveUp(why);
        d.error(`${who}: pass over "${r.title}" failed (try ${mine.tries} of ${TRIES}) — ${why}`);
        return "failed";
    }
    if (did === "partial") return off(mine, "it is too long to be seen whole", d.error);
    if (did === "held") { await giveBack(); return did; }
    if (did === "stopped") return did;

    const changed = did.add.length + did.cells.length;
    await d.store.change(mine, { $set: { read_at: end.at, read_id: end.id, ...(changed ? { kept_change_at: d.now() } : {}) }, $unset: DONE });
    d.log(`${who}: pass over "${r.title}": ${batch.length} messages, +${did.add.length} rows, ${did.cells.length} cells${did.refused.length ? `, left out ${did.refused.length} (${[...new Set(did.refused)].join("; ")})` : ""}`);
    if (!changed) return "nothing to change";
    const behind = [...new Set([...did.add, ...did.cells].map(x => String(batch[x.message - 1].id)))];
    await d.record({
        chatId: r.chat_id, groupName: "", isGroup: true, author: "", incoming: `(kept sheet, ${batch.length} new messages)`, action: "sheet-pass",
        reply: [`📄 ${r.title}`, ...did.add.map(x => `+ ${x.cells.join(" | ")}`), ...did.cells.map(x => `${x.ref}: "${x.was}" → "${x.value}"`), `messages: ${behind.join(", ")}`].join("\n"),
    });
    return "changed";
}

// ── The sweep ───────────────────────────────────────────────────────────────

let blocked = "";   // the reason last logged, so it is said once until it clears
/** Is there money for one more pass? */
async function room(d: Deps): Promise<boolean> {
    const spent = d.priced() ? await d.store.spent(new Date(+d.now() - DAY)) : 0;
    const why = !d.priced() ? "its model has no price in llmUsage.ts, so the ceiling can't be counted"
        : spent + PASS_USD > CEILING_USD ? `the passes reached their ceiling of $${CEILING_USD.toFixed(2)} in 24 hours; messages wait` : "";
    if (why && why !== blocked) d.error(`[sheets] no passes over kept sheets: ${why}`);
    blocked = why;
    return !why;
}

/** Every kept sheet once, one after the other. */
export async function sweep(d: Deps = live): Promise<string[]> {
    const out: string[] = [];
    let counted = false;
    for (const r of await d.store.kept()) {
        if (r.pass_at && +d.now() - +r.pass_at < EVERY_MS) continue;
        try {
            // Counted again after each pass that may have spent something. Outside the wall: it is everybody's.
            if (!counted && !await room(d)) break;
            counted = true;
            const did = await wall.inGroup(r.chat_id, () => usage.inChat(r.chat_id, () => usage.at(SITE, () => pass(r, d))));
            if (!["not due", "skipped", "nothing new", "taken"].includes(did)) counted = false;
            out.push(did);
        } catch (e: any) {
            counted = false;
            out.push("error");
            d.error(`[sheets] ${r.chat_id}: pass over "${r.title}" failed — ${e?.message || e}`);
        }
    }
    return out;
}

let sweeping = false;
export async function tick(d: Deps = live): Promise<string[] | null> {
    if (sweeping) return null;
    sweeping = true;
    try { return await sweep(d); }
    catch (e: any) { d.error(`[sheets] sweep failed — ${e?.message || e}`); return []; }
    finally { sweeping = false; }
}
/** Every 5 minutes. Two processes at once, during a deploy, are kept apart by the claim. */
export function start(everyMs = TICK_MS): NodeJS.Timeout {
    const t = setInterval(() => { void tick(); }, everyMs);
    t.unref();
    return t;
}

export default { start, tick, sweep, pass, allowed, live, store };
