import crypto from "crypto";
import mongoose from "mongoose";
import wall from "./wall.js";
import u from "./util.js";
import type { NamedMember, TaggedText, GroupZone, PendingGroupReminder, ReplyFor } from "./util.js";
import type { GroupFilePointer } from "./groupFiles.js";
import fx from "./fx.js";
import dedup from "./db/dedup.js";
import secrets from "./secrets.js";
import appleStore from "./appleStore.js";
import { isAppleCalendarUrl } from "./appleCal.js";
import tg from "./telegram.js";
import { DB_GRACE_MS, assessDb, backoffDelay, nextDownSince, redactDbError } from "./dbHealth.js";

// The wall between a group and its members' private chats (wall.ts).
wall.install();

// ── Connecting, and giving up honestly (GEP-69) ─────────────────────────────
// mongoose retries a dropped connection on its own, but never a failed FIRST
// connect — so a transient DNS failure at boot used to leave the process up and
// database-less for hours, answering 200 on /api/health. Now the first connect
// retries with backoff, and a process that has had no database for longer than
// DB_GRACE_MS (from boot or from a later disconnect) says so on /api/health,
// alerts, and exits: Docker does not restart a container for being unhealthy,
// so exiting is what gets a fresh one. The rules are pure, in dbHealth.ts.
const DATABASE_URL = process.env["GEPETEL_DATABASE_URL"] || process.env["GEPETEL_DATABASE_URL1"] || '';
let dbDownSince: number | null = Date.now();   // no database yet: the clock starts at boot
let dbLastError = "";
let dbGivingUp = false;

function observeDb(now = Date.now()): void {
    dbDownSince = nextDownSince(dbDownSince, mongoose.connection.readyState, now);
}
mongoose.connection.on("connected", () => observeDb());
mongoose.connection.on("disconnected", () => observeDb());
mongoose.connection.on("error", (err: any) => { dbLastError = redactDbError(err?.message); });

/** For /api/health: reads only in-process state, never the network. */
export function dbStatus(now = Date.now()): { healthy: boolean; since: string | null } {
    observeDb(now);
    const { healthy } = assessDb(dbDownSince, now);
    return { healthy, since: dbDownSince == null ? null : new Date(dbDownSince).toISOString() };
}

async function connectWithRetry(): Promise<void> {
    for (let attempt = 1; !dbGivingUp; attempt++) {
        try {
            await mongoose.connect(DATABASE_URL);
            if (attempt > 1) console.log(`MongoDB connected after ${attempt} attempts`);
            return;
        } catch (err: any) {
            dbLastError = redactDbError(err?.message);
            const delay = backoffDelay(attempt);
            console.error(`MongoDB connection error (attempt ${attempt}, retrying in ${delay / 1000}s):`, dbLastError);
            // unref: a retry alone never keeps the process alive (tests import
            // this module; in production the HTTP server does that).
            await new Promise(r => setTimeout(r, delay).unref());
        }
    }
}

async function giveUp(downForMs: number): Promise<never> {
    dbGivingUp = true;
    const secs = Math.round(downForMs / 1000);
    console.error(`MongoDB not connected for ${secs}s (more than ${DB_GRACE_MS / 1000}s); exiting so the container restarts. Last error: ${dbLastError || "(none)"}`);
    // At most 5s for the alert, and a failed one must not keep us from exiting.
    const sent = tg.notify(`🔌 *Gepetel restarting*: no MongoDB connection for ${secs}s. Last error: ${tg.escapeMarkdown(dbLastError || "(none)")}`).catch(() => false);
    await Promise.race([sent, new Promise(r => setTimeout(r, 5_000).unref())]);
    process.exit(1);
}

if (DATABASE_URL) {
    connectWithRetry();
    setInterval(() => {
        if (dbGivingUp) return;
        const now = Date.now();
        observeDb(now);
        const { exit, downForMs } = assessDb(dbDownSince, now);
        if (exit) void giveUp(downForMs);
    }, 5_000).unref();
} else {
    // Nothing to retry: no URL is configuration, not a transient failure. The
    // unit tests import this module without one, too.
    console.error("MongoDB connection error: no database URL configured (GEPETEL_DATABASE_URL)");
}

const GroupsSchema = new mongoose.Schema({
    chatId: { type: String, required: true },
    name: { type: String, default: "" },
    numParticipants: { type: Number, default: 2 },
    lastChecked: { type: Date, default: Date.now },
    lastMessageTimestamp: { type: Date, default: Date.now },
    lastReplyAt: { type: Date, default: null },
    lastReplyText: { type: String, default: "" },
    botPresent: { type: Boolean, default: true },        // is Gepetel currently a member (for re-add greetings)
    previousMessageId: {type: String, default: ""},
    participants: {type: Array, default: []},
    // Rolling histogram of message activity by UTC hour ("0".."23" -> count).
    // Used to estimate when a group is awake, for well-timed unprompted messages.
    activityByHour: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Unprompted-message bookkeeping.
    addedAt: { type: Date, default: null },               // when Gepetel joined the group
    messagesSinceLastSend: { type: Number, default: 0 },  // incoming msgs since Gepetel last spoke
    nextUnpromptedAt: { type: Date, default: null },      // earliest time for the next unprompted msg
    // Pushback after an unprompted post: while a post is "watched", the next few
    // group messages are collected and checked for a negative reaction to it.
    unpromptedWatchAt: { type: Date, default: null },
    unpromptedWatchText: { type: String, default: "" },
    unpromptedWatchMessages: { type: Array, default: [] },     // [{from, text}]
    unpromptedCooldownUntil: { type: Date, default: null },    // no unprompted posts before this
    askedOnlyUntil: { type: Date, default: null },        // "only when asked" mode: replies only to mentions/quotes until then
    lastImage: { type: String, default: "" },             // most recent image (url/data-uri) for edits
    lastCreditsNoticeAt: { type: Date, default: null },   // throttles the "out of credits" heads-up
    lastInjectionAlertAt: { type: Date, default: null },  // throttles the prompt-injection heads-up
    // Daily reply-limit bookkeeping (group chats only).
    dailyReplyLimit: { type: Number, default: 20 },        // max replies per UTC day (per-group setting)
    dailyReplyCount: { type: Number, default: 0 },         // replies sent today (UTC day)
    dailyLimitWarningCount: { type: Number, default: 0 },  // "limit reached" messages sent today
    dailyResetDate: { type: String, default: "" },          // UTC date string "YYYY-MM-DD" of last reset
    freeExtensionUsed: { type: Boolean, default: false },   // the one free limit extension has been used
    extensionEmail: { type: String, default: "" },          // email collected during the extension flow
    // How this group told him to behave here: "no long dashes", "shorter",
    // "Hebrew only", "no jokes about X". Shown in every reply in this group.
    houseRules: { type: [{ text: String, at: Date, _id: false }], default: [] },
    // Where the group is right now, when the chat said so (set_group_location,
    // GEP-143). null = not set. Expiry is read-time (util.groupZone): an expired
    // one stays here, ignored, until the next set overwrites it.
    location: {
        type: new mongoose.Schema({
            place: String,
            timezone: String,
            setAt: Date,
            until: { type: Date, default: null },
            by: String,
        }, { _id: false }),
        default: null,
    },
    // "No filter": in this group he may swear and troll (util.noFilterBlock).
    // Off unless a member switched it on, from their private chat with him.
    noFilter: { type: Boolean, default: false },
    noFilterAt: { type: Date, default: null },
    noFilterBy: { type: String, default: "" },             // phone digits of whoever last flipped it
    // The local date ("2026-11-30") he last wished this group's members a happy
    // name day (nameDays.ts): once per group per day.
    nameDayOn: { type: String, default: "" },
});

const messagesSchema = new mongoose.Schema({
    chatId: { type: String, required: true },
    from: { type: String, required: true },
    text: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
});

const peopleSchema = new mongoose.Schema({
    phoneNumber: { type: String, required: true },
    name: { type: String, required: true },
    // What they are actually called, worked out once from `name` (oai.firstNameOf).
    // `first_name_from` records WHICH stored name it was derived from: updatePeople
    // overwrites `name` with whatever WhatsApp pushes, so when that changes the
    // cached answer has to be re-derived rather than quietly kept.
    first_name: { type: String, default: "" },
    first_name_from: { type: String, default: "" },
});

// Per-person growth tracking (independent of People so it has no name requirement).
// Counts how many times a user has mentioned/tagged Gepetel across ALL shared
// groups; once they're a regular we DM them a one-time "add me to your other
// groups" nudge. Keyed by digit-normalized phone number.
const userGrowthSchema = new mongoose.Schema({
    phoneNumber: { type: String, required: true, index: true },
    // What counts towards the next hello (util.countsForHello), in all groups,
    // since GEP-417. Rows from before it also hold mentionCount, firstMentionAt
    // and mentionsAtLastNudge, which counted replies to reminders too: nothing
    // reads those any more, so everyone's count started again from zero.
    helloMentions: { type: Number, default: 0 },
    helloFirstAt: { type: Date },                   // the first one; no default, so that $min can set it
    helloMentionsAtLast: { type: Number, default: 0 },  // the count at the last hello: a follow-up needs fresh engagement
    nudgeSent: { type: Boolean, default: false },  // legacy flag: at least one nudge went out
    nudgeSentAt: { type: Date, default: null },     // when the last one went out (drives the cooldown)
    nudgeCount: { type: Number, default: 0 },       // how many have gone out, capped at GROWTH_MAX_NUDGES
    // The outreach is a conversation, not a message: an opener with no ask in
    // it, a few real exchanges, and the ask only if those go well. These track
    // where one has got to. "" / "warming" (opener sent, listening) /
    // "asked" (the opening was offered, or the moment passed) — closed either way.
    outreachStage: { type: String, default: "" },
    outreachStartedAt: { type: Date, default: null },
    outreachReplies: { type: Number, default: 0 },   // their messages since the opener
    outreachGroup: { type: String, default: "" },    // the group both are in, the hook for the chat
    outreachGroupId: { type: String, default: "" },  // ...and its chat id, to read what was said there
    outreachSummaryAt: { type: Date, default: null }, // when the operator was told how it went
    outreachFollowUps: { type: Number, default: 0 },  // silence nudges sent in this warm-up
    // They told him to stop. Permanent, and wider than this warm-up: he never
    // opens a conversation with them again, however many mentions pile up.
    outreachOptOut: { type: Boolean, default: false },
    outreachOptOutAt: { type: Date, default: null },
});

const memorySchema = new mongoose.Schema({
    chatId: { type: String, required: true, index: true },
    summary: { type: String, required: true },
    details: { type: String, default: "" },
    tags: { type: [String], default: [] },
    createdAt: { type: Date, default: Date.now },
    // memory.ts: a fact that changed is superseded, not deleted beside its
    // replacement; one that was only ever temporary expires.
    status: { type: String, default: "active" },          // active | superseded
    superseded_at: { type: Date, default: null },
    expires_at: { type: Date, default: null },
});

const RemindersSchema = new mongoose.Schema({
    chat_id: { type: String, required: true },
    reminder_id: { type: String, required: false },
    title: { type: String, required: true },
    due_date: { type: Date, required: true },
    is_individual: { type: Boolean, default: false },
    phone_number: { type: String, required: false },
    recurrence: { type: String, default: null },   // null | "daily" | "weekly" | "monthly"
    // "Sună-mă la 9 să…": at that time he also phones them and says it
    // (voice.callThem). The written reminder goes out either way, so a call
    // that can't be placed or isn't picked up loses nothing.
    by_call: { type: Boolean, default: false },
    // Taken by one run while it is being delivered (fireDueReminders), so two
    // runs a moment apart can't both send it — or both ring the phone.
    claimed_at: { type: Date, default: null },
    // A one-off reminder in a group he is marked as having left, whose roster
    // could not be read: the time it was first due. It is put back an hour at
    // a time and dropped once this is more than a day ago (GEP-209).
    held_from: { type: Date, default: null },
});

const ActionItemSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    action_item_id: { type: String, required: false },
    title: { type: String, required: true },
    assignee: { type: String, required: false },
    status: { type: String, default: "open" },
    due_date: { type: Date, required: false },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});

const PollSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    poll_id: { type: String, required: false },
    wa_message_id: { type: String, required: false, index: true },
    question: { type: String, required: true },
    options: { type: [String], required: true },
    allow_multiple: { type: Boolean, default: false },
    results: {
        type: [{
            name: { type: String },
            count: { type: Number, default: 0 },
            voters: { type: [String], default: [] },
        }],
        default: [],
    },
    total: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});

// A recurring thing Gepetel posts into a group on a schedule (a poll, a fixed
// message, or content written fresh each run). Set up from a 1:1 chat by any
// member of the target group — never in the group itself, which would be noisy.
//
// The schedule is weekday-based and evaluated in the group's own timezone (see
// util.isTaskDue), so it survives DST with no stored offset. Firing is hourly.
const ScheduledTaskSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },   // target group
    task_id: { type: String, required: false },
    created_by: { type: String, default: "" },                // requester's 1:1 chat id
    created_by_name: { type: String, default: "" },
    kind: { type: String, required: true },                   // text | poll | generated
    title: { type: String, default: "" },                     // short label for listings
    // Kind-specific settings: text -> {text}, poll -> {question, options, allow_multiple},
    // generated -> {instruction, web_search}. Mixed so new kinds need no migration.
    payload: { type: mongoose.Schema.Types.Mixed, default: {} },
    hour_local: { type: Number, required: true },             // 0..23, in `timezone`
    days_of_week: { type: [Number], default: [] },            // 0=Sun .. 6=Sat (weekly)
    interval_weeks: { type: Number, default: 1 },             // 2 = fortnightly, 4 = every 4 weeks
    anchor_date: { type: String, default: null },             // "YYYY-MM-DD": which week is week zero
    days_of_month: { type: [Number], default: [] },           // 1..31 (monthly); wins over days_of_week
    // Set instead of days_of_week for a ONE-OFF: "YYYY-MM-DD" in `timezone`.
    // Runs once on that date and is deactivated straight after.
    run_on_date: { type: String, default: null },
    // Recurring only: local dates ("YYYY-MM-DD") it leaves out, sorted (GEP-325).
    skip_dates: { type: [String], default: [] },
    timezone: { type: String, default: "UTC" },               // resolved from members at creation
    active: { type: Boolean, default: true },
    last_fired_at: { type: Date, default: null },             // guards against double-firing
    missed_alerted_for: { type: String, default: null },      // local "YYYY-MM-DD" whose lost occurrence was already alerted
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
});

// Per-person budget for 1:1 chats. Groups have dailyReplyLimit; a DM had nothing,
// so one person could use Gepetel as an unlimited free assistant. Keyed by the
// 1:1 chat id, reset by UTC day, with a short rolling window on top to stop a
// burst (a script, or someone pasting a wall of tasks) before the daily cap does.
const dmQuotaSchema = new mongoose.Schema({
    chatId: { type: String, required: true, unique: true },
    dayKey: { type: String, default: "" },        // UTC "YYYY-MM-DD" the day count belongs to
    dayCount: { type: Number, default: 0 },
    windowStart: { type: Date, default: null },   // start of the current burst window
    windowCount: { type: Number, default: 0 },
    noticeAt: { type: Date, default: null },      // last time we told them, so we say it once
});

// Every message we see, keyed by its WhatsApp id, so a REPLY can be resolved back
// to what it was replying to. Kept separate from `Message` (the unread backlog,
// which is deleted once consumed) because this has to survive being read.
//
// The gateway sends only the quoted message's id, never its text, so without this
// a reply is just an id pointing at nothing. Note the ceiling that implies: a
// reply to something older than the TTL, or from before Gepetel joined the group,
// can never be resolved here — only the gateway has that history.
const messageArchiveSchema = new mongoose.Schema({
    messageId: { type: String, required: true, unique: true },
    chatId: { type: String, required: true, index: true },
    from: { type: String, default: "" },      // display name, or "Gepetel" for his own
    text: { type: String, default: "" },      // up to util.ARCHIVE_TEXT_MAX
    dropped: { type: Number },                // characters beyond that; absent on rows from before GEP-308
    answer: { type: Boolean },                // his own line, and an answer he gave (say.ts); absent on anything else
    quotedId: { type: String },               // the message it replies to; absent when it is no reply, and on rows from before GEP-385
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 },
});

// A shared expense, or a repayment between two people. Amounts are integers in
// MINOR units (bani/cents) — a ledger that doesn't balance to the penny is worse
// than no ledger, and floats don't.
const expenseSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    expense_id: { type: String, required: false },
    description: { type: String, default: "" },
    currency: { type: String, default: "RON" },
    // Several payers is normal: "Dragos paid the bill and I tipped on top".
    payers: { type: [{ name: String, amount: Number }], default: [] },
    // Who it's shared between and each person's share. For a repayment this is
    // just the person being paid back.
    shares: { type: [{ name: String, amount: Number }], default: [] },
    kind: { type: String, default: "expense" },   // expense | settlement
    created_by_name: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now },
});

// A service connected to ONE group through a remote MCP server — a Trello board,
// a Jira project, whatever speaks MCP over HTTPS. `chat_id` is the whole
// security model: the tools are attached only when replying in that group, never
// in another group and never in a 1:1, and every add/list/remove re-checks that
// the caller is a member of that group. The credentials (`headers_sealed`) are
// sealed at rest (secrets.ts) and only opened while building a request.
const McpConnectorSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    connector_id: { type: String, required: true, unique: true },
    label: { type: String, required: true },            // what people call it: "Trello"
    server_label: { type: String, required: true },     // slug for the hosted tool
    // The URL is sealed too: a personal gateway URL (Zapier, Pipedream…) carries
    // the person's token in its path. Only the host stays readable.
    server_url: { type: String, default: "" },          // legacy rows only; new rows use server_url_sealed
    server_url_sealed: { type: String, default: "" },
    server_host: { type: String, default: "" },
    headers_sealed: { type: String, default: "" },      // secrets.seal({ Authorization: ... })
    auth_kind: { type: String, default: "headers" },    // headers | oauth | device
    oauth_sealed: { type: String, default: "" },        // secrets.seal({ client_id, client_secret, token_endpoint, resource, access_token, refresh_token, expires_at })
    description: { type: String, default: "" },
    server_name: { type: String, default: "" },         // as the server introduced itself
    tool_names: { type: [String], default: [] },        // snapshot from the probe
    added_by: { type: String, default: "" },            // phone digits
    added_by_name: { type: String, default: "" },
    active: { type: Boolean, default: true },
    // Set when the provider definitively refused a refresh (revoked/expired login).
    // Cleared by a successful refresh; a reconnect replaces the whole doc.
    needs_reconnect: { type: Boolean, default: false },
    // The person was told its login stopped working, and when (reauth.ts); the
    // link they were sent, which signs it in again in place.
    reconnect_asked_at: { type: Date, default: null },
    reconnect_token: { type: String, default: "", index: true },
    reconnect_token_at: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now },
});

// Per-interaction review log: what came in and how Gepetel responded. Auto-expires
// after 14 days (TTL index on createdAt) so it stays a rolling ~2-week window.
const InteractionSchema = new mongoose.Schema({
    chatId: { type: String, index: true },
    groupName: { type: String, default: "" },
    isGroup: { type: Boolean, default: false },
    author: { type: String, default: "" },
    incoming: { type: String, default: "" },
    action: { type: String, default: "" },   // "replied" | "scheduled" | "reminder" | "silent:<reason>" | "greeting" | "unprompted" | …
    reply: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 14 },
});

const Group = mongoose.model("Group", GroupsSchema);
const Interaction = mongoose.model("Interaction", InteractionSchema);
const Reminder = mongoose.model("Reminder", RemindersSchema);
const Message = mongoose.model("Message", messagesSchema);
const Person = mongoose.model("Person", peopleSchema);
const UserGrowth = mongoose.model("UserGrowth", userGrowthSchema);
const ActionItem = mongoose.model("ActionItem", ActionItemSchema);
const Memory = mongoose.model("Memory", memorySchema);
const Poll = mongoose.model("Poll", PollSchema);
const ScheduledTask = mongoose.model("ScheduledTask", ScheduledTaskSchema);

// GEP-135: what a person had posted into a group on their own request (send now,
// run now, a one-off), so the same text can't go in twice. Only a hash of the
// normalised text (util.postKey) — no content. The unique index is the guard
// itself: a second claim for a recent row fails with E11000 (see claimGroupPost).
// The TTL is housekeeping; the window is enforced in the claim's filter.
const groupPostSchema = new mongoose.Schema({
    chat_id: { type: String, required: true },
    requester: { type: String, required: true },   // phone digits
    key: { type: String, required: true },         // sha256 of the normalised text
    at: { type: Date, required: true },
    source: { type: String, default: "" },         // now | run_now | one_off
}, { collection: "group_posts" });
groupPostSchema.index({ chat_id: 1, requester: 1, key: 1 }, { unique: true });
groupPostSchema.index({ at: 1 }, { expireAfterSeconds: 86400 });
const GroupPost = mongoose.models.GroupPost || mongoose.model("GroupPost", groupPostSchema);

// Thrown by createScheduledTask for a one-off text due now that repeats what the
// same person just posted there. oai.ts turns it into the ALREADY_POSTED result.
class DuplicatePostError extends Error {
    already_posted_at: Date;
    constructor(at: Date) {
        super("that exact message already went into that group for them a few minutes ago");
        this.name = "DuplicatePostError";
        this.already_posted_at = at;
    }
}

// Claim the right to post this text: inserts (or refreshes an expired) row, and
// fails with E11000 when a recent one exists — atomic, so two parallel tool
// calls in one turn can't both post. Returns the existing row's time on refusal.
async function claimGroupPost(chat_id: string, requester: string, key: string, now: Date, source: string): Promise<{ ok: true } | { ok: false; at: Date }> {
    await GroupPost.init();   // the unique index IS the guard; make sure it exists
    const cutoff = new Date(now.getTime() - u.DUPLICATE_POST_WINDOW_MS);
    try {
        await GroupPost.updateOne(
            { chat_id, requester, key, at: { $lt: cutoff } },   // only an expired row may be refreshed
            { $set: { at: now, source } },
            { upsert: true });
        return { ok: true };
    } catch (e: any) {
        if (e?.code !== 11000) throw e;
        const row: any = await GroupPost.findOne({ chat_id, requester, key }).lean();
        return { ok: false, at: row?.at ? new Date(row.at) : now };
    }
}

// A recent post of this text by this person in this group, without claiming
// anything (createScheduledTask's check; the claim happens at fire time).
async function recentGroupPost(chat_id: string, requester: string, key: string, now: Date): Promise<Date | null> {
    const cutoff = new Date(now.getTime() - u.DUPLICATE_POST_WINDOW_MS);
    const row: any = await GroupPost.findOne({ chat_id, requester, key, at: { $gte: cutoff } }).lean();
    return row?.at ? new Date(row.at) : null;
}
const DmQuota = mongoose.model("DmQuota", dmQuotaSchema);
const MessageArchive = mongoose.model("MessageArchive", messageArchiveSchema);
const Expense = mongoose.model("Expense", expenseSchema);
const McpConnector = mongoose.model("McpConnector", McpConnectorSchema);

// A login in progress: everything the callback needs to finish what a 1:1
// started, keyed by the OAuth `state`. Short-lived — an approval link that is
// not used within twenty minutes is dead, and so is this row.
const McpOAuthPendingSchema = new mongoose.Schema({
    state: { type: String, required: true, unique: true },
    chat_id: { type: String, required: true },
    requester: { type: String, required: true },        // phone digits — membership was checked at start
    requester_name: { type: String, default: "" },
    label: { type: String, required: true },
    description: { type: String, default: "" },
    server_url_sealed: { type: String, required: true },
    resource: { type: String, required: true },
    token_endpoint: { type: String, required: true },
    client_id: { type: String, required: true },
    secret_sealed: { type: String, default: "" },       // secrets.seal({ client_secret, code_verifier })
    // The full authorize URL, so the person can be sent a SHORT link that
    // redirects to it. Gmail's advertised scopes make this URL 1612 characters,
    // and something between WhatsApp and the browser cut one at character 455 —
    // mid-scope, which Google rejected as invalid_scope. Nothing in a chat
    // should have to survive a link that long.
    authorize_url: { type: String, default: "" },
    // A login redone from a reconnect link: the connection it takes the place of.
    replaces: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now, expires: 20 * 60 },
});
const McpOAuthPending = mongoose.model("McpOAuthPending", McpOAuthPendingSchema);

// A login link that already did its job, kept for an hour so opening it again
// — or a browser reloading the page after a restart — says "already
// connected" instead of "expired" (2026-11-08). The state and the label only.
const McpOAuthDoneSchema = new mongoose.Schema({
    state: { type: String, required: true, unique: true },
    label: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 },
});
const McpOAuthDone = mongoose.model("McpOAuthDone", McpOAuthDoneSchema);

const toolFunctions:any = {};

toolFunctions.create_reminder = async ({chat_id, title, due_date, is_individual, phone_number, by_call}: {chat_id: string, title: string, due_date: Date, is_individual: boolean, phone_number: string | null, by_call?: boolean}) => {
    // An individual reminder MUST have a phone number, otherwise it would be
    // delivered to the whole group at fire time.
    if (is_individual && !phone_number) {
        throw new Error("phone_number is required when is_individual is true");
    }
    const reminder = new Reminder({chat_id, title, due_date, is_individual, phone_number, by_call: !!by_call});
    reminder.reminder_id = reminder._id.toString();
    await reminder.save();
    return reminder.toJSON();
}

// GEP-290: the group create path. A reminder that repeats or refines one this
// chat set moments ago (util.refinesReminder: same minute, same audience, same
// subject, within 15 minutes) updates that row instead of adding a second.
// DM and voice keep calling toolFunctions.create_reminder, unchanged.
async function createGroupReminder(args: { chat_id: string; title: string; due_date: Date | string; is_individual: boolean; phone_number?: string | null }, now = new Date()) {
    const { chat_id, title, is_individual, phone_number } = args;
    if (is_individual && !phone_number) {
        throw new Error("phone_number is required when is_individual is true");
    }
    const due = new Date(args.due_date as any);
    if (Number.isFinite(due.getTime())) {
        const minuteStart = new Date(Math.floor(due.getTime() / 60_000) * 60_000);
        // The rule checks recurrence too; the query just keeps the read small.
        const rows: any[] = await Reminder.find({ chat_id, due_date: { $gte: minuteStart, $lt: new Date(minuteStart.getTime() + 60_000) }, recurrence: null });
        // reminder_id is the row's ObjectId, so its creation time is already
        // stored — no new field, and rows from before this shipped work too.
        const pending: PendingGroupReminder[] = rows.map(r => ({
            reminder_id: String(r.reminder_id || r._id), title: r.title, due_date: r.due_date,
            created_at: r._id.getTimestamp(), is_individual: r.is_individual, phone_number: r.phone_number, recurrence: r.recurrence,
        }));
        const match = u.refinesReminder({ title, due_date: due, is_individual: !!is_individual, phone_number }, pending, now);
        if (match) {
            const row = rows.find(r => String(r.reminder_id || r._id) === match.reminder_id);
            const old_title = row.title;
            const kept = u.refinedTitle(old_title, title);
            const unchanged = kept === old_title;
            if (!unchanged) await Reminder.updateOne({ _id: row._id }, { $set: { title: kept } });
            console.log(`group reminder ${match.reminder_id} in ${chat_id}: ${unchanged ? "unchanged" : "refined"}`);
            return {
                updated_existing: true as const,
                ...(unchanged ? { unchanged: true as const } : {}),
                reminder_id: match.reminder_id,
                due_date: row.due_date,
                old_title,
                title: kept,
                tell_the_group: unchanged
                    ? "This reminder was already set a moment ago and nothing changed. Say it is already set — do not say it was set again, and do not list it as new."
                    : `This reminder was already set a moment ago; you UPDATED it ("${old_title}" → "${kept}"). Say it was updated, in the group's language — do not say it was set, and do not list it as new.`,
            };
        }
    }
    const created = await toolFunctions.create_reminder({ chat_id, title, due_date: args.due_date, is_individual, phone_number: phone_number as any });
    return { created: true as const, ...created };
}

toolFunctions.get_group_future_reminders = async ({chat_id}: {chat_id: string}) => {
    const reminders = await Reminder.find({chat_id, due_date: {$gt: new Date()}});
    return reminders.map(reminder => reminder.toJSON());
}

toolFunctions.list_reminders = async ({chat_id}: {chat_id: string}) => {
    return await listReminders(chat_id);
}

toolFunctions.search_reminders = async ({chat_id, text}: {chat_id: string; text?: string}) => {
    const query: any = { chat_id, due_date: { $gt: new Date() } };
    if (text && text.trim()) {
        query.title = { $regex: text.trim(), $options: "i" };
    }
    const reminders = await Reminder.find(query).limit(50);
    return reminders.map(r => r.toJSON());
}

toolFunctions.update_reminder = async ({chat_id, reminder_id, title, due_date, is_individual, phone_number}: {chat_id: string, reminder_id: string, title: string, due_date: Date, is_individual: boolean, phone_number: string | null}) => {
    const reminder = await Reminder.findOne({chat_id, reminder_id});
    if (!reminder) throw new Error(`Reminder id ${reminder_id} not found`);
    if (title) reminder.title = title;
    // A new time starts afresh: a day's grace held on an unreadable roster
    // (GEP-209) counts from this time, not the old one.
    if (due_date) { reminder.due_date = due_date; (reminder as any).held_from = null; }
    if (is_individual !== undefined) reminder.is_individual = is_individual;     // can now be set to false
    if (phone_number !== undefined) reminder.phone_number = phone_number;        // only touch when provided
    if (reminder.is_individual === false) reminder.phone_number = null;          // group reminder needs no number
    if (reminder.is_individual && !reminder.phone_number) {
        throw new Error("phone_number is required when is_individual is true");
    }
    await reminder.save();
    return reminder.toJSON();
}

toolFunctions.delete_reminder = async ({chat_id, reminder_id}: {chat_id: string, reminder_id: string}) => {
    const reminder = await Reminder.findOne({chat_id, reminder_id});
    if (!reminder) throw new Error(`Reminder id ${reminder_id} not found`);
    await reminder.deleteOne();
    return "Reminder deleted";
}

toolFunctions.create_recurring_reminder = async ({chat_id, title, due_date, recurrence, is_individual, phone_number}: {chat_id: string, title: string, due_date: Date, recurrence: string, is_individual: boolean, phone_number: string | null}) => {
    if (!["daily", "weekly", "monthly"].includes(recurrence)) {
        throw new Error("recurrence must be one of: daily, weekly, monthly");
    }
    if (is_individual && !phone_number) {
        throw new Error("phone_number is required when is_individual is true");
    }
    const reminder = new Reminder({chat_id, title, due_date, recurrence, is_individual, phone_number});
    reminder.reminder_id = reminder._id.toString();
    await reminder.save();
    return reminder.toJSON();
}

toolFunctions.split_bill = ({total, people, names, tip_percent, currency}: {total: number, people?: number, names?: string[], tip_percent?: number, currency?: string}) => {
    return u.splitBill({ total, people, names, tip_percent, currency });
}

toolFunctions.remember_fact = async ({chat_id, summary, details, tags}: {chat_id: string, summary: string, details?: string, tags?: string[]}) => {
    return await addMemory(chat_id, summary, details, tags);
}

toolFunctions.list_memories = async ({chat_id, tag}: {chat_id: string, tag?: string}) => {
    return await listMemories(chat_id, { tag, limit: 20 });
}

toolFunctions.delete_memory = async ({chat_id, memory_id}: {chat_id: string, memory_id: string}) => {
    return await deleteMemory(chat_id, memory_id);
}

toolFunctions.create_action_item = async ({chat_id, title, assignee, status, due_date}: {chat_id: string; title: string; assignee?: string; status?: string; due_date?: Date}) => {
    const item = new ActionItem({
        chat_id,
        title: String(title || "").trim(),
        assignee: assignee ? String(assignee).trim() : undefined,
        status: status ? String(status).trim() : "open",
        due_date
    });
    item.action_item_id = item._id.toString();
    await item.save();
    return item.toJSON();
}

toolFunctions.list_action_items = async ({chat_id}: {chat_id: string}) => {
    return await listActionItems(chat_id);
}

toolFunctions.search_action_items = async ({chat_id, text}: {chat_id: string; text?: string}) => {
    return await searchActionItems(chat_id, text);
}

toolFunctions.update_action_item = async ({chat_id, action_item_id, title, assignee, status, due_date}: {chat_id: string; action_item_id: string; title?: string; assignee?: string; status?: string; due_date?: Date}) => {
    const item = await ActionItem.findOne({ chat_id, action_item_id });
    if (!item) throw new Error(`Action item ${action_item_id} not found`);
    if (title !== undefined) item.title = String(title).trim();
    if (assignee !== undefined) item.assignee = String(assignee).trim();
    if (status !== undefined) item.status = String(status).trim();
    if (due_date !== undefined) item.due_date = due_date;
    item.updatedAt = new Date();
    await item.save();
    return item.toJSON();
}

toolFunctions.delete_action_item = async ({chat_id, action_item_id}: {chat_id: string; action_item_id: string}) => {
    const item = await ActionItem.findOne({ chat_id, action_item_id });
    if (!item) throw new Error(`Action item ${action_item_id} not found`);
    await item.deleteOne();
    return "Action item deleted";
}

toolFunctions.create_poll = async ({chat_id, question, options, allow_multiple}: {chat_id: string; question: string; options: string[]; allow_multiple?: boolean}) => {
    const cleanedOptions = (options || []).map(o => String(o || "").trim()).filter(Boolean).slice(0, 12);
    if (cleanedOptions.length < 2) throw new Error("Provide at least two options");
    const poll = new Poll({
        chat_id,
        question: String(question || "").trim(),
        options: cleanedOptions,
        allow_multiple: !!allow_multiple,
    });
    poll.poll_id = poll._id.toString();
    await poll.save();
    return poll.toJSON();
}

toolFunctions.list_polls = async ({chat_id}: {chat_id: string}) => {
    return await listPolls(chat_id);
}

toolFunctions.search_polls = async ({chat_id, text}: {chat_id: string; text?: string}) => {
    const query: any = { chat_id };
    if (text && text.trim()) {
        query.question = { $regex: text.trim(), $options: "i" };
    }
    const polls = await Poll.find(query).sort({ createdAt: -1 }).limit(50);
    return polls.map(p => p.toJSON());
}

toolFunctions.update_poll = async ({chat_id, poll_id, question, options, allow_multiple}: {chat_id: string; poll_id: string; question?: string; options?: string[]; allow_multiple?: boolean}) => {
    const poll = await Poll.findOne({ chat_id, poll_id });
    if (!poll) throw new Error(`Poll ${poll_id} not found`);
    if (question !== undefined) poll.question = String(question).trim();
    if (options !== undefined) {
        const cleanedOptions = (options || []).map(o => String(o || "").trim()).filter(Boolean).slice(0, 12);
        if (cleanedOptions.length >= 2) poll.options = cleanedOptions;
    }
    if (allow_multiple !== undefined) poll.allow_multiple = !!allow_multiple;
    await poll.save();
    return poll.toJSON();
}

toolFunctions.delete_poll = async ({chat_id, poll_id}: {chat_id: string; poll_id: string}) => {
    const poll = await Poll.findOne({ chat_id, poll_id });
    if (!poll) throw new Error(`Poll ${poll_id} not found`);
    await poll.deleteOne();
    return "Poll deleted";
}

// Enough to answer both "which option won?" and "has everyone voted?" — the two
// things a group actually asks. Voters come back as NAMES, never phone numbers:
// the question is who voted, not everyone's contact details.
toolFunctions.get_poll_results = async ({chat_id, poll_id}: {chat_id: string; poll_id: string}) => {
    const poll = await Poll.findOne({ chat_id, poll_id });
    if (!poll) throw new Error(`Poll ${poll_id} not found`);
    const j: any = poll.toJSON();
    const results: any[] = j.results || [];

    const group: any = await Group.findOne({ chatId: chat_id }).lean();
    const members = u.stripBot(group?.participants || []).map((p: any) => u.phoneDigits(p)).filter(Boolean);
    const people = await Person.find({}).lean();
    const nameOf = new Map<string, string>();
    // A placeholder "name" is often the person's own number (GEP-224): it must
    // not reach the model, so it counts as no name.
    for (const p of people) if (p.name && !u.isPlaceholderName(p.name)) nameOf.set(u.phoneDigits(p.phoneNumber), p.name);

    // One person can pick several options in a multi-select, so count distinct
    // voters rather than summing the per-option counts.
    const votersSeen = new Set<string>();
    for (const r of results) for (const v of (r.voters || [])) votersSeen.add(u.phoneDigits(v));

    const top = Math.max(0, ...results.map(r => r.count || 0));
    const leading = top > 0 ? results.filter(r => (r.count || 0) === top).map(r => r.name) : [];

    const pending = members.filter(d => !votersSeen.has(d));
    return {
        question: j.question,
        total_votes: j.total || 0,
        results: results.map(r => ({
            option: r.name,
            count: r.count || 0,
            voters: (r.voters || []).map((v: any) => nameOf.get(u.phoneDigits(v))).filter(Boolean),
        })),
        // More than one when it's a tie — say so rather than picking a winner.
        leading_options: leading,
        people_who_voted: votersSeen.size,
        group_size: members.length,
        everyone_voted: members.length > 0 && pending.length === 0,
        // Only those we can name; the rest are counted so the answer stays honest
        // about being partial rather than implying this is the full list.
        not_voted_names: pending.map(d => nameOf.get(d)).filter(Boolean),
        not_voted_unknown: pending.filter(d => !nameOf.get(d)).length,
        updatedAt: j.updatedAt,
    };
}

// Store the WhatsApp poll message id so incoming votes can be matched to this poll.
async function setPollWaMessageId(poll_id: string, wa_message_id: string) {
    await Poll.updateOne({ poll_id }, { $set: { wa_message_id } });
}

// Apply the latest tally from a whapi poll-vote update. Each update carries the
// full current result set (option name + count + voters), so we just overwrite.
async function recordPollVotes(waMessageId: string, pollObj: any) {
    if (!waMessageId || !pollObj || !Array.isArray(pollObj.results)) return null;
    const poll = await Poll.findOne({ wa_message_id: waMessageId });
    if (!poll) return null; // not one of our tracked polls
    const results = pollObj.results.map((r: any) => ({
        name: r.name,
        count: r.count || 0,
        voters: Array.isArray(r.voters) ? r.voters : [],
    }));
    poll.set("results", results);
    poll.set("total", typeof pollObj.total === "number" ? pollObj.total : results.reduce((s: number, r: any) => s + r.count, 0));
    poll.set("updatedAt", new Date());
    await poll.save();
    return poll.toJSON();
}

// Most recently active first — a listing is nearly always read looking for
// "what's alive", and groups Gepetel hasn't spoken in for months sink.
//
// `Group` also holds a doc per 1:1 chat (previousMessageId and friends need
// somewhere to live), keyed by the same `chatId` field as an actual group —
// so without this filter every private conversation shows up here as a
// nameless "group". Same pattern as `u.isGroupChatId`, inlined because this
// is a Mongo query rather than a JS predicate.
async function getGroupList() {
    return await Group.find({ chatId: /^[\d-]{10,31}@g\.us$/ }).sort({ lastReplyAt: -1 });
}

// Append a review-log entry (never throws — logging must not break handling).
// Every call to a connected service, kept two weeks: which tool, ok or the
// error — never the arguments or what came back. Server logs go with each
// deploy; this is what's left to tell why "calendar actions aren't available"
// (2026-11-10: the morning's logs were gone by the time anyone asked).
const mcpTraceSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    server: { type: String, default: "" },
    tool: { type: String, default: "" },
    ok: { type: Boolean, default: true },
    error: { type: String, default: "" },
    createdAt: { type: Date, default: Date.now, expires: 14 * 24 * 3600 },
});
const McpTrace = mongoose.models.McpTrace || mongoose.model("McpTrace", mcpTraceSchema);
async function traceMcp(chatId: string, x: { server: string; tool: string; ok: boolean; error?: string }) {
    try { await McpTrace.create({ chat_id: chatId, server: x.server.slice(0, 80), tool: x.tool.slice(0, 80), ok: x.ok, error: String(x.error || "").slice(0, 400) }); } catch { /* best effort */ }
}

async function logInteraction(entry: { chatId: string; groupName?: string; isGroup?: boolean; author?: string; incoming?: string; action: string; reply?: string }) {
    try { await Interaction.create(entry); } catch (e) { console.error("logInteraction failed:", e); }
}

// How many interactions with one of these actions were logged in the last
// `sinceMs` — in one chat, or in all of them when none is named. What a daily
// ceiling counts (joinGroup.ts).
async function countInteractions(actions: string[], sinceMs: number, chatId?: string): Promise<number> {
    const query: any = { action: { $in: actions }, createdAt: { $gte: new Date(Date.now() - sinceMs) } };
    if (chatId) query.chatId = chatId;
    return await Interaction.countDocuments(query);
}

// Recent interactions for a group (newest first), within the ~2-week TTL window.
// `sinceMs` narrows to the last N milliseconds; omit it for everything retained.
// Note the Interaction TTL (14 days) is the real ceiling — there is nothing older
// to find, whatever window is asked for.
// Ties on createdAt break on _id (GEP-238): two entries logged in the same
// millisecond otherwise come back in either order. Interaction.create mints the
// _id in this process, and an ObjectId's counter increases in creation order.
async function getInteractions(chatId: string, limit = 200, sinceMs?: number | null) {
    const query: any = { chatId };
    if (sinceMs) query.createdAt = { $gte: new Date(Date.now() - sinceMs) };
    return await Interaction.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
}

async function setParticipants(chatId: string, participants: string[], name?: string) {
    const now = new Date();
    const set: any = { participants, numParticipants: participants.length };
    if (name) set.name = name;
    // A roster that contains him is proof he is here (GEP-92). One without him
    // never touches the flag here — only an authoritative removal does that.
    if (u.rosterHasBot(participants)) set.botPresent = true;
    await Group.updateOne(
        { chatId },
        {
            $set: set,
            $setOnInsert: { addedAt: now, nextUnpromptedAt: u.computeNextUnpromptedAt({ addedAt: now }) },
        },
        { upsert: true }
    );
}

async function newMessage(chatId: string, from: string, text: string, cb: Function, groupName?: string) {
    let group = await Group.findOne({ chatId });
    if (!group) group = new Group({chatId, lastChecked: new Date(Date.now() - 2000 * 60 * 60 * 24)});

    if (groupName && group.name !== groupName) group.name = groupName;

    // Refresh the roster once a day — or right now if we still don't have a name
    // for this group, so a single incoming message is enough to backfill it.
    if (group.lastChecked < new Date(Date.now() - 1000 * 60 * 60 * 24) || !group.name) {
        const info = await cb(chatId);
        const participants: string[] = Array.isArray(info?.participants) ? info.participants : [];
        if (participants.length > 0) {
            group.lastChecked = new Date();
            group.numParticipants = participants.length;
            group.participants = participants;
            // Same rule as setParticipants: a roster with him sets the flag, never clears it.
            if (u.rosterHasBot(participants)) group.botPresent = true;
        }
        // whapi's group subject is authoritative — capture it whenever present.
        if (info?.name) group.name = info.name;
    }
    group.lastMessageTimestamp = new Date();
    await group.save();

    return {
        numberOfParticipants: group.numParticipants,
        previousMessageId: group.previousMessageId,
        // The stored name, read after the refresh above (GEP-240). wa-gateway
        // never puts a subject on a message, so this is the only place a group
        // reply can learn what the group is called.
        name: group.name || "",
    };
}

async function saveMessage(chatId: string, from: string, text: string) {
    const message = new Message({chatId, from, text});
    await message.save();
}

async function getGroupMetadata(chatId: string) {
    const group = await Group.findOne({chatId});
    if (!group) throw new Error(`Group ${chatId} not found`);
    return {
        numUnsentMessages: await Message.countDocuments({chatId}),
        numberOfParticipants: group.numParticipants,
        lastMessageTimestamp: group.lastMessageTimestamp,
        lastReplyAt: group.lastReplyAt,
        lastReplyText: group.lastReplyText,
        askedOnlyUntil: (group as any).askedOnlyUntil || null,
        previousMessageId: group.previousMessageId,
        participants: group.participants || [],
    }
}

// Record that Gepetel sent a message to this group (reply or unprompted): resets
// the reply-gate window/counter and stores his last line so the gatekeeper can
// judge whether a later message is a genuine follow-up to him.
async function markGroupReplied(chatId: string, replyText: string = "") {
    await Group.updateOne({ chatId }, { $set: { lastReplyAt: new Date(), messagesSinceLastSend: 0, lastReplyText: replyText } });
}

// ─── House rules ────────────────────────────────────────────────────────────
//
// What a group tells him about how to behave in it. Until this existed, such a
// thing lived for as long as it stayed in the conversation window: told "don't
// use long dashes" on a Wednesday, he was back to them on the Thursday, in
// front of the person who had said it (2026-11-19). And told the same thing in
// private by the member who added him — "also in the groups I add you to" — he
// agreed, and the group never heard of it, because nothing a private chat
// knows crosses into a group. A rule is the one thing that is MEANT to cross:
// it is an instruction for the group, given by a member of it.
//
// Short and few. A rule is a sentence about how he writes or when he speaks,
// not a place to keep facts (those are notes) and not a way to steer him: the
// same scan that guards notes guards these, and the prompt that reads them
// says what a rule may and may not ask for.
export const MAX_HOUSE_RULES = 12;
export const HOUSE_RULE_CHARS = 200;

async function getHouseRules(chatId: string): Promise<string[]> {
    if (!u.isGroupChatId(chatId)) return [];
    const g: any = await Group.findOne({ chatId }, { houseRules: 1 }).lean();
    return (g?.houseRules || []).map((r: any) => String(r?.text || "").trim()).filter(Boolean);
}

/** Add a rule, or with `remove` drop the ones containing those words. */
async function setHouseRule(chatId: string, rule: string, opts: { remove?: boolean } = {}): Promise<{ ok: boolean; rules: string[]; why?: string }> {
    if (!u.isGroupChatId(chatId)) return { ok: false, rules: [], why: "house rules belong to a group" };
    const text = String(rule || "").replace(/\s+/g, " ").trim().slice(0, HOUSE_RULE_CHARS);
    const g: any = await Group.findOne({ chatId }, { houseRules: 1 }).lean();
    if (!g) return { ok: false, rules: [], why: "I'm not in that group" };
    let rules: { text: string; at: Date }[] = (g.houseRules || []).filter((r: any) => r?.text);
    if (opts.remove) {
        const words = text.toLowerCase();
        if (words.length < 3) return { ok: false, rules: rules.map(r => r.text), why: "say which rule, in a few of its words" };
        const kept = rules.filter(r => !String(r.text).toLowerCase().includes(words));
        if (kept.length === rules.length) return { ok: false, rules: rules.map(r => r.text), why: "no rule here matches that" };
        rules = kept;
    } else {
        if (text.length < 4) return { ok: false, rules: rules.map(r => r.text), why: "the rule is empty" };
        if (!rules.some(r => String(r.text).toLowerCase() === text.toLowerCase())) rules.push({ text, at: new Date() });
        rules = rules.slice(-MAX_HOUSE_RULES);   // the oldest makes room
    }
    await Group.updateOne({ chatId }, { $set: { houseRules: rules } });
    return { ok: true, rules: rules.map(r => r.text) };
}

/** Their own turns in a private chat since `since`: how many, and how many of
 *  them were spoken (the log marks a voice note with 🎤). */
async function theirRecentTurns(chatId: string, since: Date): Promise<{ lines: number; spoken: number }> {
    const rows: any[] = await Interaction.find({ chatId, isGroup: false, createdAt: { $gte: since }, action: { $in: ["replied", "folded-into-reply", "held-for-what-followed"] } }, { incoming: 1 }).lean();
    return { lines: rows.length, spoken: rows.filter(r => /^(↩️ )?🎤/.test(String(r.incoming || ""))).length };
}

/** How many lines of his own went into this chat since `since` — words, not reactions. */
async function countHisRecentLines(chatId: string, since: Date): Promise<number> {
    return MessageArchive.countDocuments({ chatId, from: "Gepetel", createdAt: { $gte: since }, text: { $not: /^\[reacted / } });
}

// Enter "only when asked" mode for this group. Set by the reply flow's tool when
// he commits to staying quiet — the gate enforces it, not the prose of the reply.
async function setAskedOnly(chatId: string, until: Date = u.askedOnlyUntil()) {
    await Group.updateOne({ chatId }, { $set: { askedOnlyUntil: until } });
    return until;
}

// Claim the right to send one "I'm out of credits" heads-up in this chat.
// Atomic and throttled to once a day: while the account is empty EVERY message
// fails, and topping up isn't something anyone does within the hour — so
// repeating it more often than daily is just a broken bot nagging.
const CREDITS_NOTICE_WINDOW_MS = 24 * 60 * 60 * 1000;

async function claimCreditsNotice(chatId: string, windowMs = CREDITS_NOTICE_WINDOW_MS): Promise<boolean> {
    const cutoff = new Date(Date.now() - windowMs);
    const r = await Group.findOneAndUpdate(
        { chatId, $or: [{ lastCreditsNoticeAt: null }, { lastCreditsNoticeAt: { $lte: cutoff } }] },
        { $set: { lastCreditsNoticeAt: new Date() } },
        { new: true }
    );
    return !!r;
}

// One alert per chat per hour, claimed atomically. A jailbreak attempt is never a
// single message — the campaign in "Daily AI AI AI" was about fifteen back to back —
// so the useful signal is "something is happening in here", once, not a running
// commentary that trains Bogdan to swipe the notification away.
const INJECTION_ALERT_WINDOW_MS = 60 * 60 * 1000;

async function claimInjectionAlert(chatId: string, windowMs = INJECTION_ALERT_WINDOW_MS): Promise<boolean> {
    const cutoff = new Date(Date.now() - windowMs);
    const r = await Group.findOneAndUpdate(
        { chatId, $or: [{ lastInjectionAlertAt: null }, { lastInjectionAlertAt: { $lte: cutoff } }] },
        { $set: { lastInjectionAlertAt: new Date() } },
        { new: true }
    );
    return !!r;
}

// Read the cached (not-yet-consumed) messages for a group without deleting them.
async function getCachedMessages(chatId: string) {
    return await Message.find({ chatId }).sort({ timestamp: 1 }).lean();
}

// Track whether Gepetel is currently a member of a group (drives re-add greetings).
// Out of a group, he keeps no pointers to its files (GEP-297). Every way out
// comes through here; a failed delete is logged and the 7-day TTL finishes it,
// so it never hides that he left.
async function setBotPresent(chatId: string, present: boolean) {
    if (!present) await forgetGroupFiles(chatId).catch(e => console.error(`forgetGroupFiles ${chatId} failed:`, e?.message || e));
    await Group.updateOne({ chatId }, { $set: { botPresent: present } });
}

// Has he left this group (or been removed)? True only for a group row that says
// so; an unknown chat or a 1:1 is not "left". Everything that posts into a
// group on its own — not in answer to a message there — asks this first
// (GEP-209): a post nobody prompted, into a group he is no longer in, either
// fails at the gateway or, worse, succeeds after a re-add nobody greeted yet.
// And a send that went through flips the flag back (confirmBotPresent), so
// asking afterwards is too late.
async function botLeftGroup(chatId: string): Promise<boolean> {
    if (!u.isGroupChatId(chatId)) return false;
    const g: any = await Group.findOne({ chatId }, { botPresent: 1 }).lean();
    return g?.botPresent === false;
}

// He is evidently in this group (a send there succeeded). Flips a stale
// botPresent:false (or missing) back to true; on the usual row the filter
// matches nothing, so it's one indexed read and no write. Never creates a row.
// Returns true only when it flipped the flag.
async function confirmBotPresent(chatId: string, why = "evidence of membership"): Promise<boolean> {
    const r = await Group.updateOne({ chatId, botPresent: { $ne: true } }, { $set: { botPresent: true } });
    const flipped = (r?.modifiedCount || 0) > 0;
    if (flipped) console.log(`botPresent restored for ${chatId} (${why})`);
    return flipped;
}

// Names of group members we actually know (matched from People by phone digits).
// Most members are unknown until they speak, so this is usually a partial list.
async function getKnownMembers(chatId: string): Promise<string[]> {
    const group: any = await Group.findOne({ chatId }).lean();
    if (!group || !Array.isArray(group.participants)) return [];
    const wanted = new Set(group.participants.map((p: any) => String(p).replace(/\D/g, "")));
    const people = await Person.find({}).lean();
    const names: string[] = [];
    for (const p of people) {
        if (wanted.has(String(p.phoneNumber).replace(/\D/g, "")) && p.name) names.push(p.name);
    }
    return [...new Set(names)];
}

// Someone's name, learned from the conversation rather than from their profile.
//
// `label` is how the person currently appears to the model: the handle a
// nameless member's messages carry ("Member-k3x"), or the name we have for
// them now. It is resolved against THIS group's participants only — the model
// never sees a number, so it can't name one, and a handle from another group
// matches nobody here. A real name is never overwritten by an inference; only
// a placeholder is. The person correcting their own name is the exception.
async function setMemberName(chatId: string, label: string, name: string, selfDeclared = false): Promise<string> {
    const clean = String(name || "").trim().replace(/\s+/g, " ").slice(0, 60);
    if (!clean || u.isPlaceholderName(clean)) throw new Error("that doesn't look like a name");
    const want = String(label || "").trim();
    if (!want) throw new Error("say who — the label they currently appear under");
    const group: any = await Group.findOne({ chatId }).lean();
    if (!group) throw new Error("unknown group");
    const participants: string[] = u.stripBot(group.participants || []).map((p: any) => u.phoneDigits(p));
    const people: any[] = await Person.find({}).lean();
    const nameOf = new Map(people.map(p => [u.phoneDigits(p.phoneNumber), String(p.name || "")]));

    let phone = "";
    if (u.isAnonymousHandle(want)) {
        phone = participants.find(p => u.anonymousHandle(p) === want) || "";
    } else {
        const hits = participants.filter(p => (nameOf.get(p) || "").toLowerCase() === want.toLowerCase());
        if (hits.length > 1) throw new Error(`several members are called ${want} — I can't tell which`);
        phone = hits[0] || "";
    }
    if (!phone) throw new Error(`nobody in this group appears as "${want}"`);

    const current = nameOf.get(phone) || "";
    if (current && !u.isPlaceholderName(current) && !selfDeclared) {
        throw new Error(`${current} already has a name — only they can change it`);
    }
    await Person.updateOne({ phoneNumber: phone }, { name: clean }, { upsert: true });
    return `Noted: ${want} is ${clean}`;
}

// Group members by number AND name — the two halves tagMembers needs to turn a
// name in an outgoing message into a real tag. Every member of the group,
// never Gepetel himself.
//
// A member is reachable by their real name AND by their Member-xxx handle
// (GEP-224): a reminder written while they were nameless names them by the
// handle, and fires days after they got a name. A placeholder "name" (a phone
// number, a lone letter) counts as no name — it would put a number in front of
// the model, and tagMembers could not tag it anyway.
async function getNamedMembers(chatId: string): Promise<NamedMember[]> {
    const group: any = await Group.findOne({ chatId }).lean();
    if (!group || !Array.isArray(group.participants)) return [];
    const wanted = new Set(u.stripBot(group.participants).map((p: any) => u.phoneDigits(p)));
    const people = await Person.find({}).lean();
    const nameOf = new Map<string, string>();
    for (const p of people) {
        const phone = u.phoneDigits(p.phoneNumber);
        if (wanted.has(phone) && p.name && !u.isPlaceholderName(p.name)) nameOf.set(phone, p.name);
    }
    const out: NamedMember[] = [];
    for (const phone of wanted) {
        if (!phone) continue;
        const handle = u.anonymousHandle(phone);
        const name = nameOf.get(phone);
        out.push(name ? { phone, name, aliases: [handle] } : { phone, name: handle });
    }
    return out;
}

// Remember the most recent image in a chat so an "edit this" request can use it.
// ─── Voice notes nobody has paid to transcribe yet ──────────────────────────
//
// Whisper runs per message, so a group nobody tags does not get its voice notes
// transcribed (isAwakeFor, app.ts): the line is archived as "a voice message"
// and that string is all Gepetel can ever see of it. Asked later what was said,
// he answered honestly and uselessly — "nu pot reda sau transcrie voice
// message-urile din grup, la mine apare doar «a voice message»".
//
// The image path already keeps its link while asleep for exactly this reason.
// This is the same thing for audio, and the split is the point: the LINK costs
// nothing to keep, so keep it; the TRANSCRIPTION costs, so pay for it only once
// somebody actually wants to know.
const voiceNoteSchema = new mongoose.Schema({
    message_id: { type: String, required: true, unique: true },
    chat_id: { type: String, required: true, index: true },
    link: { type: String, default: "" },
    from: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    // WhatsApp's own media links expire, so a note nobody came back to inside a
    // week cannot be read anyway — and the archive line it belongs to is gone
    // after thirty days regardless.
    created_at: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 7 },
});
const VoiceNote = mongoose.models.VoiceNote || mongoose.model("VoiceNote", voiceNoteSchema);

/** Two tries, then stop paying: a link that fails twice is expired or broken. */
const VOICE_MAX_ATTEMPTS = 2;

async function rememberVoiceNote(chatId: string, messageId: string, link: string, from: string): Promise<void> {
    if (!messageId || !link) return;
    await VoiceNote.updateOne(
        { message_id: messageId },
        { $set: { chat_id: chatId, link, from: from || "" }, $setOnInsert: { created_at: new Date(), attempts: 0 } },
        { upsert: true },
    );
}

/** The ones worth transcribing now that he is awake — newest first, bounded,
 *  because a group can drop twenty notes overnight and he is answering one. */
async function pendingVoiceNotes(chatId: string, limit = 4): Promise<{ messageId: string; link: string; from: string }[]> {
    const rows: any[] = await VoiceNote.find({ chat_id: chatId, attempts: { $lt: VOICE_MAX_ATTEMPTS } })
        .sort({ created_at: -1 }).limit(Math.max(1, limit)).lean();
    return rows.map(r => ({ messageId: String(r.message_id), link: String(r.link || ""), from: String(r.from || "") }));
}

/** Put the words where the placeholder was. Rewriting the archive line rather
 *  than only this reply's context is what makes it stay said: every later turn
 *  reads the same history, and the next one would otherwise pay again. */
async function resolveVoiceNote(messageId: string, transcript: string): Promise<void> {
    await MessageArchive.updateOne({ messageId }, { $set: u.archivedText(transcript) });
    await VoiceNote.deleteOne({ message_id: messageId });
}

async function noteVoiceFailure(messageId: string): Promise<void> {
    const row: any = await VoiceNote.findOneAndUpdate({ message_id: messageId }, { $inc: { attempts: 1 } }, { new: true }).lean();
    if (!row || (row.attempts || 0) >= VOICE_MAX_ATTEMPTS) await VoiceNote.deleteOne({ message_id: messageId });
}

// ─── Files posted in a group, so one can be posted again (GEP-297) ──────────
//
// A pointer, never the file: the gateway serves a document's bytes for seven
// days after it was posted, and this row lives exactly as long, counted from
// the message's own time. No phone number, no contents, nothing for a 1:1.
// Every read is by chat id: one group's files don't exist for another.
const GROUP_FILE_DAYS = 7;
const groupFileSchema = new mongoose.Schema({
    message_id: { type: String, required: true, unique: true },
    chat_id: { type: String, required: true },
    media_id: { type: String, required: true },
    filename: { type: String, default: "" },
    mime: { type: String, default: "" },
    size: { type: Number, default: 0 },
    from: { type: String, default: "" },   // the name he knows them by, or their Member-xxx handle
    created_at: { type: Date, required: true, expires: 60 * 60 * 24 * GROUP_FILE_DAYS },
});
groupFileSchema.index({ chat_id: 1, created_at: -1 });
const GroupFile = mongoose.models.GroupFile || mongoose.model("GroupFile", groupFileSchema);

async function rememberGroupFile(chatId: string, f: GroupFilePointer): Promise<void> {
    if (!u.isGroupChatId(chatId) || !f.messageId || !f.mediaId) return;
    const now = Date.now(), at = f.postedAt?.getTime();
    await GroupFile.updateOne(
        { message_id: f.messageId },
        // Only on insert: a message id seen again never moves a file to another chat.
        { $setOnInsert: { chat_id: chatId, media_id: f.mediaId, filename: f.filename, mime: f.mime || "", size: Number(f.size) || 0, from: f.from || "", created_at: new Date(at > 0 && at < now ? at : now) } },
        { upsert: true },
    );
}

/** This group's files, newest first. The date is checked here too: the TTL
 *  monitor runs behind. */
async function groupFiles(chatId: string, limit = 500): Promise<GroupFilePointer[]> {
    if (!u.isGroupChatId(chatId)) return [];
    const rows: any[] = await GroupFile.find({ chat_id: chatId, created_at: { $gt: new Date(Date.now() - GROUP_FILE_DAYS * 86_400_000) } })
        .sort({ created_at: -1, _id: -1 }).limit(limit).lean();
    return rows.map(r => ({ messageId: r.message_id, mediaId: r.media_id, filename: r.filename || "", mime: r.mime || "", size: r.size || 0, from: r.from || "", postedAt: r.created_at }));
}

async function forgetGroupFiles(chatId: string): Promise<void> {
    await GroupFile.deleteMany({ chat_id: String(chatId) });
}

/** A file one of these messages posted in THIS chat, read off the archive line
 *  app.ts writes for a document (kept 30 days, past the pointer's 7). */
async function archivedFile(chatId: string, messageIds: string[]): Promise<{ filename: string; from: string; postedAt: Date | null } | null> {
    if (!messageIds.length) return null;
    const rows: any[] = await MessageArchive.find({ chatId, messageId: { $in: messageIds.map(String) } }).lean();
    for (const r of rows) {
        const name = r.from !== "Gepetel" && /^\[(?:a document nobody has read: |the document |a document )"(.*?)"(?:\]| — | that )/.exec(String(r.text || ""));
        if (name) return { filename: name[1], from: r.from || "", postedAt: r.createdAt || null };
    }
    return null;
}

/** The text of a file this message of THIS chat posted, when its line has it:
 *  read on arrival, or on request since (GEP-333). */
async function fileText(chatId: string, messageId: string): Promise<{ text: string; partial: boolean } | null> {
    const row: any = await MessageArchive.findOne({ chatId, messageId }).lean();
    return row ? u.readFromLine(row.text) : null;
}

/** Put what was read in the file's own line, so the next question finds it
 *  there. `mark` is util.documentMark's; the caption after it stays. */
async function resolveGroupFile(chatId: string, messageId: string, filename: string, mark: string): Promise<void> {
    const row: any = await MessageArchive.findOne({ chatId, messageId }).lean();
    if (!row) return;
    const was = String(row.text || "");
    // The line went through resolveMentionNames when it arrived, its filename too.
    const line = u.lineOnceRead(was, filename, mark) ?? u.lineOnceRead(was, await resolveMentionNames(u.normalizeMentions(filename)), mark);
    if (!line) return;
    const kept = u.archivedText(line);
    // Only over the line just read: `dropped` counts from it.
    await MessageArchive.updateOne({ chatId, messageId, text: row.text }, { $set: { text: kept.text, dropped: kept.dropped + (row.dropped || 0) } });
}

async function setLastImage(chatId: string, image: string) {
    await Group.updateOne({ chatId }, { $set: { lastImage: image } }, { upsert: true, setDefaultsOnInsert: true });
}
async function getLastImage(chatId: string): Promise<string> {
    const g: any = await Group.findOne({ chatId }).lean();
    return (g && g.lastImage) || "";
}

// Count one message toward the group's UTC hour-of-day activity histogram,
// and toward "messages since Gepetel last spoke".
async function recordActivity(chatId: string, when: Date = new Date()) {
    const hour = when.getUTCHours();
    await Group.updateOne({ chatId }, { $inc: { [`activityByHour.${hour}`]: 1, messagesSinceLastSend: 1 } });
}

// Estimate when a group is active (in UTC) from its activity histogram.
// Returns null until there is some data. (Pure math lives in util.)
async function getGroupActiveHoursUTC(chatId: string) {
    const group: any = await Group.findOne({ chatId }).lean();
    return u.activeHoursFromHistogram(group && group.activityByHour);
}

// --- Unprompted message scheduling (region/language/hour math lives in util) ---

const inferRegion = u.inferRegion;

// Groups whose unprompted message is due now AND that are currently active
// (>= minMessages incoming messages since Gepetel last spoke).
async function getGroupsDueForUnprompted(minMessages = 10) {
    // Lazily initialise nextUnpromptedAt for groups that predate this feature.
    const uninit = await Group.find({ chatId: /@g\.us$/, nextUnpromptedAt: null }).lean();
    for (const g of uninit) {
        await Group.updateOne({ chatId: g.chatId }, { $set: { nextUnpromptedAt: u.computeNextUnpromptedAt(g) } });
    }
    return await Group.find({
        chatId: /@g\.us$/,
        nextUnpromptedAt: { $lte: new Date() },
        messagesSinceLastSend: { $gte: minMessages },
        // Not a group he has left (GEP-209). Not rescheduled either: nothing is
        // due until he is back, and the re-add greeting comes first anyway.
        botPresent: { $ne: false },
        // A group that pushed back is skipped outright — not rescheduled here, the
        // cooldown already pushed nextUnpromptedAt past its end.
        $or: [{ unpromptedCooldownUntil: null }, { unpromptedCooldownUntil: { $lte: new Date() } }],
    }).lean();
}

// --- Name days (nameDays.ts) ---

/** Every group he is in, as stored. */
async function groupsHeIsIn(): Promise<any[]> {
    return await Group.find({ chatId: /@g\.us$/, botPresent: { $ne: false } }).lean();
}
/** Take this group's one name-day note for this day; false when it was taken already. */
async function claimNameDay(chatId: string, day: string): Promise<boolean> {
    const r = await Group.updateOne({ chatId, nameDayOn: { $ne: day } }, { $set: { nameDayOn: day } });
    return r.modifiedCount === 1;
}
/** The note didn't go out: the turn is given back. */
async function releaseNameDay(chatId: string) {
    await Group.updateOne({ chatId }, { $set: { nameDayOn: "" } });
}

// An unprompted post just went out: start reading the room for a reaction to it.
async function openUnpromptedWatch(chatId: string, text: string) {
    await Group.updateOne({ chatId }, { $set: { unpromptedWatchAt: new Date(), unpromptedWatchText: text, unpromptedWatchMessages: [] } });
}

// Record one incoming group message against an open watch. Returns the post and the
// messages so far when a watch is open (null otherwise); closes it when exhausted.
async function noteWatchedMessage(chatId: string, from: string, text: string): Promise<{ post: string; messages: {from: string; text: string}[]; last: boolean } | null> {
    const g: any = await Group.findOne({ chatId }).lean();
    if (!u.unpromptedWatchOpen(g)) {
        if (g?.unpromptedWatchAt) await Group.updateOne({ chatId }, { $set: { unpromptedWatchAt: null, unpromptedWatchMessages: [] } });
        return null;
    }
    const messages = [...(g.unpromptedWatchMessages || []), { from, text: String(text).slice(0, 300) }];
    const last = messages.length >= u.UNPROMPTED_WATCH_MESSAGES;
    await Group.updateOne({ chatId }, { $set: last ? { unpromptedWatchAt: null, unpromptedWatchMessages: [] } : { unpromptedWatchMessages: messages } });
    return { post: g.unpromptedWatchText || "", messages, last };
}

// The group pushed back: silence unprompted posts for the cooldown and move the next
// slot past it.
async function startUnpromptedCooldown(chatId: string, now: Date = new Date()) {
    const group = await Group.findOne({ chatId }).lean();
    const until = new Date(now.getTime() + u.UNPROMPTED_COOLDOWN_MS);
    await Group.updateOne({ chatId }, { $set: {
        unpromptedCooldownUntil: until,
        nextUnpromptedAt: u.computeNextUnpromptedAt(group, until),
        unpromptedWatchAt: null, unpromptedWatchMessages: [],
    } });
    return until;
}

// Roll the next unprompted slot for a group.
async function scheduleNextUnprompted(chatId: string) {
    const group = await Group.findOne({ chatId }).lean();
    await Group.updateOne({ chatId }, { $set: { nextUnpromptedAt: u.computeNextUnpromptedAt(group) } });
}

// Return the cached (not-yet-ingested) messages newest-first and clear the cache.
// With `limit`, only the most recent N are returned for ingestion; any older
// surplus is still deleted (dropped), so a long quiet spell can't dump an
// unbounded backlog into the OpenAI conversation when Gepetel finally wakes up.
async function getLastMessagesThenDeleteThem(chatId: string, limit?: number) {
    const q = Message.find({chatId}).sort({timestamp: -1});
    if (limit && limit > 0) q.limit(limit);
    const messages = await q.lean();
    await Message.deleteMany({chatId});
    return messages;
}

async function updatePreviousMessageId(chatId: string, previousMessageId: string) {
    let group = await Group.findOne({ chatId });
    if (!group) return;
    group.previousMessageId = previousMessageId;
    await group.save();
}

async function isNewGroup(chatId: string) {
    const group = await Group.findOne({ chatId });
    return group?false:true;
}

async function getGroupById(_id: string) {
    // Strict 24-hex check: mongoose's isValid also accepts any 12-char string, and a
    // non-ObjectId (e.g. a raw WhatsApp JID) would otherwise throw a CastError.
    if (typeof _id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(_id)) return null;
    return await Group.findOne({ _id });
}

async function getGroupByChatId(chatId: string) {
    return await Group.findOne({ chatId });
}

// Like markGroupReplied but does NOT reset messagesSinceLastSend — used for
// system-generated messages (payment announcements) that aren't reactive replies,
// so they don't suppress the unprompted-gossip counter.
async function recordGroupAnnouncement(chatId: string, replyText: string = "") {
    await Group.updateOne({ chatId }, { $set: { lastReplyAt: new Date(), lastReplyText: replyText } });
}

async function getPersonName(userChatId: string): Promise<string | null> {
    const digits = String(userChatId).replace(/\D/g, "");
    if (!digits) return null;
    const person: any = await Person.findOne({ phoneNumber: digits }).lean();
    return person?.name || null;
}

/** The cached first name for this person, if it was derived from the name they
 *  still have. Returns null when nothing is cached (the caller then works it
 *  out and calls rememberFirstName), and "" when it was cached as unusable —
 *  a company, a role, a number — which must NOT be recomputed every message. */
async function cachedFirstName(phoneNumber: string, storedName: string): Promise<string | null> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return "";
    const row: any = await Person.findOne({ phoneNumber: digits }).lean();
    if (!row) return null;
    if (String(row.first_name_from || "") !== String(storedName || "")) return null;
    return String(row.first_name || "");
}

async function rememberFirstName(phoneNumber: string, storedName: string, firstName: string): Promise<void> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return;
    await Person.updateOne(
        { phoneNumber: digits },
        { $set: { first_name: String(firstName || ""), first_name_from: String(storedName || "") } },
        { upsert: false },
    );
}

async function updatePeople({phoneNumber, name}: {phoneNumber: string, name: string}) {
    const digits = String(phoneNumber || "").replace(/\D/g, "");  // normalize: one record per person
    if (!digits || !name) return;
    await Person.updateOne({ phoneNumber: digits }, { name }, { upsert: true });
}

// Growth nudge thresholds: after this many group mentions AND at least this many
// days since their very first one, a user qualifies for the one-time DM.
// Who gets written to, and how often. Loosened deliberately: at three mentions
// and two days only a handful of people ever qualified, and the opener is now a
// plain hello rather than a pitch, so the cost of one landing on someone who
// isn't interested is a greeting they can ignore.
const GROWTH_MENTION_THRESHOLD = 2;   // mentions needed before the first hello
const GROWTH_MIN_DAYS = 1;            // ...and how long they must have been around
// A single lifetime nudge meant anyone who ignored the first was never asked again.
// Follow-ups are allowed, but each one needs the cooldown AND another
// GROWTH_MENTION_THRESHOLD mentions since the last — so only people still actively
// using Gepetel are written to again, and nobody hears from him out of the blue
// more than GROWTH_MAX_NUDGES times.
export const GROWTH_MAX_NUDGES = 4;
const GROWTH_REPEAT_DAYS = 30;
// The brake that replaces the gates being strict: however many people qualify,
// only this many cold hellos go out in a day. Loosening the thresholds made 16
// people eligible at once, and a phone number that sends a dozen unsolicited
// messages in an hour is a phone number WhatsApp bans. The rest simply wait for
// their next mention — nobody is dropped, they are only spread out.
const GROWTH_MAX_PER_DAY = 5;
// How the warm-up runs once the opener has gone out. The ask is unlocked only
// after this many replies from them — enough that it lands inside a real
// conversation rather than as the point of one. If they go quiet, or the chat
// drifts past the window, the warm-up lapses and no ask is ever made: a person
// who ignored a friendly hello must not be asked for a favour a week later.
const GROWTH_WARMUP_REPLIES = 3;
const GROWTH_WARMUP_DAYS = 4;
// A conversation counts as over once nobody has said anything for this long.
// The sweep rides the hourly cron, so a summary lands within an hour or two of
// the last message — soon enough to be useful, late enough not to cut a slow
// exchange in half.
const OUTREACH_QUIET_HOURS = 3;
// A chat he started can trail off before it goes anywhere, and one "ce mai
// faci?" a few hours later is what a person would do. Two of those is where it
// stops being that and starts being pestering, so two is the cap — and the
// second one waits a day, not another three hours.
const OUTREACH_FOLLOWUP_MAX = 2;
const OUTREACH_FOLLOWUP_HOURS = [3, 24];
// Nobody gets a cold hello at 3am. Local hours, from the person's own number.
const OUTREACH_HOURS = { from: 9, to: 21 };

/** How many cold hellos went out today, against the day's quota: what actually
 *  went out, rather than a counter that could drift. One indexed count. */
async function atHelloCap(now: Date): Promise<boolean> {
    const midnight = new Date(now); midnight.setUTCHours(0, 0, 0, 0);
    return await Interaction.countDocuments({ action: "growth-opener", createdAt: { $gte: midnight } }) >= GROWTH_MAX_PER_DAY;
}

// Count one group message that counts towards the private hello
// (util.countsForHello), then atomically decide whether THIS one should trigger
// it. Returns { claimedNudge: true } to exactly one caller (the claim is one
// update), so concurrent webhooks can never double-send. claimedNudge is false
// on every other mention (not yet eligible, or already written to).
//
// `mayWrite` is asked only when this message would trigger the hello, and before
// the claim: when it says no, or throws, nothing is used up and a later mention
// can still trigger it (GEP-417).
async function recordUserMention(phoneNumber: string, mayWrite: () => Promise<boolean> = async () => true): Promise<{ claimedNudge: boolean; nudgeNumber?: number }> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return { claimedNudge: false };
    const now = new Date();
    // $min sets the date on the first counted mention and leaves it alone after,
    // on a row from before these fields too.
    await UserGrowth.updateOne(
        { phoneNumber: digits },
        { $inc: { helloMentions: 1 }, $min: { helloFirstAt: now } },
        { upsert: true }
    );
    if (await atHelloCap(now)) return { claimedNudge: false };
    // Claim a nudge iff: enough mentions, around long enough, under the lifetime
    // cap, past the cooldown, and they've engaged afresh since the last one.
    // Written as one $expr so the "since the last nudge" comparisons can reference
    // sibling fields, and so legacy rows (nudgeSent with no nudgeCount) count as 1.
    const cutoff = new Date(now.getTime() - GROWTH_MIN_DAYS * 24 * 60 * 60 * 1000);
    const repeatCutoff = new Date(now.getTime() - GROWTH_REPEAT_DAYS * 24 * 60 * 60 * 1000);
    const sent = { $ifNull: ["$nudgeCount", { $cond: ["$nudgeSent", 1, 0] }] };
    const due = {
        phoneNumber: digits,
        // Somebody who asked him to stop is never written to again. This is
        // the one gate with no timer on it.
        outreachOptOut: { $ne: true },
        helloFirstAt: { $lte: cutoff },
        $expr: {
            $and: [
                { $lt: [sent, GROWTH_MAX_NUDGES] },
                // Fresh mentions since the last ask (or since zero, first time round).
                { $gte: ["$helloMentions", { $add: [{ $ifNull: ["$helloMentionsAtLast", 0] }, GROWTH_MENTION_THRESHOLD] }] },
                // Never nudged, or the cooldown has passed.
                { $or: [
                    { $eq: [{ $ifNull: ["$nudgeSentAt", null] }, null] },
                    { $lte: ["$nudgeSentAt", repeatCutoff] },
                ] },
            ],
        },
    };
    if (!await UserGrowth.exists(due)) return { claimedNudge: false };
    if (!await mayWrite()) return { claimedNudge: false };
    // That took a model call: others may have used the day's quota meanwhile.
    if (await atHelloCap(now)) return { claimedNudge: false };
    const claimed = await UserGrowth.findOneAndUpdate(
        due,
        [{ $set: {
            nudgeSent: true,
            nudgeSentAt: now,
            nudgeCount: { $add: [sent, 1] },
            helloMentionsAtLast: "$helloMentions",
            // The opener is about to go out; from here the 1:1 is a warm-up.
            outreachStage: "warming",
            outreachStartedAt: now,
            outreachReplies: 0,
        } }],
        { new: true }
    );
    return { claimedNudge: !!claimed, nudgeNumber: claimed?.nudgeCount || 1 };
}

// The shared group to hang the hello on: the one that has been talked in most
// recently, not whichever row came back first. "Cu Kayaku' pe Snagov" is a
// conversation they are actually having; a dormant group from March is a
// reference that lands as a non sequitur. Named groups only — a label we
// synthesised ("the group with Ana") is not something a person would say.
async function recentSharedGroup(phoneNumber: string): Promise<{ name: string; chatId: string }> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return { name: "", chatId: "" };
    const groups: any[] = await Group.find({
        participants: new RegExp('(?:^|\\D)' + digits + '(?:@|$)'),
        name: { $nin: ["", null] },
    }).sort({ lastMessageTimestamp: -1 }).limit(1).lean();
    return { name: String(groups[0]?.name || ""), chatId: String(groups[0]?.chatId || "") };
}

async function recentSharedGroupName(phoneNumber: string): Promise<string> {
    return (await recentSharedGroup(phoneNumber)).name;
}

// Every read of the archive that feeds a conversation window or a transcript
// sorts by createdAt and then _id, in the same direction: two messages archived
// in the same millisecond otherwise come back in either order (GEP-181).
// archiveMessage upserts, so the _id is minted by the server on insert, and one
// primary's ObjectId counter increases in the order the writes arrived.
const ARCHIVE_NEWEST_FIRST = { createdAt: -1, _id: -1 } as const;
const ARCHIVE_OLDEST_FIRST = { createdAt: 1, _id: 1 } as const;
// The most any read outside a reply's own window uses of one message: what the
// archive held when they were written. It holds more now (GEP-308), for replies.
const ARCHIVE_READ_CHARS = 4000;

// What has actually been said lately in the group they both sit in — so a chat
// he opened can refer to something real ("mi-a plăcut ce-ai zis despre X")
// instead of running on pleasantries. He is a member there: this is what any
// member would have read, not a file he keeps on anybody.
//
// Their own lines are marked, because those are the ones it is natural to
// mention to them; everyone else's are there for context and for the odd
// remark about the room itself.
async function recentGroupTalk(groupChatId: string, theirName: string, limit = 14): Promise<string> {
    if (!groupChatId) return "";
    const msgs: any[] = await MessageArchive.find({ chatId: groupChatId })
        .sort(ARCHIVE_NEWEST_FIRST).limit(Math.max(1, limit)).lean();
    if (!msgs.length) return "";
    const them = String(theirName || "").trim().toLowerCase();
    return msgs.reverse().map(msg => {
        const who = String(msg.from || "").trim();
        const mine = who === "Gepetel";
        const theirs = !!them && who.toLowerCase() === them;
        const label = mine ? "you" : theirs ? `${who} (them)` : who || "someone";
        return `${label}: ${String(msg.text || "").replace(/\s+/g, " ").slice(0, 200)}`;
    }).join("\n");
}

// Remember which group the warm-up is hooked on, so the opener and the replies
// can refer to the same one.
async function setOutreachGroup(phoneNumber: string, groupName: string, groupChatId = "") {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return;
    await UserGrowth.updateOne({ phoneNumber: digits }, {
        outreachGroup: String(groupName || "").slice(0, 80),
        outreachGroupId: String(groupChatId || ""),
    });
}

// One of their 1:1 messages arrived. If a warm-up is running, count it and say
// how the reply should be written: still just chatting, or — once they have
// actually been talking back — the single moment where the ask may come up.
//
// The unlock is claimed atomically and moves the row to "asked", so it happens
// in exactly one message. Whether the model takes the opening is its own call:
// a conversation that ends without it is the intended outcome, not a miss.
async function noteOutreachReply(phoneNumber: string): Promise<{ replies: number; groupName: string; groupTalk: string; mayAsk: boolean } | null> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return null;
    const row: any = await UserGrowth.findOne({ phoneNumber: digits }).lean();
    if (!row || row.outreachStage !== "warming") return null;

    // Gone cold: they never really engaged, or the chat drifted. Let it lapse
    // rather than resurface an ask days later, out of nowhere.
    const startedAt = row.outreachStartedAt ? new Date(row.outreachStartedAt).getTime() : 0;
    if (!startedAt || Date.now() - startedAt > GROWTH_WARMUP_DAYS * 24 * 60 * 60 * 1000) {
        await UserGrowth.updateOne({ phoneNumber: digits, outreachStage: "warming" }, { outreachStage: "asked" });
        return null;
    }

    const replies = Number(row.outreachReplies || 0) + 1;
    const groupName = String(row.outreachGroup || "");
    // What the room has been saying, so he has something real to talk about.
    // Best effort: a chat with nothing to quote is still a chat.
    const person: any = await Person.findOne({ phoneNumber: digits }).lean();
    const groupTalk = await recentGroupTalk(String(row.outreachGroupId || ""), person?.name || "").catch(() => "");
    if (replies < GROWTH_WARMUP_REPLIES) {
        await UserGrowth.updateOne({ phoneNumber: digits, outreachStage: "warming" }, { $inc: { outreachReplies: 1 } });
        return { replies, groupName, groupTalk, mayAsk: false };
    }
    // The one moment. Claimed on the stage, so two messages arriving together
    // cannot both get it.
    const claimed = await UserGrowth.findOneAndUpdate(
        { phoneNumber: digits, outreachStage: "warming" },
        { $inc: { outreachReplies: 1 }, $set: { outreachStage: "asked" } },
        { new: true }
    );
    return { replies, groupName, groupTalk, mayAsk: !!claimed };
}

// They asked him to stop. Closes the warm-up on the spot and marks the person
// as someone he never opens a conversation with again — the flag outlives this
// chat, so no future mention count can resurrect it.
async function stopOutreach(phoneNumber: string): Promise<void> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return;
    await UserGrowth.updateOne(
        { phoneNumber: digits },
        { $set: { outreachOptOut: true, outreachOptOutAt: new Date(), outreachStage: "asked" } },
        { upsert: true }
    );
}

// Is it a civilised hour where this person lives? A hello at 3am is not a
// hello, whatever it says.
function withinOutreachHours(phoneNumber: string, now = new Date()): boolean {
    const hour = Number(new Intl.DateTimeFormat("en-GB", {
        timeZone: u.inferTimezone([String(phoneNumber || "")]) || "UTC",
        hour: "numeric", hour12: false,
    }).format(now));
    return hour >= OUTREACH_HOURS.from && hour < OUTREACH_HOURS.to;
}

// Warm-ups that have gone quiet and are owed one nudge. Claimed by bumping the
// counter before the caller sends, so a slow send can never double up.
//
// The gap grows: the first nudge after a few hours, the second only a day on.
// Two in total, then he leaves it — the summary goes out and that is the end of
// the conversation, whether or not they ever answered.
async function claimDueOutreachFollowUps(): Promise<{ phone: string; name: string; groupName: string; attempt: number; lastLine: string }[]> {
    const now = Date.now();
    const rows: any[] = await UserGrowth.find({
        outreachStage: "warming",
        outreachOptOut: { $ne: true },
        outreachStartedAt: { $ne: null },
        $or: [{ outreachFollowUps: { $lt: OUTREACH_FOLLOWUP_MAX } }, { outreachFollowUps: null }],
    }).lean();

    const due: { phone: string; name: string; groupName: string; attempt: number; lastLine: string }[] = [];
    for (const row of rows) {
        const digits = String(row.phoneNumber || "").replace(/\D/g, "");
        if (!digits) continue;
        const started = new Date(row.outreachStartedAt).getTime();
        // Past the window the warm-up is over, not overdue for a nudge.
        if (now - started > GROWTH_WARMUP_DAYS * 24 * 60 * 60 * 1000) continue;
        if (!withinOutreachHours(digits)) continue;

        const sent = Number(row.outreachFollowUps || 0);
        const waitHours = OUTREACH_FOLLOWUP_HOURS[Math.min(sent, OUTREACH_FOLLOWUP_HOURS.length - 1)];
        const chatId = `${digits}@s.whatsapp.net`;
        const last: any = await MessageArchive.findOne({ chatId }).sort(ARCHIVE_NEWEST_FIRST).lean();
        const lastAt = last?.createdAt ? new Date(last.createdAt).getTime() : started;
        if (now - lastAt < waitHours * 60 * 60 * 1000) continue;
        // If they were the last to speak, the silence is his, not theirs — he
        // owes them a reply, not a nudge, and something has gone wrong upstream.
        if (last && last.from !== "Gepetel") continue;

        const claimed = await UserGrowth.findOneAndUpdate(
            { phoneNumber: digits, outreachStage: "warming", outreachOptOut: { $ne: true }, outreachFollowUps: sent },
            { $set: { outreachFollowUps: sent + 1 } },
        );
        if (!claimed) continue;

        const person: any = await Person.findOne({ phoneNumber: digits }).lean();
        due.push({
            phone: digits,
            name: person?.name || "",
            groupName: String(row.outreachGroup || ""),
            attempt: sent + 1,
            lastLine: String(last?.text || "").slice(0, ARCHIVE_READ_CHARS),
        });
    }
    return due;
}

// The warm-up row as it stands, for a caller that needs one number off it.
async function getOutreachState(phoneNumber: string): Promise<any | null> {
    const digits = String(phoneNumber || "").replace(/\D/g, "");
    if (!digits) return null;
    return await UserGrowth.findOne({ phoneNumber: digits }).lean();
}

// --- Telling the operator how an outreach went ---

// Conversations Gepetel started that have since gone quiet and have not been
// summarised yet. Each is claimed by stamping outreachSummaryAt before it is
// handed back, so a slow summary can never be sent twice.
//
// The transcript comes back already stripped of the things that identify the
// person: their name, the group's name, anything that looks like a number long
// enough to be a phone, an email or a link. The model is told to keep it that
// way (outreach-summary.txt), but the scrub happens here, before anything is
// sent anywhere, because a prompt is a request and this is a guarantee.
async function claimDueOutreachSummaries(): Promise<{ handle: string; replies: number; transcript: string }[]> {
    const quietBefore = new Date(Date.now() - OUTREACH_QUIET_HOURS * 60 * 60 * 1000);
    const rows: any[] = await UserGrowth.find({
        outreachStage: { $in: ["warming", "asked"] },
        outreachStartedAt: { $ne: null, $lte: quietBefore },
        outreachSummaryAt: null,
    }).lean();
    // A warm-up that is merely quiet may still be owed a nudge; summarising then
    // would report a conversation that has not finished having its chance.
    const finished = (row: any): boolean => {
        if (row.outreachOptOut || row.outreachStage === "asked") return true;
        const started = new Date(row.outreachStartedAt).getTime();
        if (Date.now() - started > GROWTH_WARMUP_DAYS * 24 * 60 * 60 * 1000) return true;
        return Number(row.outreachFollowUps || 0) >= OUTREACH_FOLLOWUP_MAX;
    };

    const out: { handle: string; replies: number; transcript: string }[] = [];
    for (const row of rows) {
        if (!finished(row)) continue;
        const digits = String(row.phoneNumber || "").replace(/\D/g, "");
        if (!digits) continue;
        const chatId = `${digits}@s.whatsapp.net`;
        const since = new Date(row.outreachStartedAt);
        const msgs: any[] = await MessageArchive.find({ chatId, createdAt: { $gte: since } })
            .sort(ARCHIVE_OLDEST_FIRST).limit(60).lean();

        // Still going: the last thing said is recent, so leave it alone.
        const last = msgs.length ? new Date(msgs[msgs.length - 1].createdAt).getTime() : since.getTime();
        if (last > quietBefore.getTime()) continue;

        const claimed = await UserGrowth.findOneAndUpdate(
            { phoneNumber: digits, outreachSummaryAt: null },
            { $set: { outreachSummaryAt: new Date() } },
        );
        if (!claimed) continue;   // another sweep got there first

        const person: any = await Person.findOne({ phoneNumber: digits }).lean();
        const handle = u.anonymousHandle(digits);
        const scrub = (text: string): string => {
            let t = String(text || "");
            if (person?.name) t = t.split(new RegExp(person.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join(handle);
            if (row.outreachGroup) t = t.split(new RegExp(String(row.outreachGroup).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")).join("the shared group");
            return t
                .replace(/https?:\/\/\S+/gi, "[link]")
                .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, "[email]")
                .replace(/\+?\d[\d\s().-]{7,}\d/g, "[number]");
        };
        const transcript = msgs.length
            ? msgs.map(msg => `${msg.from === "Gepetel" ? "Gepetel" : handle}: ${scrub(msg.text).slice(0, 400)}`).join("\n")
            : `Gepetel: (the opener was sent; nothing was archived)`;
        out.push({ handle, replies: Number(row.outreachReplies || 0), transcript });
    }
    return out;
}

// One set of limits for a memory, whoever writes it: the model's tool, or the
// owner editing it from the Mac app ("Manage Memories…", 2026-10-14).
const cleanMemorySummary = (s: unknown) => String(s ?? "").trim().slice(0, 240);
const cleanMemoryDetails = (s: unknown) => String(s ?? "").trim().slice(0, 1200);
const cleanMemoryTags = (t: unknown) => (Array.isArray(t) ? t : []).map(x => String(x).trim()).filter(Boolean).slice(0, 8);

async function addMemory(chatId: string, summary: string, details?: string, tags?: string[], expiresAt?: Date | null) {
    const cleanSummary = cleanMemorySummary(summary);
    const cleanDetails = cleanMemoryDetails(details);
    const cleanTags = cleanMemoryTags(tags);
    if (!cleanSummary) throw new Error("Summary is required");
    const memory = new Memory({ chatId, summary: cleanSummary, details: cleanDetails, tags: cleanTags, ...(expiresAt ? { expires_at: expiresAt } : {}) });
    await memory.save();
    return memory.toJSON();
}

/** What's still true here: not superseded, not expired. */
const LIVE = () => ({ status: { $ne: "superseded" }, $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }] });

async function listMemories(chatId: string, { tag, limit = 10, sinceMs, all = false }: { tag?: string; limit?: number; sinceMs?: number; all?: boolean }) {
    const query: any = all ? { chatId } : { chatId, ...LIVE() };
    if (tag) query.tags = tag;
    if (sinceMs) query.createdAt = { $gte: new Date(Date.now() - sinceMs) };
    return await Memory.find(query).sort({ createdAt: -1 }).limit(limit).lean();
}

async function deleteMemory(chatId: string, memoryId: string) {
    const memory = await Memory.findOne({ chatId, _id: memoryId });
    if (!memory) throw new Error(`Memory ${memoryId} not found`);
    await memory.deleteOne();
    return "Memory deleted";
}

/** Edit one memory of this chat — and only this chat's: the id alone never
 *  finds a row. Null when there is no such memory here. Fields left out stay. */
async function updateMemory(chatId: string, memoryId: string, patch: { summary?: unknown; details?: unknown; tags?: unknown }) {
    if (!mongoose.isValidObjectId(memoryId)) return null;
    const set: any = {};
    if (patch.summary !== undefined) {
        set.summary = cleanMemorySummary(patch.summary);
        if (!set.summary) throw new Error("Summary is required");
    }
    if (patch.details !== undefined) set.details = cleanMemoryDetails(patch.details);
    if (patch.tags !== undefined) set.tags = cleanMemoryTags(patch.tags);
    return await Memory.findOneAndUpdate({ chatId, _id: memoryId }, { $set: set }, { new: true }).lean();
}

/** A fact that no longer holds: kept, dated, out of what's read back. */
async function supersedeMemory(chatId: string, memoryId: string) {
    if (!mongoose.isValidObjectId(memoryId)) return null;
    return await Memory.findOneAndUpdate({ chatId, _id: memoryId }, { $set: { status: "superseded", superseded_at: new Date() } }, { new: true }).lean();
}

async function getRecentMemoriesText(chatId: string, limit = 10, sinceMs?: number) {
    const memories = await listMemories(chatId, { limit, sinceMs });
    if (!memories.length) return "";
    return memories
        .map(m => {
            const parts = [`- ${m.summary}`];
            if (m.details) parts.push(`Details: ${m.details}`);
            if (m.tags?.length) parts.push(`Tags: ${m.tags.join(", ")}`);
            return parts.join(" | ");
        })
        .join("\n");
}

async function listReminders(chatId: string) {
    const reminders = await Reminder.find({ chat_id: chatId, due_date: { $gt: new Date() } }).sort({ due_date: 1 }).limit(50);
    return reminders.map(r => r.toJSON());
}

/** The title a reminder of this chat has now, "" when there is none. */
async function reminderTitle(chatId: string, reminderId: string): Promise<string> {
    return String(((await Reminder.findOne({ chat_id: chatId, reminder_id: reminderId }, { title: 1 }).lean()) as any)?.title || "");
}

// GEP-114: the list form of set_reminder dedups against what is already
// pending, so this has no cap — listReminders stops at 50, and a dedup that
// cannot see row 51 creates a duplicate of it.
async function pendingReminders(chatId: string): Promise<{ reminder_id: string; title: string; due_date: Date }[]> {
    return await Reminder.find({ chat_id: chatId, due_date: { $gt: new Date() } }, { reminder_id: 1, title: 1, due_date: 1 }).lean() as any;
}

async function listActionItems(chatId: string) {
    const items = await ActionItem.find({ chat_id: chatId }).sort({ createdAt: -1 }).limit(100);
    return items.map(i => i.toJSON());
}

async function searchActionItems(chatId: string, text?: string) {
    const query: any = { chat_id: chatId };
    if (text && text.trim()) {
        query.$or = [
            { title: { $regex: text.trim(), $options: "i" } },
            { assignee: { $regex: text.trim(), $options: "i" } },
            { status: { $regex: text.trim(), $options: "i" } },
        ];
    }
    const items = await ActionItem.find(query).sort({ createdAt: -1 }).limit(100);
    return items.map(i => i.toJSON());
}

// Groups that a given WhatsApp user (by their chat/phone ID) is a participant of.
// Used to build the group picker in the DM upsell flow.
async function getGroupsByParticipant(userChatId: string): Promise<{ name: string; chatId: string; dailyReplyLimit: number }[]> {
    const digits = String(userChatId).replace(/\D/g, "");
    if (!digits) return [];
    // Participants are stored either as bare digits ("40711") or suffixed
    // ("40711@s.whatsapp.net"). Match the full number as a whole token: it must
    // start at a boundary (start-of-string or a non-digit like "+") and end at a
    // boundary ("@" or end-of-string), so "40711" never matches "407112345".
    const groups: any[] = await Group.find({ participants: new RegExp('(?:^|\\D)' + digits + '(?:@|$)') }).lean();
    if (!groups.length) return [];

    // For groups we don't have a real name for yet, build a human-friendly label
    // like "the group with Ana" from the members we know (excluding the bot and
    // the user we're talking to). Resolve known names once from the People list.
    const people = await Person.find({}).lean();
    const nameByPhone = new Map<string, string>();
    for (const p of people) nameByPhone.set(String(p.phoneNumber).replace(/\D/g, ""), p.name);

    const friendlyName = (g: any): string => {
        if (g.name) return g.name;
        const others = u.stripBot(g.participants || [])
            .map((p: any) => String(p).replace(/\D/g, ""))
            .filter((d: string) => d && d !== digits);
        const names = [...new Set(others.map((d: string) => nameByPhone.get(d)).filter(Boolean))] as string[];
        if (names.length === 0) return "an unnamed group";
        if (names.length === 1) return `the group with ${names[0]}`;
        if (names.length === 2) return `the group with ${names[0]} and ${names[1]}`;
        return `the group with ${names[0]}, ${names[1]} and ${names.length - 2} others`;
    };

    return groups.map(g => {
        // A schedule needs a timezone, and "9am" means nothing without one. We can
        // guess from the members' phone prefixes, but that guess is only worth
        // trusting when they all point at the same country — a mixed group has to
        // be confirmed with the person instead of quietly assumed.
        const members = u.stripBot(g.participants || []);
        const countries = new Set(
            members.map((p: any) => u.countryOf(p)).filter(Boolean)
        );
        // A location the chat set beats the guess, and is as good as confirmed.
        const z = u.groupZone(g);
        return {
            name: friendlyName(g),
            chatId: g.chatId,
            dailyReplyLimit: typeof g.dailyReplyLimit === "number" ? g.dailyReplyLimit : 20,
            // Today's count is only today's: the stored one is yesterday's until
            // the first reply of a new UTC day resets it.
            usedToday: g.dailyResetDate === new Date().toISOString().slice(0, 10) ? Number(g.dailyReplyCount || 0) : 0,
            addedAt: g.addedAt ? new Date(g.addedAt) : null,
            houseRules: (g.houseRules || []).map((r: any) => String(r?.text || "")).filter(Boolean) as string[],
            noFilter: !!g.noFilter,
            timezone: z.timezone,
            timezoneConfident: z.source === "set" || countries.size === 1,
            place: z.place,
        };
    });
}

async function setDailyReplyLimit(chatId: string, limit: number) {
    await Group.updateOne({ chatId }, { $set: { dailyReplyLimit: limit } });
}

// Add `additional` to a group's daily limit, but only ONCE per group (the free
// extension). Atomic: the filter requires freeExtensionUsed != true, so a second
// concurrent/repeat call can't apply. Returns { alreadyUsed } or { newLimit, previous }.
async function extendDailyLimitOnce(chatId: string, additional: number, email: string = ""): Promise<{ alreadyUsed?: boolean; newLimit?: number; previous?: number; notFound?: boolean }> {
    const group: any = await Group.findOne({ chatId }).lean();
    if (!group) return { notFound: true };
    if (group.freeExtensionUsed) return { alreadyUsed: true };
    const previous = typeof group.dailyReplyLimit === "number" ? group.dailyReplyLimit : 20;
    const newLimit = Math.min(MAX_DAILY_LIMIT_DB, previous + additional);
    const r = await Group.updateOne(
        { chatId, freeExtensionUsed: { $ne: true } },
        { $set: { dailyReplyLimit: newLimit, freeExtensionUsed: true, extensionEmail: email } }
    );
    if (!r.modifiedCount) return { alreadyUsed: true }; // lost the race
    return { newLimit, previous };
}
const MAX_DAILY_LIMIT_DB = 10000;

// --- Daily reply limit ---

// Check whether this group has hit its daily reply limit (UTC-day based).
// Automatically resets counters when the UTC date has rolled over.
// Returns the current limit state without modifying the reply/warning counts.
async function checkDailyLimit(chatId: string): Promise<{ limitReached: boolean }> {
    const today = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD" UTC
    // Atomic stale-day reset: the filter only matches when the stored reset date
    // is not today, so under concurrent first-of-day messages exactly one writer
    // does the reset (the rest are no-ops) instead of racing read-then-write.
    await Group.updateOne(
        { chatId, dailyResetDate: { $ne: today } },
        { $set: { dailyReplyCount: 0, dailyLimitWarningCount: 0, dailyResetDate: today } }
    );
    const group: any = await Group.findOne({ chatId }).lean();
    if (!group) return { limitReached: false };
    const limit: number = typeof group.dailyReplyLimit === "number" ? group.dailyReplyLimit : 20;
    return { limitReached: (group.dailyReplyCount || 0) >= limit };
}

async function incrementDailyReplyCount(chatId: string) {
    await Group.updateOne({ chatId }, { $inc: { dailyReplyCount: 1 } });
}

// Atomically claim one of the two daily limit-warning slots. Returns true if this
// caller got a slot (and should send the "limit reached" message), false if both
// warnings have already been used today. The $lt guard + $inc in a single
// findOneAndUpdate makes "send it exactly twice" hold even under concurrent
// webhook invocations (no read-then-write race that could emit a third warning).
async function claimDailyLimitWarning(chatId: string): Promise<boolean> {
    const r = await Group.findOneAndUpdate(
        { chatId, dailyLimitWarningCount: { $lt: 2 } },
        { $inc: { dailyLimitWarningCount: 1 } },
        { new: true }
    );
    return !!r;
}

async function listPolls(chatId: string) {
    const polls = await Poll.find({ chat_id: chatId }).sort({ createdAt: -1 }).limit(50);
    return polls.map(p => p.toJSON());
}




// --- Shared expenses ---

// Round a major-unit amount ("124", "12.34") to integer minor units.
function toMinor(amount: any): number {
    const n = Number(amount);
    if (!isFinite(n)) throw new Error(`"${amount}" isn't an amount I can use`);
    return Math.round(n * 100);
}

// Record one expense. `paid_by` may hold several people; `split_between` is who
// shares the cost, split evenly unless explicit shares are given.
toolFunctions.record_expense = async ({ chat_id, description, total, currency, paid_by, split_between, shares }: any) => {
    const payers = (Array.isArray(paid_by) ? paid_by : [])
        .map((p: any) => ({ name: String(p.name || "").trim(), amount: toMinor(p.amount) }))
        .filter((p: any) => p.name && p.amount > 0);
    if (!payers.length) throw new Error("I need to know who paid, and how much");

    const paid = payers.reduce((s: number, p: any) => s + p.amount, 0);
    // The total is whatever changed hands. Trust the payers over a stated total:
    // "124 and I tipped 20" means 144 went out, whichever number they said first.
    const totalMinor = total !== undefined && total !== null ? toMinor(total) : paid;
    if (paid !== totalMinor) {
        throw new Error(`the payments add up to ${paid / 100} but the total says ${totalMinor / 100} — which is right?`);
    }

    const people = (Array.isArray(split_between) ? split_between : []).map((n: any) => String(n || "").trim()).filter(Boolean);
    if (!people.length) throw new Error("I need to know who this is split between");

    let split: { name: string; amount: number }[];
    if (Array.isArray(shares) && shares.length === people.length) {
        split = shares.map((a: any, i: number) => ({ name: people[i], amount: toMinor(a) }));
        const sum = split.reduce((s, x) => s + x.amount, 0);
        if (sum !== totalMinor) throw new Error(`those shares add up to ${sum / 100}, not ${totalMinor / 100}`);
    } else {
        split = u.splitEvenly(totalMinor, people.length).map((a, i) => ({ name: people[i], amount: a }));
    }

    const doc = new Expense({
        chat_id, description: String(description || "").slice(0, 120),
        currency: String(currency || "RON").toUpperCase(),
        payers, shares: split, kind: "expense",
    });
    doc.expense_id = doc._id.toString();
    await doc.save();
    return { recorded: doc.description || "expense", ...(await balancesFor(chat_id)) };
};

// A repayment: money moving from one person to another to clear a debt. Modelled
// as an expense the payer covers entirely on the other person's behalf, so the
// same arithmetic settles it.
toolFunctions.record_settlement = async ({ chat_id, from, to, amount, currency }: any) => {
    const payer = String(from || "").trim(), payee = String(to || "").trim();
    if (!payer || !payee) throw new Error("I need to know who paid whom");
    if (payer === payee) throw new Error("that's the same person on both sides");
    const minor = toMinor(amount);
    if (minor <= 0) throw new Error("the amount has to be more than zero");
    const doc = new Expense({
        chat_id, description: `${payer} → ${payee}`,
        currency: String(currency || "RON").toUpperCase(),
        payers: [{ name: payer, amount: minor }],
        shares: [{ name: payee, amount: minor }],
        kind: "settlement",
    });
    doc.expense_id = doc._id.toString();
    await doc.save();
    return { settled: `${payer} paid ${payee}`, ...(await balancesFor(chat_id)) };
};

// Who owes whom, per currency, already reduced to the fewest payments.
async function balancesFor(chatId: string) {
    const entries: any[] = await Expense.find({ chat_id: chatId }).lean();
    const books = u.computeBalances(entries as any);
    const out: any = { balances: [] as any[] };
    for (const [currency, book] of Object.entries(books)) {
        out.balances.push({
            currency,
            who_owes_whom: u.settleUp(book).map(t => ({
                from: t.from, to: t.to, amount: u.formatAmount(t.amount, currency),
            })),
            net: Object.entries(book)
                .sort((a, b) => b[1] - a[1])
                .map(([name, v]) => ({ name, position: u.formatAmount(v, currency) })),
        });
    }
    if (!out.balances.length) out.note = "nothing owed — everyone is square";
    return out;
}

toolFunctions.get_balances = async ({ chat_id }: any) => await balancesFor(chat_id);

// The full history, not just a summary — "ce am cheltuit?" deserves the actual
// list. Capped so a long-running tab can't flood the model's context, and says so
// when it truncates rather than quietly presenting a partial list as complete.
const EXPENSE_HISTORY_LIMIT = 60;

toolFunctions.list_expenses = async ({ chat_id, limit }: any) => {
    const total = await Expense.countDocuments({ chat_id });
    const want = Math.min(Math.max(1, Number(limit) || EXPENSE_HISTORY_LIMIT), EXPENSE_HISTORY_LIMIT);
    const rows: any[] = await Expense.find({ chat_id }).sort({ createdAt: -1 }).limit(want).lean();
    const entries = rows.map(r => ({
        internal_id_do_not_show: r.expense_id,
        what: r.description || "(no description)",
        amount: u.formatAmount((r.payers || []).reduce((s: number, p: any) => s + p.amount, 0), r.currency),
        // Per-person detail, so "cine cât a pus" can be answered from the history.
        paid_by: (r.payers || []).map((p: any) => `${p.name} ${u.formatAmount(p.amount, r.currency)}`).join(", "),
        split_between: (r.shares || []).map((x: any) => `${x.name} ${u.formatAmount(x.amount, r.currency)}`).join(", "),
        kind: r.kind,
        when: r.createdAt,
    }));
    return total > entries.length
        ? { entries, showing: entries.length, total, note: `showing the ${entries.length} most recent of ${total}` }
        : { entries, showing: entries.length, total };
};

// Reconcile a tab that ended up in several currencies into one.
//
// Recorded rather than merely displayed: it writes a pair of entries per currency
// — one that zeroes the old book, one that recreates the same positions in the
// target — so the conversion is part of the ledger's history and a later "how did
// we get here?" has an answer, including the rate and its date.
toolFunctions.convert_balances = async ({ chat_id, to_currency }: any) => {
    const target = String(to_currency || "").toUpperCase();
    if (!/^[A-Z]{3}$/.test(target)) throw new Error(`"${to_currency}" isn't a currency I recognise`);

    const entries: any[] = await Expense.find({ chat_id }).lean();
    const books = u.computeBalances(entries as any);
    const others = Object.keys(books).filter(c => c !== target);
    if (!others.length) {
        return { converted: [], ...(await balancesFor(chat_id)),
                 note: Object.keys(books).length ? `everything is already in ${target}` : "nothing owed — everyone is square" };
    }

    const used: any[] = [];
    for (const from of others) {
        const quote = await fx.getRate(from, target);
        if (!quote) throw new Error(`I couldn't get a ${from}->${target} rate just now — try again in a bit`);
        const book = books[from];
        const converted = u.convertBook(book, quote.rate);

        // Close the old currency: everyone who was owed now "shares" that amount,
        // everyone who owed "pays" it, which nets the whole book to zero.
        const closing = new Expense({
            chat_id, kind: "conversion", currency: from,
            description: `conversie ${from} → ${target} (curs ${quote.rate})`,
            payers: Object.entries(book).filter(([, v]) => v < 0).map(([name, v]) => ({ name, amount: -v })),
            shares: Object.entries(book).filter(([, v]) => v > 0).map(([name, v]) => ({ name, amount: v })),
        });
        closing.expense_id = closing._id.toString();
        await closing.save();

        // Reopen the same positions in the target currency.
        const opening = new Expense({
            chat_id, kind: "conversion", currency: target,
            description: `conversie ${from} → ${target} (curs ${quote.rate})`,
            payers: Object.entries(converted).filter(([, v]) => v > 0).map(([name, v]) => ({ name, amount: v })),
            shares: Object.entries(converted).filter(([, v]) => v < 0).map(([name, v]) => ({ name, amount: -v })),
        });
        opening.expense_id = opening._id.toString();
        await opening.save();

        used.push({ from, to: target, rate: quote.rate, rate_date: quote.date || "latest available" });
    }
    return { converted: used, ...(await balancesFor(chat_id)) };
};

toolFunctions.delete_expense = async ({ chat_id, expense_id }: any) => {
    const doc = await Expense.findOne({ chat_id, expense_id });
    if (!doc) throw new Error(`I can't find that one`);
    await doc.deleteOne();
    return { deleted: doc.description || "expense", ...(await balancesFor(chat_id)) };
};

// --- Message archive (reply resolution) ---

// Record what a message said, under its WhatsApp id. Called for EVERY incoming
// message, awake or not — a reply can quote something Gepetel never answered, so
// archiving only what he replied to would miss most of it.
async function archiveMessage(chatId: string, messageId: string, from: string, text: string, quotedId = "", answer = false) {
    if (!messageId || !text) return;
    try {
        await MessageArchive.updateOne(
            { messageId },
            { $set: { chatId, from: from || "", ...u.archivedText(text), ...(quotedId ? { quotedId } : {}), ...(answer ? { answer } : {}) } },
            { upsert: true }
        );
    } catch (e) {
        // A duplicate id is a webhook redelivery, not a problem worth failing on.
    }
}

// Messages from before he was in the group, shared by a member (groupHistory.ts),
// under their own dates. Insert only: a history is one member's copy, and must
// never rewrite a message he saw himself. Returns the ids that were not here
// yet. Older than the archive keeps: not stored, and returned as new.
async function archiveShared(chatId: string, lines: { id: string; from: string; text: string; at: Date }[]): Promise<Set<string>> {
    const oldest = Date.now() - 30 * 86_400_000;
    const fits = lines.filter(l => l.at.getTime() > oldest);
    const fresh = new Set(lines.filter(l => l.at.getTime() <= oldest).map(l => l.id));
    if (!fits.length) return fresh;
    const r = await MessageArchive.bulkWrite(fits.map(l => ({
        updateOne: { filter: { messageId: l.id }, update: { $setOnInsert: { chatId, from: l.from, ...u.archivedText(l.text), createdAt: l.at } }, upsert: true },
    })), { ordered: false });
    for (const i of Object.keys(r.upsertedIds || {})) fresh.add(fits[Number(i)].id);
    return fresh;
}

// Record something Gepetel sent, whatever the send path. A provider that took
// the message without handing back its id still gets it remembered, under a
// local id: what he said must be in his window either way, and only a reply
// quoting it needs the real one. `answer`: it answers someone. Only the paths
// that answer say so, so a new kind of automatic post is never taken for one (GEP-417).
async function archiveSent(chatId: string, sentId: unknown, text: string, answer = false) {
    if (!sentId) return;
    const id = typeof sentId === "string" && sentId ? sentId : `local-${new mongoose.Types.ObjectId().toString()}`;
    await archiveMessage(chatId, id, "Gepetel", text, "", answer);
}

// Turn "@40712345678" into "@Ana" for people we know by name, and any other
// number into the anonymous "@Member-xxx" handle.
//
// The gateway resolves a mention's LID to a phone number, which makes the text
// match the roster — but a bare number in front of the model is barely more
// readable than the LID was, and phone numbers are kept away from it everywhere
// else (group members, poll voters). So a number we have no name for, or an
// unresolved LID, becomes the same handle that person's own messages carry:
// phone numbers never reach the model. Spotting a missing LID mapping is the
// gateway's job — it keeps the raw id in its payload (from_lid, mentions[]) —
// not something to leave in the text the model reads (GEP-181).
async function resolveMentionNames(text: string): Promise<string> {
    const body = String(text || "");
    const tags = [...new Set((body.match(/@\+?\d{7,20}\b/g) || []))];
    if (!tags.length) return body;
    const people = await Person.find({}).lean();
    const nameOf = new Map<string, string>();
    // A placeholder "name" is often the person's own number (GEP-224): it must
    // not reach the model, so it counts as no name.
    for (const p of people) if (p.name && !u.isPlaceholderName(p.name)) nameOf.set(u.phoneDigits(p.phoneNumber), p.name);
    let out = body;
    for (const tag of tags) {
        const name = nameOf.get(u.phoneDigits(tag));
        // A number we don't know a name for still shouldn't reach the model as a
        // number — give it the same handle the person's own messages carry.
        out = out.split(tag).join(`@${name || u.anonymousHandle(tag)}`);
    }
    return out;
}

// The last N messages in a chat, oldest first — the conversation window sent to
// the model each turn, in place of an ever-growing previous_response_id thread.
// Both sides are here because Gepetel's own lines are archived too.
// `at` is carried through, not just used for sorting: 50 messages with no clock
// read as one continuous conversation even when they span a week, and the model
// then treats last Tuesday's plans as today's. windowAsInput turns these into
// gaps.
//
// `reply` is for the turns that write a reply to a person, and nobody else: they
// get in full the message it answers, the one that quotes, and whatever that
// person wrote in the window (util.windowTexts). Everyone else — the gate,
// check-ins, name days — keeps the ordinary limits. `current` marks
// the row being answered, which the model is also sent as the message itself
// (oai.withoutCurrent).
async function getRecentMessages(chatId: string, limit = 50, reply?: ReplyFor): Promise<{ from: string; text: string; at?: Date; current?: boolean }[]> {
    const docs: any[] = await MessageArchive.find({ chatId })
        .sort(ARCHIVE_NEWEST_FIRST).limit(Math.max(1, limit)).lean();
    const rows = docs.reverse().map(d => ({ id: String(d.messageId || ""), from: d.from || "", text: String(d.text || ""), dropped: d.dropped as number | undefined, at: d.createdAt ? new Date(d.createdAt) : undefined }));
    // One long image description or transcription must not crowd out the
    // other 49 messages — but the latest few are what's being talked
    // about: a pasted invitation was cut at 500 characters, and the model
    // said it "breaks off at 'Cina din…'" (2026-10-15).
    // In a 1:1 every line that isn't his is theirs, also from before they
    // changed their profile name.
    const texts = u.windowTexts(rows, reply && !u.isGroupChatId(chatId) ? { ...reply, answering: rows.map(r => r.from).filter(f => f !== "Gepetel") } : reply);
    return rows.map((r, i) => ({
        from: r.from, text: texts[i], at: r.at,
        ...(reply?.currentId && r.id === reply.currentId ? { current: true } : {}),
    }));
}

// Everything archived in this chat since `since`, oldest first, plus the one
// message just before it — what the over-talking brake needs to see whom his
// counted lines were answering. Read by time, not by a fixed count, so a busy
// window can't stop short of its first line. `complete` is false when the cap
// cut the window, and the caller must then not trust a "only one person" answer.
async function getMessagesSince(chatId: string, since: Date, cap = 300): Promise<{ messages: { from: string; text: string; at?: Date }[]; complete: boolean }> {
    const inWindow: any[] = await MessageArchive.find({ chatId, createdAt: { $gte: since } })
        .sort(ARCHIVE_NEWEST_FIRST).limit(cap + 1).lean();
    const complete = inWindow.length <= cap;
    const docs = inWindow.slice(0, cap).reverse();
    if (complete) {
        const before: any = await MessageArchive.findOne({ chatId, createdAt: { $lt: since } }).sort(ARCHIVE_NEWEST_FIRST).lean();
        if (before) docs.unshift(before);
    }
    return {
        messages: docs.map(d => ({ from: d.from || "", text: String(d.text || "").slice(0, 200), at: d.createdAt ? new Date(d.createdAt) : undefined })),
        complete,
    };
}

// What was said in the quoted message, or null when it's outside what we kept.
// `answer` only when it is marked as an answer he gave. `chatId` is where it was
// said: WhatsApp lets a group message be quoted in a private chat ("Reply
// privately"), so it need not be the chat the quote arrived in.
async function getArchivedMessage(messageId: string): Promise<{ from: string; text: string; chatId: string; answer?: true } | null> {
    if (!messageId) return null;
    const doc: any = await MessageArchive.findOne({ messageId }).lean();
    return doc ? { from: doc.from || "", text: doc.text || "", chatId: doc.chatId || "", ...(doc.answer === true ? { answer: true as const } : {}) } : null;
}

// --- 1:1 abuse gate ---

// Deliberately generous: a real person having a long conversation should never
// hit these. They exist to stop automated or wholesale use, not to ration help.
const DM_DAILY_LIMIT = 40;          // messages per person per UTC day
const DM_BURST_LIMIT = 12;          // ...and per DM_BURST_MINUTES
const DM_BURST_MINUTES = 10;
const DM_NOTICE_COOLDOWN_MS = 60 * 60 * 1000;   // how often we bother saying so

// Count one incoming 1:1 message and decide whether to answer it.
// Counters are advanced in a single atomic pipeline update so concurrent
// messages can't race past the cap.
async function claimDmMessage(chatId: string, now: Date = new Date()): Promise<{
    allowed: boolean; reason?: "daily" | "burst"; shouldTell: boolean;
}> {
    const dayKey = now.toISOString().slice(0, 10);
    const windowCutoff = new Date(now.getTime() - DM_BURST_MINUTES * 60 * 1000);
    const sameDay = { $eq: ["$dayKey", dayKey] };
    const inWindow = { $gte: [{ $ifNull: ["$windowStart", new Date(0)] }, windowCutoff] };

    const doc: any = await DmQuota.findOneAndUpdate(
        { chatId },
        [{ $set: {
            dayKey,
            dayCount: { $cond: [sameDay, { $add: [{ $ifNull: ["$dayCount", 0] }, 1] }, 1] },
            windowStart: { $cond: [inWindow, "$windowStart", now] },
            windowCount: { $cond: [inWindow, { $add: [{ $ifNull: ["$windowCount", 0] }, 1] }, 1] },
        } }],
        { new: true, upsert: true }
    );

    const overDaily = doc.dayCount > DM_DAILY_LIMIT;
    const overBurst = doc.windowCount > DM_BURST_LIMIT;
    if (!overDaily && !overBurst) return { allowed: true, shouldTell: false };

    // Say why once an hour at most. Past that, stay silent rather than answering
    // every message with the same refusal — that IS the flood, just from our side.
    const notice: any = await DmQuota.findOneAndUpdate(
        { chatId, $or: [{ noticeAt: null }, { noticeAt: { $lte: new Date(now.getTime() - DM_NOTICE_COOLDOWN_MS) } }] },
        { $set: { noticeAt: now } },
        { new: true }
    );
    return { allowed: false, reason: overDaily ? "daily" : "burst", shouldTell: !!notice };
}

// --- Scheduled tasks ---

// The timezone a group's schedule should be read in, inferred from its members'
// phone numbers (same rule the prompts already use for "what time is it there").
async function groupTimezone(chatId: string): Promise<string> {
    return (await groupZoneOf(chatId)).timezone;
}

// The group's zone, the one way (util.groupZone): a live set location, else the
// members' numbers.
async function groupZoneOf(chatId: string, now: Date = new Date()): Promise<GroupZone> {
    const group: any = await Group.findOne({ chatId }, { participants: 1, location: 1 }).lean();
    return u.groupZone(group, now);
}

// Set (or, with null, clear) where the group is. Validation is the caller's
// (oai.ts set_group_location): this writes what it is given. Clearing writes
// null rather than $unset so a read is always null-or-object.
async function setGroupLocation(chatId: string, loc: { place: string; timezone: string; until?: Date | null } | null, by: string = "", now: Date = new Date()): Promise<void> {
    const location = loc ? { place: loc.place, timezone: loc.timezone, setAt: now, until: loc.until || null, by: String(by || "").replace(/\D/g, "") } : null;
    await Group.updateOne({ chatId }, { $set: { location } });
}

// Who is asking. `admin` is the operator behind Basic auth; `requesterChatId` is
// a real person's 1:1 chat id. Fail-closed by design: a caller that supplies
// neither is rejected, so forgetting to pass context can never widen access.
export type TaskContext = { admin?: boolean; requesterChatId?: string };

// The authorization gate for every scheduled-task operation. Returns the group.
//
// Membership is re-checked against the database on every call. The list of a
// user's groups is also injected into the DM prompt, but that is only there so
// the model can talk about groups by name — it is never the thing that decides
// access. A model that invents or is talked into a chat_id still gets stopped
// here, because a group the requester isn't in simply won't match.
async function assertGroupAccess(chatId: string, ctx: TaskContext) {
    const chat_id = String(chatId || "").trim();
    if (!u.isGroupChatId(chat_id)) throw new Error("chat_id must be a WhatsApp group id (…@g.us)");

    const group: any = await Group.findOne({ chatId: chat_id }).lean();
    if (!group) throw new Error(`I'm not in a group with id ${chat_id}`);
    if (ctx?.admin) return group;

    const requester = u.phoneDigits(ctx?.requesterChatId);
    if (!requester) throw new Error("no requester — refusing to touch a scheduled task without knowing who is asking");
    if (!u.isParticipant(group.participants || [], requester)) {
        // Deliberately vague: don't confirm the group exists to a non-member.
        throw new Error("you're not a member of that group, so I can't schedule anything there");
    }
    return group;
}

// A group can only hold so many schedules before it becomes the noise it was
// meant to avoid. This is also the backstop against a fan-out: when a pattern
// can't be expressed, the model's instinct is to create one task per date, and
// nothing else stops it at 52.
const MAX_TASKS_PER_GROUP = 20;

async function createScheduledTask(input: {
    chat_id: string;
    kind: string;
    payload: any;
    hour_local: number;
    days_of_week?: unknown;      // weekly: which weekdays
    interval_weeks?: unknown;    // weekly: 2 = fortnightly (needs an anchor)
    anchor_date?: string;        // weekly: which week counts as week zero
    days_of_month?: unknown;     // monthly: which days of the month
    run_on_date?: string;        // one-off: a single "YYYY-MM-DD" instead
    skip_dates?: unknown;        // recurring: "YYYY-MM-DD" dates to leave out
    title?: string;
    created_by?: string;
    created_by_name?: string;
    timezone?: string;
}, ctx: TaskContext) {
    const chat_id = String(input.chat_id || "").trim();
    await assertGroupAccess(chat_id, ctx);

    const hour = Number(input.hour_local);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
        throw new Error("hour_local must be a whole number between 0 and 23 (the group's local time)");
    }
    // A task either repeats on given weekdays, or runs once on a given date.
    // Both paths throw a user-readable message when the input is unusable, so a
    // bad schedule fails here rather than silently never firing.
    const timezone = input.timezone || await groupTimezone(chat_id);
    let runOnDate: string | null = null;
    let days: number[] = [];
    let monthDays: number[] = [];
    let intervalWeeks = 1;
    let anchorDate: string | null = null;
    if (input.run_on_date) {
        runOnDate = String(input.run_on_date).trim();
        if (!u.isValidLocalDate(runOnDate)) {
            throw new Error("run_on_date must be a real calendar date as YYYY-MM-DD");
        }
        // Today is fine (later the same day still fires); yesterday never would.
        const today = u.localParts(new Date(), timezone).ymd;
        if (runOnDate < today) throw new Error(`${runOnDate} is in the past — pick today or a later date`);
    } else if (input.days_of_month !== undefined && input.days_of_month !== null
               && !(Array.isArray(input.days_of_month) && input.days_of_month.length === 0)) {
        monthDays = u.normalizeDaysOfMonth(input.days_of_month);
    } else {
        days = u.normalizeDaysOfWeek(input.days_of_week);
        if (input.interval_weeks !== undefined && input.interval_weeks !== null) {
            const n = Number(input.interval_weeks);
            if (!Number.isInteger(n) || n < 1 || n > 12) {
                throw new Error("interval_weeks must be a whole number of weeks between 1 and 12");
            }
            intervalWeeks = n;
        }
        // "Every other Friday" is undefined until we say which Friday is week
        // zero, so anchor it — to today's local week unless told otherwise.
        if (intervalWeeks > 1) {
            anchorDate = String(input.anchor_date || "").trim() || u.localParts(new Date(), timezone).ymd;
            if (!u.isValidLocalDate(anchorDate)) throw new Error("anchor_date must be a real date as YYYY-MM-DD");
        }
    }
    const skipDates = u.editSkipDates([], { add: input.skip_dates }, { timezone, run_on_date: runOnDate });
    const payload = u.validateTaskPayload(input.kind, input.payload);

    // GEP-135: a one-off text due right now would post at once — if the same
    // person just posted that text there, refuse it here rather than create a
    // task that fire time would only refuse. A later one-off is created and
    // re-checked when it fires.
    const requester = u.phoneDigits(ctx?.requesterChatId || input.created_by || "");
    if (input.kind === "text" && runOnDate && requester) {
        const now = new Date();
        if (u.isTaskDue({ hour_local: hour, run_on_date: runOnDate, timezone, active: true } as any, now)) {
            const at = await recentGroupPost(chat_id, requester, u.postKey(payload.text), now);
            if (at) throw new DuplicatePostError(at);
        }
    }

    const existing = await ScheduledTask.countDocuments({ chat_id });
    if (existing >= MAX_TASKS_PER_GROUP) {
        throw new Error(
            `that group already has ${existing} scheduled items, which is the most I'll keep. ` +
            `Delete one first — and if you're adding the same thing on many dates, say the pattern instead ` +
            `("every other Friday") so it's one schedule rather than dozens.`
        );
    }

    const task = new ScheduledTask({
        chat_id,
        kind: input.kind,
        payload,
        hour_local: hour,
        days_of_week: days,
        interval_weeks: intervalWeeks,
        anchor_date: anchorDate,
        days_of_month: monthDays,
        run_on_date: runOnDate,
        skip_dates: skipDates,
        timezone,
        title: String(input.title || "").trim() || defaultTaskTitle(input.kind, payload),
        // Attribution always comes from the verified caller, never from the model.
        created_by: ctx?.requesterChatId || input.created_by || "",
        created_by_name: input.created_by_name || "",
    });
    task.task_id = task._id.toString();
    await task.save();
    return task.toJSON();
}

// A short label for listings, so a task is recognisable without opening it.
function defaultTaskTitle(kind: string, payload: any): string {
    if (kind === "poll") return `Poll: ${payload.question}`;
    if (kind === "generated") return String(payload.instruction || "").slice(0, 60);
    return String(payload.text || "").slice(0, 60);
}

// List tasks the caller is allowed to see: everything for an admin, and only the
// groups they actually belong to for a real user.
async function listScheduledTasks(chatId: string | undefined, ctx: TaskContext) {
    let query: any = {};
    if (ctx?.admin) {
        if (chatId) query.chat_id = chatId;
    } else {
        const allowed = (await getGroupsByParticipant(ctx?.requesterChatId || "")).map(g => g.chatId);
        if (!allowed.length) return [];
        // Narrowing to one group is only honoured if it's one of theirs.
        query.chat_id = chatId && allowed.includes(chatId)
            ? chatId                       // narrowing to one of their own groups
            : { $in: chatId ? [] : allowed };   // asked for a group that isn't theirs -> match nothing
    }
    // Capped low on purpose. These go straight into the model's context on any
    // "what's scheduled?", and a fanned-out schedule used to put 50+ near-identical
    // records in front of it — expensive, and impossible to answer usefully from.
    const tasks = await ScheduledTask.find(query).sort({ createdAt: -1 }).limit(25).lean();
    // Resolve group names once, so callers can talk about "Noi 2" rather than a jid.
    const names = new Map<string, string>();
    for (const g of await Group.find({ chatId: { $in: [...new Set(tasks.map((t: any) => t.chat_id))] } })
                                .select("chatId name").lean() as any[]) {
        names.set(g.chatId, g.name || "");
    }
    return tasks.map((t: any) => ({
        ...t,
        schedule: u.describeSchedule(t as any),
        group_name: names.get(t.chat_id) || "",
    }));
}

// Load a task and re-check that the caller may touch the group it targets.
async function getScheduledTask(taskId: string, ctx: TaskContext) {
    const task = await ScheduledTask.findOne({ task_id: String(taskId || "").trim() });
    // Same message whether it's missing or forbidden — don't leak that it exists.
    if (!task) throw new Error(`Scheduled task ${taskId} not found`);
    await assertGroupAccess(task.chat_id, ctx).catch(() => {
        throw new Error(`Scheduled task ${taskId} not found`);
    });
    return task;
}

async function updateScheduledTask(taskId: string, patch: any, ctx: TaskContext) {
    const task = await getScheduledTask(taskId, ctx);

    // A task cannot be re-pointed at another group: that would let someone edit
    // their way into a group they were never allowed to create a task for.
    if (patch.chat_id !== undefined && String(patch.chat_id).trim() !== task.chat_id) {
        throw new Error("a scheduled task can't be moved to a different group — delete it and create a new one");
    }

    if (patch.hour_local !== undefined) {
        const hour = Number(patch.hour_local);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("hour_local must be between 0 and 23");
        task.hour_local = hour;
    }
    if (patch.days_of_week !== undefined) {
        task.set("days_of_week", u.normalizeDaysOfWeek(patch.days_of_week));
        task.set("days_of_month", []);      // the two are mutually exclusive
    }
    if (patch.interval_weeks !== undefined) {
        const n = Number(patch.interval_weeks);
        if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error("interval_weeks must be between 1 and 12");
        task.set("interval_weeks", n);
        if (n > 1 && !task.anchor_date) {
            task.set("anchor_date", u.localParts(new Date(), task.timezone || "UTC").ymd);
        }
    }
    if (patch.days_of_month !== undefined) {
        task.set("days_of_month", u.normalizeDaysOfMonth(patch.days_of_month));
        task.set("days_of_week", []);
    }
    if (patch.active !== undefined) task.active = !!patch.active;
    if (patch.timezone !== undefined) task.timezone = String(patch.timezone);
    // GEP-325: `skip_dates` adds and `unskip_dates` removes; neither replaces the
    // list. After the timezone, which decides what "past" means.
    if (patch.skip_dates !== undefined || patch.unskip_dates !== undefined) {
        task.set("skip_dates", u.editSkipDates(task.skip_dates, { add: patch.skip_dates, remove: patch.unskip_dates }, task as any));
    }
    if (patch.payload !== undefined) {
        // Re-validate against the (possibly new) kind, and merge so a caller can
        // change just the question without re-sending every option.
        const kind = patch.kind || task.kind;
        const merged = u.validateTaskPayload(kind, { ...(task.payload || {}), ...patch.payload });
        task.kind = kind;
        task.set("payload", merged);
        if (!patch.title) task.title = defaultTaskTitle(kind, merged);
    }
    if (patch.title !== undefined) task.title = String(patch.title).trim();
    task.updatedAt = new Date();
    await task.save();
    return task.toJSON();
}

async function deleteScheduledTask(taskId: string, ctx: TaskContext) {
    const task = await getScheduledTask(taskId, ctx);
    await task.deleteOne();
    return "Scheduled task deleted";
}

// What Gepetel posted, phrased for his own memory. This is fed back as a cached
// message so that the next time he genuinely wakes up he knows he posted it,
// instead of being baffled by a group discussing a poll he has no record of.
function describeSentForContext(kind: string, payload: any, sentText: string): string {
    if (kind === "poll") {
        // The title as it was sent, credit included: that is how a reply quoting
        // it is known to be under a relayed post (util.isRelayedPost, GEP-296).
        return `[poll] ${sentText} — options: ${(payload.options || []).join(", ")}`;
    }
    return sentText;
}

// The name to credit a scheduled post to. Prefer the name captured when the task
// was created, then whatever we know about that number today.
async function schedulerName(task: any): Promise<string> {
    if (task.created_by_name) return task.created_by_name;
    if (!task.created_by) return "";
    return (await getPersonName(task.created_by)) || "";
}

export type ScheduledTaskDeps = {
    sendMessage: (to: string, message: string, mentions?: string[]) => Promise<any>;
    sendPoll: (to: string, question: string, options: string[], allowMultiple: boolean) => Promise<any>;
    generate?: (task: any, group: any) => Promise<string | null>;
    // Whether `mentions` on sendMessage turn into real tags (see util.tagMembers).
    // Off by default, so a test double or an older gateway never sees raw numbers.
    supportsMentions?: boolean;
    // Fresh roster for a group, or null when it can't be read (wa.getGroupInfo
    // returns null on any gateway error, so null is deliberately inconclusive,
    // never proof of absence). `notMember: true` is the exception: the gateway
    // said plainly he is not in the group (GEP-217), and that is proof.
    checkGroup: (chatId: string) => Promise<{ participants: string[]; name?: string; notMember?: boolean } | null>;
    // Operator alert for an auto-pause. Must never throw; failures are swallowed here too.
    alertPaused?: (info: { task: any; group: any; reason: string }) => Promise<any>;
};

// An outgoing group text, tagged and scrubbed (GEP-224). `members` null means
// the gateway can't render tags: nothing is tagged, only the scrub applies.
//
// When a Member-xxx handle survives tagging, the roster is read once more
// (`refresh`, i.e. wa.getGroupInfo) and the text re-tagged: the handle may
// belong to someone who joined after the roster was last stored. At most once
// per send; a failed or doubtful read goes straight on to the scrub, so a send
// is never held up or refused over it.
async function tagForGroup(
    chatId: string,
    text: string,
    members: NamedMember[] | null,
    refresh?: (chatId: string) => Promise<{ participants?: unknown[]; name?: string; notMember?: boolean } | null>,
): Promise<TaggedText> {
    if (!members) return u.scrubTagged(chatId, { sent: text, mentions: [], archived: text });
    let tagged = u.tagMembers(text, members);
    if (refresh && u.isGroupChatId(chatId) && u.untaggedHandles(tagged.sent).length) {
        try {
            const info = await refresh(chatId);
            const roster = u.refreshedRoster(info);
            if (roster) {
                await setParticipants(chatId, roster, info?.name || undefined);
                tagged = u.tagMembers(text, await getNamedMembers(chatId));
            }
        } catch (e) {
            console.error(`[handles] ${chatId} roster refresh failed:`, (e as any)?.message || e);
        }
    }
    return u.scrubTagged(chatId, tagged);
}

// Post one scheduled task into its group. Shared by the cron and the "run it
// now" admin action, so both behave identically — including the silence rules
// described on fireDueScheduledTasks below.
//
// opts.requested: the post is on a person's request (send now, run now). With a
// one-off fired by the cron (t.run_on_date), that is when the duplicate guard
// (GEP-135) applies to a text post; a recurring fire is never checked.
// opts.now exists so tests can move time.
async function deliverScheduledTask(t: any, deps: ScheduledTaskDeps, opts: { requested?: boolean; now?: Date } = {}): Promise<{ sent: boolean; reason?: string; text?: string; already_posted_at?: Date }> {
    const now = opts.now || new Date();
    let group: any = await Group.findOne({ chatId: t.chat_id }).lean();
    if (!group || group.botPresent === false) {
        // The cached flag is only as good as the last webhook, and a transient
        // gateway hiccup once paused every task at once. Ask again before pausing.
        let info: any = null;
        try { info = await deps.checkGroup(t.chat_id); } catch (e) { info = null; }
        const notMember = info?.notMember === true;
        if (!notMember && (!info || !Array.isArray(info.participants) || info.participants.length === 0)) {
            // Couldn't read the roster (error, timeout, empty): inconclusive. Leave
            // the task active and let the next tick retry.
            return { sent: false, reason: "group-check-failed" };
        }
        const botIn = !notMember && u.rosterHasBot(info.participants);
        if (botIn) {
            // Self-heal: we are in the group after all.
            await setBotPresent(t.chat_id, true);
            group = group ? { ...group, botPresent: true } : (await Group.findOne({ chatId: t.chat_id }).lean());
            if (!group) return { sent: false, reason: "group-check-failed" };   // no row to post against yet
        } else {
            // Confirmed removed — pause the task rather than failing forever, so it
            // shows as paused in the admin UI. Only alert when this call is the one
            // that flipped it (a task already inactive isn't re-alerted).
            const flipped = await ScheduledTask.updateOne({ _id: t._id, active: { $ne: false } }, { $set: { active: false } });
            if (flipped.modifiedCount > 0 && deps.alertPaused) {
                deps.alertPaused({ task: t, group, reason: "bot is not a member of the group" }).catch(() => {});
            }
            return { sent: false, reason: "not-in-group" };
        }
    }

    // Credit whoever set this up, so the group knows why it keeps arriving.
    const via = await schedulerName(t);

    let sentText = "";
    let sentId: any = null;
    let claimedKey = "";
    if (t.kind === "poll") {
        const question = u.attributeToScheduler("poll", t.payload.question, via);
        const waMessageId = await deps.sendPoll(
            t.chat_id, question, t.payload.options || [], !!t.payload.allow_multiple
        );
        sentId = waMessageId;
        // Register it like any other poll so incoming votes are tallied by the
        // existing messages_updates webhook path.
        const poll = new Poll({
            chat_id: t.chat_id,
            question,
            options: t.payload.options || [],
            allow_multiple: !!t.payload.allow_multiple,
        });
        poll.poll_id = poll._id.toString();
        if (waMessageId) poll.wa_message_id = waMessageId;
        await poll.save();
        sentText = question;
    } else {
        // text uses its stored copy verbatim; generated kinds (news/joke) go
        // through the injected generator.
        const text = t.kind === "text"
            ? String(t.payload.text || "")
            // A credit the model signed with itself goes: ours is added below.
            : (deps.generate ? u.stripCredit(await deps.generate(t, group) || "") : null);
        if (!text || !text.trim()) {
            // Nothing worth sending (e.g. no news found today). Not an error.
            return { sent: false, reason: "nothing-to-send" };
        }
        // The same text, by the same person, into the same group, twice within
        // minutes is refused — in code, whatever the model decides (GEP-135:
        // "resend it without the via" posted it again, credit and all). Claimed
        // here, after every early return, so a check that bails leaves no claim.
        const requester = u.phoneDigits(t.created_by);
        const guarded = t.kind === "text" && !!requester && (!!opts.requested || !!t.run_on_date);
        const source = opts.requested ? (t._id ? "run_now" : "now") : "one_off";
        if (guarded) {
            const key = u.postKey(text);
            const claim = await claimGroupPost(t.chat_id, requester, key, now, source);
            if (!claim.ok) {
                console.log(`[post] …${requester.slice(-4)} ${source} held: duplicate`);
                // A one-off the cron fired has nothing left to do: retire it like a
                // sent one (its last_fired_at claim stays, so it never fires).
                if (!opts.requested && t.run_on_date && t._id) {
                    await ScheduledTask.updateOne({ _id: t._id }, { $set: { active: false } });
                }
                return { sent: false, reason: "duplicate", already_posted_at: claim.at };
            }
            claimedKey = key;
        }
        // The "— via" credit goes to the NUMBER of whoever asked, never to a name
        // looked up afterwards: crediting "@George" and then tagging by name once
        // pinged a different George. With a real tag available, the credit is
        // written as the requester's number, which tagMembers keeps as a tag and
        // archives under their full name. Without tags, or for an admin send
        // with no requester, the first name is all there is.
        const members = deps.supportsMentions ? await getNamedMembers(t.chat_id) : [];
        const viaPhone = u.phoneDigits(t.created_by);
        const creditByNumber = !!viaPhone && members.some(m => m.phone === viaPhone);
        const body = u.attributeToScheduler(t.kind, text, creditByNumber ? viaPhone : via);
        // Anyone named in the text becomes a real tag where the gateway renders
        // them; the archived copy keeps full names.
        // Then no Member-xxx handle left over reaches the group (GEP-224).
        // A handle nobody in the stored roster owns gets one fresh roster read
        // before it is scrubbed (tagForGroup).
        const tagged = await tagForGroup(t.chat_id, body, deps.supportsMentions ? members : null, deps.checkGroup);
        try {
            sentId = await deps.sendMessage(t.chat_id, tagged.sent, tagged.mentions);
            if (!sentId) throw new Error("send failed");
        } catch (e) {
            // Nothing went out, so the claim must not block a retry.
            if (claimedKey) {
                await GroupPost.deleteOne({ chat_id: t.chat_id, requester: u.phoneDigits(t.created_by), key: claimedKey, at: now }).catch(() => {});
            }
            throw e;
        }
        sentText = tagged.archived;
    }

    // Context without noise: this lands in the unread backlog and gets ingested
    // the next time he actually replies. It does NOT touch lastReplyAt or
    // messagesSinceLastSend, so the reply gate and the gossip cadence are both
    // left exactly as they were.
    const forContext = describeSentForContext(t.kind, t.payload, sentText);
    await saveMessage(t.chat_id, "Gepetel", forContext);
    // He just said something in the group, so the next five minutes are a
    // follow-up window like after any other line of his: "care 3?" a minute
    // after a scheduled joke went unanswered when this was left untouched.
    // The announcement path is used on purpose — it opens the window and tells
    // the gatekeeper what he last said, without resetting the gossip counter or
    // touching the daily reply count. Reactions still go through the gatekeeper,
    // so people voting on a poll don't get him commenting on every choice.
    await recordGroupAnnouncement(t.chat_id, forContext);
    // …and into the conversation window, under the id the gateway gave it, so the
    // next time he wakes up in that group he can see he posted it (and a reply
    // quoting it resolves). Posts used to skip this and were invisible to him.
    await archiveSent(t.chat_id, sentId, forContext);

    // A one-off has now done its job — retire it so it can never fire again.
    // Deactivated rather than deleted, so it stays visible (and its votes
    // reachable) instead of vanishing the moment it runs.
    if (t.run_on_date) {
        await ScheduledTask.updateOne({ _id: t._id }, { $set: { active: false } });
    }

    await logInteraction({
        chatId: t.chat_id, groupName: group.name || "", isGroup: true, author: "(scheduled)",
        incoming: `(scheduled ${t.kind})`, action: "scheduled", reply: sentText,
    });
    return { sent: true, text: sentText };
}

// Who is in a group — but only for someone who is actually in it.
//
// The check is deliberately the same code-level gate the scheduling tools use:
// assertGroupAccess re-queries the database and throws unless the caller is a
// stored participant. It is NOT a prompt rule, so no amount of persuasion,
// injected text or invented chat id gets a non-member an answer; a group they
// aren't in simply doesn't match. A non-member gets the same wording as a group
// that doesn't exist, so the reply doesn't confirm the group is real either.
//
// Returns names only. Phone numbers are never handed back — the caller asked who
// is in the group, not for everyone's contact details.
// What was said in one of the person's groups since a moment, for a catch-up
// asked in their 1:1 ("what was discussed on X in the last couple of days?",
// "did they mention me?" — 2026-10-25). Only a member gets it, with no admin
// exception: these are people's messages, and a member could scroll back to
// them anyway. Oldest first; at most 2000, each up to 1500 characters.
async function groupMessagesSince(chatId: string, since: Date, requesterChatId: string): Promise<{ group_name: string; messages: { from: string; text: string; at: Date }[] }> {
    const chat_id = String(chatId || "").trim();
    if (!u.isGroupChatId(chat_id)) throw new Error("that isn't one of their groups");
    const group: any = await Group.findOne({ chatId: chat_id }).lean();
    const requester = u.phoneDigits(requesterChatId);
    if (!group || !requester || !u.isParticipant(group.participants || [], requester)) {
        throw new Error("they're not a member of that group, so its messages aren't theirs to read");
    }
    const docs: any[] = await MessageArchive.find({ chatId: chat_id, createdAt: { $gte: since } })
        .sort(ARCHIVE_OLDEST_FIRST).limit(2000).lean();
    return {
        group_name: group.name || "",
        messages: docs.map(d => ({ from: d.from || "", text: String(d.text || "").slice(0, 1500), at: new Date(d.createdAt) })),
    };
}

/** A house rule set from a member's private chat: same store, and the same
 *  membership check as anything else a person does to a group from there. */
async function setGroupRule(chatId: string, rule: string, ctx: TaskContext, opts: { remove?: boolean } = {}) {
    const group: any = await assertGroupAccess(chatId, ctx);
    const r = await setHouseRule(String(group.chatId), rule, opts);
    return { ...r, group_name: group.name || "" };
}

/**
 * Switch a group's "no filter" on or off. Anyone in the group may, from their
 * private chat — and nobody else: the membership check is the same one every
 * other group tool goes through, against the database.
 */
async function setGroupNoFilter(chatId: string, on: boolean, ctx: TaskContext) {
    const group: any = await assertGroupAccess(chatId, ctx);
    const was = !!group.noFilter;
    await Group.updateOne({ chatId: String(group.chatId) }, { $set: { noFilter: !!on, noFilterAt: new Date(), noFilterBy: u.phoneDigits(ctx?.requesterChatId) } });
    return { ok: true, group_name: group.name || "", on: !!on, was };
}

async function listGroupMembers(chatId: string, ctx: TaskContext) {
    const group: any = await assertGroupAccess(chatId, ctx);
    const known = await getKnownMembers(chatId);
    const total = u.stripBot(group.participants || []).length;
    return {
        group_name: group.name || "",
        known_names: known,
        // Most members stay unknown until they speak, so say so rather than
        // letting the list read as the full roster.
        total_members: total,
        unknown_count: Math.max(0, total - known.length),
    };
}

// Post a poll into a group right now, with no schedule behind it at all.
// Goes through the same delivery path as a scheduled one, so it inherits the
// whole contract: votes are tracked, the sender is credited, and — importantly —
// it does NOT wake Gepetel up in that group.
async function sendPollNow(
    chatId: string,
    payload: { question: string; options: string[]; allow_multiple?: boolean },
    deps: ScheduledTaskDeps,
    ctx: TaskContext,
    createdByName = ""
) {
    await assertGroupAccess(chatId, ctx);
    return await deliverScheduledTask({
        chat_id: chatId,
        kind: "poll",
        payload: u.validateTaskPayload("poll", payload),
        created_by: ctx?.requesterChatId || "",
        created_by_name: createdByName,
        // No _id and no run_on_date: nothing is stored, nothing to retire.
    }, deps);
}

// --- Connected services (MCP) ---

// Enough for a chat; past this the tool list itself becomes the noise.
const MAX_CONNECTORS_PER_GROUP = 5;
// A private chat holds one person's own accounts — a work and a personal
// Gmail, two calendars, the computer — so it gets more room than a group.
const MAX_CONNECTORS_PRIVATE = 10;
const maxConnectors = (chatId: string) => u.isPrivateChatId(chatId) ? MAX_CONNECTORS_PRIVATE : MAX_CONNECTORS_PER_GROUP;

// Who may touch a chat's connectors. A group: its members, through the same
// fail-closed check the scheduling tools use. A 1:1: the one person it belongs
// to — a private chat is its own scope, with a membership of one, and its
// connectors are as separate from any group's as two groups' are from each
// other. Anything else is refused.
async function assertConnectorChatAccess(chatId: string, ctx: TaskContext): Promise<{ chatId: string; name: string }> {
    const chat = String(chatId || "").trim();
    if (u.isGroupChatId(chat)) {
        const g: any = await assertGroupAccess(chat, ctx);
        return { chatId: chat, name: g?.name || "" };
    }
    if (u.isPrivateChatId(chat)) {
        if (ctx?.admin) return { chatId: chat, name: "" };
        if (!u.phoneDigits(ctx?.requesterChatId) || u.phoneDigits(ctx.requesterChatId) !== u.phoneDigits(chat)) {
            throw new Error("that private chat isn't yours");
        }
        return { chatId: chat, name: "" };
    }
    throw new Error("chat_id must be a WhatsApp group id (…@g.us) or this private chat");
}

// What the model — and therefore the group — may know about a connector. No
// URL beyond the host, never a header.
function connectorForModel(c: any) {
    return {
        internal_id_do_not_show: c.connector_id,
        label: c.label,
        server: c.server_host || u.hostOf(c.server_url),
        added_by: c.added_by_name || "someone in the group",
        added_at: c.createdAt,
        tool_count: (c.tool_names || []).length,
        tools: (c.tool_names || []).slice(0, 15),
    };
}

export type McpOAuthState = {
    client_id: string; client_secret?: string; token_endpoint: string; resource: string;
    access_token: string; refresh_token?: string; expires_at?: number; scope?: string;
};

// Register a service for a group. The caller must be a member (assertGroupAccess
// is the same fail-closed check the scheduling tools use), and the connector
// must already have been probed — this stores, it does not connect. Either a
// header set or an OAuth token set is stored, sealed; `addedBy` overrides the
// requester only for the OAuth callback, which has no chat context of its own
// but did check membership when the login started.
async function addMcpConnector(
    chatId: string,
    input: { label: string; server_url: string; headers?: Record<string, string>; oauth?: McpOAuthState; description?: string; server_name?: string; tool_names: string[]; replaces?: string },
    ctx: TaskContext,
    addedByName = "",
    addedBy = ""
) {
    await assertConnectorChatAccess(chatId, ctx);
    // Signed in again from a reconnect link: the old one goes, whatever state
    // it is in, and this one takes its name — never a second "Gmail (2)".
    if (input.replaces) await dropConnector({ chat_id: chatId, connector_id: String(input.replaces) });
    const label = String(input.label || "").trim().slice(0, 80);
    if (!label) throw new Error("the connector needs a name — what do people call this service?");
    const server_url = String(input.server_url || "").trim();
    if (!/^https:\/\//i.test(server_url)) throw new Error("the MCP server URL must start with https://");

    const count = await McpConnector.countDocuments({ chat_id: chatId, active: true });
    if (count >= maxConnectors(chatId)) {
        throw new Error(`that chat already has ${maxConnectors(chatId)} connected services — remove one first`);
    }
    // In a group, one label per chat: re-adding "Trello" replaces the old
    // Trello rather than stacking two boards' servers under one name. A
    // private chat is one person's own accounts, and a second Gmail is a
    // second mailbox, not a reconnect (the owner, 2026-11-08: "multiple
    // connections to coexist") — so it's added beside the first, under a name
    // of its own. Only a lapsed login is replaced: that one IS a reconnect.
    let server_label = u.mcpServerLabel(label);
    let name = label;
    const clash: any = await McpConnector.findOne({ chat_id: chatId, active: true, server_label }).lean();
    if (clash && (!u.isPrivateChatId(chatId) || clash.needs_reconnect)) {
        await dropConnector({ _id: clash._id });
    } else if (clash) {
        const taken = new Set((await McpConnector.find({ chat_id: chatId, active: true }).lean()).map((c: any) => c.server_label));
        for (let n = 2; taken.has(server_label); n++) { name = `${label} (${n})`; server_label = u.mcpServerLabel(name); }
    }

    const doc = new McpConnector({
        chat_id: chatId,
        connector_id: new mongoose.Types.ObjectId().toString(),
        label: name, server_label,
        server_url: "", server_url_sealed: secrets.seal(server_url), server_host: u.hostOf(server_url),
        auth_kind: input.oauth ? "oauth" : "headers",
        headers_sealed: input.oauth ? "" : secrets.seal(u.normalizeHeaders(input.headers)),
        oauth_sealed: input.oauth ? secrets.seal(input.oauth) : "",
        description: String(input.description || "").slice(0, 300),
        server_name: String(input.server_name || "").slice(0, 100),
        tool_names: (input.tool_names || []).map(String).slice(0, 100),
        added_by: u.phoneDigits(addedBy || ctx?.requesterChatId),
        added_by_name: addedByName,
    });
    await doc.save();
    return connectorForModel(doc.toObject());
}

// Give a private connection the name of the account behind it ("Gmail
// (ana@firma.ro)"), once mcpIdentity.ts has found it. The slug follows the
// name and stays unique in the chat. Returns the new name, or null.
async function renameMcpConnector(chatId: string, connectorId: string, label: string): Promise<string | null> {
    const c: any = await McpConnector.findOne({ chat_id: chatId, connector_id: connectorId, active: true }).lean();
    const name = String(label || "").trim().slice(0, 80);
    if (!c || !name) return null;
    if (c.label === name) return name;
    const taken = new Set((await McpConnector.find({ chat_id: chatId, active: true, connector_id: { $ne: connectorId } }).lean()).map((x: any) => x.server_label));
    let server_label = u.mcpServerLabel(name);
    for (let n = 2; taken.has(server_label); n++) server_label = u.mcpServerLabel(`${name} ${n}`);
    await McpConnector.updateOne({ _id: c._id }, { $set: { label: name, server_label } });
    return name;
}

// One connector by id, with its credentials opened — for the device relay, which
// is handed a connector id in a public URL and has to verify the bearer secret
// against it. It returns the chat id so the caller can re-check that the device
// and the connector belong to the same 1:1.
async function getMcpConnectorById(connectorId: string): Promise<{ connector_id: string; chat_id: string; label: string; auth_kind: string; headers: Record<string, string> } | null> {
    const c: any = await McpConnector.findOne({ connector_id: String(connectorId || "").trim(), active: true }).lean();
    if (!c) return null;
    return {
        connector_id: c.connector_id,
        chat_id: c.chat_id,
        label: c.label || "",
        auth_kind: c.auth_kind || "headers",
        headers: (c.auth_kind === "oauth" ? {} : (secrets.open(c.headers_sealed) || {})) as Record<string, string>,
    };
}

// A paired computer's connector. Deliberately NOT routed through
// addMcpConnector: that one is reachable by the model, and a device connector
// must never be something the model can conjure for an arbitrary chat. This is
// called only by the pairing endpoint, after a one-time code was spent, and it
// refuses anything that is not a 1:1.
async function addDeviceConnector(chatId: string, input: { label: string; secret: string; description?: string; urlFor: (connectorId: string) => string }) {
    if (!u.isPrivateChatId(chatId)) throw new Error("a computer can only be connected to a private chat");
    const server_label = u.mcpServerLabel(input.label || "computer");
    await McpConnector.deleteMany({ chat_id: chatId, server_label });
    // The id is minted first because the server URL contains it — the connector
    // addresses itself.
    const connector_id = new mongoose.Types.ObjectId().toString();
    const server_url = input.urlFor(connector_id);
    const doc = new McpConnector({
        chat_id: chatId,
        connector_id,
        label: String(input.label || "Computer").slice(0, 40),
        server_label,
        server_url: "",
        server_url_sealed: secrets.seal(server_url),
        server_host: u.hostOf(server_url),
        auth_kind: "device",
        headers_sealed: secrets.seal({ Authorization: `Bearer ${input.secret}` }),
        oauth_sealed: "",
        description: String(input.description || "").slice(0, 300),
        server_name: "gepetel-computer",
        tool_names: [],
        added_by: u.phoneDigits(chatId),
    });
    await doc.save();
    return { connector_id, label: doc.label };
}

// The Mac asked to be forgotten, authenticated by its own device token (see
// `/device/unpair`). No TaskContext: the caller is the device, not a person in
// a chat, and it can only ever reach the one connector its token points at.
async function removeDeviceConnector(connectorId: string): Promise<boolean> {
    const id = String(connectorId || "").trim();
    if (!id) return false;
    const res = await McpConnector.deleteOne({ connector_id: id, auth_kind: "device" });
    return (res.deletedCount || 0) > 0;
}

// The services in a group, for someone who is in that group.
async function listMcpConnectors(chatId: string, ctx: TaskContext) {
    await assertConnectorChatAccess(chatId, ctx);
    const rows: any[] = await McpConnector.find({ chat_id: chatId, active: true }).sort({ createdAt: 1 }).lean();
    return rows.map(connectorForModel);
}

// Anyone in the group can disconnect a service — the same people who could add
// it. A non-member gets the same "not found" as a missing id.
/**
 * Delete one connector row. An Apple calendar keeps its login somewhere else
 * (appleStore.ts), found only by the token this row holds: it goes with the
 * row, so a connection someone removed leaves no password behind.
 */
async function dropConnector(filter: Record<string, any>): Promise<void> {
    const c: any = await McpConnector.findOneAndDelete(filter).lean();
    if (!c || c.auth_kind === "oauth" || c.auth_kind === "device") return;
    try {
        const url = c.server_url || String(secrets.open(c.server_url_sealed) || "");
        if (!isAppleCalendarUrl(url)) return;
        const auth = String(((secrets.open(c.headers_sealed) || {}) as any).Authorization || "");
        await appleStore.forgetLogin(auth.replace(/^Bearer\s+/i, "").trim());
    } catch (e: any) {
        console.error(`forgetting the login of ${c.label}: ${e?.message || e}`);
    }
}

async function removeMcpConnector(connectorId: string, ctx: TaskContext) {
    const c: any = await McpConnector.findOne({ connector_id: String(connectorId || "").trim() }).lean();
    if (!c) throw new Error("no connected service with that id");
    await assertConnectorChatAccess(c.chat_id, ctx).catch(() => { throw new Error("no connected service with that id"); });
    await dropConnector({ _id: c._id });
    // A computer is not just a row in this table: it also holds a token that
    // still opens a socket. Disconnecting here has to revoke that too, or the
    // person has unpaired something that is still connected.
    if (c.auth_kind === "device") {
        const { unpairDevice } = await import("./device/store.js");
        await unpairDevice(c.chat_id).catch((e: any) => console.error("device revoke failed:", e?.message || e));
        const { dropDevice } = await import("./device/hub.js");
        dropDevice(c.chat_id);
    }
    return { removed: true, label: c.label, chat_id: c.chat_id, is_group: u.isGroupChatId(c.chat_id) };
}

export type McpConnectorForGroup = {
    connector_id: string; label: string; server_label: string; server_url: string; description: string;
    auth_kind: "headers" | "oauth"; headers?: Record<string, string>; oauth?: McpOAuthState;
    needs_reconnect: boolean;
};

// ONE chat's connectors with their credentials opened. This is the only place
// the seals come off, and the only caller is the reply path for this very chat
// id: a group's connectors in that group, a person's own in their 1:1, and
// never across.
async function getMcpConnectorsForGroup(chatId: string): Promise<McpConnectorForGroup[]> {
    if (!u.isGroupChatId(chatId) && !u.isPrivateChatId(chatId)) return [];
    const rows: any[] = await McpConnector.find({ chat_id: chatId, active: true }).lean();
    const out: McpConnectorForGroup[] = [];
    for (const c of rows) {
        try {
            out.push({
                connector_id: c.connector_id, label: c.label, server_label: c.server_label,
                server_url: c.server_url || String(secrets.open(c.server_url_sealed) || ""),
                description: c.description || "",
                needs_reconnect: !!c.needs_reconnect,
                auth_kind: c.auth_kind === "oauth" ? "oauth" : "headers",
                headers: c.auth_kind === "oauth" ? undefined : (secrets.open(c.headers_sealed) || {}),
                oauth: c.auth_kind === "oauth" ? (secrets.open(c.oauth_sealed) || undefined) : undefined,
            });
        } catch (e: any) {
            console.error(`connector ${c.label} in ${chatId}: cannot open credentials — ${e?.message}`);
        }
    }
    return out;
}

// After a refresh: keep the client and endpoints, replace the tokens.
async function updateMcpOAuthTokens(connectorId: string, tokens: Partial<McpOAuthState>) {
    const c: any = await McpConnector.findOne({ connector_id: connectorId });
    if (!c) return;
    const current: McpOAuthState | null = secrets.open(c.oauth_sealed);
    if (!current) return;
    c.oauth_sealed = secrets.seal({ ...current, ...tokens });
    await c.save();
}

async function setMcpNeedsReconnect(connectorId: string, value: boolean) {
    await McpConnector.updateOne({ connector_id: connectorId }, { $set: { needs_reconnect: value } });
}

// --- A connection whose login stopped working (reauth.ts) ---

export type McpConnectorForReauth = {
    connector_id: string; chat_id: string; label: string; description: string; server_url: string;
    auth_kind: "headers" | "oauth" | "device"; added_by: string; added_by_name: string;
    /** What to present to the server when asking it directly whether the login still holds. */
    headers: Record<string, string>;
};
function forReauth(c: any): McpConnectorForReauth {
    const oauth = c.auth_kind === "oauth" ? (secrets.open(c.oauth_sealed) || {}) : null;
    return {
        connector_id: c.connector_id, chat_id: c.chat_id, label: c.label, description: c.description || "",
        server_url: c.server_url || String(secrets.open(c.server_url_sealed) || ""),
        auth_kind: c.auth_kind === "oauth" ? "oauth" : c.auth_kind === "device" ? "device" : "headers",
        added_by: c.added_by || "", added_by_name: c.added_by_name || "",
        headers: oauth ? (oauth.access_token ? { Authorization: `Bearer ${oauth.access_token}` } : {}) : (secrets.open(c.headers_sealed) || {}),
    };
}
async function mcpConnectorForReauth(chatId: string, serverLabel: string): Promise<McpConnectorForReauth | null> {
    const c: any = await McpConnector.findOne({ chat_id: chatId, active: true, server_label: serverLabel }).lean();
    return c ? forReauth(c) : null;
}
/** Take the turn to tell them: true once per connection per `everyMs`, whoever asks first. */
async function claimReauthAsk(connectorId: string, everyMs: number, now: Date = new Date()): Promise<boolean> {
    const r = await McpConnector.updateOne(
        { connector_id: connectorId, $or: [{ reconnect_asked_at: null }, { reconnect_asked_at: { $exists: false } }, { reconnect_asked_at: { $lt: new Date(now.getTime() - everyMs) } }] },
        { $set: { reconnect_asked_at: now } });
    return r.modifiedCount === 1;
}
/** The message didn't go out: the turn is given back. */
async function releaseReauthAsk(connectorId: string) {
    await McpConnector.updateOne({ connector_id: connectorId }, { $set: { reconnect_asked_at: null } });
}
/** The link's token for this connection: made once, renewed when it has aged. */
async function mcpReconnectToken(connectorId: string, ttlMs: number, now: Date = new Date()): Promise<string> {
    const c: any = await McpConnector.findOne({ connector_id: connectorId });
    if (!c) return "";
    const live = c.reconnect_token && c.reconnect_token_at && now.getTime() - new Date(c.reconnect_token_at).getTime() < ttlMs / 2;
    if (!live) {
        c.reconnect_token = crypto.randomBytes(18).toString("base64url");
        c.reconnect_token_at = now;
        await c.save();
    }
    return c.reconnect_token;
}
async function mcpConnectorByReconnectToken(token: string, ttlMs: number, now: Date = new Date()): Promise<McpConnectorForReauth | null> {
    const t = String(token || "").trim();
    if (t.length < 20) return null;
    const c: any = await McpConnector.findOne({ reconnect_token: t, active: true }).lean();
    if (!c || !c.reconnect_token_at || now.getTime() - new Date(c.reconnect_token_at).getTime() > ttlMs) return null;
    return forReauth(c);
}

// Begin a login for a connector. Membership is checked HERE, at the start, so
// the callback — which arrives from a browser with no chat context — can trust
// the requester stored on the row.
async function startMcpOAuth(
    chatId: string,
    input: { label: string; description?: string; server_url: string; resource: string; token_endpoint: string; client_id: string; client_secret?: string; code_verifier: string; state: string; authorize_url?: string; replaces?: string },
    ctx: TaskContext,
    requesterName = ""
) {
    await assertConnectorChatAccess(chatId, ctx);
    const count = await McpConnector.countDocuments({ chat_id: chatId, active: true });
    if (!input.replaces && count >= maxConnectors(chatId)) throw new Error(`that chat already has ${maxConnectors(chatId)} connected services — remove one first`);
    await McpOAuthPending.create({
        state: input.state, chat_id: chatId,
        requester: u.phoneDigits(ctx?.requesterChatId), requester_name: requesterName,
        label: String(input.label || "").trim().slice(0, 80) || "service",
        description: String(input.description || "").slice(0, 300),
        server_url_sealed: secrets.seal(input.server_url), resource: input.resource, token_endpoint: input.token_endpoint,
        client_id: input.client_id,
        secret_sealed: secrets.seal({ client_secret: input.client_secret || "", code_verifier: input.code_verifier }),
        authorize_url: String(input.authorize_url || ""),
        replaces: String(input.replaces || ""),
    });
}

/** Where a short /c/<state> link should send someone. Empty when the pending
 *  login has expired (20 minutes) or never recorded one. */
async function pendingAuthorizeUrl(state: string): Promise<string> {
    if (!state) return "";
    const row: any = await McpOAuthPending.findOne({ state }).lean();
    return String(row?.authorize_url || "");
}

// Claim a pending login by its state — once. A second callback with the same
// state finds nothing, which is the replay protection.
async function recordMcpOAuthDone(state: string, label: string) {
    if (!state) return;
    await McpOAuthDone.updateOne({ state }, { $set: { label: String(label || "").slice(0, 80) } }, { upsert: true });
}

/** The service a used login link connected, or null. */
async function mcpOAuthDone(state: string): Promise<string | null> {
    if (!state) return null;
    const row: any = await McpOAuthDone.findOne({ state }).lean();
    return row ? String(row.label || "the service") : null;
}

async function takeMcpOAuthPending(state: string) {
    const row: any = await McpOAuthPending.findOneAndDelete({ state: String(state || "").trim() }).lean();
    if (!row) return null;
    const secret = secrets.open(row.secret_sealed) || {};
    return {
        chat_id: row.chat_id, requester: row.requester, requester_name: row.requester_name,
        label: row.label, description: row.description, server_url: String(secrets.open(row.server_url_sealed) || ""),
        resource: row.resource, token_endpoint: row.token_endpoint, client_id: row.client_id,
        client_secret: secret.client_secret || undefined, code_verifier: String(secret.code_verifier || ""),
        replaces: String(row.replaces || ""),
    };
}

// The one-line summary the group prompt gets, so the model knows what is
// connected without seeing anything it must not repeat.
// The private chats that have a service of their own connected — the people
// Pulse (pulse.ts) can look out for. A group's connectors never count.
async function privateChatsWithConnectors(): Promise<string[]> {
    const ids: string[] = await McpConnector.distinct("chat_id", { active: true, needs_reconnect: { $ne: true } });
    return ids.filter(id => u.isPrivateChatId(id));
}

async function describeMcpConnectors(chatId: string): Promise<string> {
    const rows: any[] = await McpConnector.find({ chat_id: chatId, active: true }).sort({ createdAt: 1 }).lean();
    if (!rows.length) return "";
    return rows.map(c => {
        const names = (c.tool_names || []).slice(0, 12).join(", ");
        return `${c.label} (connected by ${c.added_by_name || "someone"}${names ? `; can: ${names}` : ""}${c.needs_reconnect ? "; LOGIN LAPSED — needs reconnecting" : ""})`;
    }).join("; ");
}

// Post a plain message into a group right now — the text twin of sendPollNow.
// Same delivery path, same contract: membership is re-checked against the
// database, the sender is credited, the line lands in Gepetel's own context for
// that group, and it does NOT wake him up there. Nothing is stored: there is no
// schedule to retire, only a message that either went out or didn't.
async function sendMessageNow(
    chatId: string,
    payload: { text: string },
    deps: ScheduledTaskDeps,
    ctx: TaskContext,
    createdByName = "",
    now: Date = new Date()
) {
    await assertGroupAccess(chatId, ctx);
    return await deliverScheduledTask({
        chat_id: chatId,
        kind: "text",
        payload: u.validateTaskPayload("text", payload),
        created_by: ctx?.requesterChatId || "",
        created_by_name: createdByName,
        // No _id and no run_on_date: nothing is stored, nothing to retire.
    }, deps, { requested: true, now });
}

// Post a task immediately, ignoring its schedule. Used by the admin "run now"
// button to test a task without waiting for its hour. Deliberately does NOT set
// last_fired_at, so a manual test never eats the day's real slot.
async function runScheduledTaskNow(taskId: string, deps: ScheduledTaskDeps, ctx: TaskContext, now: Date = new Date()) {
    const task = await getScheduledTask(taskId, ctx);
    // A person's request, so a text task is held to the duplicate guard —
    // recurring or not (GEP-135).
    return await deliverScheduledTask(task.toObject(), deps, { requested: true, now });
}

// Fire every scheduled task that is due right now.
//
// "Due" includes a grace window (util.CATCHUP_HOURS): a lost tick for the task's
// own hour is made up in the next hours of the same local day. Past the window
// the occurrence is skipped and the operator is alerted once (alertMissedTasks).
//
// A post opens the same 5-minute follow-up window as any other line of his (see
// deliverScheduledTask), but it is still something he was told to publish rather
// than a reply he chose to make: it never increments the daily reply counter and
// never resets the gossip cadence. Concretely, this path calls
// recordGroupAnnouncement and never markGroupReplied.
//
// I/O is injected so this stays testable and mongo.ts keeps its one-way
// dependency on util only (same shape as fireDueReminders above).
async function fireDueScheduledTasks(deps: ScheduledTaskDeps, now: Date = new Date()) {
    const candidates: any[] = await ScheduledTask.find({ active: true }).limit(500).lean();
    const due = candidates.filter(t => u.isTaskDue(t, now));
    let fired = 0, skipped = 0, failed = 0;

    for (const t of due) {
        // Claim the slot atomically: the update only applies if last_fired_at is
        // still what we read. Two overlapping cron runs can't both win, so a
        // retrying scheduler can never double-post.
        const claimed = await ScheduledTask.findOneAndUpdate(
            { _id: t._id, last_fired_at: t.last_fired_at ?? null },
            { $set: { last_fired_at: now } },
            { new: true }
        );
        if (!claimed) { skipped++; continue; }

        // Release the claim so a later tick can retry — within the grace window
        // (hour_local .. hour_local + CATCHUP_HOURS), after which isTaskDue stops
        // matching and the miss is alerted instead.
        const releaseClaim = async () => {
            await ScheduledTask.updateOne({ _id: t._id }, { $set: { last_fired_at: t.last_fired_at ?? null } });
        };

        try {
            // Not "requested": a one-off is still checked (via run_on_date), a
            // recurring fire never is.
            const outcome = await deliverScheduledTask(t, deps, { now });
            if (outcome.sent) fired++; else skipped++;
        } catch (err: any) {
            console.error(`Scheduled task ${t.task_id} failed:`, err?.message || err);
            await releaseClaim();
            failed++;
        }
    }

    const missed = await alertMissedTasks(candidates, now);
    return { due: due.length, fired, skipped, failed, missed };
}

// Tell the operator about recurring tasks whose occurrence today is lost for good
// (grace window closed, never fired). Once per task per local date: the atomic
// missed_alerted_for update is the dedupe, so hourly ticks stay quiet. Metadata
// only — never the message content. Every failure is caught; this must not break
// the tick it rides on.
async function alertMissedTasks(candidates: any[], now: Date): Promise<number> {
    let alerted = 0;
    for (const t of candidates) {
        try {
            if (!u.isTaskMissed(t, now)) continue;
            const tz = t.timezone || "UTC";
            const today = u.localParts(now, tz).ymd;
            if (t.missed_alerted_for === today) continue;
            const claimed = await ScheduledTask.updateOne(
                { _id: t._id, missed_alerted_for: { $ne: today } },
                { $set: { missed_alerted_for: today } }
            );
            if (claimed.modifiedCount === 0) continue;
            alerted++;

            const group: any = await Group.findOne({ chatId: t.chat_id }).lean();
            const hh = String(t.hour_local).padStart(2, "0");
            const msg = `⚠️ Missed scheduled task: ${t.task_id} "${tg.escapeMarkdown(t.title || t.kind)}" in ${tg.escapeMarkdown(group?.name || t.chat_id)} `
                + `was due ${today} ${hh}:00 (${tz}) and never fired. `
                + `Last fired: ${t.last_fired_at ? new Date(t.last_fired_at).toISOString() : "never"}.`;
            if (!tg.isConfigured()) {
                console.error(msg);
            } else if (!(await tg.notify(msg))) {
                console.error(`Telegram alert failed; ${msg}`);
            }
        } catch (err: any) {
            console.error(`Missed-task alert for ${t?.task_id} failed:`, err?.message || err);
        }
    }
    return alerted;
}

// Send every reminder whose due_date has passed, then remove it.
// A reminder is only deleted once it has been delivered successfully, so a
// failed send is retried on the next run instead of being silently dropped.
const REMINDER_CLAIM_MS = 2 * 60_000;
// A one-off group reminder held on an unreadable roster (GEP-209): asked about
// again this often, and given up on this long after it was first due.
const REMINDER_HOLD_RETRY_MS = 60 * 60_000;
const REMINDER_HOLD_MAX_MS = 24 * 60 * 60_000;
// A recurring reminder's next occurrence after now.
function nextFutureOccurrence(from: Date, recurrence: string): Date {
    let next = u.nextOccurrence(from, recurrence as any);
    const now = new Date();
    while (next <= now) next = u.nextOccurrence(next, recurrence as any);
    return next;
}
// Is he really out of a group the flag says he left? true: the roster says so
// (or there is no way to ask, and the flag stands). false: the roster has him,
// and the flag is corrected. null: the roster could not be read — nothing is
// sent, and the caller decides how long to keep asking. A null or empty roster is inconclusive, never proof of absence
// (the same rule deliverScheduledTask follows) — unless the gateway said plainly
// he is not a member (`notMember`, GEP-217), which is.
async function confirmedGone(chatId: string, checkGroup?: (chatId: string) => Promise<{ participants: string[]; notMember?: boolean } | null>): Promise<boolean | null> {
    if (!checkGroup) return true;
    let info: any = null;
    try { info = await checkGroup(chatId); } catch { info = null; }
    if (info?.notMember === true) return true;
    if (!info || !Array.isArray(info.participants) || info.participants.length === 0) return null;
    if (u.rosterHasBot(info.participants)) { await setBotPresent(chatId, true); return false; }
    return true;
}

// The group's name for a reminder's log entry; "" when it is not a group or the
// lookup fails. Never throws: a throw in fireDueReminders' success branch would
// skip the delete/re-arm and the reminder would go out again a minute later.
async function reminderGroupName(chatId: string): Promise<string> {
    if (!u.isGroupChatId(chatId)) return "";
    try { return (await Group.findOne({ chatId }, { name: 1 }).lean() as any)?.name || ""; }
    catch { return ""; }
}
async function fireDueReminders(
    // Returns whether it went out — or { ok, archived } (say.sayAndArchive),
    // and then `archived` is what the interaction log records (GEP-233).
    sendFn: (to: string, message: string) => Promise<any>,
    callFn?: (chatId: string, what: string) => Promise<any>,
    // Fresh roster for a group, or null when it can't be read — the same
    // contract as ScheduledTaskDeps.checkGroup. Without it the cached
    // botPresent flag is taken at its word.
    checkGroup?: (chatId: string) => Promise<{ participants: string[]; notMember?: boolean } | null>,
) {
    const due = await Reminder.find({ due_date: { $lte: new Date() } }).sort({ due_date: 1 }).limit(100);
    let fired = 0;
    for (const reminder of due) {
        const to = reminder.is_individual && reminder.phone_number
            ? reminder.phone_number.replace(/\D/g, "")
            : reminder.chat_id;
        if (!to) {
            // No deliverable destination — drop it to avoid an endless retry loop.
            await reminder.deleteOne();
            continue;
        }
        // Ours alone for the next two minutes. Reminders are looked at every
        // minute (cron.startReminderTick) and by the scheduler's own call; the
        // one that gets here second, in this process or another, moves on. A
        // send that fails leaves the claim to lapse, and it is tried again.
        const mine = await Reminder.findOneAndUpdate(
            { _id: reminder._id, due_date: reminder.due_date, $or: [{ claimed_at: null }, { claimed_at: { $lt: new Date(Date.now() - REMINDER_CLAIM_MS) } }] },
            { $set: { claimed_at: new Date() } });
        if (!mine) continue;
        // A reminder for the whole group, in a group he has left (GEP-209): not
        // posted. The flag is re-checked against the roster first, as a
        // scheduled task does, because what happens next is not undone.
        if (to === reminder.chat_id && await botLeftGroup(to)) {
            const gone = await confirmedGone(to, checkGroup);
            if (gone === null) {
                // Inconclusive — and after a real leave that is the usual
                // answer: wa-gateway drops a group's cached roster when he is
                // removed, so the lookup fails from then on. Nothing is sent,
                // and the row never stays due: left due, it would come back
                // every time its claim lapsed and sit at the head of the
                // capped queue, where enough of them starve every other
                // reminder, private ones included.
                if (reminder.recurrence) {
                    // The next firing asks again.
                    const next = nextFutureOccurrence(reminder.due_date, reminder.recurrence);
                    await Reminder.updateOne({ _id: reminder._id }, { $set: { due_date: next, claimed_at: null } });
                    console.log(`Reminder ${reminder._id}: ${to} is marked as left and the roster could not be read — not sent, moved to its next time.`);
                } else {
                    const original = (reminder as any).held_from || reminder.due_date;
                    if (Date.now() - original.getTime() > REMINDER_HOLD_MAX_MS) {
                        await reminder.deleteOne();
                        console.log(`Reminder ${reminder._id}: ${to} is marked as left and the roster has not been readable for a day — dropped.`);
                    } else {
                        await Reminder.updateOne({ _id: reminder._id },
                            { $set: { due_date: new Date(Date.now() + REMINDER_HOLD_RETRY_MS), held_from: original, claimed_at: null } });
                        console.log(`Reminder ${reminder._id}: ${to} is marked as left and the roster could not be read — not sent, asked again in an hour.`);
                    }
                }
                continue;
            }
            if (gone) {
                // Not kept for a re-add: by then it is stale. A recurring one
                // moves on to its next time, so it carries on if he is added back.
                if (reminder.recurrence) {
                    const next = nextFutureOccurrence(reminder.due_date, reminder.recurrence);
                    await Reminder.updateOne({ _id: reminder._id }, { $set: { due_date: next, claimed_at: null } });
                } else {
                    await reminder.deleteOne();
                }
                console.log(`Reminder ${reminder._id}: not sent, he is no longer in ${to} (${reminder.recurrence ? "moved to its next time" : "dropped"}).`);
                continue;
            }
            // He is in it after all: the flag was stale, and is now put right.
        }
        const text = `⏰ Reminder: ${reminder.title}`;
        const res = await sendFn(to, text);
        const ok = res && typeof res === "object" ? !!res.ok : !!res;
        // The log records what went out, not `text`: tagging and scrubbing
        // happen inside the send (say.sayAndArchive → tagForGroup), so a title
        // written with a Member-xxx handle is logged as @<Real Name>, or with
        // the handle gone — never as the handle, which would read the same
        // whether it leaked or not (GEP-233).
        const sentText = res && typeof res === "object" && typeof res.archived === "string" ? res.archived : text;
        if (ok) {
            // Into the interaction log like any other message he sent (GEP-136).
            // First, before the call, so a slow call cannot delay the entry; the
            // claim above already makes this once per firing. The phone number
            // stays out of it: "sent privately" is decided by the same condition
            // that chose `to`, and " + call" means a call was attempted, not that
            // it connected. Neither the helper nor logInteraction can throw, so
            // this can never skip the delete/re-arm below (that would resend).
            await logInteraction({
                chatId: reminder.chat_id,
                groupName: await reminderGroupName(reminder.chat_id),
                isGroup: u.isGroupChatId(reminder.chat_id),
                author: "(reminder)",
                incoming: (reminder.is_individual && reminder.phone_number ? "(reminder, sent privately)" : "(reminder)")
                    + (reminder.by_call && callFn ? " + call" : ""),
                action: "reminder",
                reply: sentText,
            });
            // One they asked to be phoned for. After the written one, so it is
            // there whether or not the phone is picked up; and only on its way
            // out, never again on a retry.
            if (reminder.by_call && callFn) {
                try { await callFn(reminder.chat_id, reminder.title); }
                catch (e: any) { console.error(`Reminder ${reminder._id}: the call could not be placed:`, e?.message || e); }
            }
            if (reminder.recurrence) {
                // Re-arm: advance to the next future occurrence instead of deleting.
                let next = u.nextOccurrence(reminder.due_date, reminder.recurrence as any);
                const now = new Date();
                while (next <= now) next = u.nextOccurrence(next, reminder.recurrence as any);
                // One write, straight to the row: the claim was set by the
                // findOneAndUpdate above, not on this document, whose copy of
                // claimed_at is still null — so `reminder.claimed_at = null;
                // save()` is no change to Mongoose and the claim would stay
                // (GEP-177).
                await Reminder.updateOne({ _id: reminder._id }, { $set: { due_date: next, claimed_at: null } });
            } else {
                await reminder.deleteOne();
            }
            fired++;
        } else {
            console.error(`Failed to deliver reminder ${reminder._id}; will retry next run.`);
        }
    }
    return { due: due.length, fired };
}


// --- Checking back, unprompted -------------------------------------------
//
// "You recommended some movies — ask them tomorrow at noon how it was."
//
// A reply sometimes leaves something worth returning to: a film they were about
// to watch, an interview on Tuesday, a thing they said they'd try. A person
// would come back to it; until now Gepetel never did, because nothing in a 1:1
// ever fired except in answer to a message.
//
// The model decides there is something worth returning to and says when (it has
// their local date and time in front of it). Everything that decides whether
// the nudge is actually SENT lives here, because a model asked "should I?" in
// the moment will usually say yes, and a bot that always says yes becomes the
// thing people mute:
//
//   - one pending per chat, so a long conversation cannot queue up five;
//   - a civilised hour where THEY live, the same rule the outreach uses;
//   - never while they are mid-conversation, and never on top of something he
//     just said;
//   - never twice in a row unanswered — if the last one got no reply, that is
//     the answer, and the chat is left alone;
//   - never to anyone who asked him to stop writing.
const followUpSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, unique: true },
    due_at: { type: Date, required: true, index: true },
    // The model's own words for what it wants to come back to, in their
    // language. Not a message — the message is written when it is sent, with
    // the conversation in view.
    about: { type: String, default: "" },
    created_at: { type: Date, default: Date.now },
    // Set when the nudge goes out; the row is kept (not deleted) so the next
    // one can see whether the last was ever answered.
    sent_at: { type: Date, default: null },
    answered: { type: Boolean, default: false },
    // How these have been landing with THIS person. One row per chat, rewritten
    // for each new nudge, so what has to outlive a nudge lives in fields the
    // rewrite does not touch:
    sent_text: { type: String, default: "" },        // the question that went out, to judge the reply against
    ignored: { type: Number, default: 0 },            // in a row: they wrote again, but not about it
    hold_until: { type: Date, default: null },        // no new nudge before this
    topics: { type: [String], default: [] },          // what he has already come back to — never twice
});
const FollowUp = mongoose.models.FollowUp || mongoose.model("FollowUp", followUpSchema);


/** Only ever one pending per chat: asking again replaces it. */
async function scheduleFollowUp(chatId: string, about: string, dueAt: Date): Promise<void> {
    if (!chatId || u.isGroupChatId(chatId)) throw new Error("follow-ups are a 1:1 thing");
    await FollowUp.findOneAndUpdate(
        { chat_id: chatId },
        { $set: { about: String(about || "").slice(0, 300), due_at: dueAt, created_at: new Date(), sent_at: null, answered: false } },
        { upsert: true },
    );
}

/** May an automatic follow-up be set for this chat at all?
 *
 *  Two rows must never be overwritten, and scheduleFollowUp upserts on chat_id,
 *  so the check belongs here rather than in the caller:
 *    - a PENDING one is already the one-per-conversation;
 *    - a SENT one that was never answered is itself the answer, and it is the
 *      very row claimDueFollowUps reads to refuse a second nudge. Replacing it
 *      would turn "he wrote once and got no reply" into an endless series.
 *  A sent-and-answered row blocks nothing: that conversation carried on. */
async function followUpBlocked(chatId: string, now = new Date()): Promise<boolean> {
    const row: any = await FollowUp.findOne({ chat_id: chatId }).lean();
    if (!row) return false;
    if (!row.sent_at || !row.answered) return true;
    // ...and the pause the last one earned, answered or not.
    return !!row.hold_until && new Date(row.hold_until) > now;
}

/** What he has already come back to in this chat: never the same thing twice. */
async function followUpTopics(chatId: string): Promise<string[]> {
    const row: any = await FollowUp.findOne({ chat_id: chatId }, { topics: 1 }).lean();
    return (row?.topics || []).map((x: any) => String(x || "")).filter(Boolean);
}

/** The nudge went out: keep its words (to judge the reply against) and its subject. */
async function noteFollowUpSent(chatId: string, text: string): Promise<void> {
    const row: any = await FollowUp.findOne({ chat_id: chatId }).lean();
    if (!row) return;
    const topics = [...(row.topics || []), String(row.about || "")].filter(Boolean).slice(-8);
    await FollowUp.updateOne({ chat_id: chatId }, { $set: { sent_text: String(text || "").slice(0, 600), topics } });
}

/** The nudge that is out and not yet judged, if there is one. */
async function openFollowUp(chatId: string): Promise<{ question: string; sentAt: Date } | null> {
    const row: any = await FollowUp.findOne({ chat_id: chatId, sent_at: { $ne: null }, answered: false }).lean();
    return row ? { question: String(row.sent_text || row.about || ""), sentAt: new Date(row.sent_at) } : null;
}

/** They wrote after a nudge. `about_it`: was it an answer to the nudge?
 *  Either way the chat is unblocked — they are here — but only a real answer
 *  resets the count, and the pause before the next one depends on it. */
async function settleFollowUp(chatId: string, aboutIt: boolean, now = new Date()): Promise<{ ignored: number; holdUntil: Date } | null> {
    const row: any = await FollowUp.findOne({ chat_id: chatId, sent_at: { $ne: null }, answered: false }).lean();
    if (!row) return null;
    const ignored = aboutIt ? 0 : Number(row.ignored || 0) + 1;
    const holdUntil = new Date(now.getTime() + u.followUpHoldMs(ignored));
    await FollowUp.updateOne({ _id: row._id }, { $set: { answered: true, ignored, hold_until: holdUntil } });
    return { ignored, holdUntil };
}

/** Called on every incoming 1:1 line.
 *
 *  Marking a sent nudge answered is what lets the NEXT one ever be sent — the
 *  claim guard refuses to follow one that went unanswered. A pending one is
 *  deliberately left alone: they usually say "mersi" five minutes after the
 *  recommendation, and deleting it there would mean the feature never fired in
 *  its commonest case. Being mid-conversation is handled where it belongs, by
 *  the quiet-period guard at claim time.
 *
 *  `drop` is for the one case where nothing is owed any more: they asked to be
 *  left alone. */
async function clearFollowUp(chatId: string, opts: { drop?: boolean } = {}): Promise<void> {
    await FollowUp.updateOne({ chat_id: chatId, sent_at: { $ne: null }, answered: false }, { $set: { answered: true } });
    if (opts.drop) await FollowUp.deleteOne({ chat_id: chatId, sent_at: null });
}

/** A nudge that was claimed and then not sent, because events answered it first. */
async function dropFollowUp(chatId: string): Promise<void> {
    // Not deleted: the row also carries how nudges have been landing with this
    // person (ignored in a row, the pause that earned, the subjects already
    // used). Marked as sent-and-answered, which blocks nothing.
    await FollowUp.updateOne({ chat_id: chatId }, { $set: { sent_at: new Date(), answered: true, sent_text: "" } });
}

/** How long a chat must have been quiet before a nudge is not an interruption. */
const FOLLOW_UP_QUIET_MS = 60 * 60_000;
/** And how long since anything he said, so a nudge never lands on his own words. */
const FOLLOW_UP_AFTER_HIS_MS = 6 * 3600_000;

type DueFollowUp = { chatId: string; about: string; name: string; lastLine: string; language: string; since: string[]; facts: string[] };
async function claimDueFollowUps(now = new Date()): Promise<DueFollowUp[]> {
    const rows: any[] = await FollowUp.find({ sent_at: null, due_at: { $lte: now } }).limit(50).lean();
    const due: DueFollowUp[] = [];
    for (const row of rows) {
        const chatId = String(row.chat_id || "");
        const digits = chatId.split("@")[0].replace(/\D/g, "");
        if (!digits) continue;
        if (!withinOutreachHours(digits, now)) continue;

        // Asked to be left alone, in any conversation: that answer stands here.
        const growth: any = await UserGrowth.findOne({ phoneNumber: digits }).lean();
        if (growth?.outreachOptOut) { await FollowUp.deleteOne({ _id: row._id }); continue; }

        // The last one went unanswered: that is an answer. Don't send another.
        const previous: any = await FollowUp.findOne({ chat_id: chatId, sent_at: { $ne: null }, answered: false }).lean();
        if (previous) { await FollowUp.deleteOne({ _id: row._id }); continue; }

        const last: any = await MessageArchive.findOne({ chatId }).sort(ARCHIVE_NEWEST_FIRST).lean();
        const lastAt = last?.createdAt ? new Date(last.createdAt).getTime() : 0;
        const quiet = now.getTime() - lastAt;
        // Mid-conversation, or right after something of his: not the moment.
        if (lastAt && quiet < FOLLOW_UP_QUIET_MS) continue;
        if (last && last.from === "Gepetel" && quiet < FOLLOW_UP_AFTER_HIS_MS) continue;

        const claimed = await FollowUp.findOneAndUpdate(
            { _id: row._id, sent_at: null },
            { $set: { sent_at: now } },
        );
        if (!claimed) continue;
        const person: any = await Person.findOne({ phoneNumber: digits }).lean();
        // The language they actually write in, not the one their phone's country
        // code implies. A Dutch number writing English got answered in Dutch.
        const theirs: any[] = await MessageArchive.find({ chatId, from: { $ne: "Gepetel" } }).sort(ARCHIVE_NEWEST_FIRST).limit(6).lean();
        const language = u.conversationLanguage(theirs.map(x => String(x.text || "").slice(0, ARCHIVE_READ_CHARS)), chatId);
        // What happened between deciding to come back and coming back. Without
        // it the question is written from the moment it was thought of: "did you
        // manage to add me to the group?", sent the morning after he had spent
        // an afternoon IN that group with the person he was asking (2026-11-19).
        const setAt = row.created_at ? new Date(row.created_at) : null;
        const after: any[] = setAt
            ? await MessageArchive.find({ chatId, createdAt: { $gt: setAt } }).sort(ARCHIVE_OLDEST_FIRST).limit(40).lean()
            : [];
        const since = after.map(x => `${x.from === "Gepetel" ? "Gepetel" : "them"}: ${String(x.text || "").replace(/\s+/g, " ").slice(0, 300)}`);
        const facts: string[] = [];
        if (setAt) {
            const joined: any[] = await Group.find(
                { participants: new RegExp('(?:^|\\D)' + digits + '(?:@|$)'), addedAt: { $gt: setAt }, botPresent: true },
                { name: 1, addedAt: 1, askedOnlyUntil: 1 },
            ).lean();
            for (const g of joined) {
                facts.push(`Since then you were added to a group they are in${g.name ? ` ("${g.name}")` : ""} and have been talking there.`
                    + (u.isAskedOnly(g.askedOnlyUntil) ? " That group has since asked you to keep quiet unless called." : ""));
            }
        }
        due.push({ chatId, about: String(row.about || ""), name: person?.name || "", lastLine: String(last?.text || "").slice(0, ARCHIVE_READ_CHARS), language, since, facts });
    }
    return due;
}

// ─── Capability nudges ──────────────────────────────────────────────────────
//
// Hardly anyone finds out on their own that he can read their mail or their
// calendar: the path in dm.txt only runs once somebody thinks to ask. This is
// the other direction — telling someone, once, that the thing they already
// tried to do here would work if they connected their own Gmail or calendar.
//
// Deliberately NOT a broadcast. The trigger is a line of THEIRS in this chat
// that the connection would have answered ("am primit mailul de la X?", "ce am
// joi?"), so the nudge always refers to something they actually wanted. A
// generic "did you know" to everyone who ever wrote is the version of this
// feature that gets Gepetel muted, and the evidence requirement below is what
// keeps it from becoming that.
type Capability = "email" | "calendar";

// A line of theirs that this connection would have answered.
const CAPABILITY_EVIDENCE: Record<Capability, RegExp> = {
    email: /\b(e-?mail(ul|uri|urile|uri)?|mail(ul|uri|urile)?|inbox|gmail|outlook|hotmail)\b/i,
    calendar: /\b(calendar(ul|e)?|agend[aă]|program[aă]ri?|programare|ședin[țt]|sedin[tț]|[iî]nt[aâ]lnire|meeting|appointment|invita[țt]ie)\b/i,
};
// ...and what an already-connected one looks like, so he never offers to
// connect something that is connected. Matched against everything the
// connector row knows about itself, not just the label someone typed.
const CAPABILITY_CONNECTED: Record<Capability, RegExp> = {
    email: /mail|inbox|outlook|proton/i,
    calendar: /calendar|agenda|calendly|cal\.com/i,
};

const CAPABILITY_NUDGE_MAX_PER_CHAT = 2;            // two, ever: mail and calendar
const CAPABILITY_NUDGE_COOLDOWN_MS = 14 * 24 * 3600_000;
const CAPABILITY_EVIDENCE_WINDOW_MS = 30 * 24 * 3600_000;
const CAPABILITY_ACTIVE_WINDOW_MS = 7 * 24 * 3600_000;
const CAPABILITY_MIN_THEIR_MESSAGES = 4;            // not a drive-by chat

const capabilityNudgeSchema = new mongoose.Schema({
    chat_id: { type: String, required: true, index: true },
    capability: { type: String, required: true },
    sent_at: { type: Date, default: Date.now },
    // The line of theirs it was sent about — so an operator reading this can
    // tell a grounded nudge from a guess.
    evidence: { type: String, default: "" },
});
capabilityNudgeSchema.index({ chat_id: 1, capability: 1 }, { unique: true });
const CapabilityNudge = mongoose.models.CapabilityNudge || mongoose.model("CapabilityNudge", capabilityNudgeSchema);

/** One capability nudge, claimed the way follow-ups are: the row is written
 *  before the caller sends, so a slow send can never double up. The unique
 *  index does the claiming, which is also what makes "once per person per
 *  capability, ever" true across restarts and across two crons overlapping.
 *
 *  dryRun returns what it WOULD send and writes nothing — the only way to see
 *  this feature's selection against real conversations without messaging
 *  anybody. */
async function claimDueCapabilityNudges(
    now = new Date(),
    opts: { dryRun?: boolean; limit?: number } = {},
): Promise<{ chatId: string; capability: Capability; name: string; evidence: string; lastLine: string; language: string }[]> {
    const out: { chatId: string; capability: Capability; name: string; evidence: string; lastLine: string; language: string }[] = [];
    const limit = opts.limit ?? 5;
    // Only people who have written here lately. A nudge is a line in a live
    // conversation, never a cold poke at a chat that went quiet months ago.
    const chatIds: string[] = await MessageArchive.distinct("chatId", {
        createdAt: { $gte: new Date(now.getTime() - CAPABILITY_ACTIVE_WINDOW_MS) },
    });
    for (const chatId of chatIds) {
        if (out.length >= limit) break;
        if (!chatId || u.isGroupChatId(chatId)) continue;
        const digits = chatId.split("@")[0].replace(/\D/g, "");
        if (!digits) continue;
        if (!withinOutreachHours(digits, now)) continue;

        // Asked to be left alone, anywhere: that answer stands here too.
        const growth: any = await UserGrowth.findOne({ phoneNumber: digits }).lean();
        if (growth?.outreachOptOut) continue;

        // Never two unprompted messages at once: a follow-up owed, or one sent
        // and still unanswered, outranks telling them about a feature.
        if (await followUpBlocked(chatId)) continue;

        const already: any[] = await CapabilityNudge.find({ chat_id: chatId }).lean();
        if (already.length >= CAPABILITY_NUDGE_MAX_PER_CHAT) continue;
        if (already.some(r => now.getTime() - new Date(r.sent_at).getTime() < CAPABILITY_NUDGE_COOLDOWN_MS)) continue;

        // Mid-conversation, or right after something of his: not the moment.
        const last: any = await MessageArchive.findOne({ chatId }).sort(ARCHIVE_NEWEST_FIRST).lean();
        const lastAt = last?.createdAt ? new Date(last.createdAt).getTime() : 0;
        const quiet = now.getTime() - lastAt;
        if (lastAt && quiet < FOLLOW_UP_QUIET_MS) continue;
        if (last && last.from === "Gepetel" && quiet < FOLLOW_UP_AFTER_HIS_MS) continue;

        // Their own lines: both the engagement test and the evidence.
        const theirs: any[] = await MessageArchive.find({
            chatId,
            from: { $ne: "Gepetel" },
            createdAt: { $gte: new Date(now.getTime() - CAPABILITY_EVIDENCE_WINDOW_MS) },
        }).sort(ARCHIVE_NEWEST_FIRST).limit(200).lean();
        if (theirs.length < CAPABILITY_MIN_THEIR_MESSAGES) continue;

        const connectors: any[] = await McpConnector.find({ chat_id: chatId, active: true }).lean();
        const connected = connectors
            .map(c => `${c.label || ""} ${c.server_host || ""} ${c.server_name || ""} ${(c.tool_names || []).join(" ")}`)
            .join(" ");

        // The most recent thing they wanted that is still not connected.
        let best: { capability: Capability; evidence: string; at: number } | null = null;
        for (const capability of ["email", "calendar"] as Capability[]) {
            if (already.some(r => r.capability === capability)) continue;
            if (CAPABILITY_CONNECTED[capability].test(connected)) continue;
            for (const msg of theirs) {
                const text = String(msg.text || "").slice(0, ARCHIVE_READ_CHARS);
                // A screenshot description is Gepetel's words about their
                // picture, not something they asked for.
                if (/^(Screenshot|Photo|Image|Document):/i.test(text)) continue;
                if (!CAPABILITY_EVIDENCE[capability].test(text)) continue;
                const at = new Date(msg.createdAt).getTime();
                if (!best || at > best.at) best = { capability, evidence: text.slice(0, 300), at };
                break;  // theirs is newest-first: the first hit is this capability's best
            }
        }
        if (!best) continue;

        if (!opts.dryRun) {
            try {
                await CapabilityNudge.create({ chat_id: chatId, capability: best.capability, evidence: best.evidence });
            } catch (e) {
                continue;   // someone else claimed it (unique index) — never send twice
            }
        }
        const person: any = await Person.findOne({ phoneNumber: digits }).lean();
        out.push({
            chatId,
            capability: best.capability,
            name: person?.name || "",
            evidence: best.evidence,
            lastLine: String(last?.text || "").slice(0, 300),
            // As above: what they write in, not what their country code says.
            language: u.conversationLanguage(theirs.slice(0, 6).map(x => String(x.text || "")), chatId),
        });
    }
    return out;
}

/** Hand a claimed nudge back, unused.
 *
 *  The claim is written before anything is sent, which is what makes "once per
 *  person, ever" hold — but it means a nudge nobody ends up sending would burn
 *  that person's one chance in silence. The writer gets a veto (it sees the
 *  actual line and can tell "am primit mailul de la X?" from "how do I open a
 *  Gmail account?"), and a vetoed claim comes back here so a better line later
 *  can still earn one. */
async function releaseCapabilityNudge(chatId: string, capability: string): Promise<void> {
    await CapabilityNudge.deleteOne({ chat_id: chatId, capability });
}

export default {
    dbStatus,
    scheduleFollowUp, clearFollowUp, dropFollowUp, claimDueFollowUps, followUpBlocked, followUpTopics, noteFollowUpSent, openFollowUp, settleFollowUp,
    claimDueCapabilityNudges, releaseCapabilityNudge,
    newMessage,
    isNewGroup,
    setParticipants,
    getGroupList,
    getGroupById,
    getGroupByChatId,
    recordGroupAnnouncement,
    logInteraction,
    getInteractions,
    countInteractions,
    updatePreviousMessageId,
    getLastMessagesThenDeleteThem,
    getGroupMetadata,
    saveMessage,
    markMessageProcessed: dedup.markMessageProcessed,
    markMessageDone: dedup.markMessageDone,
    TAKEOVER_AFTER_MS: dedup.TAKEOVER_AFTER_MS,
    GROWTH_MAX_NUDGES,
    toolFunctions,
    updatePeople,
    cachedFirstName,
    rememberFirstName,
    recordUserMention,
    recentSharedGroup,
    recentSharedGroupName,
    recentGroupTalk,
    setOutreachGroup,
    noteOutreachReply,
    claimDueOutreachSummaries,
    claimDueOutreachFollowUps,
    getOutreachState,
    stopOutreach,
    withinOutreachHours,
    addMemory,
    supersedeMemory,
    traceMcp,
    listMemories,
    updateMemory,
    deleteMemory,
    getRecentMemoriesText,
    listReminders,
    pendingReminders,
    reminderTitle,
    createGroupReminder,
    listActionItems,
    searchActionItems,
    listPolls,
    fireDueReminders,
    createScheduledTask,
    listGroupMembers,
    groupMessagesSince,
    sendPollNow,
    sendMessageNow,
    addMcpConnector,
    addDeviceConnector,
    removeDeviceConnector,
    getMcpConnectorById,
    listMcpConnectors,
    removeMcpConnector,
    getMcpConnectorsForGroup,
    updateMcpOAuthTokens,
    setMcpNeedsReconnect,
    assertConnectorChatAccess,
    setGroupNoFilter,
    groupsHeIsIn, groupZoneOf, setGroupLocation, claimNameDay, releaseNameDay,
    mcpConnectorForReauth, claimReauthAsk, releaseReauthAsk, mcpReconnectToken, mcpConnectorByReconnectToken,
    startMcpOAuth,
    pendingAuthorizeUrl,
    takeMcpOAuthPending,
    describeMcpConnectors,
    privateChatsWithConnectors,
    renameMcpConnector,
    recordMcpOAuthDone,
    mcpOAuthDone,
    fireDueScheduledTasks,
    runScheduledTaskNow,
    DuplicatePostError,
    listScheduledTasks,
    getScheduledTask,
    updateScheduledTask,
    deleteScheduledTask,
    setPollWaMessageId,
    recordPollVotes,
    markGroupReplied,
    getHouseRules, setHouseRule, setGroupRule, countHisRecentLines, getMessagesSince, theirRecentTurns,
    setAskedOnly,
    getCachedMessages,
    getKnownMembers,
    getNamedMembers,
    tagForGroup,
    setMemberName,
    setBotPresent,
    confirmBotPresent,
    botLeftGroup,
    setLastImage,
    getLastImage,
    rememberGroupFile, groupFiles, forgetGroupFiles, archivedFile, fileText, resolveGroupFile,
    rememberVoiceNote,
    pendingVoiceNotes,
    resolveVoiceNote,
    noteVoiceFailure,
    recordActivity,
    getGroupActiveHoursUTC,
    inferRegion,
    getGroupsDueForUnprompted,
    scheduleNextUnprompted,
    openUnpromptedWatch,
    noteWatchedMessage,
    startUnpromptedCooldown,
    checkDailyLimit,
    incrementDailyReplyCount,
    claimDailyLimitWarning,
    claimCreditsNotice,
    claimInjectionAlert,
    claimDmMessage,
    archiveMessage,
    archiveShared,
    archiveSent,
    getArchivedMessage,
    getRecentMessages,
    resolveMentionNames,
    getGroupsByParticipant,
    setDailyReplyLimit,
    extendDailyLimitOnce,
    getPersonName,
 };
