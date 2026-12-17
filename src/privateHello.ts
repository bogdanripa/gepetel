// "Write me privately", asked in a group (GEP-264).
//
// He used to answer "I can't open a private chat with you from here" — false:
// reminders, the growth opener and start_mcp_setup all write 1:1 already. What
// was missing was a way to do it when asked, so the model refused and sent
// someone who had just said he couldn't find the number off to find it.
//
// The rules, all here so they are unit-tested without a socket or a database
// (tests/privateHello.test.mjs):
//   - the recipient is ALWAYS the verified author of the triggering message
//     (the webhook's sender), never a number or a name the model supplies —
//     the same rule start_mcp_setup follows;
//   - never a LID-derived "number": the gateway passes an unresolved LID's
//     digits through in `from`, with `from_lid` beside it, and those digits
//     address nobody (or, worse, somebody);
//   - at most one hello per person per 6 hours from this tool, claimed before
//     the send so two requests can't both go out, and given back if the send
//     fails;
//   - a failed send is reported as a failure, never as "sent".
//
// An opt-out ("stop writing to me") is not checked: it is about messages he
// sends on his own, and this one was asked for just now, in front of everyone
// (spec item 4). It counts as an asked-for message in the attention record.

import u from "./util.js";

export const HELLO_EVERY_MS = 6 * 3600_000;
export const KIND = "private-hello";

/** What the model is told when nothing could be sent: say so, and give the old advice. */
export const FALLBACK_ADVICE = "open a private chat with your number from the group info (tap the group name → your name → message)";

/** The 1:1 chat to write to, or why there is none. `authorLid` is the gateway's
 *  `from_lid`: when `from` carries the same digits, the LID was not resolved. */
export function recipientFor(authorPhone: unknown, authorLid: unknown = ""): { chat: string; digits: string } | { refuse: string } {
    const raw = String(authorPhone ?? "");
    if (/@lid$/i.test(raw.trim())) return { refuse: "their number is hidden from you (WhatsApp shows only a private id for them)" };
    const digits = u.phoneDigits(raw);
    if (!digits) return { refuse: "you can't tell which number wrote that message" };
    const lid = u.phoneDigits(authorLid);
    if (lid && lid === digits) return { refuse: "their number is hidden from you (WhatsApp shows only a private id for them)" };
    return { chat: `${digits}@s.whatsapp.net`, digits };
}

const HELLO: Record<string, (g: string) => string> = {
    English: g => `Hi! You asked me in "${g}" to write to you privately, so here I am. Write to me here whenever you like.`,
    Romanian: g => `Salut! Mi-ai cerut în „${g}” să-ți scriu în privat, așa că iată-mă. Scrie-mi aici oricând.`,
    Hebrew: g => `היי! ביקשת ב"${g}" שאכתוב לך בפרטי, אז הנה אני. אפשר לכתוב לי כאן מתי שתרצה.`,
    Spanish: g => `¡Hola! Me pediste en "${g}" que te escribiera en privado, así que aquí estoy. Escríbeme aquí cuando quieras.`,
    French: g => `Salut ! Tu m'as demandé dans « ${g} » de t'écrire en privé, alors me voilà. Écris-moi ici quand tu veux.`,
    German: g => `Hallo! Du hast mich in „${g}“ gebeten, dir privat zu schreiben, also hier bin ich. Schreib mir hier, wann immer du magst.`,
    Italian: g => `Ciao! Mi hai chiesto in "${g}" di scriverti in privato, quindi eccomi. Scrivimi qui quando vuoi.`,
    Portuguese: g => `Olá! Pediste-me em "${g}" para te escrever em privado, por isso aqui estou. Escreve-me aqui quando quiseres.`,
    Russian: g => `Привет! Ты попросил(а) меня в «${g}» написать тебе в личку, так что вот я. Пиши мне здесь, когда захочешь.`,
};

/** The hello: short, in their language (from their number), naming the group. */
export function helloText(language: string, group: string): string {
    return (HELLO[language] || HELLO.English)(String(group || "").trim() || "the group");
}

export type HelloDeps = {
    /** Take this person's 6-hour turn atomically; false if a hello went out within it. */
    claim(chat: string, now: Date): Promise<boolean>;
    /** The send failed: give the turn back. */
    release(chat: string, now: Date): Promise<unknown>;
    /** Send through the archive (say.sayAndArchive), so their reply is read with it in view. */
    say(chat: string, text: string): Promise<{ ok: boolean; archived: string }>;
    log(entry: { chatId: string; groupName: string; isGroup: false; author: string; incoming: string; action: string; reply: string }): Promise<unknown>;
    language(digits: string): string;
};

/** The tool's whole effect, and what the model is told back. */
export async function writePrivately(
    x: { authorPhone: string; authorLid?: string; author?: string; groupName: string; now?: Date },
    deps: HelloDeps,
): Promise<{ sent: boolean; result: any }> {
    const now = x.now || new Date();
    const to = recipientFor(x.authorPhone, x.authorLid);
    if ("refuse" in to) {
        return { sent: false, result: { ok: false, sent_privately: false, why: `Nothing was sent: ${to.refuse}.`, tell_the_group: `one short line: you couldn't reach them privately from here, so they should ${FALLBACK_ADVICE}. Do not say you wrote to them.` } };
    }
    let claimed: boolean;
    try { claimed = await deps.claim(to.chat, now); }
    catch (e: any) { return { sent: false, result: { ok: false, sent_privately: false, why: "Nothing was sent: the check failed.", tell_the_group: `one short line: it didn't work just now, so they should ${FALLBACK_ADVICE}. Do not say you wrote to them.` } }; }
    if (!claimed) {
        return { sent: false, result: { ok: true, sent_privately: false, already_wrote: true, why: "You already wrote to them privately in the last few hours; nothing new was sent.", tell_the_group: "one short line: you already wrote to them privately, they should check their chats." } };
    }
    const text = helloText(deps.language(to.digits), x.groupName);
    const r = await deps.say(to.chat, text).catch(() => ({ ok: false, archived: "" }));
    if (!r.ok) {
        await deps.release(to.chat, now).catch(() => {});
        return { sent: false, result: { ok: false, sent_privately: false, why: "The private message could not be sent.", tell_the_group: `one short line: the private message didn't go through, so they should ${FALLBACK_ADVICE}. Do not say you wrote to them.` } };
    }
    await deps.log({ chatId: to.chat, groupName: x.groupName, isGroup: false, author: x.author || "", incoming: `(asked in ${x.groupName || "a group"} to write privately)`, action: KIND, reply: r.archived || text }).catch(() => {});
    return { sent: true, result: { ok: true, sent_privately: true, tell_the_group: "one short line confirming you've written to them privately. Nothing more." } };
}

export default { recipientFor, helloText, writePrivately, HELLO_EVERY_MS, KIND, FALLBACK_ADVICE };
