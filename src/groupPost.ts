// A post going from someone's private chat into one of their groups: what the
// code settles without asking a model.
//
// 2027-01-02: one text, to go out at 11:00 in two groups. The check for private
// notes (memory.revealsPrivate) let it into the first and held it in the second,
// four times, though the person had written every word of it for posting. Then
// the same text went out at once instead of at 11:00.
//
// Kept in memory only: a restart forgets it, and the checks run as before.
import u from "./util.js";

/** Shorter than this, "the same words" says little: "am diabet" told in passing
 *  is not a text they wrote for the group. Those go to the model's check. */
export const OWN_WORDS_MIN = 40;
/** How many of their latest messages count as "what they just gave him to post". */
export const OWN_WORDS_LINES = 12;
const REMEMBER_MS = 12 * 3600_000;

const plain = (s: string) => ` ${String(s || "").replace(/[\p{P}\s]+/gu, " ").trim().toLocaleLowerCase()} `;

/** Their message without the line it quotes: a quote can be Gepetel's own words. */
export const withoutQuote = (s: string) => String(s || "")
    .replace(/^(\[forwarded(?: many times)?\] )?\[replying to an earlier message I don't have a record of\] /, "$1")
    .replace(/^(\[forwarded(?: many times)?\] )?\[replying to.*"\] /, "$1");

/** Is all of this, word for word, in ONE message they wrote lately? `theirs` is
 *  oldest first and holds only their messages, never his. */
export function theirOwnWords(parts: string[], theirs: string[]): boolean {
    const said = parts.map(plain).filter(p => p.trim());
    if (said.join("").trim().length < OWN_WORDS_MIN) return false;
    return theirs.slice(-OWN_WORDS_LINES).some(t => { const whole = plain(withoutQuote(t)); return said.every(p => whole.includes(p)); });
}

const fresh = (at: number | undefined, now: number) => at !== undefined && now - at < REMEMBER_MS;
function put<T>(map: Map<string, T>, key: string, value: T): void {
    map.delete(key); map.set(key, value);
    if (map.size > 500) map.delete(map.keys().next().value!);
}

// A text that passed the check for one group passes for the next: the model
// doesn't always answer the same about the same words.
const passed = new Map<string, number>();
const keyOf = (person: string, text: string) => `${person} ${u.postKey(text)}`;
export function notePassed(person: string, text: string, now = Date.now()): void { put(passed, keyOf(person, text), now); }
export function hasPassed(person: string, text: string, now = Date.now()): boolean { return fresh(passed.get(keyOf(person, text)), now); }

// The one-off times he was asked to post a text at, whether or not it was set up.
type Wanted = { noted: number; at: number; when: string };
const wanted = new Map<string, Wanted>();
export function noteWantedAt(person: string, args: any, timezone: string, now = Date.now()): void {
    if (args?.kind !== "text" || !args.text || !args.run_on_date) return;
    const at = u.localTimeToDate(`${args.run_on_date} ${args.hour_local}:00`, timezone);
    if (at) put(wanted, keyOf(person, args.text), { noted: now, at: at.getTime(), when: `${args.run_on_date} at ${args.hour_local}:00 (${timezone})` });
}
/** When they wanted this text posted, if that is still ahead. "" otherwise. */
export function wantedLater(person: string, text: string, now = Date.now()): string {
    const w = wanted.get(keyOf(person, text));
    return w && fresh(w.noted, now) && w.at > now ? w.when : "";
}

/** "2027-01-02 10:36" on their clock. */
export function localMinute(d: Date, timezone: string): string {
    const show = (timeZone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
    try { return show(timezone || "UTC"); } catch { return show("UTC"); }
}

export default { theirOwnWords, withoutQuote, notePassed, hasPassed, noteWantedAt, wantedLater, localMinute, OWN_WORDS_MIN, OWN_WORDS_LINES };
