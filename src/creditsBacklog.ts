// GEP-272: answer what people asked him while the OpenAI balance was empty,
// once it is back.
//
// Three outages (GEP-178/179, GEP-267) each lost every request addressed to him
// for hours or days: the chat got the canned "out of credits" line once a day
// and nothing remembered that a question had gone unanswered. People were told
// to have the owner top him up, so they reasonably expect him to pick up where
// they left off.
//
// So a request that fails out of credits is written down here as pending, per
// chat (the latest 3, nothing older than 24h), and when the outage closes
// (creditsOutage.ts's atomic close, once per outage) each chat gets ONE late
// turn: he does what still stands, with a one-clause apology, or stays silent
// when the moment has passed. A live message in such a chat takes the items
// first and answers them in its own reply.
//
// What makes it safe is the claim: taking a chat's items is a findOneAndDelete,
// so a live turn, the runner, a second process and a restarted one never answer
// the same request twice. Everything in-process here (hasPending, running) is a
// hint or a guard for this process only — never the authority.
//
// GEP-374: the same for a group's daily reply limit. A message addressed to him
// that the limit blocks is saved here too, with the reason it was missed, and
// when someone raises the limit that one group gets its late turn (catchUpChat).
// The limit stopping any other way — the UTC midnight reset, a restart — starts
// nothing: the next live reply there takes the items. While a group's limit is
// reached nothing pending in it is claimed, whatever its reason: he could not
// answer, and the raise or a live turn still can.
//
// The rules are pure and exported (keepLatest, fresh, catchUpNote, shouldRecord,
// itemsFromLines, isStale) so they are unit-testable without Mongo, and the turn
// itself takes its I/O injected (catchUpTurn) so the DB suite can run it with a
// mocked generator.
import mongoose from "mongoose";
import prompts from "./prompts.js";
import { groupAnswer, isOutOfCredits } from "./util.js";

export const MAX_ITEMS = 3;
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CATCH_UP_GAP_MS = 20_000;
export const STARTUP_DELAY_MS = 60_000;
const MAX_TEXT = 500;

/** Why a message was missed. Records from before GEP-374 have none: credits. */
export type Reason = "limit" | "credits";
export const reasonOf = (i: { reason?: string | null } | null | undefined): Reason => i?.reason === "limit" ? "limit" : "credits";

export type Item = { author: string; authorPhone: string; /** The gateway's from_lid: the same digits as authorPhone when it gave no number. */ authorLid?: string; messageId: string; text: string; at: Date; reason?: Reason };

const itemSchema = new mongoose.Schema({
    author: { type: String, default: "" },
    authorPhone: { type: String, default: "" },
    authorLid: { type: String, default: "" },
    messageId: { type: String, default: "" },
    text: { type: String, default: "" },
    at: { type: Date, required: true },
    reason: { type: String },
}, { _id: false });
const backlogSchema = new mongoose.Schema({
    chatId: { type: String, required: true, unique: true },
    isGroup: { type: Boolean, default: false },
    items: { type: [itemSchema], default: [] },
    updatedAt: { type: Date, default: () => new Date() },
}, { versionKey: false });
// Nothing outlives the 24h rule, even a chat whose catch-up never ran.
backlogSchema.index({ updatedAt: 1 }, { expireAfterSeconds: MAX_AGE_MS / 1000 });
export const CreditsBacklog = mongoose.models.CreditsBacklog || mongoose.model("CreditsBacklog", backlogSchema);

// ── The rules (pure) ────────────────────────────────────────────────────────

/** Is this failed message one to answer later? Only an out-of-credits failure
 *  (a plain 429 rate limit is not an outage), and only when it was addressed to
 *  him: every 1:1 message; in a group, called by name or a reply to him
 *  (util.addressing). A group message that reached the model only through the
 *  follow-up window has mentioned === false and is not replayed. */
export function shouldRecord(o: { isGroup: boolean; mentioned: boolean; outOfCredits: boolean }): boolean {
    return !!o.outOfCredits && (!o.isGroup || !!o.mentioned);
}

/** The latest n, in order. Mongo's $slice does this on write; this is the same rule for tests and requeue. */
export function keepLatest<T>(items: T[], n = MAX_ITEMS): T[] {
    return items.slice(-n);
}

/** Only what is younger than 24h. */
export function fresh(items: Item[], now = Date.now(), maxAge = MAX_AGE_MS): Item[] {
    return items.filter(i => i?.at && now - new Date(i.at).getTime() <= maxAge);
}

/** Folded-in lines of a turn that failed ("Author: text") as items. A line
 *  starting with "[" is a note of ours (a follow-up, a catch-up), never a
 *  message from someone, and is skipped. */
export function itemsFromLines(lines: string[], at = new Date()): Item[] {
    const out: Item[] = [];
    for (const line of lines) {
        const s = String(line || "");
        if (!s.trim() || s.startsWith("[")) continue;
        const i = s.indexOf(": ");
        const author = i > 0 ? s.slice(0, i) : "";
        const text = i > 0 ? s.slice(i + 2) : s;
        if (text.trim()) out.push({ author, authorPhone: "", messageId: "", text: text.slice(0, MAX_TEXT), at });
    }
    return out;
}

/** Who the items are from, for a reminder "for me" (reminderFor.ts). */
export const askersOf = (items: Item[]) => items.map(i => ({ author: i.author || "", phone: i.authorPhone || "", lid: i.authorLid || "" }));

/** "05:29 UTC", or "yesterday 23:10 Europe/Bucharest" — in the chat's zone. */
export function whenSaid(at: Date, timezone = "UTC", now = new Date()): string {
    const tz = timezone || "UTC";
    let hhmm: string, day: string, today: string;
    try {
        hhmm = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
        const d = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
        day = d.format(at); today = d.format(now);
    } catch {
        return whenSaid(at, "UTC", now);
    }
    return `${day !== today ? "yesterday " : ""}${hhmm} ${tz}`;
}

/** The catch-up note: prompts/catch-up-credits.txt for what an outage missed,
 *  catch-up-limit.txt for what the daily limit blocked, catch-up-both.txt when
 *  a chat has both, each listed under its own reason. Its last sentence says
 *  what to do with an overtaken request, and differs by where the note goes —
 *  both variants are prompt files, so every word of it lives in prompts/ and a
 *  replay renders exactly what production sends:
 *  - a catch-up turn of its own (catch-up-credits-stale): "no answer" when
 *    nothing still stands;
 *  - `live`, folded into a reply to a new message (catch-up-credits-live):
 *    "no answer" there would silence that reply too, so an overtaken request is
 *    left out instead — and a request that still stands is answered even when
 *    the newest message alone would get no reply (a group's follow-up window),
 *    or the claimed items would vanish into that silence. */
export function catchUpNote(items: Item[], timezone = "UTC", o: { live?: boolean; now?: Date } = {}): string {
    const list = (of: Item[]) => of.map(i => `- ${i.author || "Someone"}, ${whenSaid(new Date(i.at), timezone, o.now)}: ${String(i.text || "").replace(/\s+/g, " ").trim()}`).join("\n");
    const stale = prompts.loadPrompt(o.live ? "catch-up-credits-live" : "catch-up-credits-stale").trim();
    const limit = items.filter(i => reasonOf(i) === "limit"), credits = items.filter(i => reasonOf(i) === "credits");
    if (!limit.length) return prompts.loadPrompt("catch-up-credits", { items: list(items), stale }).trim();
    if (!credits.length) return prompts.loadPrompt("catch-up-limit", { stale, items: list(items) }).trim();
    return prompts.loadPrompt("catch-up-both", { stale, credits: list(credits), limit: list(limit) }).trim();
}

/** The model chose silence: empty, or "no answer" (the same test as groups). */
export function isStale(answer: string | undefined | null): boolean {
    const a = String(answer || "").trim();
    return !a || a.toLowerCase().includes("no answer");
}

// ── Mongo ───────────────────────────────────────────────────────────────────

/** Chats that may have something pending. A hint for the hot path only — a
 *  live message in a chat not in here never touches the collection. Filled at
 *  startup (loadPending), added to on record, removed on claim. */
export const hasPending = new Set<string>();

const ready = () => mongoose.connection.readyState === 1;

/** Write a missed request down. Never throws: failing to record must never
 *  change what the chat sees. */
export async function record(chatId: string, isGroup: boolean, items: Item[]): Promise<boolean> {
    const clean = items.filter(i => i && String(i.text || "").trim()).map(i => ({
        author: String(i.author || ""), authorPhone: String(i.authorPhone || ""), authorLid: String(i.authorLid || ""), messageId: String(i.messageId || ""),
        text: String(i.text).slice(0, MAX_TEXT), at: new Date(i.at || Date.now()), reason: reasonOf(i),
    }));
    if (!chatId || !clean.length) return false;
    try {
        await push(chatId, isGroup, clean);
        hasPending.add(chatId);
        return true;
    } catch (e: any) {
        console.error(`[catch-up] could not record ${clean.length} pending item(s) in ${chatId}: ${e?.message || e}`);
        return false;
    }
}

// $push … $slice:-3 is the latest-3 rule, enforced by Mongo rather than by a
// read-modify-write. Two first records racing on the upsert collide on the
// unique chatId; the loser's retry finds the document and pushes into it.
async function push(chatId: string, isGroup: boolean, items: Item[]): Promise<void> {
    const update = { $set: { isGroup, updatedAt: new Date() }, $push: { items: { $each: items, $slice: -MAX_ITEMS } } };
    try {
        await CreditsBacklog.updateOne({ chatId }, update, { upsert: true });
    } catch (e: any) {
        if (e?.code !== 11000) throw e;
        await CreditsBacklog.updateOne({ chatId }, update, { upsert: true });
    }
}

/** Chats an outage left something in: at least one item, still young enough to
 *  answer, that is not there because of the daily limit. */
const missedByCredits = (now: number) => ({ items: { $elemMatch: { reason: { $ne: "limit" }, at: { $gte: new Date(now - MAX_AGE_MS) } } } });

/** Take a chat's pending items: read-and-clear in one step, so exactly one
 *  caller gets them, oldest first. Anything older than 24h is dropped here.
 *  `creditsOnly`: take them (all of them) only if an outage left one of them —
 *  in the same step, because the items can change after the chat was listed. */
export async function claim(chatId: string, now = Date.now(), o: { creditsOnly?: boolean } = {}): Promise<Item[]> {
    const hinted = hasPending.delete(chatId);
    const doc: any = await CreditsBacklog.findOneAndDelete({ chatId, ...(o.creditsOnly ? missedByCredits(now) : {}) }).lean();
    if (!doc && o.creditsOnly && hinted) hasPending.add(chatId);   // maybe limit items, left for a live turn
    const items: Item[] = (doc?.items || []).map((i: any) => ({ ...i, at: new Date(i.at) }))
        .sort((a: Item, b: Item) => a.at.getTime() - b.at.getTime());
    const kept = fresh(items, now);
    if (kept.length < items.length) console.log(`[catch-up] ${items.length - kept.length} pending item(s) in ${chatId} older than 24h — dropped.`);
    return kept;
}

/** Claimed items whose turn failed out of credits again: back to pending,
 *  merged with anything recorded meanwhile, still latest 3 / 24h. Whatever
 *  blocked them first, credits do now: the end of this outage answers them. */
export async function requeue(chatId: string, isGroup: boolean, items: Item[], now = Date.now()): Promise<void> {
    const kept = fresh(items || [], now).sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
    if (!kept.length) return;
    try {
        await push(chatId, isGroup, keepLatest(kept).map(i => ({ ...i, reason: "credits" as const })));
        hasPending.add(chatId);
        console.log(`[catch-up] ${kept.length} item(s) in ${chatId} back to pending (out of credits again).`);
    } catch (e: any) {
        console.error(`[catch-up] could not requeue ${kept.length} item(s) in ${chatId}: ${e?.message || e}`);
    }
}

/** Chats with something pending, oldest first; `creditsOnly`: only those an outage left something in. */
export async function backlogChats(o: { creditsOnly?: boolean } = {}): Promise<{ chatId: string; isGroup: boolean }[]> {
    const docs: any[] = await CreditsBacklog.find(o.creditsOnly ? missedByCredits(Date.now()) : {}, { chatId: 1, isGroup: 1 }).sort({ updatedAt: 1 }).lean();
    return docs.map(d => ({ chatId: String(d.chatId), isGroup: !!d.isGroup }));
}

/** Fill the hasPending hint from Mongo: every chat, limit-only ones included,
 *  or a live reply after a restart would never look. */
export async function loadPending(): Promise<number> {
    const chats = await backlogChats();
    for (const c of chats) hasPending.add(c.chatId);
    return chats.length;
}

// ── The catch-up turn ───────────────────────────────────────────────────────

export type Outcome = "replied" | "stale" | "dropped";

/** What a catch-up turn needs from the app (app.ts) — injected so the decision
 *  can be tested with the model mocked. */
export type TurnDeps = {
    /** Has he left this group (botPresent false)? */
    leftGroup: (chatId: string) => Promise<boolean>;
    timezone: (chatId: string, isGroup: boolean) => Promise<string>;
    /** One turn through the normal generator. Throws as the generator does. */
    generate: (chatId: string, isGroup: boolean, note: string, items: Item[]) => Promise<{ answer: string; leftGroup?: boolean }>;
    /** Say it (and do what a reply there is followed by). With `quotedId`, as a
     *  WhatsApp reply quoting that message (GEP-284). Resolves `false` when it
     *  did not go out — then nothing that follows a reply may have happened, so a
     *  retry is not counted twice. */
    send: (chatId: string, isGroup: boolean, answer: string, quotedId?: string) => Promise<boolean | void>;
    /** Can the provider quote a message? Absent: yes. */
    canQuote?: () => boolean;
    log: (chatId: string, isGroup: boolean, action: string, reply: string, items: Item[]) => Promise<void>;
};

// ── Tying the answer to the request (GEP-284) ───────────────────────────────

/** The message the answer quotes: the latest item with a message id (items are
 *  kept newest-last). "" when none has one (items folded in from lines). */
export function quoteTarget(items: Item[]): string {
    for (let i = (items || []).length - 1; i >= 0; i--) {
        const id = String(items[i]?.messageId || "").trim();
        if (id) return id;
    }
    return "";
}

/** Who asked: the latest item's author ("" if none is named). */
export function requester(items: Item[]): string {
    for (let i = (items || []).length - 1; i >= 0; i--) {
        const a = String(items[i]?.author || "").trim();
        // A Member-xxx handle is scrubbed on the way out (util.scrubHandles),
        // which would leave a bare "@, " — not a name to address.
        if (a && !/^@?Member-[0-9a-z]{3}$/.test(a)) return a;
    }
    return "";
}

const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Does the answer already name them — their full name, or any word of it, as
 *  a whole word in any case? */
export function namesRequester(answer: string, author: string): boolean {
    const name = String(author || "").trim().replace(/\s+/g, " ");
    if (!name) return true;
    const text = String(answer || "");
    const needles = [name, ...name.split(" ").filter(t => /\p{L}/u.test(t) && t.length >= 2)];
    return needles.some(n => new RegExp(`(?<![\\p{L}\\p{N}_])${escRe(n)}(?![\\p{L}\\p{N}_])`, "iu").test(text));
}

/** The fallback when nothing is quoted: in a group, the answer addressed to
 *  whoever asked — `@<name>, ` in front, which tagMembers (say.ts) turns into a
 *  real tag where the provider can, and leaves a name otherwise — unless it
 *  already names them. In a 1:1 there is only one person: unchanged. */
export function withRequester(answer: string, isGroup: boolean, items: Item[]): string {
    if (!isGroup) return answer;
    const who = requester(items);
    if (!who || namesRequester(answer, who)) return answer;
    return `@${who}, ${String(answer).replace(/^\s+/, "")}`;
}

/** Send the catch-up answer quoting the request; where it can't be quoted, or
 *  the quoted send fails, once more unquoted with the name fallback. Returns
 *  the text that went out (what the log records). */
export async function sendTied(chatId: string, isGroup: boolean, answer: string, items: Item[], deps: Pick<TurnDeps, "send" | "canQuote">): Promise<string> {
    const quotedId = (deps.canQuote ? deps.canQuote() : true) ? quoteTarget(items) : "";
    if (quotedId) {
        let ok: boolean | void = false;
        try { ok = await deps.send(chatId, isGroup, answer, quotedId); }
        catch (e: any) { console.error(`[catch-up] quoted send threw in ${chatId}: ${e?.message || e}`); ok = false; }
        if (ok !== false) return answer;
        console.error(`[catch-up] quoted send failed in ${chatId} (quoting ${quotedId}); sending once more unquoted.`);
    }
    const text = withRequester(answer, isGroup, items);
    await deps.send(chatId, isGroup, text);
    return text;
}

/** One catch-up turn for one chat. Throws what the generator throws (the
 *  runner decides: out of credits → requeue and stop; else drop). */
export async function catchUpTurn(chatId: string, isGroup: boolean, items: Item[], deps: TurnDeps): Promise<Outcome> {
    if (isGroup && await deps.leftGroup(chatId)) {
        await deps.log(chatId, isGroup, "silent:catch-up-left-group", "", items);
        return "dropped";
    }
    // Asked-only and cooldowns don't silence a live mention, so they don't
    // silence this. The daily limit does, and is checked before the items are
    // claimed (takeChat), so they stay pending.
    const note = catchUpNote(items, await deps.timezone(chatId, isGroup));
    const r = await deps.generate(chatId, isGroup, note, items);
    if (isGroup && r.leftGroup) {
        await deps.log(chatId, isGroup, "left-group", "", items);
        return "dropped";
    }
    // No "— via @Name" of the model's own in a group (GEP-296).
    const answer = isGroup ? groupAnswer(r.answer) : r.answer;
    if (isStale(answer)) {
        await deps.log(chatId, isGroup, "silent:catch-up-stale", "", items);
        return "stale";
    }
    const sent = await sendTied(chatId, isGroup, answer, items, deps);
    await deps.log(chatId, isGroup, items.some(i => reasonOf(i) === "credits") ? "catch-up-after-credits" : "catch-up-after-limit", sent, items);
    return "replied";
}

// ── The runner ──────────────────────────────────────────────────────────────

export const LIVE_WAIT_MS = 120_000;
export const LIVE_POLL_MS = 2_000;

export type RunnerDeps = {
    /** The catch-up turn for a chat (catchUpTurn with the app's deps). */
    turn: (chatId: string, isGroup: boolean, items: Item[]) => Promise<Outcome>;
    /** A turn is open in this chat right now (turns.hasLiveTurn). */
    isLive: (chatId: string) => boolean;
    /** Is the group's daily reply limit reached? Asked before the claim: a group
     *  at its limit keeps everything it has pending. */
    limitReached: (chatId: string) => Promise<boolean>;
    /** A group was left alone because its limit is reached. */
    onLimit?: (chatId: string) => Promise<void>;
    gapMs?: number;
    /** How long to wait for a live turn to end before leaving the chat for later. */
    liveWaitMs?: number;
    livePollMs?: number;
    sleep?: (ms: number) => Promise<void>;
};

let running = false;

/** Wait, bounded, for the chat's live turn to end. True when nothing is live. */
async function waitForQuiet(chatId: string, deps: RunnerDeps, sleep: (ms: number) => Promise<void>): Promise<boolean> {
    const limit = deps.liveWaitMs ?? LIVE_WAIT_MS;
    const poll = Math.max(1, deps.livePollMs ?? LIVE_POLL_MS);
    for (let waited = 0; deps.isLive(chatId); waited += poll) {
        if (waited >= limit) return false;
        await sleep(poll);
    }
    return true;
}

type Taken = Outcome | "nothing" | "live" | "limit" | "failed" | "out-of-credits";

/** Give one chat its catch-up turn, if it can have one now. Never throws.
 *
 *  A chat with a turn already open is never claimed into that turn. Only a
 *  turn started by a message (processIncomingMessage) knows what to do with
 *  caught-up items — requeue them when it fails out of credits, answer them in
 *  its reply — and that turn has already claimed its chat's items itself. Any
 *  other turn (a follow-up, a link, a goal) would let them fall on the floor.
 *  So this waits for the turn to end and then runs its own; if it is still
 *  open after the wait, the items stay in Mongo (hasPending stays set) for the
 *  next message there, or the next close or startup. */
async function takeChat(chatId: string, isGroup: boolean, deps: RunnerDeps, sleep: (ms: number) => Promise<void>, o: { creditsOnly: boolean }): Promise<Taken> {
    let items: Item[];
    try {
        // Reading the limit takes a moment, and a turn can open in it: look
        // again before the claim. After the last look nothing awaits, so no
        // turn can open in between in this process.
        for (let look = 0; ; look++) {
            if (look === 3 || !await waitForQuiet(chatId, deps, sleep)) {
                hasPending.add(chatId);
                console.log(`catch-up in ${chatId}: a reply is still being written there — left pending for the next message or run.`);
                return "live";
            }
            if (!isGroup) break;
            if (await deps.limitReached(chatId)) {
                hasPending.add(chatId);
                console.log(`catch-up in ${chatId}: the daily limit is reached — left pending until it is raised or resets.`);
                await deps.onLimit?.(chatId);
                return "limit";
            }
            if (!deps.isLive(chatId)) break;
        }
        items = await claim(chatId, Date.now(), o);
    } catch (e: any) {
        hasPending.add(chatId);
        console.error(`[catch-up] claim failed in ${chatId}: ${e?.message || e}`);
        return "nothing";
    }
    if (!items.length) return "nothing";
    try {
        const outcome = await deps.turn(chatId, isGroup, items);
        console.log(`catch-up in ${chatId}: ${items.length} item(s) → ${outcome}`);
        return outcome;
    } catch (e: any) {
        if (isOutOfCredits(e)) {
            await requeue(chatId, isGroup, items);
            return "out-of-credits";
        }
        console.error(`catch-up in ${chatId}: failed, ${items.length} item(s) dropped: ${e?.message || e}`);
        return "failed";
    }
}

const realSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Take every chat an outage left something in once, one at a time. A second
 *  call while it runs is a no-op; across processes and restarts the claim is
 *  what keeps a chat to one turn. */
export async function runCatchUp(deps: RunnerDeps): Promise<{ replied: number; stale: number; dropped: number; deferred: number; stopped: boolean } | null> {
    if (running) return null;
    running = true;
    const tally = { replied: 0, stale: 0, dropped: 0, deferred: 0, stopped: false };
    const gap = deps.gapMs ?? CATCH_UP_GAP_MS;
    const sleep = deps.sleep || realSleep;
    try {
        const chats = await backlogChats({ creditsOnly: true });
        if (chats.length) console.log(`[catch-up] credits are back: ${chats.length} chat(s) with requests to answer.`);
        let ranOne = false;
        for (const { chatId, isGroup } of chats) {
            // The gap comes before the claim, not after it: a chat still waiting
            // its turn keeps its items in Mongo, where a live message finds them.
            if (ranOne && gap > 0) await sleep(gap);
            const got = await takeChat(chatId, isGroup, deps, sleep, { creditsOnly: true });
            if (got === "nothing") continue;
            if (got === "live" || got === "limit") { tally.deferred++; continue; }
            ranOne = true;
            if (got === "out-of-credits") {
                // The balance is gone again: this chat went back, the rest
                // stay pending, and the next close runs it all again.
                tally.stopped = true;
                console.warn(`catch-up in ${chatId}: out of credits again — requeued, stopping.`);
                break;
            }
            tally[got === "failed" ? "dropped" : got]++;
        }
    } catch (e: any) {
        console.error(`[catch-up] run failed: ${e?.message || e}`);
    } finally {
        running = false;
    }
    return tally;
}

/** One chat's catch-up, whatever its items were missed for: a group whose daily
 *  limit was just raised (GEP-374). Not held back by a runCatchUp under way —
 *  that run may already have passed this chat by; the claim keeps the two to
 *  one answer. Never throws. */
export function catchUpChat(chatId: string, isGroup: boolean, deps: RunnerDeps): Promise<Taken> {
    return takeChat(chatId, isGroup, deps, deps.sleep || realSleep, { creditsOnly: false });
}

/** At startup: if no outage is open and an outage left something pending (a
 *  restart between the close and the end of the run), run the catch-up after a
 *  delay. Items the daily limit blocked start nothing: a live reply takes them.
 *  During an outage it does nothing — the close will come. */
export async function startup(isOpen: () => Promise<boolean | null>, run: () => Promise<unknown>, delayMs = STARTUP_DELAY_MS): Promise<void> {
    for (let i = 0; i < 600 && !ready(); i++) await new Promise(r => setTimeout(r, 1000).unref());
    if (!ready()) return;
    try {
        if (!await loadPending()) return;
        const n = (await backlogChats({ creditsOnly: true })).length;
        if (!n) return;
        const open = await isOpen();
        if (open !== false) { console.log(`[catch-up] ${n} chat(s) pending; ${open ? "outage still open — waiting for it to close" : "outage state unknown — not starting"}.`); return; }
        console.log(`[catch-up] ${n} chat(s) pending and no outage open — catching up in ${Math.round(delayMs / 1000)}s.`);
        setTimeout(() => { void run(); }, delayMs).unref();
    } catch (e: any) {
        console.error(`[catch-up] startup check failed: ${e?.message || e}`);
    }
}

/** Tests only: forget the in-process state, as a restart would. */
export function _reset(): void { hasPending.clear(); running = false; }

export default {
    MAX_ITEMS, MAX_AGE_MS, CATCH_UP_GAP_MS, CreditsBacklog, shouldRecord, keepLatest, fresh, itemsFromLines, askersOf, whenSaid, catchUpNote, isStale,
    hasPending, record, claim, requeue, backlogChats, loadPending, quoteTarget, requester, namesRequester, withRequester, sendTied, catchUpTurn, runCatchUp, catchUpChat, reasonOf, startup, _reset,
};
