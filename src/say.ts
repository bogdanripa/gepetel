// Send something as Gepetel AND record it, so the conversation window that gets
// sent to the model next turn contains his side too. Every outbound path goes
// through here — a greeting or a scheduled post missing from the window would
// leave him reading a conversation where he apparently never spoke.
//
// In a group, anyone he names gets a real tag (util.tagMembers) — a name in plain
// text doesn't reach the person, a tag does — and the archived copy carries their
// full name rather than a number, so he reads his own line back the way he reads
// everyone else's mentions. In a 1:1 there is nobody to tag.
//
// Anything he says in a group also opens the 5-minute follow-up window: a
// greeting, a reminder, a payment announcement, a gossip line — someone answering
// any of them within five minutes is talking to him, and the gatekeeper decides
// from there. Done here, once, so no outbound path can forget it. Callers that
// count the line as a real reply still call markGroupReplied afterwards (same
// fields, plus the counters); `openWindow: false` is for the one message he
// can't follow up on anyway (out of credits).
//
// Its own module so both the webhook side (app.ts) and the tool side (oai.ts)
// can speak without importing each other. Pictures (showAndRemember) and
// lines to the creator (tellCreator) are remembered the same way.
import wa from "./wa.js";
import m from "./mongo.js";
import u from "./util.js";
import { bubbles } from "./getToKnow.js";
import turns from "./turn.js";

// quotedId: send it as a WhatsApp reply quoting that message — only the
// catch-up after an outage does (GEP-284); everything else sends unquoted. The
// archive records nothing new for it.
// answer: this answers someone, and is archived as such. Only a quote of such a
// line counts towards the private hello (util.countsForHello), so never set it
// on anything he posts on his own.
type SayOpts = { openWindow?: boolean; archiveNote?: string; quotedId?: string; answer?: boolean };

// The boolean most callers want: did it go out.
export async function sayAndRemember(chatId: string, text: string, opts: SayOpts = {}): Promise<boolean> {
    return (await sayAndArchive(chatId, text, opts)).ok;
}

// The same send, also returning `archived`: the text as it was stored with
// archiveSent — a handle that became a tag reads @<Real Name>, one that could
// not be tagged is gone, exactly as it was sent (GEP-233). Callers that write
// their own interaction-log line log THIS, never the text they handed in: that
// is the pre-tag text, and a Member-xxx handle in it reads the same whether it
// leaked or was tagged. The archiveNote is not part of it. For short messages
// in a 1:1 ([[next]]), the ones that actually went out, a blank line apart.
export async function sayAndArchive(chatId: string, text: string, opts: SayOpts = {}): Promise<{ ok: boolean; archived: string }> {
    // What is remembered is what was sent: the gateway strips long dashes on
    // the way out (util.plainDashes), and if the archive kept them he would
    // read his own lines back full of the thing he is not to write.
    // The "not shown to you" note is ours, never his to write (GEP-308).
    text = u.plainDashes(u.dropCutMarks(text));
    // "[[next]]" between short messages (getToKnow.ts): separate messages in a
    // private chat, a paragraph break anywhere else.
    if (/\[\[next\]\]/i.test(text)) {
        if (u.isGroupChatId(chatId)) text = text.replace(/\s*\[\[next\]\]\s*/gi, "\n\n");
        else {
            const parts = bubbles(text);
            const started = Date.now();
            let ok = false;
            const went: string[] = [];
            for (const [i, part] of parts.entries()) {
                if (i) await new Promise(r => setTimeout(r, 900 + Math.min(1500, part.length * 15)));
                // They started typing: give them the floor for a moment.
                for (let w = 0; i && w < 30 && turns.typingState(chatId) && !turns.heardSince(chatId, started); w++) await new Promise(r => setTimeout(r, 500));
                // They wrote meanwhile: stop, the way a person stops talking
                // when interrupted. Their message is answered next, knowing
                // what was said so far.
                if (i && turns.heardSince(chatId, started)) { console.log(`Stopped after ${i} of ${parts.length} short messages in ${chatId}: they wrote.`); break; }
                // Only the first short message quotes (GEP-284).
                const one = await sayAndArchive(chatId, part, i ? { ...opts, quotedId: undefined } : opts);
                // A first message that was to quote and didn't go out: stop, so
                // the caller can send it all again unquoted (GEP-284) instead of
                // the rest arriving without its start.
                if (!i && opts.quotedId && !one.ok) return { ok: false, archived: "" };
                if (one.ok) went.push(one.archived);
                ok = one.ok || ok;
            }
            return { ok, archived: went.join("\n\n") };
        }
    }
    const isGroup = u.isGroupChatId(chatId);
    // Then no Member-xxx handle left over reaches the group (GEP-224) — this is
    // also the reminders path (cron.ts → fireDueReminders). A handle the stored
    // roster can't place gets one fresh roster read first (m.tagForGroup).
    const tagged = await m.tagForGroup(chatId, text,
        (isGroup && wa.supportsMentions()) ? await m.getNamedMembers(chatId) : null,
        isGroup ? wa.getGroupInfo : undefined);
    const sentId = opts.quotedId
        ? await wa.sendWhatsAppMessage(chatId, tagged.sent, tagged.mentions, opts.quotedId)
        : await wa.sendWhatsAppMessage(chatId, tagged.sent, tagged.mentions);
    // archiveNote: what he must know when he reads this line back later, kept
    // out of what was sent (the out-of-credits line, app.ts).
    try { await m.archiveSent(chatId, sentId, opts.archiveNote ? `${tagged.archived} ${opts.archiveNote}` : tagged.archived, opts.answer); } catch (e) { /* non-critical */ }
    if (sentId && isGroup && opts.openWindow !== false) {
        try { await m.recordGroupAnnouncement(chatId, tagged.archived); } catch (e) { /* non-critical */ }
    }
    // A send that went through proves he is in the group (GEP-92) — regardless
    // of openWindow: an out-of-credits line proves it just as well.
    if (sentId && isGroup) {
        try { await m.confirmBotPresent(chatId, "group send succeeded"); } catch (e) { console.error("confirmBotPresent failed:", e); }
    }
    return { ok: !!sentId, archived: tagged.archived };
}

// A picture, remembered as a line saying it was sent and with what caption —
// the model never sees the image itself, only that he posted one. `answer` as in SayOpts.
export async function showAndRemember(chatId: string, image: string, caption = "", what = "image", answer = false): Promise<boolean> {
    const sent = await wa.sendWhatsAppImage(chatId, image, caption);
    const line = caption.trim() ? `[${what}] ${caption.trim()}` : `[${what}]`;
    try { await m.archiveSent(chatId, sent, line, answer); } catch (e) { /* non-critical */ }
    if (sent && u.isGroupChatId(chatId)) {
        try { await m.confirmBotPresent(chatId, "group image sent"); } catch (e) { console.error("confirmBotPresent failed:", e); }
    }
    return !!sent;
}

// A file posted in a group again (groupFiles.ts), remembered as a line saying
// which one went out — only when it did.
export async function fileAndRemember(chatId: string, data: Buffer, filename: string, mime: string): Promise<boolean> {
    const sent = await wa.sendWhatsAppDocument(chatId, data.toString("base64"), filename, mime);
    if (!sent) return false;
    try { await m.archiveSent(chatId, true, `[file posted again: "${filename}"]`); } catch (e) { /* non-critical */ }
    try { await m.confirmBotPresent(chatId, "group file sent"); } catch (e) { console.error("confirmBotPresent failed:", e); }
    return true;
}

// A private line to Gepetel's creator (CREATOR_PHONE), kept in that chat's
// window like any other thing he said there.
export async function tellCreator(text: string): Promise<boolean> {
    const to = u.phoneDigits(process.env.CREATOR_PHONE);
    if (!to) { console.error("CREATOR_PHONE not set; cannot notify creator."); return false; }
    return await sayAndRemember(`${to}@s.whatsapp.net`, text);
}

export default { sayAndRemember, sayAndArchive, showAndRemember, fileAndRemember, tellCreator };
