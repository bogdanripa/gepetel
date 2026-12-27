// wa-gateway provider — https://wa-gateway-coolify.bogdanripa.com/docs.html
//
// A self-hosted WhatsApp gateway that speaks Meta's WhatsApp Cloud API shapes:
// every send is POST /<PHONE_NUMBER_ID>/messages with `messaging_product:
// "whatsapp"`, and inbound events arrive in Meta's `entry[].changes[]` envelope.
// The number's token is the only credential and it selects the number, so the
// PHONE_NUMBER_ID in the path is cosmetic (the gateway accepts it and ignores it).
//
// Differences from whapi that shaped the code below:
//   - typing is a *status* tied to a message id (Meta's model), not a presence
//     update aimed at a chat — so sendTypingIndicator needs the incoming id
//   - group participants come back as bare digits, already resolved from @lid
//   - poll votes used to never come back, so Gepetel could not read a tally
//     here; the gateway delivers them as `message_polls` now, which is what
//     observesPollVotes reports
import axios from "axios";
import u from "./util.js";
import type { GroupInfo, WaEvents, WaIncomingMessage, WaProvider } from "./watypes.js";
import type { JoinResult } from "./joinGroup.js";

const DEFAULT_BASE = "https://wa-gateway-coolify.bogdanripa.com/api";

// Read config lazily: on Cloud Functions the secrets land in the environment
// after module load, so capturing them at import time would freeze in the blanks.
const baseUrl = () => String(process.env.WA_GATEWAY_URL || DEFAULT_BASE).replace(/\/+$/, "");
const token = () => String(process.env.WA_GATEWAY_TOKEN || "");
// Cosmetic path segment; the token is what actually routes. Kept configurable so
// an existing Cloud API URL can be reproduced verbatim.
const phoneNumberId = () => String(process.env.WA_GATEWAY_PHONE_NUMBER_ID || "gepetel");

function headers() {
    return {
        Authorization: `Bearer ${token()}`,
        "content-type": "application/json",
        accept: "application/json",
    };
}

// Meta's error envelope: { error: { message, type, code, error_data } }.
function describeError(error: any): string {
    const data = error?.response?.data;
    return JSON.stringify(data?.error || data || error?.message || error);
}

// A stored chat id can be a group jid, a whapi-style "40712…@s.whatsapp.net", or
// bare digits. Groups go through untouched; anything else is a phone number.
function recipient(to: unknown): { to: string; recipient_type: "group" | "individual" } {
    const id = String(to ?? "");
    if (id.endsWith("@g.us")) return { to: id, recipient_type: "group" };
    return { to: u.phoneDigits(id), recipient_type: "individual" };
}

async function postMessage(payload: Record<string, any>): Promise<any> {
    const res = await axios.post(
        `${baseUrl()}/${phoneNumberId()}/messages`,
        { messaging_product: "whatsapp", ...payload },
        { headers: headers() }
    );
    return res.data;
}

// wa-gateway's answer, on GET /groups/:id, for a group the number is not in
// (GEP-216). Any other lookup failure is a 404 too, so the message — not the
// status — is what says "not a member".
export const NOT_MEMBER_MESSAGE = "not a member of this group";
export function isNotMemberAnswer(error: any): boolean {
    return error?.response?.status === 404 && error?.response?.data?.error?.message === NOT_MEMBER_MESSAGE;
}

// Fetch a group's authoritative roster AND its subject.
// Returns { participants, name }; an empty result for non-group ids;
// { participants: [], name: "", notMember: true } when the gateway says he is
// not in the group; null on any other error (inconclusive).
async function getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    if (!groupId.match(/^[\d-]{10,31}@g\.us$/)) return { participants: [], name: "" };

    try {
        const response = await axios.get(`${baseUrl()}/groups/${groupId}`, { headers: headers() });
        const participants = (response.data.participants || []).map((p: any) => p.id);
        console.log(`Group ${groupId} has ${response.data.participants_count ?? participants.length} members.`);
        const name = response.data.name || response.data.subject || "";
        return { participants, name };
    } catch (error: any) {
        if (isNotMemberAnswer(error)) {
            console.log(`Group ${groupId}: not a member.`);
            return { participants: [], name: "", notMember: true };
        }
        console.error("Error retrieving group metadata for group " + groupId + ":", describeError(error));
        return null;
    }
}

// Returns the sent message's id when the gateway reports one, otherwise `true`.
// Both are truthy, so every existing `if (ok)` caller is unaffected — the id is
// there so a reply quoting Gepetel can be resolved back to what he said.
// Real @-mentions are a wa-gateway extension (Meta's Cloud API has none):
// `mentions` is a top-level array of phone numbers, and every `@<digits>` in the
// body that names one of them renders as a tag. The deployed gateway honours it;
// one that predates the field would send the raw digits instead.
function supportsMentions(): boolean {
    return true;
}

// Quoting is Meta's own field, `context.message_id` — the gateway's documented
// outbound contract, which its cloud.ts parses (GEP-284).
function supportsQuotes(): boolean {
    return true;
}

// The body of a text send, without `messaging_product` (postMessage adds it).
// `context` only when a quote is asked for: every other send stays byte-for-byte
// what it was (GEP-284 AC6).
export function textPayload(to: unknown, message: String, mentions: string[] = [], quotedId?: string): Record<string, any> {
    const body = u.cleanWhatsAppText(String(message));
    const tags = (mentions || []).map(u.phoneDigits).filter(Boolean);
    const quoted = String(quotedId || "").trim();
    return {
        ...recipient(to), type: "text", text: { body },
        ...(tags.length ? { mentions: tags } : {}),
        ...(quoted ? { context: { message_id: quoted } } : {}),
    };
}

async function sendWhatsAppMessage(to: String, message: String, mentions: string[] = [], quotedId?: string): Promise<string | boolean> {
    try {
        const data = await postMessage(textPayload(to, message, mentions, quotedId));
        console.log("Message sent!");
        return data?.messages?.[0]?.id || data?.message?.id || data?.id || true;
    } catch (error: any) {
        console.error("Error sending message:", describeError(error));
        return false;
    }
}

// Reactions need the chat as well as the message id — Meta models a reaction as
// a message sent *to* a chat. whapi's endpoint didn't, hence the optional arg.
async function reactToMessage(messageId: string, emoji: string, to?: string): Promise<boolean> {
    if (!to) {
        console.error("wa-gateway needs the chat id to react to a message; none given.");
        return false;
    }
    try {
        await postMessage({ ...recipient(to), type: "reaction", reaction: { message_id: messageId, emoji } });
        console.log("Reacted to message");
        return true;
    } catch (error: any) {
        console.error("Error emoji'ing message:", describeError(error));
        return false;
    }
}

// WhatsApp itself allows 2–12 poll options, and they must be unique.
const MAX_POLL_OPTIONS = 12;

// Polls go to the ordinary send endpoint with `type: "poll"` — no separate route,
// unlike whapi's /messages/poll. Verified against a live send on 2026-08-05: this
// exact body was rejected at first by a gateway-side bug (since fixed), which the
// text fallback below surfaced verbatim. That is what the fallback is for; keep it.
async function sendWhatsAppPoll(to: string, question: string, options: string[], allowMultiple: boolean = false): Promise<string | null> {
    const cleanedOptions = [...new Set(
        (options || []).map(o => String(o || "").trim()).filter(Boolean)
    )].slice(0, MAX_POLL_OPTIONS);
    if (cleanedOptions.length < 2) {
        throw new Error("Need at least two options for a poll");
    }

    // selectable_count: how many answers one person may pick. 1 = single answer,
    // the option count = free multi-select (WhatsApp's own encoding). Deliberately
    // NOT whapi's inverted `count: 0` for multi-select — the gateways disagree here.
    const selectableCount = allowMultiple ? cleanedOptions.length : 1;
    try {
        const data = await postMessage({
            ...recipient(to),
            type: "poll",
            poll: { name: question, options: cleanedOptions, selectable_count: selectableCount },
        });
        const id = data?.messages?.[0]?.id || data?.id || null;
        console.log("Poll sent!", JSON.stringify(data));
        return id;
    } catch (error: any) {
        // The fallback still delivers the words, but it is NOT a poll — nobody can
        // tap an answer and no votes are tallied. Log loudly: a silent degrade here
        // hid a malformed payload for months on the whapi path.
        console.error("NATIVE POLL FAILED — sending a plain-text list instead. wa-gateway said:", describeError(error));
        const body = `Poll: ${question}\n${cleanedOptions.map((o, n) => `${n + 1}. ${o}`).join("\n")}`;
        await sendWhatsAppMessage(to, body);
        return null;
    }
}

// Typing here is Meta-shaped: a read receipt for a specific message, with a
// typing indicator riding along. There is no "start typing in this chat" call, so
// without the incoming message id there is nothing to send.
async function sendTypingIndicator(to: String, messageId?: string): Promise<boolean> {
    if (!messageId) {
        console.log("No message id — wa-gateway can't show a typing indicator for this chat.");
        return false;
    }
    try {
        await postMessage({ status: "read", message_id: messageId, typing_indicator: { type: "text" } });
        return true;
    } catch (error: any) {
        console.error(`Error sending typing indicator for message ${messageId}:`, describeError(error));
        return false;
    }
}

// Send an image to a chat. Accepts a raw base64 PNG, a data-URI, or an http URL —
// wa-gateway's `link` takes all three.
async function sendWhatsAppImage(to: String, image: string, caption: string = ""): Promise<boolean> {
    const link = image.startsWith("data:") || image.startsWith("http")
        ? image
        : `data:image/png;name=gepetel.png;base64,${image}`;
    try {
        await postMessage({ ...recipient(to), type: "image", image: { link, caption } });
        return true;
    } catch (error: any) {
        console.error("Error sending image:", describeError(error));
        return false;
    }
}

// Send a file as a WhatsApp document (an email's attachment, gmailFiles.ts).
async function sendWhatsAppDocument(to: String, base64: string, filename: string, mimetype = "application/octet-stream", caption = ""): Promise<boolean> {
    const safeName = filename.replace(/[;,\s]+/g, "_");
    try {
        await postMessage({ ...recipient(to), type: "document", document: { link: `data:${mimetype};name=${safeName};base64,${base64}`, filename, ...(caption ? { caption } : {}) } });
        return true;
    } catch (error: any) {
        console.error("Error sending document:", describeError(error));
        return false;
    }
}

// Mark an incoming message as read (blue ticks).
async function markAsRead(messageId: string): Promise<boolean> {
    if (!messageId) return false;
    try {
        await postMessage({ status: "read", message_id: messageId });
        return true;
    } catch (error: any) {
        console.error("Error marking message as read:", describeError(error));
        return false;
    }
}

// A 1:1 chat id, in the same shape whapi uses. wa-gateway reports the sender as
// bare digits; storing that as the chat id would open a second, empty history for
// everyone Gepetel already knows, so we keep the established form.
function dmChatId(from: unknown): string {
    const digits = u.phoneDigits(from);
    return digits ? `${digits}@s.whatsapp.net` : "";
}

// --- Webhook ---

// Meta's envelope: { object, entry: [ { changes: [ { field, value } ] } ] }.
// Fields we act on: messages, group_participants_update, contacts, message_polls.
function parseWebhook(body: any): WaEvents {
    const events: WaEvents = { groups: [], contacts: [], polls: [], messages: [] };

    for (const entry of body?.entry || []) {
        for (const change of entry?.changes || []) {
            const value = change?.value || {};
            switch (change?.field) {
                case "messages": {
                    // The sender's display name rides in `contacts`, keyed by wa_id.
                    const nameByWaId = new Map<string, string>();
                    for (const c of value.contacts || []) {
                        if (c?.wa_id) nameByWaId.set(u.phoneDigits(c.wa_id), c?.profile?.name || "");
                    }
                    for (const msg of value.messages || []) {
                        // A poll vote arrives as an inbound message, but it is NOT
                        // one: it must never reach the reply path, or answering a
                        // poll would wake Gepetel up in a group he'd been quiet in.
                        // Route it to `polls`, which only ever updates the tally.
                        const vote = msg?.interactive?.poll_response;
                        if (msg?.type === "interactive" && vote && msg?.context?.id) {
                            events.polls.push({
                                id: String(msg.context.id),          // the POLL message this votes on
                                poll: {
                                    total: vote.total,
                                    // The gateway calls an option's text `title`; the
                                    // store has always called it `name`.
                                    results: (vote.results || []).map((r: any) => ({
                                        name: r.title ?? r.name,
                                        count: r.count || 0,
                                        voters: Array.isArray(r.voters) ? r.voters : [],
                                    })),
                                },
                            });
                            continue;
                        }
                        events.messages.push(normalizeMessage(msg, nameByWaId));
                    }
                    break;
                }
                case "group_participants_update": {
                    for (const g of value.groups || []) {
                        events.groups.push({
                            id: g.group_id || g.id,
                            name: g.subject || g.name || "",
                            participants: (g.participants || []).map((p: any) => ({
                                id: p.wa_id || p.id,
                                name: p?.name || p?.profile?.name || "",
                            })),
                            ...(g.change ? {
                                change: {
                                    action: String(g.change.action || ""),
                                    participants: (g.change.participants || []).map((p: any) => String(p?.wa_id || p?.id || p || "")).filter(Boolean),
                                },
                            } : {}),
                        });
                    }
                    break;
                }
                case "history": {
                    // What a member shared of the group's past (groupHistory.ts).
                    const nameByWaId = new Map<string, string>();
                    for (const c of value.contacts || []) if (c?.wa_id) nameByWaId.set(u.phoneDigits(c.wa_id), c?.profile?.name || "");
                    for (const h of value.history || []) {
                        for (const t of h?.threads || []) {
                            if (!u.isGroupChatId(String(t?.id || ""))) continue;
                            events.history = [...(events.history || []), {
                                chatId: String(t.id),
                                last: Number(h?.metadata?.progress ?? 100) >= 100,
                                messages: (t.messages || []).map((msg: any) => ({
                                    id: String(msg?.id || ""), from: String(msg?.from || ""),
                                    fromName: nameByWaId.get(u.phoneDigits(msg?.from)) || "",
                                    text: pastText(msg),
                                    at: new Date((Number(msg?.timestamp) || Date.now() / 1000) * 1000),
                                })),
                            }];
                        }
                    }
                    break;
                }
                case "contacts": {
                    for (const c of value.contacts || []) {
                        if (c?.wa_id) events.contacts.push({ id: c.wa_id, name: c?.profile?.name || c?.name || "" });
                    }
                    break;
                }
                case "message_polls": {
                    for (const p of value.polls || []) {
                        if (p?.id && Array.isArray(p.results)) {
                            events.polls.push({ id: p.id, poll: { total: p.total, results: p.results } });
                        }
                    }
                    break;
                }
                case "calls": {
                    // A call to the number: the gateway has rejected it; we
                    // tell the caller why (the owner, 2026-10-30).
                    for (const c of value.calls || []) {
                        if (c?.from && (!c.event || c.event === "connect")) events.calls = [...(events.calls || []), { from: String(c.from), video: c.type === "video", ...(c.group_id ? { group: true } : {}) }];
                    }
                    break;
                }
                case "presence": {
                    for (const p of value.presences || []) {
                        if (p?.from && ["typing", "recording", "paused", "online", "offline"].includes(p.state)) events.presence = [...(events.presence || []), { from: String(p.from), state: p.state, ...(Number(p.last_seen) ? { lastSeen: Number(p.last_seen) * 1000 } : {}) }];
                    }
                    break;
                }
                default:
                    // Unknown field (delivery statuses, future additions) — ignore.
                    break;
            }
        }
    }

    return events;
}

function normalizeMessage(msg: any, nameByWaId: Map<string, string>): WaIncomingMessage {
    const out: WaIncomingMessage = {
        id: msg.id,
        chatId: msg.group_id || dmChatId(msg.from),
        from: msg.from,
        fromName: nameByWaId.get(u.phoneDigits(msg.from)) || "",
        // wa-gateway doesn't put the group subject on a message; the stored group
        // record (refreshed from getGroupInfo) is the source of truth for that.
        chatName: "",
        text: "",
        raw: msg,
    };
    if (msg.from_lid) out.fromLid = String(msg.from_lid);
    if (Number(msg.timestamp) > 0) out.sentAt = new Date(Number(msg.timestamp) * 1000);   // Meta's, in seconds

        // A reply carries Meta's `context`. Only the id and sender come through —
    // the quoted text is deliberately not sent, so we resolve it ourselves.
    const ctx = msg.context;
    if (ctx?.id) out.quoted = { id: String(ctx.id), from: ctx.from ? String(ctx.from) : undefined };
    // The same block says whether it was passed on. A forward carries no quoted
    // id, so this is deliberately not inside the `ctx.id` branch above — which
    // is how it came to be dropped in the first place.
    if (ctx?.forwarded) out.forwarded = true;
    if (ctx?.frequently_forwarded) { out.forwarded = true; out.frequentlyForwarded = true; }

    if (msg.type === "reaction" && msg.reaction?.message_id) {
        out.reaction = {
            messageId: String(msg.reaction.message_id),
            emoji: String(msg.reaction.emoji ?? ""),
        };
    } else if (msg.type === "text" && msg.text?.body) {
        out.text = msg.text.body;
    } else if (msg.type === "image" && msg.image?.link) {
        out.image = { link: msg.image.link, caption: msg.image.caption };
    } else if (msg.type === "video" && msg.video?.link) {
        // GIFs arrive as video here, as they do on WhatsApp itself.
        out.gif = { link: msg.video.link, caption: msg.video.caption };
    } else if (msg.type === "audio" && msg.audio?.link) {
        out.voice = { link: msg.audio.link };
    } else if (msg.type === "contacts" && Array.isArray(msg.contacts) && msg.contacts.length) {
        // A contact card: read as a line of text, so Gepetel can save the
        // number, write to them or add them to a group like anything typed.
        out.text = contactCardText(msg.contacts);
    } else if (msg.type === "document" && msg.document) {
        // Unlike the other media types this has no link — the file stays on
        // WhatsApp until someone asks for it, which we don't. The caption is the
        // only part a human wrote, so it matters more than the rest.
        out.document = {
            mediaId: String(msg.document.id || msg.id || ""),
            filename: String(msg.document.filename || ""),
            mimeType: msg.document.mime_type,
            size: msg.document.file_size,
            caption: msg.document.caption,
        };
    }
    return out;
}

/** A message from a shared history, in the words the archive uses for one that
 *  came while he was asleep: media has a caption and nothing to open. */
export function pastText(msg: any): string {
    const withCaption = (caption: unknown, what: string) => caption ? `${caption}\n${what}` : what;
    const text = msg?.type === "text" ? String(msg.text?.body || "")
        : msg?.type === "image" ? withCaption(msg.image?.caption, "a photo")
        : msg?.type === "video" ? withCaption(msg.video?.caption, "a GIF")
        : msg?.type === "audio" ? "a voice message"
        : msg?.type === "document" ? `${u.unreadMark(msg.document?.filename || "un fișier")}${msg.document?.caption ? ` ${msg.document.caption}` : ""}`
        : msg?.type === "contacts" && msg.contacts?.length ? contactCardText(msg.contacts) : "";
    return text && msg.context?.forwarded ? u.markForwarded(text, !!msg.context.frequently_forwarded) : text;
}

/** Shared contact cards (Meta's `contacts` message) as one line each. */
export function contactCardText(contacts: any[]): string {
    const lines = contacts.slice(0, 10).map((c) => {
        const name = String(c?.name?.formatted_name || c?.name?.first_name || "").trim() || "(no name)";
        const phones = (c?.phones || []).map((ph: any) => `${String(ph?.phone || ph?.wa_id || "").trim()}${ph?.wa_id ? " (on WhatsApp)" : ""}`).filter((x: string) => x && x !== " (on WhatsApp)");
        const emails = (c?.emails || []).map((e: any) => String(e?.email || "").trim()).filter(Boolean);
        const org = c?.org?.company ? `, ${String(c.org.company).trim()}` : "";
        return `${name}${org}: ${[...phones, ...emails].join(", ") || "no number"}`;
    });
    return `[Shared ${lines.length > 1 ? `${lines.length} contact cards` : "a contact card"}]\n${lines.join("\n")}`;
}

/** A document's bytes, from the gateway's /documents/:id (the token is needed:
 *  message ids are guessable). At most 15 MB; null when it can't. */
async function fetchDocument(mediaId: string): Promise<{ data: Buffer; mimetype: string } | null> {
    if (!/^[A-Za-z0-9_.-]{4,128}$/.test(mediaId)) return null;
    try {
        const res = await axios.get(`${baseUrl()}/documents/${encodeURIComponent(mediaId)}`, {
            headers: { Authorization: `Bearer ${token()}` },
            responseType: "arraybuffer", timeout: 30_000, maxContentLength: 15_000_000,
        });
        return { data: Buffer.from(res.data), mimetype: String(res.headers["content-type"] || "application/octet-stream").split(";")[0] };
    } catch (e: any) {
        console.error(`fetchDocument ${mediaId}: ${e?.response?.status || e?.message || e}`);
        return null;
    }
}

/** Leave a group (POST /groups/:id/leave, GEP-207). 404 is the gateway's
 *  "not a member of this group": as good as left. Anything else is a failure
 *  the caller must not report as a leave. */
async function leaveGroup(groupId: string): Promise<{ ok: true } | { ok: false; notMember: boolean; error: string }> {
    if (!/^[\d-]{10,31}@g\.us$/.test(groupId)) return { ok: false, notMember: false, error: `not a group id: ${groupId}` };
    try {
        const res = await axios.post(`${baseUrl()}/groups/${groupId}/leave`, {}, { headers: headers(), timeout: 30_000 });
        if (res.data?.left === true) return { ok: true };
        return { ok: false, notMember: false, error: `unexpected answer: ${JSON.stringify(res.data).slice(0, 200)}` };
    } catch (e: any) {
        const status = e?.response?.status;
        return { ok: false, notMember: status === 404, error: `${status || ""} ${describeError(e)}`.trim() };
    }
}

// Join a group from its invite link (wa-gateway's POST /groups/join). The
// gateway looks the link up, accepts it and reads WhatsApp's reply, so each
// answer here is WhatsApp's: in, already in, a request waiting for an admin
// (202), or a refusal with one word for why (`error.reason`). The link is the
// way into the group for anyone holding it: it goes in the body and is never
// logged.
const JOIN_REFUSALS = new Set(["invalid_link", "revoked_link", "not_allowed", "group_full", "rate_limited", "not_connected", "failed"]);
async function joinGroup(inviteLink: string): Promise<JoinResult> {
    try {
        // Three round trips to WhatsApp on the gateway's side, each with its own timeout.
        const res = await axios.post(`${baseUrl()}/groups/join`, { invite: inviteLink }, { headers: headers(), timeout: 120_000 });
        const d = res.data || {};
        const groupId = String(d.id || "");
        const name = String(d.name || d.subject || "");
        if (!/^[\d-]{10,31}@g\.us$/.test(groupId)) return { ok: false, reason: "failed", error: `unexpected answer: ${JSON.stringify(d).slice(0, 200)}` };
        if (res.status === 202 || d.pending === true) return { ok: true, outcome: "pending", groupId, name };
        if (d.joined === true) return { ok: true, outcome: d.already_member === true ? "already" : "joined", groupId, name };
        return { ok: false, reason: "failed", error: `unexpected answer: ${JSON.stringify(d).slice(0, 200)}` };
    } catch (e: any) {
        const status = e?.response?.status;
        const said = e?.response?.data?.error?.reason;
        return { ok: false, reason: JOIN_REFUSALS.has(said) ? said : "failed", error: `${status || ""} ${describeError(e)}`.trim() };
    }
}

const provider: WaProvider = {
    name: "wa-gateway",
    fetchDocument,
    leaveGroup,
    joinGroup,
    observesPollVotes: true,
    supportsMentions,
    supportsQuotes,
    getGroupInfo,
    sendWhatsAppMessage,
    reactToMessage,
    sendWhatsAppPoll,
    sendTypingIndicator,
    sendWhatsAppImage,
    sendWhatsAppDocument,
    markAsRead,
    parseWebhook,
};

export default provider;
