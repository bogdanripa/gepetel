// What the schedulers call: the hourly tick (reminders, scheduled tasks,
// outreach follow-ups and summaries) and the unprompted posts — plus the
// growth opener, which a group mention sends. Moved out of app.ts as it was
// (2026-10-15); app.ts mounts it with registerCronRoutes.
import attention from "./attention.js";
import voice from "./voice.js";
import vm from "./voiceMinutes.js";
import express from "express";
import wa from "./wa.js";
import oai from "./oai.js";
import m from "./mongo.js";
import u from "./util.js";
import links from "./links.js";
import tg from "./telegram.js";
import { sayAndRemember } from "./say.js";
import nameDays, { type NameDayDeps, type NameDayGroup } from "./nameDays.js";

const router = express.Router();

// Growth: a frequent group member is written to privately — with a plain hello
// and nothing else. Whether the idea of another group ever comes up is decided
// later, inside the conversation this opens (growth-warmup.txt,
// mongo.noteOutreachReply); it never travels in this message.
// mongo.recordUserMention atomically claims each outreach against a single
// mention, so concurrent messages can never produce two. Up to
// GROWTH_MAX_NUDGES over a person's lifetime, spaced by a long cooldown and
// gated on fresh engagement — see recordUserMention for the exact rules.
export async function sendGrowthOpener(authorPhone: string, name: string, attempt: number = 1) {
    const to = String(authorPhone || "").replace(/\D/g, "");
    if (!to) return;
    const language = u.inferLanguage([to]);
    const timezone = u.inferTimezone([to]);
    // The group they know him from: the hook for the hello, and what he can ask
    // them about once they reply.
    const shared = await m.recentSharedGroup(to).catch(() => ({ name: "", chatId: "" }));
    const groupName = shared.name;
    await m.setOutreachGroup(to, groupName, shared.chatId);
    const opener = await oai.generateGrowthOpener(await oai.firstNameOf(to, name), groupName, language, timezone, attempt);
    // Through sayAndRemember, and addressed the way a 1:1 chat is addressed, so
    // the hello lands in the same archive their reply will be read against.
    // Sent bare, it left the model answering a message it could not see.
    const chatId = `${to}@s.whatsapp.net`;
    await sayAndRemember(chatId, opener.answer);
    await attention.noteSent(chatId, "growth-opener");
    await m.logInteraction({ chatId, groupName: "", isGroup: false, author: name, incoming: "(growth opener)", action: "growth-opener", reply: opener.answer });
    console.log(`Growth opener #${attempt} sent to ${to} (hook: ${groupName || "none"})`);
}

// A chat he opened that has trailed off gets picked up once, and at most twice,
// the way a person would — then he leaves it alone. Everything that decides
// whether one is owed (the gap, the cap, civilised hours, whether they asked
// him to stop, whether the last word was actually his) lives in
// mongo.claimDueOutreachFollowUps, which claims each one before it is sent.
async function sendOutreachFollowUps(): Promise<number> {
    const due = await m.claimDueOutreachFollowUps();
    let sent = 0;
    for (const person of due) {
        try {
            const language = u.inferLanguage([person.phone]);
            const timezone = u.inferTimezone([person.phone]);
            const row: any = await m.getOutreachState(person.phone).catch(() => null);
            const note = await oai.generateOutreachFollowUp(
                await oai.firstNameOf(person.phone, person.name), person.groupName, person.lastLine, language, timezone,
                person.attempt, Number(row?.outreachReplies || 0),
            );
            if (!note.answer) continue;
            const chatId = `${person.phone}@s.whatsapp.net`;
            if (!(await attention.mayReach(chatId, "growth-followup")).ok) continue;
            if (await sayAndRemember(chatId, note.answer)) {
                await attention.noteSent(chatId, "growth-followup");
                await m.logInteraction({ chatId, groupName: "", isGroup: false, author: person.name, incoming: "(outreach follow-up)", action: "growth-followup", reply: note.answer });
                console.log(`Outreach follow-up #${person.attempt} sent to ${chatId}`);
                sent++;
            }
        } catch (e) {
            console.error(`Outreach follow-up for ${person.phone} failed:`, e);
        }
    }
    if (due.length) console.log(`Outreach follow-ups: due=${due.length} sent=${sent}`);
    return sent;
}


// Conversations Gepetel said he'd come back to — and does, once, at a civilised
// hour where they live. Everything that decides whether one is actually owed
// (the quiet period, the opt-out, whether the last nudge was ever answered)
// lives in mongo.claimDueFollowUps, which claims each row before it is sent.
async function sendFollowUps(): Promise<number> {
    const due = await m.claimDueFollowUps();
    let sent = 0;
    for (const item of due) {
        try {
            const phone = item.chatId.split("@")[0];
            // One budget for everything unprompted (attention.ts). A nudge held
            // back is let go rather than kept for later: by then it is stale.
            if (!(await attention.mayReach(item.chatId, "follow-up")).ok) { await m.dropFollowUp(item.chatId).catch(() => {}); continue; }
            const note = await oai.generateFollowUp(
                await oai.firstNameOf(phone, item.name), item.about, item.lastLine,
                item.language || u.inferLanguage([phone]), u.inferTimezone([phone]),
                item.since, item.facts,
            );
            // Nothing left to ask: what happened since answered it. The row is
            // already claimed, so it is not tried again — and it must not sit
            // there as a nudge nobody answered, which would block the next one.
            if (!note.answer) { await m.dropFollowUp(item.chatId).catch(() => {}); console.log(`Follow-up for ${item.chatId} dropped: overtaken by what happened since.`); continue; }
            if (await sayAndRemember(item.chatId, note.answer)) {
                await m.noteFollowUpSent(item.chatId, note.answer).catch(() => {});
                await attention.noteSent(item.chatId, "follow-up");
                await m.logInteraction({ chatId: item.chatId, groupName: "", isGroup: false, author: item.name, incoming: "(follow-up)", action: "follow-up", reply: note.answer });
                console.log(`Follow-up sent to ${item.chatId} (${item.about.slice(0, 60)})`);
                sent++;
            }
        } catch (e) {
            console.error(`Follow-up for ${item.chatId} failed:`, e);
        }
    }
    if (due.length) console.log(`Follow-ups: due=${due.length} sent=${sent}`);
    return sent;
}

// Telling someone, once, that their own mail or calendar would answer the thing
// they asked. Same rails as the follow-ups: mongo decides who (and claims the
// row), this writes the line and sends it.
//
// The name goes in WHOLE, as stored. Slicing the first token off in code turned
// a contact saved "nachiu adrian" into "Hey nachiu" — the surname. Which part
// someone is actually called is a judgement, so prompts/voice.txt makes it the
// writer's, with "use no name at all" as the fallback.
async function sendCapabilityNudges(): Promise<number> {
    // Off unless CAPABILITY_NUDGES=on. Every other unprompted message Gepetel
    // sends answers something a person said or asked for; this one is the first
    // that is purely his idea, so it ships inert and is switched on deliberately
    // — and the same switch turns it straight back off without a deploy, since
    // it is read here on every tick rather than at import.
    if (String(process.env.CAPABILITY_NUDGES || "").toLowerCase() !== "on") return 0;
    const due = await m.claimDueCapabilityNudges();
    let sent = 0;
    for (const item of due) {
        try {
            const phone = item.chatId.split("@")[0];
            if (!(await attention.mayReach(item.chatId, "capability-nudge")).ok) { await m.releaseCapabilityNudge(item.chatId, item.capability); continue; }
            const note = await oai.generateCapabilityNudge(
                await oai.firstNameOf(phone, item.name), item.capability, item.evidence,
                item.language || u.inferLanguage([phone]), u.inferTimezone([phone]),
            );
            // The writer's veto: it sees the line itself and can tell a real
            // "did X write back?" from "how do I open a Gmail account?", which
            // the keyword match that found the candidate cannot. A vetoed claim
            // goes back so a better line later still earns one.
            if (!note.answer || /^no\b/i.test(note.answer.trim())) {
                await m.releaseCapabilityNudge(item.chatId, item.capability);
                console.log(`Capability nudge (${item.capability}) for ${item.chatId} dropped — the line wasn't a request it would have answered: "${item.evidence.slice(0, 60)}"`);
                continue;
            }
            if (await sayAndRemember(item.chatId, note.answer)) {
                await attention.noteSent(item.chatId, "capability-nudge");
                await m.logInteraction({ chatId: item.chatId, groupName: "", isGroup: false, author: item.name, incoming: "(capability nudge)", action: `capability-nudge:${item.capability}`, reply: note.answer });
                console.log(`Capability nudge (${item.capability}) sent to ${item.chatId} — about: ${item.evidence.slice(0, 60)}`);
                sent++;
            } else {
                // Nothing reached them, so nothing was spent.
                await m.releaseCapabilityNudge(item.chatId, item.capability);
            }
        } catch (e) {
            console.error(`Capability nudge for ${item.chatId} failed:`, e);
            await m.releaseCapabilityNudge(item.chatId, item.capability).catch(() => {});
        }
    }
    if (due.length) console.log(`Capability nudges: due=${due.length} sent=${sent}`);
    return sent;
}

// Every conversation Gepetel starts himself gets reported to the operator once
// it's over — how the person took it, what they said about having him in their
// group, whether the subject of another group came up and how it landed.
//
// Anonymous, and not as a courtesy: the transcript is stripped of the person's
// name, their group's name, numbers, emails and links before the model ever
// sees it (mongo.claimDueOutreachSummaries), and the prompt is told to keep it
// that way. The operator learns how the outreach is going, not who it was with.
async function reportFinishedOutreach(): Promise<number> {
    if (!tg.isConfigured()) return 0;
    const due = await m.claimDueOutreachSummaries();
    let sent = 0;
    for (const conversation of due) {
        try {
            const summary = await oai.summariseOutreach(conversation.handle, conversation.replies, conversation.transcript);
            if (!summary) continue;
            await tg.notify(`\u{1F4AC} *A chat Gepetel started has ended*\n\n${tg.escapeMarkdown(summary)}`);
            sent++;
        } catch (e) {
            console.error(`Outreach summary for ${conversation.handle} failed:`, e);
        }
    }
    if (due.length) console.log(`Outreach summaries: due=${due.length} sent=${sent}`);
    return sent;
}

// The day's calls in one line to the creator (callLog.ts): yesterday's, at
// the first hourly tick from 08:00 Bucharest, once (claimed in Mongo, so a
// restart or a second tick doesn't send it twice). Nothing on a day without calls.
async function sendCallDigest(now: Date = new Date()): Promise<boolean> {
    if (!tg.isConfigured()) return false;
    const calls = (await import("./callLog.js")).default;
    const day = calls.digestDay(now);
    if (!day) return false;
    const rows = await calls.dayRows(day);
    if (!rows.length || !(await calls.claimDigest(day))) return false;
    const line = calls.summaryLine(day, rows, `${u.publicBaseUrl()}/voice/calls?day=${day}`);
    const sent = await tg.notify(`\u{1F4DE} ${tg.escapeMarkdown(line)}`);
    console.log(`[voice] call digest for ${day}: ${rows.length} call(s), ${sent ? "sent" : "NOT sent"}`);
    return sent;
}

// Shared secret guarding the /cron/* routes, accepted two ways because the two
// schedulers can send it two different ways: Cloud Scheduler sets the X-Cron-Key
// header, while the Pi's cron dispatcher can only send a JSON body. Same secret,
// same strength — and deliberately NOT a query parameter, which would end up in
// every access log along the way.
export function cronKeyOk(req: express.Request): boolean {
    const supplied = req.get('X-Cron-Key') || (req.body && req.body.key);
    return u.secretEquals(supplied, process.env.CRON_SECRET);
}

// Due reminders, delivered. Through sayAndRemember, so a reminder is archived
// and tags whoever it names; and for one they asked to be PHONED for ("sună-mă
// la 9 să…"), the written reminder first and then the call (voice.callThem).
let firingReminders = false;
export async function fireReminders(): Promise<{ due: number; fired: number }> {
    if (firingReminders) return { due: 0, fired: 0 };
    firingReminders = true;
    try {
        return await m.fireDueReminders(sayAndRemember,
            (chatId, what) => voice.callThem(chatId, what, { remaining: c => vm.remaining(c) }));
    } finally { firingReminders = false; }
}

// The scheduler calls in every half hour, which was fine for "remind me
// tomorrow morning" and is not for "call me in ten minutes": a phone that
// rings twenty minutes late is a different thing from a message that does.
// So reminders are also looked at every minute, here. Only reminders — the
// rest of that endpoint keeps its own pace.
export function startReminderTick(everyMs: number = 60_000): NodeJS.Timeout {
    const t = setInterval(() => {
        void fireReminders()
            .then(r => { if (r.fired) console.log(`Reminder tick: due=${r.due} fired=${r.fired}`); })
            .catch(e => console.error("Reminder tick failed:", e?.message || e));
    }, everyMs);
    t.unref();
    return t;
}

// Cron endpoint: delivers due reminders. Called hourly by whichever scheduler is
// live — Cloud Scheduler on GCP, the Pi's own dispatcher on the box.
router.post('/cron/fire-reminders', async (req, res) => {
    if (!cronKeyOk(req)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    try {
        // Through sayAndRemember, so a reminder is archived, tags whoever it names,
        // and opens the follow-up window like anything else he says in a group.
        const result = await fireReminders();
        console.log(`Cron fire-reminders: due=${result.due} fired=${result.fired}`);
        // Scheduled tasks ride the same hourly tick, so no extra Cloud Scheduler
        // job is needed. Their failures must not fail the reminders run.
        let scheduled: any = null;
        try {
            scheduled = await runScheduledTasks();
        } catch (e) {
            console.error('Error firing scheduled tasks:', e);
        }
        // Nudges first, summaries second: a conversation still owed a nudge is
        // not finished, and reporting it as finished would close it early.
        // Things he said he'd come back to. Their own try/catch: a failure here
        // must not take the reminders run down with it.
        try {
            await sendFollowUps();
        } catch (e) {
            console.error('Error sending follow-ups:', e);
        }
        // Capability nudges after the follow-ups, and never in the same tick as
        // one: mongo.claimDueCapabilityNudges refuses a chat that is owed a
        // follow-up, so the two can't both land on the same person.
        let capabilityNudges = 0;
        try {
            capabilityNudges = await sendCapabilityNudges();
        } catch (e) {
            console.error('Error sending capability nudges:', e);
        }
        let outreachFollowUps = 0;
        try {
            outreachFollowUps = await sendOutreachFollowUps();
        } catch (e) {
            console.error('Error sending outreach follow-ups:', e);
        }
        let outreachSummaries = 0;
        try {
            outreachSummaries = await reportFinishedOutreach();
        } catch (e) {
            console.error('Error summarising outreach:', e);
        }
        let callDigest = false;
        try {
            callDigest = await sendCallDigest();
        } catch (e: any) {
            console.error(`[voice] call digest failed: ${String(e?.message || e).replace(/\s+/g, " ")}`);
        }
        res.json({ status: 'ok', ...result, scheduled, capabilityNudges, outreachFollowUps, outreachSummaries, callDigest });
    } catch (error) {
        console.error('Error firing reminders:', error);
        res.status(500).json({ error: 'Failed to fire reminders' });
    }
});

// How a scheduled task reaches the outside world. `generate` covers the kinds
// whose text isn't fixed up front (`generated`); the group's own language and
// region are resolved here so the model writes the way that group talks.
export function scheduledTaskDeps() {
    return {
        sendMessage: wa.sendWhatsAppMessage,
        sendPoll: wa.sendWhatsAppPoll,
        supportsMentions: wa.supportsMentions(),
        checkGroup: (chatId: string) => wa.getGroupInfo(chatId),
        alertPaused: async ({ task, group, reason }: { task: any; group: any; reason: string }) => {
            const e = tg.escapeMarkdown;
            await tg.notify(`⏸ Scheduled task auto-paused\n*${e(task.title || "")}* (${e(task.kind || "")})\nGroup: ${e(group?.name || "?")} (${e(task.chat_id)})\nReason: ${e(reason)}\nReactivate at /scheduled-tasks/`);
        },
        generate: async (task: any, group: any) => {
            const members = u.stripBot(group?.participants || []);
            return await oai.generateScheduledContent(task.kind, task.payload, {
                groupName: group?.name || "",
                region: u.inferRegion(members),
                language: u.inferLanguage(members),
                timezone: task.timezone || u.inferTimezone(members),
            });
        },
    };
}

// Shared by the hourly reminders tick and the manual endpoint below.
async function runScheduledTasks() {
    const result = await m.fireDueScheduledTasks(scheduledTaskDeps());
    console.log(`Scheduled tasks: due=${result.due} fired=${result.fired} skipped=${result.skipped} failed=${result.failed} missed=${result.missed}`);
    return result;
}

// Manual trigger for the same work — handy for testing a task without waiting
// for its hour, and lets scheduled tasks be split onto their own (finer) cron
// later without touching any code.
router.post('/cron/scheduled-tasks', async (req, res) => {
    if (!cronKeyOk(req)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    try {
        res.json({ status: 'ok', ...await runScheduledTasks() });
    } catch (error) {
        console.error('Error firing scheduled tasks:', error);
        res.status(500).json({ error: 'Failed to fire scheduled tasks' });
    }
});

// Pulse (pulse.ts): look out for the people who connected their own services,
// and message them first when something needs them. Every 30 minutes; the
// rules for when it may speak live in pulse.ts.
router.post('/cron/pulse', async (req, res) => {
    if (!cronKeyOk(req)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    try {
        const { runPulse } = await import("./pulse.js");
        res.json({ status: 'ok', pulse: await runPulse() });
    } catch (error) {
        console.error('Error in pulse:', error);
        res.status(500).json({ error: 'Pulse failed' });
    }
});

// The night shift (memory.ts): tidy the notes of every chat that moved
// today — merge, supersede, expire, rewrite its card. Once a day, at night.
router.post('/cron/tidy-memories', async (req, res) => {
    if (!cronKeyOk(req)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    try {
        const { runTidy } = await import("./memory.js");
        res.json({ status: 'ok', tidy: await runTidy() });
    } catch (error) {
        console.error('Error in memory tidy:', error);
        res.status(500).json({ error: 'Memory tidy failed' });
    }
});

// Name days (nameDays.ts): on each of the big ones, one funny note in every
// Romanian-speaking group that has a member celebrating. Rides the hourly
// unprompted cron; NAME_DAYS=off stops it.
const nameDayDeps: NameDayDeps = {
    groups: async (now) => (await m.groupsHeIsIn()).map((g: any): NameDayGroup => {
        const members = u.stripBot(g.participants || []);
        const local = u.localParts(now, u.inferTimezone(members));
        const [year, month, day] = local.ymd.split("-").map(Number);
        return {
            chatId: g.chatId, name: g.name || "", language: u.inferLanguage(members),
            local: { year, month, day, hour: local.hour },
            quiet: u.isAskedOnly(g.askedOnlyUntil, now) || u.inUnpromptedCooldown(g, now),
            noFilter: !!g.noFilter,
            rules: (g.houseRules || []).map((r: any) => String(r?.text || "")).filter(Boolean),
        };
    }),
    // Known members, and everyone who has spoken there: they are in the group.
    members: async (chatId) => [...new Set([
        ...(await m.getKnownMembers(chatId)),
        ...(await m.getCachedMessages(chatId) as any[]).map(x => String(x.from || "")),
        ...(await m.getRecentMessages(chatId, 60)).map(x => String(x.from || "")),
    ].map(n => n.trim()).filter(n => n && n !== "Gepetel"))],
    recent: (chatId) => m.getRecentMessages(chatId, 25),
    claim: (chatId, day) => m.claimNameDay(chatId, day),
    release: (chatId) => m.releaseNameDay(chatId),
    write: async ({ group, day, celebrants, recent }) => {
        // The same clock the unprompted post carries: a line from last week
        // must not read as this morning's.
        const lines: string[] = [];
        let prevAt: Date | undefined;
        for (const msg of recent) {
            const gap = u.gapMarker(prevAt, msg.at);
            if (gap) lines.push(gap);
            prevAt = msg.at || prevAt;
            lines.push(`${msg.from}: ${String(msg.text).slice(0, 300)}`);
        }
        if (prevAt && Date.now() - prevAt.getTime() >= u.CONVERSATION_GAP_MS) lines.push(`[nobody has said anything for ${u.humanGap(Date.now() - prevAt.getTime())} — everything above is OLD]`);
        const members = u.stripBot((await m.getGroupByChatId(group.chatId) as any)?.participants || []);
        return oai.generateNameDayNote({ groupName: group.name, saint: day.saint, celebrants, language: group.language, conversation: lines.join("\n"), rules: group.rules, noFilter: group.noFilter, timezone: u.inferTimezone(members) });
    },
    stranger: (text, members) => u.unknownAddressedName(text, members),
    send: async (chatId, text) => {
        const sent = await sayAndRemember(chatId, text);
        if (sent) {
            await m.markGroupReplied(chatId, text);
            // Read the room afterwards, like any post nobody asked for.
            await m.openUnpromptedWatch(chatId, text);
            await m.logInteraction({ chatId, groupName: "", isGroup: true, author: "", incoming: "(name day)", action: "name-day", reply: text });
        } else {
            // A group he was removed from still reads as his until something
            // notices (one did, 2026-11-30: WhatsApp answered "forbidden" to
            // the note and to the roster alike). Noticed here, it stops being
            // tried every hour, today and on every name day after.
            const info: any = await wa.getGroupInfo(chatId).catch(() => null);
            if (!u.rosterHasBot(info?.participants || [])) {
                await m.setBotPresent(chatId, false);
                console.log(`[name day] ${chatId}: he is no longer in this group — marked, not tried again`);
            }
        }
        return sent;
    },
};
/** Run the name-day notes now. `dryRun` writes them and sends none. */
export async function runNameDayNotes(opts: { dryRun?: boolean } = {}) {
    if (String(process.env.NAME_DAYS || "").toLowerCase() === "off") return [];
    return nameDays.runNameDays(nameDayDeps, new Date(), opts);
}

// Cron endpoint: sends unprompted, gossipy conversation starters to groups that
// are due and currently active. Called hourly by Cloud Scheduler.
router.post('/cron/unprompted', async (req, res) => {
    if (!cronKeyOk(req)) {
        res.status(403).json({ error: 'forbidden' });
        return;
    }
    // Its own concern, and never what fails the hourly run.
    try { await runNameDayNotes(); } catch (error) { console.error("Error in name days:", error); }
    try {
        const groups = await m.getGroupsDueForUnprompted(10);
        const nowHourUTC = new Date().getUTCHours();
        let sent = 0;
        for (const g of groups) {
            try {
                // Defence in depth: the query already excludes these.
                if (u.inUnpromptedCooldown(g)) {
                    console.log(`Unprompted skip ${g.chatId}: in cooldown until ${new Date(g.unpromptedCooldownUntil as any).toISOString()}.`);
                    continue; // do NOT reschedule: the cooldown already moved the slot
                }
                // Safety: never post outside the group's active hours (no 4am gossip).
                const active = u.activeHoursFromHistogram(g.activityByHour);
                if (active && !active.topHoursUTC.includes(nowHourUTC)) {
                    console.log(`Unprompted skip ${g.chatId}: hour ${nowHourUTC} UTC outside active hours.`);
                    continue; // try again next hour; do NOT reschedule
                }
                const members = u.stripBot(g.participants);
                const region = m.inferRegion(members);
                const language = u.inferLanguage(members);
                // Only this group's recent material (GEP-56): older memories are not passed in.
                const topics = await m.getRecentMemoriesText(g.chatId, 10, u.UNPROMPTED_WINDOW_MS);
                // Recent not-yet-ingested messages anchor the gossip in what the
                // group is actually talking about (peek only — reply flow ingests them).
                const cached = await m.getCachedMessages(g.chatId);
                const windowStart = Date.now() - u.UNPROMPTED_WINDOW_MS;
                const recent = u.withinWindow(cached as any[], windowStart).slice(-30);
                if (!recent.length && !topics) {
                    console.log(`Unprompted skip ${g.chatId}: no recent context.`);
                    await m.scheduleNextUnprompted(g.chatId);
                    continue;
                }
                // The only people the post may address: known members, plus everyone
                // who has spoken here (any age — they are still in this group).
                const memberNames = [...new Set([
                    ...(await m.getKnownMembers(g.chatId)),
                    ...(cached as any[]).map(x => String(x.from || "")).filter(Boolean),
                ])];
                // Same clock the reply window carries, for the same reason — and it
                // matters most here. This fires on a SCHEDULE into a silent group, so
                // the newest line can be days old; without the gaps Gepetel opened
                // with "la avionul de la 12" four days after that flight had left.
                const lines: string[] = [];
                let prevAt: Date | undefined;
                for (const msg of recent as any[]) {
                    const at = msg.timestamp ? new Date(msg.timestamp) : undefined;
                    const gap = u.gapMarker(prevAt, at);
                    if (gap) lines.push(gap);
                    prevAt = at || prevAt;
                    lines.push(`${msg.from}: ${String(msg.text).slice(0, 300)}`);
                }
                // How stale the room is at the moment of speaking. This is the line
                // that stops him treating an old plan as something happening today.
                if (prevAt) {
                    const since = Date.now() - prevAt.getTime();
                    if (since >= u.CONVERSATION_GAP_MS) {
                        lines.push(`[nobody has said anything for ${u.humanGap(since)} — everything above is OLD]`);
                    }
                }
                const conversation = lines.join("\n");
                // What the shared pages actually say (GEP-91), so an event's identity and date
                // come from its link rather than the model's memory. Extracted from the
                // UNTRUNCATED texts: a link past the 300-char cut above must still be found.
                // A failure here must never cost the group its post decision: it gives "(none)".
                let linksBlock = "(none)";
                try {
                    const shared = u.extractLinks((recent as any[]).map(x => ({ from: String(x.from || ""), text: String(x.text ?? "") })));
                    if (shared.length) {
                        const reads = await links.readLinks(shared);
                        linksBlock = links.formatLinksBlock(reads);
                        console.log(`Unprompted links ${g.chatId}: ${links.linksLogLine(reads)}`);
                    }
                } catch (error) {
                    console.log(`Unprompted links ${g.chatId}: failed (${(error as any)?.name || "Error"})`);
                }
                const gossip = await oai.generateGossip(g.name || "", region, language, topics, conversation, u.inferTimezone(members), memberNames, linksBlock);
                const stranger = gossip.answer && !gossip.answer.toLowerCase().includes("no answer")
                    ? u.unknownAddressedName(gossip.answer, memberNames) : null;
                if (stranger) {
                    console.log(`Unprompted skip ${g.chatId}: unknown name "${stranger}".`);
                } else if (gossip.answer && !gossip.answer.toLowerCase().includes("no answer")) {
                    console.log(`Unprompted -> ${g.chatId} (${region}/${language}): ${gossip.answer}`);
                    await sayAndRemember(g.chatId, gossip.answer);
                    await m.markGroupReplied(g.chatId, gossip.answer);
                    await m.openUnpromptedWatch(g.chatId, gossip.answer);
                    await m.logInteraction({ chatId: g.chatId, groupName: "", isGroup: true, author: "", incoming: "(unprompted)", action: "unprompted", reply: gossip.answer });
                    sent++;
                }
            } catch (error) {
                console.error(`Unprompted failed for ${g.chatId}:`, error);
            }
            // Roll the next slot, so a dud doesn't retry every hour.
            await m.scheduleNextUnprompted(g.chatId);
        }
        console.log(`Cron unprompted: due=${groups.length} sent=${sent}`);
        res.json({ status: 'ok', due: groups.length, sent });
    } catch (error) {
        console.error('Error in unprompted cron:', error);
        res.status(500).json({ error: 'Failed to run unprompted cron' });
    }
});

export function registerCronRoutes(app: express.Express): void {
    app.use(router);
}

export default { registerCronRoutes, sendGrowthOpener, scheduledTaskDeps, cronKeyOk, fireReminders, startReminderTick, runNameDayNotes };
