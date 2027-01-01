import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { http } from "@google-cloud/functions-framework";
import wa from "./wa.js";
import oai from "./oai.js";
import m from "./mongo.js";
import u from "./util.js";
import tg from "./telegram.js";
import outage from "./creditsOutage.js";
import backlog, { type Item as BacklogItem } from "./creditsBacklog.js";
import mcp from "./mcp.js";
import { sayAndRemember, sayAndArchive, tellCreator } from "./say.js";
import turns from "./turn.js";
import reauth from "./reauth.js";
import getToKnow from "./getToKnow.js";
import device from "./device/routes.js";
import deviceStore from "./device/store.js";
import usermcp from "./usermcp/server.js";
import hub from "./device/hub.js";
import goals from "./goals.js";
import jobs from "./device/jobs.js";
import admin from "./admin.js";
import voice from "./voice.js";
import MODELS from "./models.js";
import readable, { type DocumentRead } from "./readable.js";
import prompts from "./prompts.js";
import vm from "./voiceMinutes.js";
import outbound from "./voiceOutbound.js";
import voiceGrok from "./voiceGrok.js";
import quality from "./voiceQuality.js";
import calls from "./callLog.js";
import type { Step } from "./steps.js";
import { voiceTestPage, TEST_MODELS } from "./voiceTestPage.js";
import memory from "./memory.js";
import groupHistory from "./groupHistory.js";
import callSummary from "./callSummary.js";
import usage from "./llmUsage.js";
import OpenAI from "openai";
import cron, { sendGrowthOpener } from "./cron.js";
import sheetPass from "./sheetPass.js";
import googleRest from "./googleRest.js";
import googleAccount from "./googleAccount.js";
import appleCal, { AppleError } from "./appleCal.js";
import appleDav from "./appleDav.js";
import appleStore from "./appleStore.js";
import applePage from "./applePage.js";
import type { WaGroupEvent, WaHistoryEvent, WaIncomingMessage } from "./watypes.js";

// app
const app = express();
// Every body is JSON with Express's 100 KB default — except the computer's
// model calls, which carry a page snapshot (and sometimes a screenshot) and
// get their own, larger parser on their route (src/device/llm.ts) — and the
// phone's sign-in form, whose own 8 KB parser (src/device/signin.ts) never
// ran while this one read the body first.
// The phone-call webhook (voice.ts) is read raw too: its signature is over the
// exact bytes OpenAI sent.
// 1 MB: a group's shared history comes in parts of tens of KB, and one long
// message can make a part larger than the 100 KB default.
const json = express.json({ limit: "1mb" });
app.use((req, res, next) => req.path === "/device/llm" || req.path.startsWith("/s/") || req.path === "/voice/openai" ? next() : json(req, res, next));

// Container healthcheck. Must answer 200 without auth: the Pi probes this path to
// decide whether a new deploy is healthy or should be rolled back, so it must not
// touch the database or any upstream — it answers for THIS process being alive.
// It does read mongoose's in-process readyState (no I/O): without a database for
// more than the grace period (GEP-69, 120s) this process is not doing its job,
// so it says 503. Within the grace period it stays 200, so a deploy is never
// rolled back because Atlas was slow for a few seconds.
app.get('/api/health', (_req, res) => {
    const db = m.dbStatus();
    const commit = process.env.GIT_SHA || 'unknown';
    if (!db.healthy) return void res.status(503).json({ status: 'db-disconnected', since: db.since, commit });
    res.json({ status: 'ok', commit });
});

// How many recent messages of a chat go to the model each turn. Small on purpose:
// the average archived message is ~50 characters, so 50 of them is under 1k
// tokens — a fixed, knowable cost that cannot grow the way a thread did.
const CONVERSATION_WINDOW = 50;

// After a computer job, the part of the request that's the chat's own: one
// goal, done by the right hand — the browser for the RSVP, the calendar
// connector for the event (the owner, 2026-10-15: "1 task should have been
// executed via desktop, and the 2nd one via mcp"). The job's answer is
// already in the chat; this turn carries on from it.
/** A turn of the chat's own, with no new message from them: after a job, or
 *  once a service is connected — so the request they made goes on instead of
 *  stopping there. Joins a reply already being written. The reply, or "". */
getToKnow.whenLinkUnused(async (chatId, label) => {
    if (turns.hasLiveTurn(chatId)) return;
    await followUpTurn(chatId, `[note] About ${Math.round(getToKnow.LINK_UNUSED_MS / 60000)} minutes ago you sent them a link to connect ${label}, and they haven't used it or written since. Don't mention the link, don't ask them to connect, don't apologise. Do what you CAN for what they wanted without it — the public side of it (a school's calendar on its site, a courier's tracking page, the service's own help) with web search — and tell them what you found, in a few lines. Then ONE easy question that narrows it to them. If nothing useful can be done without it, write nothing: answer with an empty message.`, "link-unused");
});

async function followUpTurn(chatId: string, note: string, what: string): Promise<string> {
    // A reply is already being written for this chat (they wrote meanwhile):
    // the note joins it. Starting a turn here would replace that one, and the
    // message it was answering would get no reply.
    if (turns.offerToTurn(chatId, note, true)) {
        console.log(`${what} in ${chatId}: folded into the reply being written.`);
        await m.logInteraction({ chatId, groupName: "", isGroup: false, author: "(gepetel)", incoming: `(${what})`, action: "folded-into-reply", reply: "" });
        return "(folded)";
    }
    // Nobody named: the long messages of whoever wrote last come in full.
    const history = await m.getRecentMessages(chatId, CONVERSATION_WINDOW, { answering: [] });
    const author = [...history].reverse().find(x => x.from && x.from !== "Gepetel")?.from || "";
    // The open goal goes with it: the turn serves what they asked, not just
    // the event (a connection made, a job done).
    const goal = await goals.getGoal(chatId).catch(() => null);
    const withGoal = goal ? `${note}\n${goals.goalNote(goal)}` : note;
    const reply = await turns.withTurn(chatId, async turn =>
        oai.generateReply(author, withGoal, history, u.inferTimezone([chatId]), chatId, await m.getGroupsByParticipant(chatId), null, turn));
    console.log(`${what} in ${chatId}: ${reply.answer.slice(0, 200)}`);
    try { if (reply.answer.trim()) await sayAndRemember(chatId, reply.answer); }
    finally { turns.delivered(chatId); }
    await m.logInteraction({ chatId, groupName: "", isGroup: false, author: "(gepetel)", incoming: `(${what})`, action: what, reply: reply.answer });
    if (reply.answer.trim()) await afterReply(chatId, "", reply.waits || "", reply.answer, true);
    return reply.answer.trim();
}

// ── Catch-up after an out-of-credits outage (GEP-272) ───────────────────────
// What creditsBacklog.catchUpTurn needs from the app. A 1:1 turn is modelled on
// followUpTurn but may stay silent (they may have said "never mind") and does
// not spend their daily allowance — the delay was ours. A group turn goes
// through the live generator with mentioned=true, exactly like a mention.
const catchUpDeps: import("./creditsBacklog.js").TurnDeps = {
    leftGroup: chatId => m.botLeftGroup(chatId),
    timezone: async (chatId, isGroup) => isGroup
        ? u.groupZone({ participants: (await m.getGroupMetadata(chatId).catch(() => null) as any)?.participants || [], location: ((await m.getGroupByChatId(chatId).catch(() => null)) as any)?.location }).timezone
        : u.inferTimezone([chatId]),
    generate: async (chatId, isGroup, note, items) => {
        const history = await m.getRecentMessages(chatId, CONVERSATION_WINDOW, { answering: items.map(i => i.author) });
        if (!isGroup) {
            const author = [...items].reverse().find(i => i.author)?.author || [...history].reverse().find(x => x.from && x.from !== "Gepetel")?.from || "";
            return outage.withChat({ id: chatId, name: author || chatId }, async () => turns.withTurn(chatId, async turn =>
                oai.generateReply(author, note, history, u.inferTimezone([chatId]), chatId, await m.getGroupsByParticipant(chatId), null, turn)));
        }
        const meta: any = await m.getGroupMetadata(chatId);
        const stored: any = await m.getGroupByChatId(chatId).catch(() => null);
        const participants = meta.participants || [];
        const zone = u.groupZone({ participants, location: stored?.location });
        const name = String(stored?.name || "");
        const authorPhone = [...items].reverse().find(i => i.authorPhone)?.authorPhone || "";
        const turn = turns.beginTurn(chatId);
        try {
            const r = await outage.withChat({ id: chatId, name }, () =>
                oai.generateGroupReply(chatId, name, meta.numberOfParticipants || participants.length, history, note, 0, true, zone, authorPhone, turn, "", backlog.askersOf(items)));
            return { answer: r.answer, leftGroup: r.leftGroup || turn.leftGroup };
        } catch (e) {
            turns.closeTurn(turn);
            turns.delivered(chatId);
            throw e;
        }
    },
    // A quoted send that did not go out returns false before anything that
    // follows a reply, so the unquoted retry (creditsBacklog.sendTied) is not
    // counted twice and the turn stays open for it (GEP-284). An unquoted send
    // is followed through as it always was.
    canQuote: () => wa.supportsQuotes(),
    send: async (chatId, isGroup, answer, quotedId) => {
        let ok = false;
        try { ok = await sayAndRemember(chatId, answer, { answer: true, ...(quotedId ? { quotedId } : {}) }); }
        finally { if (!quotedId) turns.delivered(chatId); }
        if (quotedId && !ok) return false;
        if (quotedId) turns.delivered(chatId);
        if (isGroup) {
            await m.markGroupReplied(chatId, answer);
            await m.incrementDailyReplyCount(chatId);
        } else {
            void afterReply(chatId, "", "", answer, true).catch(e => console.error(`goal after catch-up in ${chatId}:`, e?.message || e));
        }
        return ok;
    },
    log: async (chatId, isGroup, action, reply, items) => {
        if (!action.startsWith("catch-up-after-")) turns.delivered(chatId);
        const groupName = isGroup ? String(((await m.getGroupByChatId(chatId).catch(() => null)) as any)?.name || "") : "";
        await m.logInteraction({ chatId, groupName, isGroup, author: "(gepetel)", incoming: `(catch-up: ${items.length} item(s))`, action, reply });
    },
};

const catchUpRunner: import("./creditsBacklog.js").RunnerDeps = {
    turn: (chatId, isGroup, items) => backlog.catchUpTurn(chatId, isGroup, items, catchUpDeps),
    // A chat with a turn open is waited for, never folded into: only a
    // message's own turn handles caught-up items (creditsBacklog.takeChat).
    isLive: chatId => turns.hasLiveTurn(chatId),
    limitReached: async chatId => (await m.checkDailyLimit(chatId)).limitReached,
    onLimit: async chatId => {
        const groupName = String(((await m.getGroupByChatId(chatId).catch(() => null)) as any)?.name || "");
        await m.logInteraction({ chatId, groupName, isGroup: true, author: "(gepetel)", incoming: "(catch-up)", action: "silent:catch-up-daily-limit", reply: "" });
    },
};
/** Run the catch-up: each chat an outage left something in, once, one at a time. */
function runCatchUp() { return backlog.runCatchUp(catchUpRunner); }
// On the one close of an outage (creditsOutage.ts) — not a second claim.
outage.whenClosed(() => runCatchUp());

/** A reply that only promises ("I'll check your calendar"): checked even
 *  with no goal open, so a request that stopped halfway is noticed. */
const PROMISE = /\b(i'll|i will|let me|i'm going to|going to check|on it|o să|o sa|voi |mă uit|ma uit|verific|caut acum|revin)\b/i;

/** After a 1:1 reply: keep the goal while something's awaited; else check it
 *  and, if it isn't met, carry on — at most goals.MAX_CONTINUES turns, and
 *  never twice for the same thing missing (a loop). */
async function afterReply(chatId: string, asked: string, waits: string, answer: string, followUp = false): Promise<void> {
    // Something still on its way is a wait too: a job on their computer that
    // hasn't answered (it may be asking them something — three "carrying on"
    // turns went out while TripIt waited for their sign-in, 2026-10-16), or a
    // question this reply just asked them.
    // Those only keep a goal already open; a login link or a job just
    // started opens one.
    if (waits) { await goals.keepGoal(chatId, followUp ? "" : asked, waits); console.log(`goal in ${chatId}: waiting for ${waits}`); return; }
    if (await goals.getGoal(chatId)) {
        const open = await jobs.openJobs(chatId).catch(() => [] as any[]);
        const still = open.length ? "their computer" : /\?\s*$/.test(answer.trim()) ? "their answer" : "";
        if (still) { await goals.keepGoal(chatId, "", still); console.log(`goal in ${chatId}: waiting for ${still}`); return; }
    }
    let goal = await goals.getGoal(chatId);
    if (!goal && !followUp && asked && PROMISE.test(answer) && !/\?\s*$/.test(answer.trim())) {
        await goals.keepGoal(chatId, asked, "");
        goal = await goals.getGoal(chatId);
    }
    if (!goal) return;
    const v = await oai.goalCheck(goal.asked, [answer]).catch(() => null);
    if (!v) return;
    if (v.achieved) { await goals.closeGoal(chatId); console.log(`goal in ${chatId}: met`); return; }
    if (!(await goals.spendContinue(chatId, v.missing))) {
        console.log(`goal in ${chatId}: not met (${v.missing}) — stopping (bound or loop)`);
        await goals.closeGoal(chatId);
        return;
    }
    console.log(`goal in ${chatId}: not met (${v.missing}) — carrying on`);
    await followUpTurn(chatId, `[Not finished yet — still missing: ${v.missing}. Do the next step now, with your tools; don't just say you will.]`, "goal-continue");
}

hub.hooks.jobDone = async (chatId: string, then: string, kind: string) => {
    // A failed job: the rest of the request usually leaned on it (the RSVP
    // that didn't go through, then a calendar event for it). Doing it anyway,
    // silently, was wrong; the model says what it will do instead.
    const note = kind === "failed"
        ? `[Your computer could not finish — its answer is the message just above. The rest of their request was: ${then}. Don't do that silently: say in a line or two what you'll do instead (or ask), and only do it now if it plainly doesn't depend on what failed. Don't start the same browse again.]`
        : `[Your computer has finished — its answer is the message just above. Now do what was left of their request yourself, with your own tools: ${then}. Don't start the same browse again.]`;
    await followUpTurn(chatId, note, kind === "failed" ? "after-job-failed" : "after-job");
};

// A job answered (no then step): an open goal is checked against its answer
// — met, it closes; not, the chat does the next step (the ski trip's TripIt
// job answered while the goal waited for it, 2026-10-16).
hub.hooks.jobEnded = async (chatId: string, answer: string, kind: string) => {
    const goal = await goals.getGoal(chatId);
    if (!goal) return;
    const v = await oai.goalCheck(goal.asked, [answer]).catch(() => null);
    if (!v) return;
    if (v.achieved) { await goals.closeGoal(chatId); console.log(`goal in ${chatId}: met by the job's answer`); return; }
    if (!(await goals.spendContinue(chatId, v.missing))) { await goals.closeGoal(chatId); console.log(`goal in ${chatId}: not met after the job (${v.missing}) — stopping`); return; }
    console.log(`goal in ${chatId}: not met after the job (${v.missing}) — carrying on`);
    await followUpTurn(chatId, `[Your computer has ${kind === "failed" ? "stopped without finishing" : "answered"} — its message is just above. Still missing for what they asked: ${v.missing}. Do the next step now, with your tools; don't repeat what the computer said.]`, "goal-continue");
};

/** Login links already used, a while: loaded again (a second tap, a reload),
 *  the page says it's connected rather than "expired" — that made the chat
 *  tear down a connection that had just worked (2026-10-16). */
const connectedLinks = new Map<string, { label: string; at: number }>();

// Sending as Gepetel — tagging, archiving, opening the follow-up window — lives in
// say.ts so the tool side (oai.ts) can speak too.

// `loggedAs` is what the admin log shows instead of the raw text — used to mark a
// voice note, whose transcription is otherwise indistinguishable from something
// typed. The model still receives `text`; only the review log differs.
/** The same for a message that comes in another way (the admin page's test message). */
function processIncomingMessage(...a: Parameters<typeof processIncoming>) {
    return usage.inChat(a[0], () => processIncoming(...a));
}
async function processIncoming(chatId: string, text: string, author: string, groupName: string | undefined, messageId: string, authorPhone: string = "", loggedAs: string = "", repliedToBot: boolean = false, quotedId: string = "", authorLid: string = "", ownText?: string, quoted: Awaited<ReturnType<typeof m.getArchivedMessage>> = null) {
    const quotedText = quoted?.text || "";
    const incoming = loggedAs || text;
    turns.heard(chatId);
    text = u.normalizeMentions(text);
    console.log(`Message from ${author}: ${text}`);
    const isGroupMessage = u.isGroupChatId(chatId);
    // Quoting one of his messages is addressing him, however long ago he said it
    // (repliedToBot). His name counts only in the sender's own words, not in
    // the quote folded into `text` (GEP-270); without a quote they are the same.
    const { byName, mentioned } = u.addressing({ isGroup: isGroupMessage, ownText: ownText ?? text, repliedToBot });

    // Track when this group is active (UTC hour histogram) for timing unprompted messages.
    await m.recordActivity(chatId);

    // They wrote: a nudge he sent earlier got an answer. That is what allows the
    // NEXT one ever to be sent — an unanswered one blocks the chat for good.
    //
    // ...and whatever he sent on his own in the last few hours was heard: the
    // one count that every unprompted sender answers to (attention.ts).
    if (!isGroupMessage) void (await import("./attention.js")).noteHeard(chatId);
    //
    // Whether it was an ANSWER is a separate question, and it sets how soon he
    // may do it again: any message at all used to count, so someone who asked
    // him things and never once answered a "how did it go?" kept getting them.
    if (!isGroupMessage) {
        try {
            const open = await m.openFollowUp(chatId);
            if (open) {
                const aboutIt = await oai.answersFollowUp(open.question, text);
                const settled = await m.settleFollowUp(chatId, aboutIt);
                if (settled && !aboutIt) console.log(`Follow-up in ${chatId} went unanswered (${settled.ignored} in a row): none before ${settled.holdUntil.toISOString().slice(0, 10)}.`);
            }
        } catch (e) { await m.clearFollowUp(chatId).catch(() => {}); }
    }

    // Reading the room for a reaction to his last unprompted post. Never blocks or
    // breaks the reply flow.
    if (isGroupMessage) {
        try {
            const watched = await m.noteWatchedMessage(chatId, author, text);
            if (watched && await oai.detectPushback(watched.post, watched.messages)) {
                const until = await m.startUnpromptedCooldown(chatId);
                console.log(`Unprompted pushback in ${chatId}: no unprompted posts until ${until.toISOString()}.`);
            }
        } catch (e) { console.error("pushback check failed:", e); }
    }

    // "Stop" in a private chat while the computer is working on something:
    // stopped here, at once — not left to the model, which once answered
    // "Stopped" without stopping anything (2026-10-14).
    if (!isGroupMessage) {
        const { STOP_WORDS, stopOpenWork } = await import("./device/mcp.js");
        if (STOP_WORDS.test(text)) {
            const stopped = await stopOpenWork(chatId).catch((e: any) => { console.error("stop failed:", e?.message || e); return [] as string[]; });
            if (stopped.length) {
                const ro = u.replyLanguage({ text, chatId }) === "Romanian";
                await sayAndRemember(chatId, ro ? "🖥️ Gata, am oprit. Nu s-a trimis și nu s-a schimbat nimic." : "🖥️ Stopped. Nothing was sent or changed.");
                await m.logInteraction({ chatId, groupName, isGroup: false, author, incoming, action: "stopped-computer-work", reply: "" });
                return;
            }
        }
    }

    // Is a reply for this chat already being written? Then this message belongs
    // IN that reply, not in a second one racing it. The turn folds it into its
    // next model round, so the answer accounts for it — which is what a person
    // does when you add something while they are mid-sentence.
    //
    // Only what the model has not already seen: the archive it reads from was
    // written before this line arrived.
    if (turns.offerToTurn(chatId, `${author}: ${text}`, mentioned, quotedId, { author, phone: authorPhone, lid: authorLid })) {
        console.log(`Message from ${author} folded into the reply already being written for ${chatId}.`);
        // He is plainly awake for it — it is going into the answer — so the read
        // receipt is honest here.
        try { await wa.markAsRead(messageId); } catch (e) { /* non-critical */ }
        await m.logInteraction({ chatId, groupName, isGroup: isGroupMessage, author, incoming, action: "folded-into-reply", reply: "" });
        return;
    }

    // Count this towards the private hello, regardless of whether we end up
    // replying (gate/daily-limit may stop us below): his name, or a quote of an
    // answer he gave, not of a reminder or anything else he posted on his own
    // (util.countsForHello). If it crosses the threshold, and isn't annoyed with
    // him, he writes to them once. Failures here never block the group reply.
    if (isGroupMessage && mentioned && authorPhone && !u.countsForHello({ byName, quotesHim: repliedToBot, quotedAnswer: !!quoted?.answer })) {
        console.log(`Private hello: a quote in ${chatId} not counted, the quoted post isn't marked as an answer.`);
    } else if (isGroupMessage && mentioned && authorPhone) {
        try {
            const { claimedNudge, nudgeNumber } = await m.recordUserMention(authorPhone, async () => {
                const annoyed = await oai.annoyedWithHim(ownText ?? text, quoted);
                if (annoyed !== "no") console.log(`Private hello: held back in ${chatId}, ${annoyed === "yes" ? "the message is annoyed with him" : "the check gave no clear answer"}.`);
                return annoyed === "no";
            });
            if (claimedNudge) await sendGrowthOpener(authorPhone, author, nudgeNumber);
        } catch (e) { console.error("growth opener failed:", e); }
    }

    // Mark the incoming message as read first (we've seen it).
    let shouldReply = true;          // 1:1 and explicit mentions always reply
    let numUnsentMessages = 0;
    let participants: any[] = [];

    let silentReason = "not-mentioned";
    if (isGroupMessage) {
        const meta = await m.getGroupMetadata(chatId);
        numUnsentMessages = meta.numUnsentMessages;
        participants = meta.participants || [];
        

        const gate = u.replyGateDecision({
            isGroupMessage,
            mentioned,
            gapMs: Date.now() - new Date(meta.lastReplyAt || 0).getTime(),
            askedOnly: u.isAskedOnly(meta.askedOnlyUntil),
        });

        // Read receipts are honest now: a message he is asleep for is never
        // looked at — no gatekeeper, no model — so it is not marked read. Mentions
        // and follow-up-window messages are actually read (by the gatekeeper at
        // least), and a 1:1 always is.
        if (gate.decision !== "silent") {
            try { await wa.markAsRead(messageId); } catch (e) { /* non-critical */ }
        }

        // He has been doing a lot of the talking. Past that point only his
        // name wakes him, or the answer to something he asked — not the next
        // message in the window. Up to a second limit the gatekeeper decides on
        // a quote of his line (GEP-411), and, held to requests, on a message
        // that could be asking him something. Decided here, by count, because
        // "don't overdo it" in a prompt is what produced nine replies in four
        // minutes in a family group that then asked him to stop.
        let brake: ReturnType<typeof u.brakeDecision> = "off", lines = 0;
        if (gate.decision !== "silent" && !byName) {
            lines = await m.countHisRecentLines(chatId, new Date(Date.now() - u.BURST_WINDOW_MS)).catch(() => 0);
            if (u.overTalking(lines)) {
                const recent = await m.getRecentMessages(chatId, 10).catch(() => [] as { from: string; text: string }[]);
                let spared = u.answersHisQuestion(recent, author);
                if (!spared) {
                    // All of those lines to one person still talking to him, nobody
                    // else in between, is a conversation, not over-talking (GEP-246).
                    // Not braking hands the message to the gate below; it doesn't
                    // force a reply.
                    const since = new Date(Date.now() - u.BURST_WINDOW_MS);
                    const window = await m.getMessagesSince(chatId, since).catch(() => ({ messages: [] as { from: string; text: string; at?: Date }[], complete: false }));
                    const msgs = window.messages;
                    if (!msgs.length || msgs[msgs.length - 1].text !== text) msgs.push({ from: author, text, at: new Date() });
                    if (window.complete && u.oneOnOne(msgs, author, since)) {
                        spared = true;
                        console.log(`Reply gate: ${lines} lines of his, all to ${author} one-on-one — not braking.`);
                    }
                }
                brake = u.brakeDecision({ lines, byName, quotesHim: repliedToBot, spared, open: u.openToHim(ownText ?? text, !!quotedId) });
                if (brake === "silent") console.log(`Reply gate: ${lines} lines of his in the last ${u.BURST_WINDOW_MS / 60000} min — ${repliedToBot ? `a quote of him dropped, the limit for those is ${u.BURST_HARD_LIMIT}` : "only his name wakes him now"}.`);
            }
        }

        if (brake === "silent") {
            shouldReply = false;
            silentReason = "talked-enough";
        } else if (brake === "gatekeeper") {
            // Judged against the line it quotes, which may not be his last.
            const recent = await m.getRecentMessages(chatId, 10, { answering: [author], currentId: messageId }).catch(() => []);
            shouldReply = await oai.shouldRespondToGroup(u.gateConversationQuoting(recent, author, ownText ?? text, quotedText), quotedText);
            console.log(`Reply gate: ${lines} lines of his in the last ${u.BURST_WINDOW_MS / 60000} min, and a quote of him — gatekeeper says ${shouldReply ? "yes" : "no"}.`);
            silentReason = "gate-no";
        } else if (brake === "strict") {
            const recent = await m.getRecentMessages(chatId, 10).catch(() => [] as { from: string; text: string }[]);
            if (!recent.length || recent[recent.length - 1].text !== text) recent.push({ from: author, text });
            shouldReply = await oai.shouldRespondToGroup(u.gateConversation(recent), meta.lastReplyText || "", true);
            console.log(`Reply gate: ${lines} lines of his in the last ${u.BURST_WINDOW_MS / 60000} min, no name or quote — asked something? gatekeeper says ${shouldReply ? "yes" : "no"}.`);
            silentReason = "gate-no";
        } else if (gate.consultGatekeeper) {
            // Only when Gepetel spoke recently: is this new message a genuine
            // follow-up to HIS last line? Both sides of the recent conversation,
            // from the archive (which already ends with this message) — the
            // unread cache alone held only the new line, and the gatekeeper then
            // couldn't see what he had asked or whom he was talking to.
            const recent = await m.getRecentMessages(chatId, 10).catch(() => [] as { from: string; text: string }[]);
            if (!recent.length || recent[recent.length - 1].text !== text) recent.push({ from: author, text });
            if (u.answersHisQuestion(recent, author)) {
                shouldReply = true;
                console.log("Reply gate: answers his question");
            } else {
                shouldReply = await oai.shouldRespondToGroup(u.gateConversation(recent), meta.lastReplyText || "");
                console.log(`Reply gate (follow-up?): ${shouldReply ? "yes" : "no"}`);
            }
            silentReason = "gate-no";
        } else {
            shouldReply = gate.decision === "reply";
            silentReason = gate.reason;
        }
    }

    if (!shouldReply) {
        // Quiet mode: just cache the message. We do NOT ingest anything into the
        // OpenAI conversation now — that's deferred until Gepetel actually wakes up,
        // at which point generateGroupReply pulls the cached (un-ingested) messages
        // into the thread and continues from there.
        console.log("Staying quiet, caching message.");
        await m.saveMessage(chatId, author, text);
        await m.logInteraction({ chatId, groupName, isGroup: isGroupMessage, author, incoming, action: `silent:${silentReason}`, reply: "" });
        return;
    }

    // 1:1 abuse gate. Groups are capped by dailyReplyLimit; a DM had no ceiling at
    // all, so one person could use Gepetel as an unlimited free assistant. The
    // caps are generous enough that an ordinary conversation never meets them.
    // Not for the owner (CREATOR_PHONE) or a number in DM_UNLIMITED: testing
    // Gepetel's computer work from the phone is many short messages a day
    // (the owner was cut off mid-test, 2026-10-14).
    if (!isGroupMessage && !u.dmUnlimited(chatId)) {
        const quota = await m.claimDmMessage(chatId);
        if (!quota.allowed) {
            if (quota.shouldTell) {
                await sayAndRemember(chatId, u.dmLimitMessage(u.inferLanguage([chatId]), quota.reason === "burst"));
            }
            await m.logInteraction({ chatId, groupName, isGroup: false, author, incoming, action: `silent:dm-limit-${quota.reason}`, reply: "" });
            return;
        }
    }

    // Daily reply limit (group chats only). Two warnings are sent once the limit
    // is hit; after that the bot goes completely silent until the UTC day resets.
    if (isGroupMessage) {
        const limitStatus = await m.checkDailyLimit(chatId);
        if (limitStatus.limitReached) {
            // Asked of him and not answered: written down, to be done once the
            // limit is raised (GEP-374). Before the notice, which takes seconds
            // to write — the limit can be raised meanwhile. record never throws.
            if (mentioned) await backlog.record(chatId, true, [{ author, authorPhone, authorLid, messageId, text: incoming, at: new Date(), reason: "limit" }]);
            // Atomically claim a warning slot so we never exceed two warnings,
            // even if several messages arrive concurrently after the limit hits.
            if (await m.claimDailyLimitWarning(chatId)) {
                const members = u.stripBot(participants);
                const lately = await m.getRecentMessages(chatId, 12).catch(() => [] as { from: string; text: string }[]);
                const limitMsg = await oai.generateDailyLimitMessage(
                    u.inferLanguage(members),
                    (await m.groupZoneOf(chatId)).timezone,
                    lately.filter(x => x.from !== "Gepetel").slice(-6).map(x => x.text),
                );
                if (limitMsg.answer) {
                    await sayAndRemember(chatId, limitMsg.answer);
                    await m.markGroupReplied(chatId, limitMsg.answer);
                }
                await m.logInteraction({ chatId, groupName, isGroup: true, author, incoming, action: "silent:daily-limit", reply: limitMsg.answer });
            } else {
                await m.logInteraction({ chatId, groupName, isGroup: true, author, incoming, action: "silent:daily-limit", reply: "" });
            }
            return;
        }
    }

    // We've decided to reply — now show the "typing…" indicator. The message id
    // goes along because wa-gateway types in reply to a message (Meta's model);
    // whapi ignores it and types into the chat.
    await wa.sendTypingIndicator(chatId, messageId);

    // The group's zone (util.groupZone: where the chat said it is, else the
    // members' numbers — the webhook's fresh roster); 1:1: the user's own
    // number, which is the chatId.
    const groupZone = isGroupMessage
        ? u.groupZone({ participants, location: ((await m.getGroupByChatId(chatId).catch(() => null)) as any)?.location })
        : null;
    const timezone = groupZone ? groupZone.timezone : u.inferTimezone([chatId]);

    let reply!: {answer: string; responseId: string; waits?: string; leftGroup?: boolean; consumedMessages?: {from: string; text: string; timestamp?: Date}[]};
    const {numberOfParticipants, name: storedGroupName} = await m.newMessage(chatId, author, text, wa.getGroupInfo, groupName);
    // wa-gateway sends no subject (chatName is ""), so without this every group
    // reply was told the group has no name (GEP-240). A chatName that came with
    // the message (whapi) still wins; the stored one is read after newMessage's
    // refresh, so a group named since he joined is right on the next message.
    if (isGroupMessage && !groupName) groupName = storedGroupName || groupName;
    // If they are asking about something said out loud, it becomes words before
    // the history is read — otherwise this reply sees "a voice message" and
    // says exactly that.
    await catchUpOnVoiceIfAsked(chatId, text, quotedId);
    // A reply of his is still going out (typing, short messages one after
    // another): finish saying it, then read this — the way a person does. And
    // if, meanwhile, another reply started for this chat, this joins it.
    if (!isGroupMessage) {
        await turns.settled(chatId);
        if (turns.offerToTurn(chatId, `${author}: ${text}`, mentioned, quotedId)) {
            console.log(`Message from ${author} folded into the reply already being written for ${chatId}.`);
            await m.logInteraction({ chatId, groupName, isGroup: false, author, incoming, action: "folded-into-reply", reply: "" });
            return;
        }
    }
    // The last N messages, both sides, re-sent each turn. This replaces the old
    // previous_response_id chain, which grew without limit and re-billed the
    // entire history every message.
    // Long messages in full where this reply is about them (GEP-308).
    const history = await m.getRecentMessages(chatId, CONVERSATION_WINDOW, { answering: [author], currentId: messageId, quotedId });
    // From here until the answer is in hand, this chat has a live turn: anything
    // that arrives joins this reply rather than starting another.
    const turn = turns.beginTurn(chatId);
    if (quotedId) turn.quotedIds.push(quotedId);
    // What had gone out to this chat before the turn, and whether "On it…" did
    // during it: that line promises an answer, it isn't one.
    const sentBefore = turns.sentCount(chatId);
    let acked = 0;
    // Requests this chat made of him while the balance was empty (GEP-272) or
    // its daily limit was reached (GEP-374):
    // this reply takes them and answers them too, so no separate catch-up
    // turn runs here. Only when a reply really is being written — a group
    // message the gate keeps silent claims nothing. hasPending is the
    // in-process hint; a chat with nothing pending never touches Mongo.
    if (backlog.hasPending.has(chatId)) {
        const caught = await backlog.claim(chatId).catch((e: any) => { console.error(`catch-up claim failed in ${chatId}: ${e?.message || e}`); return [] as BacklogItem[]; });
        if (caught.length && turns.offerToTurn(chatId, backlog.catchUpNote(caught, timezone, { live: true }), true)) turn.caughtUp = caught;
    }
    // A reply that takes a while (looking through mail, a calendar, starting
    // a job): "on it" after 15 s, and the typing shown again — the owner sat
    // through 2 minutes of nothing and wrote "well?" (2026-10-15). 1:1 only.
    let ackTimer: NodeJS.Timeout | null = null, typingTimer: NodeJS.Timeout | null = null;
    if (!isGroupMessage) {
        // Only when the wait is HIS. Fifteen seconds also pass when he is
        // holding the answer because they are still typing, and then "Mă
        // ocup…" was followed by a question back, or by a thumbs-up: an
        // announcement of work in front of no work. While they are typing or
        // have just written, it waits its turn once more and then gives up.
        const ack = (again: boolean) => {
            if (turns.typingState(chatId) || turns.heardSince(chatId, Date.now() - 12_000)) {
                ackTimer = again ? setTimeout(() => ack(false), 15_000) : null;
                return;
            }
            const ro = u.replyLanguage({ text: u.ownWords(text), chatId }) === "Romanian";
            void sayAndRemember(chatId, ro ? "Mă ocup…" : "On it…").then(ok => { if (ok) acked++; }).catch(() => {});
        };
        ackTimer = setTimeout(() => ack(true), 15_000);
        typingTimer = setInterval(() => { void wa.sendTypingIndicator(chatId, messageId).catch(() => {}); }, 20_000);
    }
    const stopWaiting = () => { if (ackTimer) clearTimeout(ackTimer); if (typingTimer) clearInterval(typingTimer); ackTimer = typingTimer = null; };
    // The chat this turn is for, so an empty balance surfacing inside the
    // model client can name it in the operator's alert (creditsOutage.ts).
    const outageChat = { id: chatId, name: isGroupMessage ? (groupName || "") : (author || chatId) };
    try { await outage.withChat(outageChat, async () => {
        if (isGroupMessage) {
            reply = await oai.generateGroupReply(chatId, groupName || '', numberOfParticipants, history, `${author}: ${text}`, numUnsentMessages, mentioned, groupZone!, authorPhone, turn, authorLid, [{ author, phone: authorPhone, lid: authorLid }]);
        } else {
            const userGroups = await m.getGroupsByParticipant(chatId);
            // If Gepetel opened this chat himself, this is a reply inside that
            // warm-up: it says how far along it is, and whether this is the one
            // message where the ask may surface. Null for every ordinary DM.
            const outreach = await m.noteOutreachReply(chatId).catch(() => null);
            if (outreach) console.log(`Growth warm-up with ${chatId}: reply ${outreach.replies}${outreach.mayAsk ? " — the ask may come up now" : ""}.`);
            // A chat that has become a conversation is easier out loud: he may
            // offer, once in a while, to carry on by phone (callOfferNote).
            const offer = outreach ? "" : await callOfferNote(chatId, timezone).catch(() => "");
            reply = await oai.generateReply(author, text, history, timezone, chatId, userGroups, outreach, turn, offer);
            // Only counted as made if he actually made it: the note leaves him
            // free to skip it (they asked for a text to copy), and a skipped
            // offer should not use up the next two weeks.
            if (offer && reply.answer.replace(/\D/g, "").includes(u.phoneDigits(callNumber()))) {
                await (await import("./attention.js")).default.noteCallOffer(chatId).catch(() => {});
                console.log(`Offered ${chatId} a call.`);
            }
        }
    }); } catch (err: any) {
        stopWaiting();
        // The generator closes its own turn when it finishes; if it threw, it did
        // not get that far. Leaving one open would make the chat swallow every
        // later message into a reply that is never coming.
        const { unused, mergedAddressed } = turns.closeTurn(turn);
        turns.delivered(chatId);
        if (unused.length) console.warn(`Generation failed with ${unused.length} folded-in message(s) unanswered in ${chatId}.`);
        const caughtUp = (turn.caughtUp || []) as BacklogItem[];
        // An empty OpenAI balance breaks every single reply until a human tops it
        // up. Going quiet would look exactly like Gepetel choosing not to speak —
        // in a 1:1, where he always answers, that reads as "the bot is dead".
        // So say it out loud, once a day per chat, and let people nudge the owner.
        if (!u.isOutOfCredits(err)) {
            // A 1:1 always gets an answer — never "On it…" and then silence.
            if (!isGroupMessage) {
                const ro = u.conversationLanguage([text], chatId) === "Romanian";
                await sayAndRemember(chatId, ro ? "Ceva n-a mers la mine — întreabă-mă din nou peste un minut." : "Something went wrong on my side — ask me again in a minute.").catch(() => {});
            }
            // Never a retry loop: requests carried into this turn go with it.
            if (caughtUp.length) console.error(`catch-up in ${chatId}: the reply they were folded into failed — ${caughtUp.length} item(s) dropped.`);
            throw err;
        }
        // Tell the owner on Telegram (once per outage, then every 12h). Usually
        // the model client has already reported this very error; that is a no-op.
        void outage.failure(err, outageChat);
        if (await m.claimCreditsNotice(chatId)) {
            await sayAndRemember(chatId, u.outOfCreditsMessage(), { openWindow: false, archiveNote: u.OUT_OF_CREDITS_NOTE });
        }
        // Deliberately no markGroupReplied: he hasn't actually said anything, and
        // opening the continuation window would just fail the same way 5 minutes on.
        await m.logInteraction({ chatId, groupName, isGroup: isGroupMessage, author, incoming, action: "out-of-credits", reply: "" });
        // Written down, to be answered once credits are back (GEP-272): this
        // message if it was addressed to him, and every addressed line the turn
        // had folded in. All of merged, not only what was still unpulled — a
        // line the failed call had already read was not answered either.
        // Requests carried over from an earlier outage, or from a reached daily
        // limit, go back as well.
        if (caughtUp.length) await backlog.requeue(chatId, isGroupMessage, caughtUp);
        const missed: BacklogItem[] = backlog.shouldRecord({ isGroup: isGroupMessage, mentioned, outOfCredits: true })
            ? [{ author, authorPhone: authorPhone || (isGroupMessage ? "" : chatId), authorLid, messageId, text: incoming, at: new Date() }] : [];
        missed.push(...backlog.itemsFromLines(mergedAddressed));
        if (missed.length) await backlog.record(chatId, isGroupMessage, missed);
        return;
    }
    stopWaiting();
    if (turn.caughtUp?.length) console.log(`catch-up folded into live reply in ${chatId}: ${turn.caughtUp.length} item(s)`);
    // He left this group on request (leave_group, GEP-198): the goodbye has
    // gone out and botPresent is false. Nothing more — no answer, no reaction,
    // no reply count: any successful send here would flip botPresent back to
    // true (say.ts confirmBotPresent) and undo the leave.
    if (isGroupMessage && (reply.leftGroup || turn.leftGroup)) {
        console.log(`Left ${chatId}: nothing more is sent there this turn.`);
        await m.logInteraction({ chatId, groupName, isGroup: true, author, incoming, action: "left-group", reply: "" });
        turns.delivered(chatId);
        return;
    }
    // A "— via @Name" the model wrote itself goes before anything reads the
    // answer, so what is sent, archived, counted and logged is one text (GEP-296).
    if (isGroupMessage) reply.answer = u.groupAnswer(reply.answer);
    // In groups Gepetel may still decide there's nothing to add; in a 1:1 he always replies.
    if (isGroupMessage && reply.answer.toLowerCase().includes("no answer")) {
        console.log("No reply generated.");
        await m.logInteraction({ chatId, groupName, isGroup: isGroupMessage, author, incoming, action: "silent:no-answer", reply: "" });
    } else {
        console.log(`Reply: ${reply.answer}`);
        // A lone emoji is an ack: put it on their message, the way a person
        // would, and remember it as that rather than as a line he said.
        const emoji = u.reactionOnly(reply.answer);
        const reacted = !!emoji && !!messageId && await wa.reactToMessage(messageId, emoji, chatId).catch(() => false);
        if (reacted) {
            try { await m.archiveSent(chatId, true, `[reacted ${emoji} to ${author || "their"} message]`); } catch (e) { /* non-critical */ }
        } else {
            // Not the same emoji as in the last thing he said (util.dropRepeatedEmoji).
            const hisLast = [...history].reverse().find(h => h.from === "Gepetel" && !/^\[(reacted|poll|generated image|edited image|file posted again)\b/.test(h.text))?.text || "";
            reply.answer = u.dropRepeatedEmoji(reply.answer, hisLast);
            // Nothing left to say, as after a picture (GEP-397): nothing is sent.
            // When nothing else went out this turn, they are left without a reply.
            if (reply.answer.trim()) await sayAndRemember(chatId, reply.answer, { answer: true });
            else if (!isGroupMessage && turns.sentCount(chatId) - acked <= sentBefore) console.error(`Empty answer in ${chatId} and nothing else sent this turn: they got no reply.`);
        }
        if (isGroupMessage) {
            await m.markGroupReplied(chatId, reply.answer);
            // A reaction is not a message: it puts nothing in front of the
            // group, so it does not spend one of the day's replies.
            if (!reacted) await m.incrementDailyReplyCount(chatId);
        }
        await m.logInteraction({ chatId, groupName, isGroup: isGroupMessage, author, incoming, action: "replied", reply: reply.answer });
        // A 1:1 request carried to its end (goals.ts), after the reply is out.
        if (!isGroupMessage) void afterReply(chatId, text, reply.waits || "", reply.answer).catch(e => console.error(`goal after reply in ${chatId}:`, e?.message || e));
        // ...and whether this conversation leaves something to come back to on
        // his own later. After the reply, never in its way: the person is not
        // kept waiting on a decision that is about tomorrow.
        if (!isGroupMessage) void considerFollowUp(chatId, author, history, text, reply.answer, timezone).catch(e => console.error(`follow-up check in ${chatId}:`, e?.message || e));
    }
    turns.delivered(chatId);
    // More than the reply could fold in arrived while it was being written:
    // answered now, knowing what was just said — never left on read.
    const leftover = (reply as any).leftover as string[] | undefined;
    if (!isGroupMessage && leftover?.length) {
        void followUpTurn(chatId, `[note] While you were answering, they wrote more (the last lines of the conversation). Your reply above has gone out. Answer what's new — don't repeat what you said.`, "late-lines")
            .catch(e => console.error(`late lines in ${chatId}:`, e?.message || e));
    }
}

// The number people phone him on: his own, unless calls come in on another.
const callNumber = () => String(process.env.VOICE_NUMBER_DISPLAY || "").trim() || u.BOT_PHONE_DISPLAY;

// "How about we continue on a phone call?" — the owner's idea (2026-11-22): a
// 1:1 that has become rapid back-and-forth is a conversation, and he can have
// one. Offered only when a call would actually work for them (calls are on,
// they have minutes left today, it is daytime where they are), only when the
// chat really is chatty, and no more than once in two weeks. Returns the note
// for this turn, or "" — the model still decides whether this moment suits.
async function callOfferNote(chatId: string, timezone: string): Promise<string> {
    if (!voice.enabled() || process.env.CALL_OFFER === "off") return "";
    const hour = u.localParts(new Date(), timezone).hour;
    if (hour < 9 || hour >= 21) return "";
    const turns10 = await m.theirRecentTurns(chatId, new Date(Date.now() - u.CHATTY_WINDOW_MS));
    // The message being answered is not in the log yet: it is one more.
    const seen = { lines: turns10.lines + 1, spoken: turns10.spoken };
    if (!u.chattyEnough(seen)) return "";
    const left = await vm.remaining(chatId).catch(() => 0);
    if (left < 120) return "";
    if (!(await (await import("./attention.js")).default.callOfferDue(chatId, u.CALL_OFFER_EVERY_MS))) return "";
    return prompts.loadPrompt("call-offer", {
        lines: String(seen.lines),
        spoken: seen.spoken >= 2 ? `, ${seen.spoken} of them spoken` : "",
        number: callNumber(),
        minutes: String(Math.max(1, Math.floor(left / 60))),
    });
}

// Does more arrive right behind this message? Lets the next one through the
// door (it is what is being waited for), then watches for it. True when
// something of theirs landed; false when the wait ran out in silence.
export const PICTURE_HOLD_MS = 7_000, PICTURE_HOLD_MAX_MS = 25_000;
async function somethingFollows(chatId: string, hold = PICTURE_HOLD_MS, max = PICTURE_HOLD_MAX_MS): Promise<boolean> {
    const mine = Date.now();
    turns.heard(chatId, mine);       // a second picture right after this one sees it, and the first one bows out
    turns.admitted(chatId);
    for (;;) {
        await new Promise(r => setTimeout(r, 400));
        if (turns.heardSince(chatId, mine)) return true;
        const waited = Date.now() - mine;
        if (waited >= max) return false;
        if (waited >= hold && !turns.typingState(chatId)) return false;
    }
}

// Something worth coming back to, decided once per 1:1 reply.
//
// Both halves matter: mongo.followUpBlocked keeps a conversation to one nudge
// and protects the row that refuses a second unanswered one, and the model is
// asked only when nothing is outstanding. Nothing here is ever sent now — it
// only writes the row that the 30-minute cron may later decide to deliver.
async function considerFollowUp(
    chatId: string,
    author: string,
    history: { from: string; text: string }[],
    text: string,
    reply: string,
    timezone: string,
): Promise<void> {
    if (u.isGroupChatId(chatId)) return;
    if (await m.followUpBlocked(chatId)) return;
    // Someone the check-ins already write to hears about their plans from
    // those; a second stream of questions on top went entirely unanswered.
    if (await (await import("./pulse.js")).checkInsOn(chatId).catch(() => false)) return;
    const already = await m.followUpTopics(chatId).catch(() => [] as string[]);
    const decision = await oai.decideFollowUp(author, history, text, reply, timezone, already);
    if (!decision) return;
    // The model is told not to repeat itself; this is for when it does anyway
    // ("how was the tree activity?" went out three times to one person).
    if (u.sameSubject(decision.about, already)) { console.log(`Follow-up for ${chatId} not set: already came back to that (${decision.about}).`); return; }
    await m.scheduleFollowUp(chatId, decision.about, decision.at);
    console.log(`Follow-up set for ${chatId} at ${decision.at.toISOString()} (${decision.about})`);
}

// Part of a group's past, shared by a member (groupHistory.ts). Kept before the
// delivery is acknowledged; read by the model after, all parts at once.
async function takeHistory(ev: WaHistoryEvent): Promise<void> {
    const { chatId } = ev;
    for (const p of new Map(ev.messages.filter(x => x.fromName && !u.isPlaceholderName(x.fromName)).map(x => [x.from, x.fromName]))) {
        // Only a name nobody had: an old message may carry an old name.
        try { if (!(await m.getPersonName(p[0]))) await m.updatePeople({ phoneNumber: p[0], name: p[1] }); } catch (e) { /* a nicety */ }
    }
    const lines = await groupHistory.linesOf(ev,
        async phone => (await m.getPersonName(phone).catch(() => null)) || "",
        text => m.resolveMentionNames(text).catch(() => text));
    const fresh = await m.archiveShared(chatId, lines);
    console.log(`History shared in ${chatId}: ${lines.length} message(s), ${fresh.size} new${ev.last ? "" : ", more to come"}.`);
    void groupHistory.addPart(chatId, lines.filter(l => fresh.has(l.id)), ev.last, all => usage.inChat(chatId, async () => {
        const learned = await memory.learnFromHistory(chatId, groupHistory.transcriptOf(all));
        console.log(`History of ${chatId} read: ${all.length} message(s), ${learned.kept} note(s) kept.`);
        return learned;
    }));
}

// The hello itself, once the wait is over (groupHistory.holdGreeting).
async function greetGroup(chatId: string, name: string, language: string, timezone: string, addedAt: number, learned: { about: string; language: string } | null): Promise<void> {
    if (await m.botLeftGroup(chatId)) return;
    // Somebody called him while he waited: he has already spoken, or is about to.
    const group: any = await m.getGroupByChatId(chatId);
    if (turns.hasLiveTurn(chatId) || (group?.lastReplyAt && new Date(group.lastReplyAt).getTime() > addedAt)) {
        console.log(`No greeting for ${chatId}: he was spoken to first.`);
        return;
    }
    console.log(`Greeting group ${chatId} ("${name}")${learned ? ", history read" : ""}.`);
    const reply = await oai.generateGroupGreeting(name, learned?.language || language, timezone, learned?.about || "");
    // Empty when the model wrote nothing but a credit (GEP-296).
    if (reply.answer) {
        await sayAndRemember(chatId, reply.answer);
        await m.markGroupReplied(chatId, reply.answer);
    }
    await m.logInteraction({ chatId, groupName: name, isGroup: true, author: "", incoming: learned ? "(added to group, history shared)" : "(added to group)", action: "greeting", reply: reply.answer });
}

// Membership/name changes for the groups Gepetel is in. Returns true when it
// is about to greet a group, which ends the webhook (as it always has: a fresh join is the
// only thing worth doing in that delivery).
async function handleGroupEvents(groups: WaGroupEvent[]): Promise<boolean> {
    for (const group of groups) {
        const chatId = group.id;
        // Learn any names carried in the group payload.
        for (const p of (group.participants || [])) {
            const nm = p?.name;
            if (p?.id && nm) { try { await m.updatePeople({ phoneNumber: p.id, name: nm }); } catch (e) {} }
        }
        const existing: any = await m.getGroupByChatId(chatId);
        const isNewGroup = !existing;

        // Authoritative roster + name + whether Gepetel is currently a member.
        let info: any = null;
        try { info = await wa.getGroupInfo(chatId); } catch (e) { console.error("getGroupInfo failed:", e); }
        const ms = u.groupMembership(info, (group.participants || []).map((p: any) => p.id), group.change);
        const participantIds = ms.participantIds;
        const resolvedName = (info && info.name) || group.name || existing?.name || "";

        switch (ms.verdict) {
            case "removed":
                // His own removal (remove_self, GEP-213), or an authoritative
                // roster without him: remember it so the next add greets again
                // and nothing scheduled is posted there.
                groupHistory.dropGreeting(chatId);
                if (existing) await m.setBotPresent(chatId, false);
                // No row to mark, but there may be pointers to its files (GEP-297).
                else await m.forgetGroupFiles(chatId).catch(e => console.error(`forgetGroupFiles ${chatId} failed:`, e?.message || e));
                console.log(`Gepetel is no longer a member of ${chatId}.`);
                continue;
            case "inconclusive":
                // No roster, and the payload (which lists only the members the
                // event is about) doesn't name him. Not proof of anything (GEP-92).
                console.log(`Group event for ${chatId}: roster could not be read and the payload doesn't list Gepetel — inconclusive, botPresent left as it was.`);
                continue;
            case "present":
                break;
        }

        await m.setParticipants(chatId, participantIds, resolvedName);

        // Greet on a genuine (re-)join only — see util.shouldGreetGroup. Someone
        // else being added, a subject change, a settings tweak: not his cue.
        const lastReplyMs = existing?.lastReplyAt ? Date.now() - new Date(existing.lastReplyAt).getTime() : Infinity;
        const shouldGreet = u.shouldGreetGroup({ isNewGroup, botPresent: existing?.botPresent, lastReplyMs, change: group.change });
        if (!shouldGreet && group.change) console.log(`Group event for ${chatId}: ${group.change.action}${group.change.participants.length ? " " + group.change.participants.length + " member(s)" : ""} — no greeting.`);

        if (shouldGreet) {
            // Already waiting to: the add can be announced more than once.
            if (groupHistory.isWaiting(chatId)) return true;
            const members = u.stripBot(participantIds);
            const language = u.inferLanguage(members);

            // Tell the operator he's in a new room. Only for genuinely new
            // groups — a re-add or a group waking up after a quiet day also
            // greets, and pinging for those would just be noise.
            if (isNewGroup) {
                tg.notify(
                    `👋 *Gepetel was added to a new group*\n\n` +
                    `*${tg.escapeMarkdown(resolvedName || "(unnamed group)")}*\n` +
                    `${members.length} member${members.length === 1 ? "" : "s"} · ${m.inferRegion(members)} · ${language}`
                ).catch(() => {});   // never let a notification break the greeting
            }

            await m.setBotPresent(chatId, true);
            // Not at once: whoever added him may be sending the group's recent
            // messages, and he reads those first. Not awaited either: the
            // gateway sends one delivery at a time, and the history is the next.
            const addedAt = Date.now(), timezone = u.groupZone({ participants: participantIds, location: existing?.location }).timezone;
            console.log(`Added to ${chatId} ("${resolvedName}"): greeting in ${groupHistory.greetingWaitMs() / 1000}s, or once its history is read.`);
            groupHistory.holdGreeting(chatId, learned => usage.inChat(chatId, () => greetGroup(chatId, resolvedName, language, timezone, addedAt, learned)));
            return true;
        }
        // Routine membership/name change — roster already refreshed above.
        await m.setBotPresent(chatId, true);
    }
    return false;
}

// One inbound message, already normalized by the provider.
// Someone reaching back for a voice note that nobody paid to transcribe.
//
// This is the other half of isAwakeFor. That gate is right to refuse Whisper for
// a group nobody tags — but the refusal used to be final, because the link went
// with it, so "ce a zis Ana în vocal?" could only ever be answered "la mine
// apare doar «a voice message»". The link is kept now, and the transcription is
// bought here, at the one moment somebody has shown they want it.
//
// Deliberately not "transcribe whatever is pending whenever he wakes": most
// wakes have nothing to do with the notes, and that would quietly pay Whisper
// for all of them anyway, which is the cost isAwakeFor exists to avoid.
const VOICE_CATCHUP_LIMIT = 4;

async function catchUpOnVoiceIfAsked(chatId: string, text: string, quotedId?: string): Promise<number> {
    let done = 0;
    try {
        // A reply straight at the note is unambiguous. Otherwise they have to be
        // asking in words — and if neither, the placeholder stands and nothing
        // is spent.
        const asked = u.wantsVoiceNote(text);
        if (!quotedId && !asked) return 0;
        const pending = await m.pendingVoiceNotes(chatId, VOICE_CATCHUP_LIMIT);
        if (!pending.length) return 0;
        // Quoting something that is not a pending note says nothing about which
        // one they mean, so fall back to their words in that case.
        const quoted = quotedId ? pending.filter(n => n.messageId === quotedId) : [];
        const notes = quoted.length ? quoted : (asked ? pending : []);
        if (!notes.length) return 0;
        // In parallel: independent, and a reply is waiting on this.
        await Promise.all(notes.map(async note => {
            try {
                const said = await oai.transcribeVoice(note.link);
                if (!said) { await m.noteVoiceFailure(note.messageId); return; }
                // Written back over the placeholder in the archive, so it stays
                // said: every later turn reads it, and none pays for it twice.
                await m.resolveVoiceNote(note.messageId, said);
                done++;
            } catch (e) {
                console.error(`transcribing a voice note from ${note.from || "someone"} failed:`, e);
                await m.noteVoiceFailure(note.messageId).catch(() => {});
            }
        }));
    } catch (e) {
        // Never let this cost the reply: without it he is back to seeing the
        // placeholder, which is where he was before.
        console.error("voice catch-up failed:", e);
    }
    if (done) console.log(`Transcribed ${done} voice note(s) in ${chatId}, asked for.`);
    return done;
}

// Is Gepetel awake enough in this chat to be worth paying to decode media?
//
// Vision and Whisper run per message, so a photo-heavy group nobody tags can
// quietly cost a fortune describing images no one will ever read back: "Vama 15"
// took 49 photos in a day with Gepetel speaking zero times. The reply gate
// already knows when he's out of the picture, so ask it BEFORE decoding rather
// than after — the answer is the same one processIncomingMessage will reach.
//
// `carrierText` is the free text we have without paying anything: the message
// body, or an image/GIF caption. A caption is where an "@gepetel" would live.
async function isAwakeFor(chatId: string, carrierText: string): Promise<boolean> {
    const isGroupMessage = u.isGroupChatId(chatId);
    if (!isGroupMessage) return true;          // he always answers a 1:1
    let lastReplyAt: any = null;
    try {
        lastReplyAt = (await m.getGroupByChatId(chatId))?.lastReplyAt || null;
    } catch (e) {
        // Unknown group -> treat as asleep; the gate would say the same.
    }
    return u.replyGateDecision({
        isGroupMessage,
        mentioned: u.isMentioned(carrierText),
        gapMs: Date.now() - new Date(lastReplyAt || 0).getTime(),
    }).decision !== "silent";
}

// A computer connection code posted in a group dies there (GEP-383): whoever types
// it first would link their own computer to its owner's private chat. The owner,
// who may not be who posted it, is told in private; the group hears nothing.
// Never throws, and never logs the code: the message is handled either way.
async function cancelCodesPosted(words: string): Promise<void> {
    let owners: string[] = [];
    try { owners = await deviceStore.cancelPostedCodes(words); }
    catch (e: any) { console.error("cancelling a posted pairing code failed:", e?.message || e); }
    for (const owner of owners) {
        console.log(`Pairing code of …${u.phoneDigits(owner).slice(-4)} posted in a group: cancelled.`);
        // Not awaited: the group message doesn't wait for this send.
        void sayAndRemember(owner, u.deviceCodeCancelledMessage(u.inferLanguage([owner])))
            .then(ok => { if (!ok) console.error("cancelled-code notice was not sent"); })
            .catch((e: any) => console.error("cancelled-code notice failed:", e?.message || e));
    }
}

/** Everything a message sets off is counted on its chat (llmUsage.ts). */
function handleIncomingMessage(message: WaIncomingMessage) {
    return usage.inChat(message.chatId, () => handleIncoming(message));
}
async function handleIncoming(message: WaIncomingMessage) {
    // Idempotency: both providers redeliver on any timeout/5xx. Skip a message
    // id we've already handled so Gepetel never replies (or counts) twice.
    if (!(await m.markMessageProcessed(message.id))) {
        console.log(`Duplicate webhook for message ${message.id}, skipping.`);
        return;
    }
    const chatId = message.chatId;
    let text = '';
    let loggedAs = '';        // what the admin log shows, when it differs from `text`
    // Image extraction can fail (bad preview, model error); never let
    // that crash the webhook — fall back to a neutral placeholder.
    const describe = async (preview: string) => {
        // In a private chat a picture is usually something to act on — a
        // timetable, a document, a label — so it gets the better reader
        // (models.ts); in a group the small one, as before.
        try { return await oai.getImageDescription(preview, u.isGroupChatId(chatId) ? MODELS.small() : MODELS.vision()); }
        catch (e) { console.error("getImageDescription failed:", e); return "an image"; }
    };
    // Everything we can read for free, before spending anything on the media
    // itself. A caption is plain text and is where an "@gepetel" would appear.
    const caption = message.image?.caption || message.gif?.caption || message.document?.caption || "";
    // Before anything slow: until this is done the code still works.
    if (u.isGroupChatId(chatId)) await cancelCodesPosted(message.text || caption);
    const awake = await isAwakeFor(chatId, message.text || caption);

    if (message.reaction) {
        // A reaction is an answer with no words. It counts when it lands on one
        // of Gepetel's own lines: in a 1:1 a 👋 to his hello IS the reply, and
        // treating it as nothing left him talking to someone he thought had gone
        // quiet. On anyone else's message it is just chat furniture, and a
        // removed reaction (empty emoji) is someone taking it back — neither is
        // something to answer.
        if (!message.reaction.emoji.trim()) return;
        const target = await m.getArchivedMessage(message.reaction.messageId).catch(() => null);
        const toGepetel = target?.from === "Gepetel";
        if (!toGepetel) {
            console.log(`Reaction ${message.reaction.emoji} on someone else's message — noted, not answered.`);
            return;
        }
        // In a group a reaction is applause, not a summons: one emoji from each
        // of eight people would have him answer eight times. His own follow-up
        // window already covers anyone who actually means to keep talking.
        if (u.isGroupChatId(chatId)) {
            console.log(`Reaction ${message.reaction.emoji} in a group — noted, not answered.`);
            return;
        }
        text = u.formatReaction(message.reaction.emoji, target);
        loggedAs = `${message.reaction.emoji} (reaction)`;
    } else if (message.text) {
        text = message.text;
    } else if (message.gif) {
        text = awake ? await describe(message.gif.link) : "a GIF";
        if (message.gif.caption) text += ` (${message.gif.caption})`;
    } else if (message.image) {
        // Still remembered even when asleep: it costs nothing and keeps
        // "edit that picture" working if the group wakes him right after.
        try { await m.setLastImage(chatId, message.image.link); } catch (e) { /* non-critical */ }
        // Their caption first, in their words; then what a machine saw, marked
        // as that. The description is written in English whatever they speak,
        // and when it stood alone as "their message" he answered a Romanian
        // speaker in English four times in one conversation (util.ownWords).
        const seen = awake ? `${u.IMAGE_MARK} ${await describe(message.image.link)}` : "a photo";
        text = message.image.caption ? `${message.image.caption}\n${seen}` : seen;
    } else if (message.voice) {
        // Voice/audio note -> transcribe and treat as the sender's words.
        // A voice note carries no caption, so there is nothing free to read: when
        // he's asleep it is logged as-is rather than transcribed. That does mean a
        // spoken "Gepetel" can't wake a quiet group — the cost of not paying
        // Whisper for every note in a chat he isn't part of.
        if (!awake) {
            text = "a voice message";
            // The link costs nothing to keep, and keeping it is the whole
            // difference between "ce a zis în vocal?" being answerable later
            // and not. Whisper is still not paid for here.
            try { await m.rememberVoiceNote(chatId, message.id, message.voice.link, message.fromName || message.from || ""); }
            catch (e) { console.error("rememberVoiceNote failed:", e); }
        } else {
            try {
                text = await oai.transcribeVoice(message.voice.link);
            } catch (e) {
                console.error("transcribeVoice failed:", e);
                return; // can't read it -> ignore rather than reply blind
            }
            if (!text) return;
            // A voice note can't type "@", so let a spoken "Gepetel" count as a mention.
            text = text.replace(/\bgepetel\b/gi, "@gepetel");
            // Flag it in the review log: a transcription reads exactly like a typed
            // message, so without this there's no way to tell what arrived by voice.
            loggedAs = `🎤 ${text}`;
        }
    } else if (message.document) {
        // We know a file arrived and what it is called. Naming it plainly is
        // what stops the model inventing contents it has never seen.
        const { mediaId, size } = message.document;
        const name = message.document.filename || "un fișier";
        text = u.unreadMark(name);
        // In a chat Gepetel answers it is read (fetched from the gateway, read
        // by the model): the owner sent a SmartBill invoice and "pay this
        // invoice" and was told it couldn't read PDFs (2026-10-19). Word,
        // PowerPoint and Excel since GEP-333. Asleep, nothing is fetched.
        const kind = readable.documentKind({ filename: name, mimetype: message.document.mimeType || "" });
        let read: DocumentRead | null = null;
        if (awake && kind && mediaId) {
            const got = size && size > 15_000_000 ? null : await wa.fetchDocument(mediaId).catch(() => null);
            if (got) read = await oai.readDocument(got.data, name, kind).catch(e => { console.error("readDocument failed:", e?.message || e); return null; });
            text = u.documentMark(name, read);
        }
        if (message.document.caption) text += " " + message.document.caption;
        loggedAs = `📎 ${name}${read ? " (read)" : ""}${message.document.caption ? ` — ${message.document.caption}` : ""}`;
    } else if (message.linkPreview) {
        text = message.linkPreview.title;
        if (message.linkPreview.description) {
            text += ". " + message.linkPreview.description;
        } else if (message.linkPreview.preview && awake) {
            text += ". " + await describe(message.linkPreview.preview);
        }
    } else {
        console.error(message.raw ?? message);
        // unsupported type -> ignore
        return;
    }

    // Who is speaking, as the model will see it: the profile name; failing that,
    // a name learned from the conversation (setMemberName); failing that, a
    // stable handle rather than nothing — an empty label makes a person
    // impossible to refer to, and a number must never reach the model.
    // A placeholder "name" — often the person's own number (GEP-224) — counts
    // as none.
    const realName = (n: string | null | undefined) => (n && !u.isPlaceholderName(n)) ? n : "";
    const author = realName(message.fromName)
        || realName(await m.getPersonName(message.from).catch(() => null))
        || u.anonymousHandle(message.from);

    // A pointer to a file posted in a group, awake or asleep, so it can be
    // posted again when someone asks (GEP-297). Never the file, and nothing for
    // a 1:1; here because it is stored under the name worked out just above.
    if (message.document && u.isGroupChatId(chatId)) {
        const d = message.document;
        try { await m.rememberGroupFile(chatId, { messageId: message.id, mediaId: d.mediaId, filename: d.filename || "un fișier", mime: d.mimeType || "", size: Number(d.size) || 0, from: author, postedAt: message.sentAt || new Date() }); }
        catch (e: any) { console.error("rememberGroupFile failed:", e?.message || e); }
    }

    // Normalise before anything stores or reads this: the bot's own tag becomes
    // "@gepetel", and everyone else's resolved number becomes their name. Doing it
    // here means the archive — and therefore the conversation window — holds
    // readable text rather than phone numbers.
    text = u.normalizeMentions(text);
    try { text = await m.resolveMentionNames(text); } catch (e) { /* names are a nicety */ }

    // Archive first, and unconditionally: a reply can quote a message Gepetel
    // never answered, so archiving only what he replied to would miss most of it.
    try { await m.archiveMessage(chatId, message.id, author, text, message.quoted?.id); } catch (e) { /* non-critical */ }

    // Tell Bogdan when someone is working on the prompt. Deliberately here, before
    // the reply gate: an attempt is worth knowing about whether or not Gepetel was
    // awake to answer it, and a quiet group is exactly where someone would probe.
    // Nothing is blocked — see looksLikeExtractionAttempt for why this is an alert
    // and not a defence — and the claim keeps a fifteen-message campaign to one ping.
    if (u.looksLikeExtractionAttempt(text)) {
        try {
            if (await m.claimInjectionAlert(chatId)) {
                const where = message.chatName || (await m.getGroupByChatId(chatId))?.name || chatId;
                await tg.notify(
                    `🕵️ Someone's poking at the prompt in *${tg.escapeMarkdown(where)}*\n` +
                    `From: ${tg.escapeMarkdown(author || "unknown")}\n\n` +
                    `${tg.escapeMarkdown(text.slice(0, 400))}\n\n` +
                    `_Nothing is exposed — no key is in the prompt and group access is checked in code. ` +
                    `Muted for an hour in this chat._`
                );
            }
        } catch (e) { console.error("injection alert failed:", e); }
    }

    // If this is a reply, resolve what it's replying to and put that in front of
    // the text — the gateway sends only the quoted id, never its content.
    // A reaction is one on his own line. In a private chat that is them talking
    // to him; in a group it is a thumbs-up in passing, and answering it with
    // another is a line of his nobody asked for. There it wakes him only the
    // way any other message would (within the window, as an answer to him).
    let repliedToBot = !!message.reaction && !u.isGroupChatId(chatId);
    // What they wrote, before any quote is folded in: the only words that can
    // call him by name (GEP-270). A forwarded message's text is in it, unmarked.
    const ownText = text;
    // The model gets what the archive kept, and the same note about the rest, so
    // this turn and the next ones see the same message (GEP-308).
    text = u.shownText({ from: author, ...u.archivedText(text) }, u.ARCHIVE_TEXT_MAX);
    let quoted: Awaited<ReturnType<typeof m.getArchivedMessage>> = null;
    if (message.quoted?.id && !message.reaction) {
        try {
            quoted = await m.getArchivedMessage(message.quoted.id);
            // Quoting him is addressing him — unless the line under the quote
            // tags somebody else ("@Dan": said ABOUT him, TO Dan) or is
            // only a laugh, which closes an exchange rather than continuing it —
            // or the line is a post he only relayed for a member (GEP-296).
            repliedToBot = u.quotesHim(quoted?.from, ownText, quoted?.text);
            // A group message quoted in private says which group they mean —
            // only one they are in themselves.
            const from = quoted?.chatId || "";
            const group = !u.isGroupChatId(chatId) && u.isGroupChatId(from)
                ? (await m.getGroupsByParticipant(chatId).catch(() => [])).find(g => g.chatId === from) : undefined;
            text = u.formatQuotedContext(quoted, text, group);
            loggedAs = `↩️ ${loggedAs || text}`;
        } catch (e) { console.error("resolving a quoted message failed:", e); }
    }

    // Passed on, not written. Marked here — after the quoted line is folded in,
    // so the mark leads the whole thing — and it goes into the archive with the
    // message, which is what keeps it true on later turns.
    if (message.forwarded) {
        text = u.markForwarded(text, !!message.frequentlyForwarded);
        if (loggedAs) loggedAs = u.markForwarded(loggedAs, !!message.frequentlyForwarded);
    }

    // A picture with no words, in a private chat: the words are usually a few
    // seconds behind it. Answered at once it got "I see a crate of pumpkins —
    // what would you like me to do with this image?", and then a second reply
    // when the question landed; one person ended up typing "wait, don't rush".
    // So he waits a moment, longer while they are typing, and if anything
    // follows, that message is the one answered — with the picture in view.
    if (!u.isGroupChatId(chatId) && message.image && !message.image.caption && !turns.hasLiveTurn(chatId)) {
        if (await somethingFollows(chatId)) {
            console.log(`Picture from ${author} held: more arrived, answering that instead.`);
            await m.logInteraction({ chatId, groupName: "", isGroup: false, author, incoming: loggedAs || text.slice(0, 200), action: "held-for-what-followed", reply: "" });
            return;
        }
    }

    try {
        await processIncomingMessage(chatId, text, author, message.chatName, message.id, message.from, loggedAs, repliedToBot, message.quoted?.id || "", message.fromLid || "", ownText, quoted);
        if (message.fromName) await m.updatePeople({ phoneNumber: message.from, name: message.fromName });
    } catch (error) {
        console.error(`Error processing message from ${author} in chat ${chatId}:`, error);
    }
}

// --- The marketing pages, at addresses without ".html" ---

// The static host in front of this app serves a file only at its exact path:
// /privacy.html is a file, /privacy is not, and anything that isn't a file is
// handed to this app. So these are the pages people actually link to, answered
// here with the same HTML the bundle ships (COPY website/*.html in the
// Dockerfile). A redirect would have worked too, but then the address bar says
// ".html" and the link people share is the one we didn't choose.
//
// Relative paths inside those pages ("assets/gepetel.png", "index.html") still
// resolve against the root, so the images and the other pages come from the
// bundle exactly as before. No trailing slash, for the same reason.
const SITE_PAGES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "website");
const CLEAN_URL_PAGES = ["privacy", "tos", "faq", "pay", "computer", "changelog"];
app.get(CLEAN_URL_PAGES.map(p => `/${p}`), (req, res, next) => {
    const page = req.path.replace(/^\/+|\/+$/g, "");
    res.sendFile(path.join(SITE_PAGES, `${page}.html`), (err) => {
        // Not shipped in this image for some reason: fall through rather than
        // answering with a broken page.
        if (err) next();
    });
});

// --- Connected services: the OAuth half that needs a browser ---

// Who Gepetel is, for a login provider that takes a URL as the client id.
app.get("/oauth/client-metadata.json", (_req, res) => {
    const base = u.publicBaseUrl();
    res.json(mcp.clientMetadata(`${base}/oauth/callback`, `${base}/oauth/client-metadata.json`));
});

function oauthPage(ok: boolean, title: string, body: string): string {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#FBF6EC;color:#2A2620;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{max-width:28rem;margin:1rem;padding:1.6rem;background:#fff;border:2.5px solid #2A2620;border-radius:18px;box-shadow:4px 4px 0 #2A2620}
h1{font-size:1.3rem;margin:0 0 .6rem}p{margin:.4rem 0;line-height:1.5}</style></head>
<body><div class="card"><h1>${ok ? "✅" : "⚠️"} ${title}</h1><p>${body}</p></div></body></html>`;
}

// The person approved (or refused) the login. Finish the connection, tell them
// in the 1:1, and show a page that says so — never a token, there is nothing
// for a person to copy anywhere.
// The short login link. A WhatsApp message is a bad place for a 1600-character
// URL: one was cut at character 455 on the way to a browser and Google rejected
// the half-scope it was left with. This is the whole link people get, and the
// state it carries is already the one the callback checks.
app.get("/c/:state", async (req, res) => {
    const state = String(req.params.state || "");
    let target = "";
    try {
        target = await m.pendingAuthorizeUrl(state);
    } catch (e) {
        // A lookup that FAILED is not a link that expired, and saying so would
        // send someone to ask for a new link that works no better. The database
        // being briefly unreachable — a restart, a dropped connection — is the
        // one case here, and it is over in seconds.
        console.error("resolving a login link failed:", e);
        res.status(503).type("html").send(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>Try again</title>'
            + '<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">'
            + '<h1 style="font-size:1.25rem">Something went wrong at our end</h1>'
            + '<p>Your link is fine. Wait a few seconds and open it again.</p>'
            + '</body>');
        return;
    }
    if (!target) {
        const done = await m.mcpOAuthDone(state).catch(() => null);
        if (done) {
            res.type("html").send(oauthPage(true, `${done} is connected`, "This link was already used, and it worked. You can close this page and go back to WhatsApp."));
            return;
        }
        // Expired (20 minutes), already used, or never existed. Say so in a way
        // that tells them what to do, since the only fix is a fresh link.
        res.status(404).type("html").send(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            + '<title>Link expired</title>'
            + '<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">'
            + '<h1 style="font-size:1.25rem">This login link has expired</h1>'
            + '<p>Login links are good for 20 minutes. Ask Gepetel to connect the service again and he will send you a fresh one.</p>'
            + '</body>');
        return;
    }
    res.redirect(302, target);
});

// A service was just connected. The conversation goes on: what they asked
// that needed it gets its answer now (the owner, 2026-10-16: "you connect and
// then you stop. you should continue"). The fixed note only if that fails.
async function carryOnAfterConnect(done: { requester: string; label: string; chatId: string; groupName: string; tools: string[] }, lang: string): Promise<void> {
    const chat = `${done.requester}@s.whatsapp.net`;
    const here = !done.groupName || done.chatId === chat;
    const note = `[${done.label} is now connected${here ? " here" : ` to the group "${done.groupName}"`}. Say so in one short line, in the language of this conversation. If they asked something it was needed for, answer that now, using it — don't wait to be asked again. Look back through the whole conversation for what they wanted it FOR, even if that was days ago ("send me my calendar every morning at 8"): that request is still open, and connecting was only the first half of it — do the rest now, or say in one line what you are setting up. If nothing was pending, say in one plain sentence what it lets you do for them (e.g. "see and add to your calendar") — never tool names.]`;
    let said = "";
    try { said = await followUpTurn(chat, note, "after-connect"); } catch (e: any) { console.error(`after connecting ${done.label}:`, e?.message || e); }
    if (!said) await sayAndRemember(chat, u.connectorConnectedMessage(lang, { group: done.groupName, label: done.label, tools: done.tools }));
}

// The reconnect link (reauth.ts): sent when a connection's login stopped
// working, opened whenever they get to it. Unlike /c/, nothing is pending
// until it is opened: the login starts here, and takes the old one's place.
const plainPage = (title: string, body: string) =>
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<title>${title}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">`
    + `<h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body>`;
app.get("/r/:token", async (req, res) => {
    let c;
    try { c = await m.mcpConnectorByReconnectToken(String(req.params.token || ""), reauth.LINK_TTL_MS); }
    catch (e) {
        console.error("resolving a reconnect link failed:", e);
        res.status(503).type("html").send(plainPage("Something went wrong at our end", "Your link is fine. Wait a few seconds and open it again."));
        return;
    }
    if (!c) {
        // Used already (the connection it was for has been replaced), or over a week old.
        res.status(404).type("html").send(plainPage("Nothing left to do here", "This connection has already been reconnected, or the link is too old. If something still isn't working, ask Gepetel in WhatsApp to connect it again."));
        return;
    }
    try {
        res.redirect(302, await oai.startReconnect(c));
    } catch (e: any) {
        console.error(`reconnect link for ${c.label}: ${e?.message || e}`);
        res.status(200).type("html").send(plainPage("That didn't start", "The service didn't answer just now. Open the link again in a minute, or ask Gepetel in WhatsApp to connect it again."));
    }
});

app.get("/oauth/callback", async (req, res) => {
    const q: any = req.query || {};
    const state = String(q.state || "");
    // Gepetel's own account, signed in from the admin page: no chat is part of it.
    if (googleAccount.isOwnLogin(state)) {
        try {
            if (q.error || !q.code) throw new Error("The login was not completed.");
            const { email } = await googleAccount.finishLogin(state, String(q.code));
            res.send(oauthPage(true, "Gepetel's Google account is connected", `Signed in as ${admin.escapeHtml(email)}. Groups can have sheets from now on.`));
        } catch (e: any) {
            console.error("Gepetel's own Google login failed:", e?.message || e);
            res.status(200).send(oauthPage(false, "Not connected", `${admin.escapeHtml(e?.message || "Something went wrong.")} Go back to /google-account to try again.`));
        }
        return;
    }
    if (q.error) {
        // Refused or failed at the provider. Claim the pending row so it can't
        // be replayed, and let the person know in the 1:1.
        const pending = await m.takeMcpOAuthPending(state).catch(() => null);
        if (pending?.requester) {
            const lang = u.inferLanguage([pending.requester]);
            await sayAndRemember(`${pending.requester}@s.whatsapp.net`, u.connectorFailedMessage(lang, { label: pending.label, reason: String(q.error_description || q.error) }));
        }
        res.status(400).send(oauthPage(false, "Not connected", `The login was not completed (${String(q.error_description || q.error)}). You can close this page and go back to WhatsApp.`));
        return;
    }
    if (!state || !q.code) {
        res.status(400).send(oauthPage(false, "Nothing to do here", "This page only makes sense at the end of a login started from WhatsApp."));
        return;
    }
    let done;
    try {
        done = await oai.completeMcpOAuth(state, String(q.code));
    } catch (e: any) {
        const was = connectedLinks.get(state)?.label || await m.mcpOAuthDone(state).catch(() => null);
        if (was) {
            res.send(oauthPage(true, `${was} is connected`, "This link was already used, and it worked. You can close this page and go back to WhatsApp."));
            return;
        }
        res.status(400).send(oauthPage(false, "This link has expired", "Ask Gepetel in WhatsApp to connect the service again and you'll get a fresh one."));
        return;
    }
    // Their conversation's language, not the phone number's country: the chat
    // was in English and this came in Romanian (2026-10-16).
    const recent = await m.getRecentMessages(`${done.requester}@s.whatsapp.net`, 6).catch(() => []);
    const lang = u.replyLanguage({ text: recent.filter(x => x.from !== "Gepetel").map(x => x.text).join("\n"), chatId: `${done.requester}@s.whatsapp.net` });
    if (done.ok) {
        for (const [k, v] of connectedLinks) if (Date.now() - v.at > 30 * 60_000) connectedLinks.delete(k);
        connectedLinks.set(state, { label: done.label, at: Date.now() });
        await m.recordMcpOAuthDone(state, done.label).catch(() => {});
        await m.logInteraction({ chatId: done.chatId, groupName: done.groupName, isGroup: !!done.groupName, author: "(oauth)", incoming: `(connected ${done.label})`, action: "connector", reply: "" });
        // A private connection has no group name; it once read: Connected to "".
        const where = done.groupName ? `to the group "${done.groupName}"` : "to your private chat with Gepetel";
        res.send(oauthPage(true, `${done.label} is connected`, `Connected ${where}. You can close this page and go back to WhatsApp — Gepetel carries on there.`));
        await carryOnAfterConnect(done, lang);
        return;
    } else {
        // A person-facing page, so 200 even on failure: Cloudflare replaces any
        // 5xx from the origin with its own "Bad gateway" page, and the reason
        // written here never reached anyone.
        console.error(`oauth callback: ${done.label} for ${done.chatId} failed — ${done.reason}`);
        await m.logInteraction({ chatId: done.chatId, groupName: done.groupName, isGroup: u.isGroupChatId(done.chatId), author: "(oauth)", incoming: `(connect ${done.label} failed)`, action: "connector-failed", reply: done.reason || "" });
        await sayAndRemember(`${done.requester}@s.whatsapp.net`, u.connectorFailedMessage(lang, { label: done.label, reason: done.reason || "unknown error" }));
        res.status(200).send(oauthPage(false, "Not connected", `The login went through but the service could not be reached afterwards (${done.reason}). Gepetel has sent you a note in WhatsApp.`));
    }
});

// The inbound webhook. Both providers post here: whapi's flat payload and
// wa-gateway's Meta-shaped envelope are told apart by wa.parseWebhook, so a
// webhook still pointed at the old provider keeps working across the switch.
/** The note to someone who called, at most once per 10 minutes per caller. */
const callNoted = new Map<string, number>();
async function answerCall(from: string): Promise<void> {
    const digits = u.phoneDigits(from);
    if (!digits) return;
    const last = callNoted.get(digits) || 0;
    if (Date.now() - last < 10 * 60_000) return;
    callNoted.set(digits, Date.now());
    const chatId = `${digits}@s.whatsapp.net`;
    const lang = u.replyLanguage({ text: "", chatId });
    console.log(`A call from ${chatId}: rejected; told them to write instead.`);
    await sayAndRemember(chatId, u.callNote(lang));
}

async function handleWebhook(req: express.Request, res: express.Response) {
    if (!wa.webhookAuthOk(req)) {
        console.error("Rejected a webhook delivery: X-Wa-Gateway-Token doesn't match.");
        res.status(401).json({ error: 'unauthorized' });
        return;
    }

    const events = wa.parseWebhook(req.body);

    for (const ev of events.history || []) await takeHistory(ev);

    if (await handleGroupEvents(events.groups)) {
        res.status(200).json({ status: 'success' });
        return;
    }

    // Calls: Gepetel can't take them — the gateway rejects them, and the caller
    // is told, once in a while, that it reads messages, voice ones included
    // (the owner, 2026-10-30).
    // With phone calls on (voice.ts) and Twilio set up, someone allowed is rung
    // back on the phone line from Gepetel's own number instead.
    for (const c of events.calls || []) {
        try {
            const rung = await voice.callBack(c.from, { group: c.group, knownUser: async (chatId) => (await voiceDeps.lookup(chatId)).known, minutes: voiceDeps.minutes });
            if (!rung) await answerCall(c.from);
        } catch (e) { console.error("call note failed:", e); }
    }

    // Someone typing to him 1:1: a reply about to go out waits for what they
    // are writing (turn.ts), the way a person does.
    // Online, offline (with when they were last seen) and typing also tell
    // Pulse they're up — at night it looks only for someone who is (pulse.ts).
    for (const p of events.presence || []) {
        const chat = u.phoneDigits(p.from) + "@s.whatsapp.net";
        const at = p.state === "offline" ? p.lastSeen : Date.now();
        if (at) void import("./pulse.js").then(x => x.sawOnline(chat, at)).catch((e: any) => console.error("pulse presence failed:", e?.message || e));
        if (p.state === "online" || p.state === "offline") continue;
        console.log(`[typing] …${u.phoneDigits(p.from).slice(-4)} ${p.state}${turns.hasLiveTurn(chat) ? " (reply in progress)" : ""}`);
        turns.typing(chat, p.state);
    }

    // Contact updates (name/profile changes) — keep stored member names fresh even
    // for people who don't message. On whapi this needs the "contacts" event enabled.
    for (const c of events.contacts) {
        if (c.id && c.name) { try { await m.updatePeople({ phoneNumber: c.id, name: c.name }); } catch (e) { console.error("contact update failed:", e); } }
    }

    // Poll votes. Each update carries the full current tally for that poll.
    for (const p of events.polls) {
        try {
            await m.recordPollVotes(p.id, p.poll);
        } catch (error) {
            console.error("Error recording poll votes:", error);
        }
    }

    // One message failing doesn't cost the rest of the batch their replies.
    // Marked done either way: it was handled, if badly, and a retry of the
    // same failure would only fail again (or answer twice).
    //
    // Answered before the replies are written (2026-11-08): the gateway sends
    // one delivery at a time, so holding this open until a reply was out meant
    // a second message could never arrive while the first was being answered —
    // three quick lines got three replies. Each message waits only for the one
    // before it in its chat to be in (turns.admit), then joins its turn.
    res.status(200).json({ status: 'success' });
    for (const message of events.messages) {
        const release = await turns.admit(message.chatId);
        void handleIncomingMessage(message)
            .catch((e: any) => console.error(`message ${message.id} in ${message.chatId} failed:`, e?.stack || e?.message || e))
            .finally(() => { release(); void m.markMessageDone(message.id); });
    }
}

// Phone calls (voice.ts), off unless VOICE_ENABLED=1. What the call does is
// an ordinary 1:1 turn, answered out loud instead of sent.
const voiceDeps = {
    client: usage.meter(new OpenAI({ apiKey: process.env.OPENAI_API_KEY })),
    lookup: async (chatId: string) => {
        const history = await m.getRecentMessages(chatId, CONVERSATION_WINDOW);
        const theirs = [...history].reverse().filter(x => x.from && x.from !== "Gepetel");
        return {
            known: history.length > 0,
            author: theirs[0]?.from || "",
            language: u.conversationLanguage(theirs.slice(0, 6).map(x => x.text), chatId),
            timezone: u.inferTimezone([chatId]),
            // Their card, then the latest calls and the recent chat, so a call can
            // answer "ce ți-am scris azi-dimineață?" at once (callSummary.ts). Their
            // 1:1 only; a call to a business (a mission) never gets this.
            aboutThem: (await memory.forPerson(chatId).catch(() => ({ text: "" }))).text + callSummary.callContext(history),
        };
    },
    claimQuota: async (chatId: string) => u.dmUnlimited(chatId) || (await m.claimDmMessage(chatId)).allowed,
    // Everyone's call plan and today's minutes (voiceMinutes.ts).
    minutes: {
        remaining: (chatId: string) => vm.remaining(chatId),
        direct: async (chatId: string) => (await vm.plan(chatId)).direct,
        allowance: async (chatId: string) => (await vm.plan(chatId)).dailyMinutes,
        used: (chatId: string, seconds: number) => vm.addUsage(chatId, seconds),
        limitNote: (chatId: string) => callLimitNote(chatId),
    },
    ask: async (chatId: string, author: string, text: string, onStep?: (s: Step) => void) => {
        const history = await m.getRecentMessages(chatId, CONVERSATION_WINDOW, { answering: author ? [author] : [] });
        const reply = await turns.withTurn(chatId, async turn => {
            // A call says each step out loud as it happens; a chat doesn't listen.
            if (onStep) turn.onStep = onStep;
            // Someone is waiting on the line: the quick path (voiceAsk.ts).
            turn.voice = true;
            return oai.generateReply(author, text, history, u.inferTimezone([chatId]), chatId, await m.getGroupsByParticipant(chatId), null, turn);
        });
        turns.delivered(chatId);
        await m.logInteraction({ chatId, groupName: "", isGroup: false, author, incoming: `(call) ${text.split("\n").pop()}`, action: "call-answer", reply: reply.answer });
        // A job started or a login link sent: the chat carries it on when it
        // comes back, the same as after a typed request.
        if (reply.waits) void afterReply(chatId, text, reply.waits, reply.answer).catch(e => console.error(`goal after call in ${chatId}:`, e?.message || e));
        // What they should have in writing goes to the chat now, for real; the
        // voice is told whether it went, so it never claims a send that didn't happen.
        const { spoken, chat } = voice.splitForChat(reply.answer);
        let sent = false;
        if (chat) {
            sent = await sayAndRemember(chatId, chat).catch(() => false);
            console.log(`[voice] …${chatId.split("@")[0].slice(-4)}: written details ${sent ? "sent to the chat" : "NOT sent"} (${chat.length} chars)`);
        }
        return voice.spokenAfterSend(spoken, chat, sent);
    },
    remember: async (chatId: string, callId: string, text: string, author: string, call?: { lines: { who: "them" | "gepetel"; text: string }[]; test: boolean }) => {
        await m.archiveSent(chatId, `call-${callId}`, text);
        await m.logInteraction({ chatId, groupName: "", isGroup: false, author, incoming: "(phone call)", action: "phone-call", reply: text });
        if (call?.lines?.length) void rememberCall(chatId, callId, author, call.lines, call.test);
    },
    // A call Gepetel placed to a business (voiceOutbound.ts): read how it went,
    // then an ordinary 1:1 turn tells them and does the sensible next things.
    missionDone: async (mission: import("./voiceOutbound.js").Mission, transcript: string) => {
        const o = await outbound.extractOutcome(voiceDeps.client, mission, transcript);
        console.log(`[voice] call to ${mission.business_name}: reached=${o.reached} done=${o.done}${mission.test ? " (test)" : ""}`);
        outbound.recordOutcome(mission.id, o);
        calls.missionOutcome(mission.id, o);
        await followUpTurn(mission.chatId, outbound.outcomeNote(mission, o), "call-outcome");
    },
};
/**
 * After a call: a short summary of the whole call into the chat's history,
 * and their own durable facts plus what's still open into their memory, so
 * the next call or WhatsApp message picks up where it ended (callSummary.ts).
 */
async function rememberCall(chatId: string, callId: string, author: string, lines: { who: "them" | "gepetel"; text: string }[], test: boolean): Promise<void> {
    try {
        const tz = u.inferTimezone([chatId]);
        const recent = await m.getRecentMessages(chatId, 12);
        const language = u.conversationLanguage([...recent].reverse().filter(x => x.from && x.from !== "Gepetel").slice(0, 6).map(x => x.text), chatId);
        const sum = await callSummary.summarise(lines, language, author);
        if (!sum) return;
        await m.archiveSent(chatId, `call-${callId}-summary`, callSummary.summaryNote(sum, u.currentTimeString(tz, new Date()), test));
        const week = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
        for (const fact of sum.facts) await memory.remember(chatId, { summary: fact, tags: ["phone-call"] }).catch(() => null);
        for (const open of sum.open) await memory.remember(chatId, { summary: open, tags: ["phone-call", "open"], until: week }).catch(() => null);
        console.log(`[voice] ${callId} summary kept: ${sum.facts.length} fact(s), ${sum.open.length} open`);
    } catch (e: any) {
        console.error(`[voice] summarising ${callId} failed: ${calls.errLine(e)}`);
    }
}

/** Today's call time is used up: once a day, a note with the link to more (pay.html?calls=1). */
async function callLimitNote(chatId: string): Promise<void> {
    if (!(await vm.claimLimitNotice(chatId))) return;
    const who = await voiceDeps.lookup(chatId);
    const mine = await vm.plan(chatId);
    const msg = await oai.generateCallLimitMessage(who.author, mine.dailyMinutes + mine.extraMinutes, who.language, who.timezone);
    const text = `${msg.answer.trim()}\n${vm.payLink(u.publicBaseUrl(), chatId)}`;
    await sayAndRemember(chatId, text);
    await m.logInteraction({ chatId, groupName: "", isGroup: false, author: who.author, incoming: "(call minutes used up)", action: "call-limit", reply: text });
    console.log(`[voice] …${chatId.split("@")[0].slice(-4)}: today's call time used up, told them`);
}

app.post('/voice/openai', express.text({ type: "*/*", limit: "256kb" }), async (req, res) => {
    if (!voice.enabled()) { res.status(404).end(); return; }
    const status = await voice.handleWebhook(typeof req.body === "string" ? req.body : "", req.headers as any, voiceDeps);
    res.status(status).end();
});

// A test call from the browser (voice.ts startBrowserCall), behind the admin
// password and only ever as the creator's own chat. Works with VOICE_ENABLED
// off: it is how the voice is tried before a phone line exists.
const creatorChat = () => { const d = u.phoneDigits(process.env.CREATOR_PHONE); return d ? `${d}@s.whatsapp.net` : ""; };
app.get('/voice/test', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    const chatId = creatorChat();
    const who = chatId ? (await voiceDeps.lookup(chatId)).author || chatId.split("@")[0] : "(CREATOR_PHONE not set)";
    res.set("Cache-Control", "no-store").send(voiceTestPage(admin.escapeHtml(who)));
});
app.post('/voice/test/session', express.text({ type: "application/sdp", limit: "64kb" }), async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    try {
        const asked = String(req.query.voice || "");
        const model = String(req.query.model || "");
        const env: Record<string, string | undefined> = { ...process.env };
        if (voice.MALE_VOICES.includes(asked)) env.VOICE_VOICE = asked;
        if (TEST_MODELS.includes(model)) env.VOICE_MODEL = model;
        const speed = Number(req.query.speed);
        if (speed >= 0.8 && speed <= 1.5) env.VOICE_SPEED = String(speed);
        // The outbound test: the creator plays the business (POST /voice/test/mission first).
        const mission = req.query.mission ? outbound.getMission(String(req.query.mission)) : undefined;
        if (req.query.mission && (!mission || !mission.test || mission.chatId !== creatorChat())) { res.status(404).type("text/plain").send("no such test mission"); return; }
        const r = await voice.startBrowserCall(typeof req.body === "string" ? req.body : "", creatorChat(), voiceDeps, env, fetch, mission);
        if (r.sdp) res.type("application/sdp").send(r.sdp);
        else res.status(r.status).type("text/plain").send(r.why || "failed");
    } catch (e: any) {
        console.error(`[voice] test call failed: ${calls.errLine(e)}`);
        res.status(500).type("text/plain").send("failed to start the call");
    }
});
// The outbound test: a brief like call_business would get, no number — the
// creator then plays the business in the browser.
// The creator has Gepetel phone someone, the same as call_business on his
// Claude connector (any number: the creator's one exception), for when the
// connector's tool list hasn't picked the tool up yet. Admin password only.
// Twilio: the person a dial-first call rang has picked up (voiceOutbound.ts).
// Signed by us in the URL; it only wakes the call that is waiting for it.
app.post('/voice/answered', express.urlencoded({ extended: false, limit: "16kb" }), (req, res) => {
    const key = String(req.query.k || ""), ts = Number(req.query.ts), sig = String(req.query.sig || "");
    if (!outbound.answeredOk(key, ts, sig, process.env.VOICE_CALLBACK_SECRET)) { console.log("[voice] answered notice rejected (bad signature or stale)"); res.status(403).end(); return; }
    const status = String(req.body?.CallStatus || "");
    if (status && status !== "in-progress" && status !== "answered") { res.status(200).end(); return; }
    outbound.markAnswered(key);
    res.status(200).end();
});

app.post('/voice/call', express.json({ limit: "16kb" }), async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    const chatId = creatorChat();
    if (!chatId) { res.status(400).json({ error: "no CREATOR_PHONE" }); return; }
    const r = await outbound.startMission({ ...(req.body || {}), user_confirmed: true }, { chatId, author: (await m.getPersonName(u.phoneDigits(chatId)).catch(() => "")) || "", timezone: u.inferTimezone([chatId]) }, process.env, fetch, undefined, oai.verifyBusinessPhone, { anyNumber: true });
    res.status(r.called ? 200 : 400).json(r);
});

app.post('/voice/test/mission', express.json({ limit: "16kb" }), async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    const chatId = creatorChat();
    const who = await voiceDeps.lookup(chatId);
    const mission = outbound.testMission(req.body || {}, { chatId, author: who.author, timezone: who.timezone });
    if (!mission) { res.status(400).type("text/plain").send("needs business_name and goal"); return; }
    res.json({ id: mission.id });
});
// Grok: no browser WebRTC, so the page streams its microphone through the
// relay (voiceGrok.ts). The authenticated POST hands out a one-use ticket for
// the socket.
app.post('/voice/test/grok/start', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    if (!voiceGrok.configured()) { res.status(503).type("text/plain").send("GROK_API_KEY is not set"); return; }
    if (voice.liveCall(creatorChat())) { res.status(409).type("text/plain").send("already on a call"); return; }
    const t = voiceGrok.mintTicket({ voice: String(req.query.voice || ""), speed: Number(req.query.speed) });
    res.json({ ws: `${voiceGrok.WS_PATH}?t=${encodeURIComponent(t)}` });
});
// Call quality (voiceQuality.ts): the page's half at the end of a test call,
// and the relay's own resources while one runs.
app.post('/voice/test/quality', express.json({ limit: "16kb" }), async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    quality.clientReport(creatorChat(), req.body || {});
    res.status(204).end();
});
app.get('/voice/test/resources', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    res.set("Cache-Control", "no-store").json(quality.current());
});
app.post('/voice/test/hangup', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    await voice.hangUp(creatorChat(), voiceDeps);
    res.status(204).end();
});

// Every call of a Bucharest day (callLog.ts), behind the admin password: when,
// which way, who, the model and route, how it ended, how long the accept
// took, the asks, quality, and each call's timeline and transcript. The JSON
// is the same data, for reading with curl.
const callsDay = (q: any) => { const d = String(q.day || ""); return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : vm.bucharestDay(); };
app.get('/voice/calls.json', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    try {
        const day = callsDay(req.query);
        const rows = await calls.dayRows(day);
        res.set("Cache-Control", "no-store").json({ day, summary: calls.summaryLine(day, rows), calls: rows });
    } catch (e: any) {
        console.error(`[voice] listing calls failed: ${calls.errLine(e)}`);
        res.status(500).json({ error: "internal error" });
    }
});
app.get('/voice/calls', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    try {
        const day = callsDay(req.query);
        res.set("Cache-Control", "no-store").send(calls.renderReport(day, await calls.dayRows(day)));
    } catch (e: any) {
        console.error(`[voice] listing calls failed: ${calls.errLine(e)}`);
        res.status(500).send("internal error");
    }
});

// Call plans (voiceMinutes.ts), behind the admin password: who gets how many
// minutes a day, and whose caller ID is trusted (answered directly, may phone
// businesses). Kept in Mongo so no numbers live in config.
app.get('/voice/plans', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    try {
        const docs: any[] = await vm.VoiceMinutes.find({ $or: [{ dailyMinutes: { $ne: null } }, { direct: true }, { extraMinutes: { $gt: 0 } }] }).lean();
        const free = vm.freeMinutes(), today = vm.bucharestDay();
        res.set("Cache-Control", "no-store").json(docs.map(d => ({
            chatId: d.chatId, dailyMinutes: d.dailyMinutes ?? null, direct: !!d.direct, extraMinutes: d.extraMinutes || 0,
            perDay: vm.perDayOf(d, free), remainingS: vm.remainingSeconds(d, today, free),
        })));
    } catch (e: any) {
        console.error("[voice] listing plans failed:", e?.message || e);
        res.status(500).json({ error: "internal error" });
    }
});
app.post('/voice/plan', async (req, res) => {
    if (!admin.reviewAuthOk(req, res)) return;
    const { phone, dailyMinutes, direct } = req.body || {};
    const digits = voice.normalizeNumber(String(phone || ""), process.env.VOICE_COUNTRY_CODE || "40");
    if (!digits) { res.status(400).json({ error: "phone is not a number" }); return; }
    if (dailyMinutes !== undefined && !vm.validDailyMinutes(dailyMinutes)) { res.status(400).json({ error: "dailyMinutes must be null or a whole number 0..1440" }); return; }
    if (direct !== undefined && typeof direct !== "boolean") { res.status(400).json({ error: "direct must be true or false" }); return; }
    const chatId = `${digits}@s.whatsapp.net`;
    try {
        const p = await vm.setPlan(chatId, { dailyMinutes, direct });
        console.log(`[voice] plan for …${digits.slice(-4)}: ${p.dailyMinutes} min/day${p.direct ? ", direct" : ""}`);
        res.json({ chatId, ...p });
    } catch (e: any) {
        console.error("[voice] setting a plan failed:", e?.message || e);
        res.status(500).json({ error: "internal error" });
    }
});

// `/whapi` is where whapi.cloud has always posted; `/wa` is the provider-neutral
// name to point wa-gateway (or anything later) at. Both do the same thing.
app.post('/whapi', handleWebhook);
app.post('/wa', handleWebhook);

// The review pages (admin.ts) and the scheduler's endpoints (cron.ts).
admin.registerAdminRoutes(app, { processIncomingMessage });
cron.registerCronRoutes(app);

const MAX_DAILY_LIMIT = 10000;

// Payment callback: adds `additional` messages/day to a group's limit — but ONLY
// ONCE per group (the free extension). Body: { groupId, userId, additional, email }
// — secret in X-Payment-Secret header. Announces in the group and DMs the user.
const applyPaymentExtension: express.RequestHandler = async (req, res) => {
    const { groupId, userId, additional, email } = req.body;
    const add = Number(additional);
    if (!groupId || !userId || ![100, 200, 500].includes(add)) {
        res.status(400).json({ error: 'invalid parameters' });
        return;
    }

    // Apply the extension once (atomic). If already used, tell the caller — it
    // shows "already extended" instead of the on-the-house success.
    let newLimit: number;
    let r: any;
    try {
        r = await m.extendDailyLimitOnce(groupId, add, String(email || ""));
        if (r.notFound) { res.status(404).json({ error: 'group_not_found' }); return; }
    } catch (err) {
        console.error('Payment callback DB error:', err);
        res.status(500).json({ error: 'internal error' });
        return;
    }

    // Ping the creator on EVERY pay attempt (success OR already-extended).
    try {
        const grp: any = await m.getGroupByChatId(groupId);
        const gName = grp?.name || groupId;
        const payer = (await m.getPersonName(userId)) || "Someone";
        await tellCreator(r.alreadyUsed
            ? `🛒 ${payer} tried to extend "${gName}" (+${add}/day) but it was already extended — no change.${email ? ` Email: ${email}` : ""}`
            : `🛒 ${payer} extended "${gName}" by +${add} → ${r.newLimit} msgs/day.${email ? ` Email: ${email}` : ""}`);
    } catch (e) { console.error("creator attempt ping failed:", e); }

    if (r.alreadyUsed) { res.status(409).json({ error: 'already_extended' }); return; }
    newLimit = r.newLimit!;

    // Notifications are best-effort and run BEFORE we respond: on Cloud Functions
    // gen2 the instance CPU is throttled once the HTTP response is flushed, so any
    // async work awaited after res.json() may never complete. We swallow errors
    // here so a notification failure doesn't turn into a 500 (which would make the
    // provider retry and re-announce the already-applied limit).
    try {
        const group: any = await m.getGroupByChatId(groupId);
        const groupName: string = group?.name || groupId;
        const members = u.stripBot(group?.participants || []);
        const language = u.inferLanguage(members);
        const timezone = u.groupZone(group).timezone;

        // Resolve the paying member's display name.
        const userLanguage = u.inferLanguage([userId]);
        const userTimezone = u.inferTimezone([userId]);
        const memberName = (await m.getPersonName(userId)) || "Someone";

        // Announce in the group (don't reset messagesSinceLastSend — not a reactive reply).
        // Not in a group he has left (GEP-209): the payer still hears it below.
        if (await m.botLeftGroup(groupId)) {
            console.log(`Payment for ${groupId}: he is no longer in the group — no announcement there.`);
        } else {
            const groupMsg = await oai.generatePaymentGroupMessage(memberName, newLimit, language, timezone);
            if (groupMsg.answer) {
                await sayAndRemember(groupId, groupMsg.answer);
                await m.recordGroupAnnouncement(groupId, groupMsg.answer);
            }
            await m.logInteraction({ chatId: groupId, groupName, isGroup: true, author: "", incoming: "(payment callback)", action: "replied", reply: groupMsg.answer });
        }

        // Confirm to the paying user via DM, continuing their conversation thread.
        const dmGroup: any = await m.getGroupByChatId(userId);
        const dmMsg = await oai.generatePaymentDmConfirmation(memberName, groupName, newLimit, userLanguage, userTimezone);
        await sayAndRemember(userId, dmMsg.answer);
    } catch (err) {
        console.error('Payment callback notification error:', err);
    }

    // What the limit kept him from answering there, now that the group has read
    // the announcement (GEP-374). Not awaited: the checkout page has its answer.
    if (u.isGroupChatId(groupId)) void usage.inChat(groupId, () => backlog.catchUpChat(groupId, true, catchUpRunner))
        .catch(e => console.error(`catch-up after the raise in ${groupId}:`, e?.message || e));

    console.log(`Payment callback: ${userId} extended ${groupId} by +${add} -> ${newLimit} msgs/day`);
    res.json({ status: 'ok', added: add, newLimit });
};

// Cross-origin caller (the Vercel-hosted checkout) — proves itself with the shared
// secret. Kept working so rolling back to Vercel + Cloud Functions needs no code change.
app.post('/payment/callback', (req, res, next) => {
    if (!u.secretEquals(req.get('X-Payment-Secret'), process.env.PAYMENT_SECRET)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    applyPaymentExtension(req, res, next);
});

// Same-origin checkout: pay.html now ships from this app's own frontend bundle, so
// the browser posts straight here and there is no secret to relay. This replaces
// website/api/extend.js, which was equally unauthenticated from the browser's side
// — it held the secret server-side and forwarded. Same exposure, one less hop.
app.post('/api/extend', applyPaymentExtension);

// The same checkout for call minutes (pay.html?calls=1): +N minutes a day,
// once per person, "on the house" — the group extension's rules, per person.
app.post('/api/extend-calls', async (req, res) => {
    const { userId, additional, email } = req.body || {};
    const add = Number(additional);
    const chatId = String(userId || "");
    if (!/^\d{8,15}@s\.whatsapp\.net$/.test(chatId) || !vm.EXTENSIONS.includes(add)) {
        res.status(400).json({ error: 'invalid parameters' });
        return;
    }
    let r: { alreadyUsed?: boolean; perDay?: number };
    try {
        if (!(await voiceDeps.lookup(chatId)).known) { res.status(404).json({ error: 'user_not_found' }); return; }
        r = await vm.extendOnce(chatId, add, String(email || ""));
    } catch (err) {
        console.error('Call minutes extension DB error:', err);
        res.status(500).json({ error: 'internal error' });
        return;
    }
    try {
        const payer = (await m.getPersonName(chatId)) || "Someone";
        await tellCreator(r.alreadyUsed
            ? `📞 ${payer} tried to add call time (+${add} min/day) but already had the extension — no change.${email ? ` Email: ${email}` : ""}`
            : `📞 ${payer} added call time: +${add} → ${r.perDay} min/day.${email ? ` Email: ${email}` : ""}`);
    } catch (e) { console.error("creator attempt ping failed:", e); }
    if (r.alreadyUsed) { res.status(409).json({ error: 'already_extended' }); return; }
    // Best effort, before answering (see applyPaymentExtension).
    try {
        const who = await voiceDeps.lookup(chatId);
        const name = (await m.getPersonName(chatId)) || who.author || "Someone";
        const dm = await oai.generateCallsExtendedConfirmation(name, r.perDay!, who.language, who.timezone);
        await sayAndRemember(chatId, dm.answer);
    } catch (err) { console.error('Call minutes confirmation error:', err); }
    console.log(`Call minutes: …${chatId.split("@")[0].slice(-4)} +${add} -> ${r.perDay} min/day`);
    res.json({ status: 'ok', added: add, perDay: r.perDay });
});

// Public send API: lets an authorised 3rd party post a message to a group, which
// Gepetel then sends verbatim. Auth: X-Api-Key header must equal PUBLIC_API_KEY.
// Body: { groupId, message } where groupId is the WhatsApp chat id (…@g.us).
app.post('/api/send', async (req, res) => {
    if (!u.secretEquals(req.get('X-Api-Key'), process.env.PUBLIC_API_KEY)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }

    const { groupId, message } = req.body || {};
    const text = String(message ?? "").trim();
    if (!groupId || !u.isGroupChatId(groupId) || !text) {
        res.status(400).json({ error: 'invalid parameters' });
        return;
    }

    // Only groups Gepetel already belongs to — we won't message unknown chats.
    const group: any = await m.getGroupByChatId(groupId);
    if (!group) {
        res.status(404).json({ error: 'group_not_found' });
        return;
    }
    // Nor one he has left (GEP-209): the send would fail at the gateway, or
    // land after a re-add before anyone was greeted.
    if (group.botPresent === false) {
        res.status(409).json({ error: 'not_in_group' });
        return;
    }

    try {
        const { ok, archived } = await sayAndArchive(groupId, text);
        if (!ok) {
            res.status(502).json({ error: 'send_failed' });
            return;
        }
        // Treat like a system announcement: refresh lastReply* (so the reply gate
        // knows Gepetel just spoke) without resetting the gossip counter or the
        // OpenAI thread — this isn't a model-generated reactive reply.
        await m.recordGroupAnnouncement(groupId, text);
        await m.logInteraction({ chatId: groupId, groupName: group.name || "", isGroup: true, author: "(api)", incoming: "(api send)", action: "replied", reply: archived });
        console.log(`API send -> ${groupId}: ${text}`);
        res.json({ status: 'ok' });
    } catch (error) {
        console.error('API send error:', error);
        res.status(500).json({ error: 'internal error' });
    }
});

// The device relay's HTTP half. The WebSocket half needs the http.Server, so it
// is attached below where that exists — under Cloud Functions there is no server
// to attach to and no paired computer either, so the routes alone are correct.
device.registerDeviceRoutes(app);
// Gepetel's own MCP server, for people who add him to their own client.
usermcp.registerUserMcpRoutes(app);
// Gmail and Calendar through Google's plain APIs, for a connector whose Google
// MCP server refuses its login (googleRest.ts). The bearer is the person's own
// Google token, passed on to Google and never kept.
app.post("/google-mcp/:service", async (req, res) => {
    const service = req.params.service === "gmail" || req.params.service === "calendar" ? req.params.service : null;
    if (!service) { res.status(404).end(); return; }
    const [status, body] = await googleRest.handle(service, String(req.get("authorization") || ""), req.body || {});
    if (body === null) res.status(status).end(); else res.status(status).json(body);
});
app.get("/google-mcp/:service", (_req, res) => { res.status(405).set("Allow", "POST").end(); });

// An Apple (iCloud) calendar, as an MCP server of our own (appleCal.ts). The
// bearer is a token of ours; the Apple login it stands for never leaves here.
app.post(appleCal.PATH, async (req, res) => {
    const [status, body] = await appleCal.handle(String(req.get("authorization") || ""), req.body || {}, async token => {
        const login = await appleStore.loginFor(token);
        return login ? appleDav.icloudDav(login) : null;
    });
    if (body === null) res.status(status).end(); else res.status(status).json(body);
});
app.get(appleCal.PATH, (_req, res) => { res.status(405).set("Allow", "POST").end(); });

// Where that calendar is signed in: Apple ID and an app-specific password,
// typed on this page and nowhere else. Never cached, never logged.
const applePageHeaders = (res: express.Response) => res.set({ "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" }).type("html");
app.get("/apple/:state", async (req, res) => {
    const pending = await appleStore.getPending(String(req.params.state || "")).catch(() => null);
    if (!pending) { const w = applePage.words("English"); applePageHeaders(res).status(404).send(applePage.messagePage("English", false, w.expiredTitle, w.expired)); return; }
    applePageHeaders(res).send(applePage.formPage(pending.language, `/apple/${pending.state}`, pending.attempts >= appleStore.MAX_ATTEMPTS ? "tooMany" : ""));
});
app.post("/apple/:state", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    const state = String(req.params.state || "");
    const pending = await appleStore.getPending(state).catch(() => null);
    if (!pending) { const w = applePage.words("English"); applePageHeaders(res).status(404).send(applePage.messagePage("English", false, w.expiredTitle, w.expired)); return; }
    const w = applePage.words(pending.language), action = `/apple/${pending.state}`;
    const appleId = String(req.body?.apple_id || "").trim().slice(0, 200), raw = String(req.body?.app_password || "").slice(0, 200);
    const again = (problem: Parameters<typeof applePage.formPage>[2]) => applePageHeaders(res).send(applePage.formPage(pending.language, action, problem, appleId));
    if (!appleId || !raw.trim()) { again("missing"); return; }
    // Counted before Apple is asked: this page must not be a way to try passwords.
    if (await appleStore.countAttempt(state) > appleStore.MAX_ATTEMPTS) { again("tooMany"); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(appleId)) { again("refused"); return; }
    if (!appleDav.looksLikeAppPassword(raw)) { again("notAppPassword"); return; }
    let done;
    try {
        done = await oai.completeAppleCalendar(state, { appleId, appPassword: appleDav.normalizePassword(raw) });
    } catch (e: any) {
        if (e instanceof AppleError && e.status === 401) { again("refused"); return; }
        if (String(e?.message) === "expired") { applePageHeaders(res).status(404).send(applePage.messagePage(pending.language, false, w.expiredTitle, w.expired)); return; }
        console.error(`apple calendar sign-in for …${pending.chat_id.split("@")[0].slice(-4)}: ${String(e?.message || e).slice(0, 200)}`);
        again("tryLater");
        return;
    }
    const lang = pending.language;
    if (!done.ok) {
        console.error(`apple calendar: connecting for ${done.chatId} failed — ${done.reason}`);
        await m.logInteraction({ chatId: done.chatId, groupName: done.groupName, isGroup: u.isGroupChatId(done.chatId), author: "(apple)", incoming: `(connect ${done.label} failed)`, action: "connector-failed", reply: done.reason || "" });
        applePageHeaders(res).send(applePage.messagePage(lang, false, w.failedTitle, w.failed(done.reason || "unknown error")));
        return;
    }
    await m.logInteraction({ chatId: done.chatId, groupName: done.groupName, isGroup: !!done.groupName, author: "(apple)", incoming: `(connected ${done.label})`, action: "connector", reply: "" });
    applePageHeaders(res).send(applePage.messagePage(lang, true, w.doneTitle(done.label), w.done));
    await carryOnAfterConnect(done, lang);
});

// Register the Express app as a Google Cloud Function (gen2) entry point.
http("app", app);

// When not running inside Cloud Run / Cloud Functions, start a local server.
if (!process.env.K_SERVICE) {
    const PORT = Number(process.env.PORT) || 8080;
    // '::' is dual-stack in Node, and the Pi needs both families: the healthcheck
    // runs inside the container against IPv6 localhost, while the proxy reaches the
    // container over IPv4. HOST stays overridable for a box with no IPv6.
    const HOST = process.env.HOST || '::';
    const server = app.listen(PORT, HOST, () => {
        console.log(`Server is running on port ${PORT}`);
    });
    // Reminders are looked at every minute, so one set for 9:10 arrives at
    // 9:10 — and a call they asked for rings on time (cron.startReminderTick).
    cron.startReminderTick();
    sheetPass.start();   // sheets a group asked to have kept up to date (GEP-375)
    // Paired computers dial in here and hold the socket open.
    device.attachHub(server);
    // Restarted between an outage's close and the end of its catch-up: finish it.
    void backlog.startup(outage.isOpen, runCatchUp);
    // The voice test page's Grok calls stream through here.
    voiceGrok.attachGrokTest(server, voiceDeps, creatorChat);
}
