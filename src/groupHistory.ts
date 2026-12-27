// The past of a group he has just been added to.
//
// Whoever adds him can send along the group's recent messages (WhatsApp's own
// "send recent messages", a second or so after the add, or later from the
// group's info). So a new group is not greeted at once: he waits a little
// (the owner, 2026-12-27: "20 seconds or so is enough"), and if the history
// comes, reads it first and then says hello. History that comes after the
// hello is read just the same, and nothing is said about it.
//
// What is kept, so that a long history costs little:
//   - the messages themselves go into the archive under their own dates, like
//     any other message there: no model involved, and his replies and
//     search_memory see them (mongo.archiveShared);
//   - ONE small-model call turns the newest of them into a few notes and, for
//     a group with none yet, its card (memory.learnFromHistory).
//
// No database, model or gateway in here: the timing and the choosing, tested
// in tests/groupHistory.test.mjs.
import u from "./util.js";
import type { WaHistoryEvent } from "./watypes.js";

export type SharedLine = { id: string; from: string; text: string; at: Date };
/** What reading a history gives the greeting. */
export type Learned = { about: string; language: string };

// ── what the model reads ────────────────────────────────────────────────────

/** About 12k tokens, whatever the size of what was shared. */
export const READ_CHARS = 40_000, READ_LINE_CHARS = 400;

/** The newest lines that fit, oldest first, one per message. */
export function transcriptOf(lines: SharedLine[], maxChars = READ_CHARS): string {
    const out: string[] = [];
    let size = 0;
    for (const l of [...lines].sort((a, b) => b.at.getTime() - a.at.getTime())) {
        const line = `${l.at.toISOString().slice(0, 16).replace("T", " ")} ${l.from}: ${l.text.replace(/\s+/g, " ").slice(0, READ_LINE_CHARS)}`;
        if (size + line.length > maxChars) break;
        out.push(line);
        size += line.length + 1;
    }
    return out.reverse().join("\n");
}

// ── the wait before the hello ───────────────────────────────────────────────

/** Read lazily, so a test can shorten it. */
export const greetingWaitMs = () => Number(process.env.GREETING_WAIT_MS || 20_000);
/** A history whose last part never came is read as it is after this long. */
export const PART_WAIT_MS = 15_000;

type Greet = (learned: Learned | null) => Promise<void>;
const waiting = new Map<string, { timer: NodeJS.Timeout; greet: Greet }>();
type Reading = { lines: SharedLine[]; timer?: NodeJS.Timeout; closed: boolean; done: Promise<Learned | null>; finish: () => void };
const reading = new Map<string, Reading>();

export function isWaiting(chatId: string): boolean { return waiting.has(chatId); }

/** Greet this group in a while, or as soon as its history has been read. A second add while waiting changes nothing. */
export function holdGreeting(chatId: string, greet: Greet, ms = greetingWaitMs()): void {
    if (waiting.has(chatId)) return;
    // Already read: it can beat the news of the add. Still being read: addPart
    // ends the wait when it is done.
    waiting.set(chatId, { greet, timer: setTimeout(() => void release(chatId), recent.has(chatId) ? 0 : ms) });
}

/** He was removed while waiting: nobody to greet. */
export function dropGreeting(chatId: string): void {
    const w = waiting.get(chatId);
    if (w) clearTimeout(w.timer);
    waiting.delete(chatId);
}

async function release(chatId: string): Promise<void> {
    // Time is up but the history is half read: the hello waits for it.
    const learned = await reading.get(chatId)?.done ?? recent.get(chatId) ?? null;
    const w = waiting.get(chatId);
    if (!w) return;
    dropGreeting(chatId);
    recent.delete(chatId);
    try { await w.greet(learned); }
    catch (e: any) { console.error(`greeting ${chatId} failed:`, e?.message || e); }
}

// What was just learned, for a greeting that has not been asked for yet: the
// history can be read before the news of the add arrives.
const recent = new Map<string, Learned>();

// ── the history, part by part ───────────────────────────────────────────────

/**
 * One part of a shared history, already archived: `lines` are the ones that
 * were new. `learn` runs once, over all parts, when the last one is in.
 */
export function addPart(chatId: string, lines: SharedLine[], last: boolean, learn: (all: SharedLine[]) => Promise<Learned | null>, partWaitMs = PART_WAIT_MS): Promise<Learned | null> {
    let r = reading.get(chatId);
    if (!r || r.closed) {
        let finish = () => {};
        const all = new Promise<void>(res => { finish = res; });
        const before = r?.done;   // one history at a time per group
        const mine: Reading = { lines: [], closed: false, finish, done: Promise.resolve(null) };
        mine.done = all.then(() => before).then(async () => {
            if (!mine.lines.length) return null;
            try { return await learn(mine.lines); }
            catch (e: any) { console.error(`reading the history of ${chatId} failed:`, e?.message || e); return null; }
        }).then(learned => {
            if (reading.get(chatId) === mine) reading.delete(chatId);
            if (learned) {
                recent.set(chatId, learned);
                setTimeout(() => { if (recent.get(chatId) === learned) recent.delete(chatId); }, 60_000).unref();
            }
            return learned;
        });
        reading.set(chatId, r = mine);
        void mine.done.then(() => release(chatId));
    }
    const open = r;
    open.lines.push(...lines);
    clearTimeout(open.timer);
    const close = () => { open.closed = true; open.finish(); };
    if (last) close(); else open.timer = setTimeout(close, partWaitMs);
    return open.done;
}

// ── who said what ───────────────────────────────────────────────────────────

/**
 * The messages as the archive keeps them: his own lines (from before he was
 * removed) under his name, everyone else under the name live messages use.
 * Nobody else may be called Gepetel, or their words would read as his.
 */
export async function linesOf(ev: WaHistoryEvent, nameOf: (phone: string) => Promise<string>, readable: (text: string) => Promise<string>, now = Date.now()): Promise<SharedLine[]> {
    const names = new Map<string, string>();
    const out: SharedLine[] = [];
    for (const x of ev.messages) {
        const digits = u.phoneDigits(x.from);
        if (!x.id || !x.text.trim() || !digits) continue;
        if (!names.has(digits)) {
            const real = [x.fromName, await nameOf(digits)].find(n => n && !u.isPlaceholderName(n) && !/^gepetel$/i.test(n.trim()));
            names.set(digits, u.BOT_PHONE_DIGITS.includes(digits) ? "Gepetel" : real || u.anonymousHandle(digits));
        }
        out.push({ id: x.id, from: names.get(digits)!, text: await readable(u.normalizeMentions(x.text)), at: new Date(Math.min(x.at.getTime(), now)) });
    }
    return out;
}

export default { transcriptOf, holdGreeting, dropGreeting, isWaiting, addPart, linesOf, greetingWaitMs, READ_CHARS, READ_LINE_CHARS, PART_WAIT_MS };
