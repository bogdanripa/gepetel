// GEP-271: Telegram the owner when the OpenAI balance runs out, remind him while
// it stays empty, and tell him when it works again.
//
// Three times (GEP-178, GEP-179, GEP-267) the only sign of an empty balance was
// the canned line in the chats, which depends on somebody passing it on. Nobody
// did, and every chat went quiet for ~48h. So the operator hears it directly.
//
// One document holds the whole state (not one per chat): an outage is a fact
// about the account. Every transition is an atomic claim on that document, so
// two chats failing at once, or a restart mid-outage, never send a second
// "empty" alert, and only the caller that closes it sends "back".
//
// The success path is hot — every model call ends on it — so it must not touch
// Mongo while nothing is open. An in-process flag answers that; it is loaded
// from Mongo once (first use after start) and set when an outage opens.
//
// Nothing here may throw into a reply or slow one: every entry point catches
// everything, and Mongo being down simply skips the alerting.
import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";
import tg from "./telegram.js";
import { isOutOfCredits } from "./util.js";

const ID = "openai";
export const REMINDER_MS = 12 * 60 * 60 * 1000;
const BILLING_URL = "https://platform.openai.com/settings/organization/billing";

const outageSchema = new mongoose.Schema({
    _id: { type: String },
    open: { type: Boolean, default: false },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    firstChatId: { type: String, default: "" },
    firstChatName: { type: String, default: "" },
    chatIds: { type: [String], default: [] },
    lastNotifiedAt: { type: Date, default: null },
}, { versionKey: false });
export const CreditOutage = mongoose.models.CreditOutage || mongoose.model("CreditOutage", outageSchema);

export type Chat = { id?: string; name?: string };

// Which chat a model call is being made for. The reply path sets it around its
// generate call, so the first failure — which surfaces in the client wrapper,
// before app.ts sees it — can still say where it happened. Background jobs
// (pulse, memory, summaries) run without one.
const chatContext = new AsyncLocalStorage<Chat>();
export function withChat<T>(chat: Chat, fn: () => T): T { return chatContext.run(chat, fn); }

// null = not loaded from Mongo yet; true/false = whether an outage is open.
let openFlag: boolean | null = null;
// The same error is seen by the client wrapper and then by app.ts's catch: count it once.
const seen = new WeakSet<object>();

const ready = () => mongoose.connection.readyState === 1;
const log = (s: string) => console.log(`[credits] ${s}`);

/** "2026-12-15 07:15 UTC" */
export function fmtWhen(d: Date): string {
    return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}
/** "49h 12m", "12m" */
export function fmtDuration(ms: number): string {
    const mins = Math.max(0, Math.floor(ms / 60000));
    const h = Math.floor(mins / 60), m = mins % 60;
    return h ? `${h}h ${m}m` : `${m}m`;
}
const chats = (n: number) => `${n} chat${n === 1 ? "" : "s"}`;

export function emptyMessage(startedAt: Date, chatName: string): string {
    const where = chatName ? `, in *${tg.escapeMarkdown(chatName)}*` : " (background task)";
    return `🪫 *OpenAI balance is empty* — Gepetel can't reply. First failure: ${fmtWhen(startedAt)}${where}. Top up at ${BILLING_URL}`;
}
export function reminderMessage(startedAt: Date, now: Date, chatCount: number): string {
    return `🪫 Still out of OpenAI credits — ${fmtDuration(now.getTime() - startedAt.getTime())} now. ${chats(chatCount)} affected since ${fmtWhen(startedAt)}.`;
}
export function backMessage(startedAt: Date, now: Date, chatCount: number): string {
    return `✅ OpenAI credits are back — Gepetel is replying again. Outage lasted ${fmtDuration(now.getTime() - startedAt.getTime())}; ${chats(chatCount)} affected.`;
}

async function loadFlag(): Promise<boolean> {
    if (openFlag !== null) return openFlag;
    const doc: any = await CreditOutage.findById(ID, { open: 1 }).lean();
    openFlag = !!doc?.open;
    return openFlag;
}

/** A model call failed. Opens the outage (and alerts) on an out-of-credits
 *  error, or reminds every 12h while it lasts. Anything else is ignored —
 *  an ordinary 429 rate limit included. Never throws. */
export async function failure(err: any, chat?: Chat): Promise<void> {
    try {
        if (!isOutOfCredits(err)) return;
        if (err && typeof err === "object") {
            if (seen.has(err)) return;
            seen.add(err);
        }
        if (!ready()) return;
        const c = chat || chatContext.getStore() || {};
        const chatId = c.id || "";
        const now = new Date();
        openFlag = true;   // a success after this must check Mongo

        // 1. Open it, if nothing is open. Upsert on a fixed _id: when an open
        //    document exists the filter misses, the insert collides, and that
        //    duplicate-key error is the "someone else already opened it" answer.
        let opened: any = null;
        try {
            opened = await CreditOutage.findOneAndUpdate(
                { _id: ID, open: { $ne: true } },
                { $set: { open: true, startedAt: now, endedAt: null, firstChatId: chatId, firstChatName: c.name || "",
                          chatIds: chatId ? [chatId] : [], lastNotifiedAt: now } },
                { upsert: true, new: true }).lean();
        } catch (e: any) {
            if (e?.code !== 11000) throw e;
        }
        if (opened) {
            log(`OpenAI balance empty — outage opened (first failure in ${c.name || chatId || "a background task"}).`);
            await tg.notify(emptyMessage(now, c.name || ""));
            return;
        }

        // 2. Already open: count the chat, then claim a reminder if the last
        //    message about it is 12h old.
        if (chatId) await CreditOutage.updateOne({ _id: ID, open: true }, { $addToSet: { chatIds: chatId } });
        const due: any = await CreditOutage.findOneAndUpdate(
            { _id: ID, open: true, lastNotifiedAt: { $lte: new Date(now.getTime() - REMINDER_MS) } },
            { $set: { lastNotifiedAt: now } },
            { new: true }).lean();
        if (due) {
            log(`Still out of credits after ${fmtDuration(now.getTime() - new Date(due.startedAt).getTime())} — reminder sent.`);
            await tg.notify(reminderMessage(new Date(due.startedAt), now, (due.chatIds || []).length));
        }
    } catch (e: any) {
        console.warn(`[credits] outage bookkeeping failed: ${e?.message || e}`);
    }
}

/** A model call succeeded. Closes an open outage (and says so) — and, while
 *  none is open, costs nothing but a flag check. Never throws. */
export async function success(): Promise<void> {
    if (openFlag === false) return;
    try {
        if (!ready()) return;
        if (!(await loadFlag())) return;
        const now = new Date();
        const closed: any = await CreditOutage.findOneAndUpdate(
            { _id: ID, open: true },
            { $set: { open: false, endedAt: now } },
            { new: true }).lean();
        openFlag = false;
        if (!closed) return;   // somebody else closed it, and sent the message
        const started = new Date(closed.startedAt);
        log(`OpenAI credits back — outage closed after ${fmtDuration(now.getTime() - started.getTime())}.`);
        // Only the winner of the close gets here, so a listener runs once per
        // outage across chats, processes and restarts (GEP-272's catch-up).
        // Started, never awaited: it must not hold up the call that succeeded.
        for (const fn of closedListeners) {
            try { void Promise.resolve(fn()).catch((e: any) => console.error(`[credits] whenClosed listener failed: ${e?.message || e}`)); }
            catch (e: any) { console.error(`[credits] whenClosed listener failed: ${e?.message || e}`); }
        }
        await tg.notify(backMessage(started, now, (closed.chatIds || []).length));
    } catch (e: any) {
        console.warn(`[credits] outage close failed: ${e?.message || e}`);
    }
}

const closedListeners: (() => unknown)[] = [];
/** Run `fn` when an outage closes — on the one caller that won the close, so
 *  once per outage. Not a second "first success" claim: the close is the claim. */
export function whenClosed(fn: () => unknown): void { closedListeners.push(fn); }

/** Is an outage open right now? Read from Mongo (and refreshes the flag);
 *  null when Mongo is not connected, so a caller can tell "no" from "don't know". */
export async function isOpen(): Promise<boolean | null> {
    if (!ready()) return null;
    try {
        const doc: any = await CreditOutage.findById(ID, { open: 1 }).lean();
        openFlag = !!doc?.open;
        return openFlag;
    } catch { return null; }
}

/** Wrap a responses.create so its failures and successes reach the outage. */
export function watch<F extends (...a: any[]) => Promise<any>>(create: F): F {
    return (async (...args: any[]) => {
        let res;
        try {
            res = await create(...args);
        } catch (e) {
            void failure(e);
            throw e;
        }
        void success();
        return res;
    }) as F;
}

/** Tests only: forget the in-process state, as a restart would. */
export function _reset(): void { openFlag = null; }
/** Tests only: drop every whenClosed listener. */
export function _resetListeners(): void { closedListeners.length = 0; }

export default { failure, success, watch, withChat, whenClosed, isOpen, _resetListeners, CreditOutage, emptyMessage, reminderMessage, backMessage, fmtDuration, fmtWhen, REMINDER_MS, _reset };
