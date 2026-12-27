import type { JoinResult } from "./joinGroup.js";

// The WhatsApp-provider-neutral shapes.
//
// Gepetel can talk to WhatsApp through more than one gateway (whapi.cloud and
// wa-gateway today), and their webhooks look nothing alike: whapi posts flat
// `{ messages, groups, contacts, messages_updates }`, wa-gateway posts Meta's
// `{ entry: [ { changes: [ { field, value } ] } ] }`. Rather than teach app.ts
// both dialects, each provider parses its own payload into the types below and
// the rest of the code only ever sees these.

export type WaGroupEvent = {
    id: string;                                   // the group jid (…@g.us)
    name: string;                                 // subject, "" when unknown
    participants: { id: string; name: string }[];
    // What happened, when the backend says: "add"/"remove"/"promote"/"demote"
    // with the members concerned, "upsert" (group newly visible to Gepetel's
    // number), "update" (subject/settings). Absent from backends that only
    // send roster snapshots.
    change?: { action: string; participants: string[] };
};

export type WaContactEvent = { id: string; name: string };

// One poll's current tally. `id` is the WhatsApp message id of the poll itself,
// which is what we stored when sending it.
export type WaPollEvent = {
    id: string;
    poll: { total?: number; results: { name: string; count: number; voters?: string[] }[] };
};

export type WaIncomingMessage = {
    id: string;
    chatId: string;          // group jid, or "<digits>@s.whatsapp.net" for a 1:1
    from: string;            // the sender's number (any format; callers normalize)
    fromName: string;
    chatName: string;        // group subject when the provider tells us, else ""
    text: string;            // plain body; "" when the message is media
    sentAt?: Date;           // when it was sent, by WhatsApp's clock, if the provider says
    image?: { link: string; caption?: string };
    gif?: { link: string; caption?: string };     // also covers inbound video
    voice?: { link: string };                     // voice note or audio file
    // A file someone dropped in the chat. No link, by design: wa-gateway follows
    // Meta's two-step media flow and never downloads a document on receipt, so all
    // that arrives is a description of it. `mediaId` is the opaque handle to
    // exchange for a URL if we ever do read them — it expires after about a week.
    document?: { mediaId: string; filename: string; mimeType?: string; size?: number; caption?: string };
    linkPreview?: { title: string; description?: string; preview?: string };
    // Someone reacted to a message rather than typing one. `emoji` is empty when
    // the reaction was taken back. `messageId` is what it landed on — often one
    // of Gepetel's own, which is the case that matters: in a 1:1 a 👋 IS the reply.
    reaction?: { messageId: string; emoji: string };
    // Set when this message is a REPLY to another. Providers give us the quoted
    // message's id (and sometimes its sender) but not its content — resolving the
    // id to text is Gepetel's job, via the message archive.
    quoted?: { id: string; from?: string };
    // The sender's LID beside `from` (wa-gateway's from_lid). When the gateway
    // could not resolve it to a number, `from` carries these same digits (GEP-264).
    fromLid?: string;
    // Someone passed this on rather than writing it. Both providers send it in
    // the same `context` block as the quoted id; it used to be dropped there.
    // `frequently` is WhatsApp's own "this has been forwarded many times" mark,
    // which it only sets past a hop count — chain messages and viral text.
    forwarded?: boolean;
    frequentlyForwarded?: boolean;
    raw?: any;               // original payload, for logging an unsupported type
};

// Past messages of a group, shared with Gepetel by a member (wa-gateway's
// `history` change). Never live: nothing here is answered. It comes in parts;
// `last` marks the final one.
export type WaHistoryEvent = {
    chatId: string;
    messages: { id: string; from: string; fromName: string; text: string; at: Date }[];
    last: boolean;
};

export type WaEvents = {
    groups: WaGroupEvent[];
    contacts: WaContactEvent[];
    polls: WaPollEvent[];
    messages: WaIncomingMessage[];
    // Calls to Gepetel's number, already rejected by the gateway (wa-gateway's
    // Meta-shaped `calls` change). Optional: whapi sends none.
    calls?: { from: string; video: boolean; group?: boolean }[];
    history?: WaHistoryEvent[];
    // Someone typing to Gepetel 1:1 (wa-gateway's own `presence` change, sent
    // only when the number has typingEvents on). Optional: whapi sends none.
    presence?: { from: string; state: "typing" | "recording" | "paused" | "online" | "offline"; lastSeen?: number }[];
};

// What every provider module must implement.
export type WaProvider = {
    name: string;
    // Does this gateway report poll votes back to us? whapi does (as message
    // updates); wa-gateway does not, so Gepetel must not pretend to see a tally.
    observesPollVotes: boolean;
    // Can an outbound text carry real @-mentions? When it can, `mentions` on
    // sendWhatsAppMessage lists the numbers whose `@<digits>` in the body should
    // render as tags. When it can't, callers keep names as names — a body full of
    // `@40712345678` that never turns into a tag is worse than "George".
    supportsMentions(): boolean;
    // A group's roster and name. null: it could not be read (inconclusive).
    // `notMember: true` (empty roster): the provider says plainly the number is
    // not in the group (GEP-217) — the one answer that proves absence by itself.
    getGroupInfo(groupId: string): Promise<GroupInfo | null>;
    // Resolves to the sent message's id when the provider reports one, else true;
    // false on failure. Both success shapes are truthy, so callers that only check
    // for success are unaffected — the id lets a reply quoting Gepetel be resolved.
    // `quotedId`: send it as a WhatsApp reply quoting that message (GEP-284).
    // Only the catch-up after an outage passes one; every other send is unquoted.
    sendWhatsAppMessage(to: String, message: String, mentions?: string[], quotedId?: string): Promise<string | boolean>;
    // Can a send quote a message? When it can't, a caller that wanted to quote
    // names the person instead.
    supportsQuotes(): boolean;
    reactToMessage(messageId: string, emoji: string, to?: string): Promise<boolean>;
    sendWhatsAppPoll(to: string, question: string, options: string[], allowMultiple?: boolean): Promise<string | null>;
    sendTypingIndicator(to: String, messageId?: string): Promise<boolean | void>;
    sendWhatsAppImage(to: String, image: string, caption?: string): Promise<boolean>;
    sendWhatsAppDocument?(to: String, base64: string, filename: string, mimetype?: string, caption?: string): Promise<boolean>;
    markAsRead(messageId: string): Promise<boolean>;
    parseWebhook(body: any): WaEvents;
    // A document someone sent, fetched on demand (wa-gateway keeps the bytes on
    // WhatsApp until asked). Absent: the provider can't.
    fetchDocument?(mediaId: string): Promise<{ data: Buffer; mimetype: string } | null>;
    // Leave a group the number is in (GEP-198). `notMember`: WhatsApp says he
    // is not in it (any more), which for a leave is as good as done. Absent:
    // the provider can't, and the leave_group tool is not offered.
    leaveGroup?(groupId: string): Promise<{ ok: true } | { ok: false; notMember: boolean; error: string }>;
    // Join a group from its invite link (joinGroup.ts). "pending": the group's
    // admins approve new members, so a request was filed and he is not in.
    // Absent: the provider can't, and the join_group tool is not offered.
    joinGroup?(inviteLink: string): Promise<JoinResult>;
};

export type GroupInfo = { participants: string[]; name: string; notMember?: boolean };

export const EMPTY_EVENTS: WaEvents = { groups: [], contacts: [], polls: [], messages: [] };
