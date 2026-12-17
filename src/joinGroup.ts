// Joining a group from an invite link someone sends him in private
// ("Follow this link to join my WhatsApp group: https://chat.whatsapp.com/…").
// Until this existed the only honest answer was "I can't follow links, add my
// number instead" — to someone who had just done the equivalent of adding him.
//
// Three things are decided here, in code, before WhatsApp is asked:
//
//   1. The link is THEIRS. The tool's argument comes from the model, and the
//      model also reads web pages, emails and forwarded text. A link is only
//      followed when its code appears in something this person wrote in this
//      chat — so nothing he read can walk him into a group.
//   2. A ceiling. An account that follows invite links in bulk looks like
//      spam to WhatsApp, and the number is the whole product: a few per person
//      and per day overall, counted in the interaction log.
//   3. What he may say afterwards. Joined, already there, waiting for an
//      admin, and each refusal are different sentences; the result carries the
//      one that is true, and the prompt forbids any other.
//
// The greeting in the group is not sent from here: a join that happened comes
// back from the gateway as an ordinary "you were added" group event, and
// app.ts handleGroupEvents greets on it exactly as it does when a member adds
// him by hand.
//
// All I/O is injected (tests/joinGroup.test.mjs).

export type JoinRefusal = "invalid_link" | "revoked_link" | "not_allowed" | "group_full" | "rate_limited" | "not_connected" | "failed";

export type JoinResult =
    | { ok: true; outcome: "joined" | "already" | "pending"; groupId: string; name: string }
    | { ok: false; reason: JoinRefusal; error: string };

/** Attempts one person may make in a day, and everyone together. */
export const PER_PERSON_PER_DAY = 4;
export const ALL_PER_DAY = 12;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** What every attempt is logged as; the ceiling counts these. */
export const JOIN_ACTIONS = ["join-by-link", "join-by-link-failed"];

const LINK = /(?:^|[^\w.-])(?:https?:\/\/)?chat\.whatsapp\.com\/(?:invite\/)?([A-Za-z0-9_-]{16,40})(?![A-Za-z0-9_-])/i;

/** The invite code of the first chat.whatsapp.com link in a text, if any. */
export function inviteCodeIn(text: unknown): string | undefined {
    return LINK.exec(String(text ?? ""))?.[1];
}

/** Did this person hand him that invite, in something they wrote here? */
export function sentByThem(code: string, theirMessages: string[]): boolean {
    return !!code && theirMessages.some(t => String(t ?? "").includes(code));
}

export type JoinDeps = {
    /** The gateway's join; the link goes to WhatsApp and nowhere else. */
    join(inviteLink: string): Promise<JoinResult>;
    /** Attempts in the last `sinceMs`: this person's when a chat id is given, everyone's otherwise. */
    attempts(sinceMs: number, chatId?: string): Promise<number>;
    /** One row per attempt. Never the link — it lets anyone holding it into the group. */
    record(entry: { chatId: string; author: string; action: string; reply: string }): Promise<unknown>;
    /** The operator hears about every group he walks into, and every request he files. */
    notify?(e: { group: string; author: string; tail: string; outcome: "joined" | "pending" }): unknown;
    /** How to add him by hand, for every answer that ends "…or add me directly". */
    botPhone: string;
    log?: (line: string) => void;
};

const byHand = (phone: string) => `open the group → tap its name → "Add participant" → ${phone}`;

/**
 * What the model is told for each refusal. Every line is complete on its own:
 * what happened, and the way that still works.
 */
export function refusalLine(reason: JoinRefusal | "not_theirs" | "too_many" | "too_many_all", botPhone: string): string {
    const add = `They can add you by hand instead: ${byHand(botPhone)}.`;
    switch (reason) {
        case "not_theirs": return "Not followed: you only follow an invite link the person themselves sent you in this chat. If they want you in a group, they send the link here or add your number.";
        case "too_many": return `Not followed: they have already had you follow several invite links today, and there is a daily limit. ${add}`;
        case "too_many_all": return `Not followed: you have followed as many invite links as you may in one day. It works again tomorrow. ${add}`;
        case "revoked_link": return `You did NOT join: this invite link was reset or revoked, so it no longer works. They can send a fresh link (Group info → Invite via link). ${add}`;
        case "invalid_link": return `You did NOT join: WhatsApp does not recognise this invite link (mistyped or cut short). They can send it again whole. ${add}`;
        case "not_allowed": return `You did NOT join: WhatsApp does not let you into that group through the link (it happens after an admin removed you). ${add}`;
        case "group_full": return "You did NOT join: that group is full.";
        case "rate_limited": return `You did NOT join: WhatsApp is not letting you join groups by link right now. ${add}`;
        case "not_connected": return `You did NOT join: you could not reach WhatsApp just now. They can send the link again in a few minutes. ${add}`;
        default: return `You did NOT join: following the link failed. ${add}`;
    }
}

export async function joinOnRequest(
    inviteLink: string,
    who: { chatId: string; author: string; theirMessages: string[] },
    deps: JoinDeps
): Promise<Record<string, any>> {
    const log = deps.log || ((l: string) => console.log(l));
    const tail = who.chatId.replace(/\D/g, "").slice(-4);
    const no = (reason: Parameters<typeof refusalLine>[0]) => ({ ok: false, joined: false, tell_them: refusalLine(reason, deps.botPhone) });

    const code = inviteCodeIn(inviteLink);
    if (!code) return { ok: false, joined: false, tell_them: "That is not a WhatsApp group invite link (https://chat.whatsapp.com/…). Nothing was followed." };
    if (!sentByThem(code, who.theirMessages)) {
        log(`[join] …${tail} held: the link is not one they sent`);
        return no("not_theirs");
    }

    // Counted before asking: a ceiling that is read after the join is not one.
    if (await deps.attempts(DAY_MS, who.chatId) >= PER_PERSON_PER_DAY) { log(`[join] …${tail} held: their daily limit`); return no("too_many"); }
    if (await deps.attempts(DAY_MS) >= ALL_PER_DAY) { log(`[join] …${tail} held: the daily limit`); return no("too_many_all"); }

    let r: JoinResult;
    try { r = await deps.join(`https://chat.whatsapp.com/${code}`); }
    catch (e: any) { r = { ok: false, reason: "failed", error: String(e?.message || e) }; }

    if (!r.ok) {
        log(`[join] …${tail} failed: ${r.reason} (${r.error})`);
        await deps.record({ chatId: who.chatId, author: who.author, action: "join-by-link-failed", reply: r.reason });
        return no(r.reason);
    }

    const name = r.name || "";
    const called = name ? `"${name}"` : "the group";
    log(`[join] …${tail} ${r.outcome}: ${r.groupId}`);
    await deps.record({ chatId: who.chatId, author: who.author, action: "join-by-link", reply: `${r.outcome}: ${name || r.groupId}` });

    if (r.outcome === "already") {
        return { ok: true, joined: false, already_in_group: true, group: name, tell_them: `one short line: you are already in ${called} — nothing to do.` };
    }
    if (r.outcome === "pending") {
        try { deps.notify?.({ group: name, author: who.author, tail, outcome: "pending" }); } catch { /* a notification never breaks a reply */ }
        return { ok: true, joined: false, waiting_for_admin: true, group: name, tell_them: `one short line: ${called} lets new members in only when an admin approves, so you have asked to join and will be in as soon as one of them accepts. You are NOT in the group yet — do not say you joined.` };
    }
    try { deps.notify?.({ group: name, author: who.author, tail, outcome: "joined" }); } catch { /* as above */ }
    return { ok: true, joined: true, group: name, tell_them: `one short line: you are in ${called} now and are saying hello there. Nothing about how it works.` };
}

export default { joinOnRequest, inviteCodeIn, sentByThem, refusalLine, PER_PERSON_PER_DAY, ALL_PER_DAY, DAY_MS, JOIN_ACTIONS };
