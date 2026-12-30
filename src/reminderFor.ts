// Who a reminder set in a group is for (GEP-404).
//
// "Remind me…" in a group used to get "send me your number": an individual
// reminder wants a phone_number, and the model isn't given the sender's. It is
// never given it. It says `for_me`, and the number is filled in here from what
// WhatsApp said about the message.
//
// This is the group's path only. m.toolFunctions is shared with private chats,
// voice and the user MCP, so everything that differs in a group is done around
// it: who it is for before the call, no phone numbers in the result after it.
import u from "./util.js";
import { recipientFor } from "./privateHello.js";

/** Someone who asked him for something in this turn, as the webhook named them. */
export type Asker = { author: string; phone: string; lid?: string };

export const TOOLS = ["create_reminder", "create_recurring_reminder", "update_reminder", "list_reminders", "search_reminders"];

export type Deps = {
    /** The tool itself, on the arguments as resolved here. */
    run: (name: string, args: any) => Promise<any>;
    /** The title a reminder of this chat has now, "" when there is none. */
    title: (chatId: string, reminderId: string) => Promise<string>;
    /** The group's zone. */
    timezone: string;
};

/** Neither the person asking nor a number (spec, rule 4). */
export const NO_RECIPIENT = "Nothing was set or changed: a private reminder needs to know who it is for. If it is for the person who wrote the message you are answering, call this again with for_me. If it is for someone else, set a group reminder (is_individual false) with their name in the title. Never ask anyone for a phone number.";
/** More than one person is asking in this turn (rule 3). */
export const SEVERAL_ASKING = "Nothing was set or changed: more than one person is asking in this turn, so for_me can't tell whose reminder it is. Call this again without for_me, as a group reminder (is_individual false) with that person's name in the title. Never ask anyone for a phone number.";

const digitsOf = (a: Asker): string => { const to = recipientFor(a.phone, a.lid); return "digits" in to ? to.digits : ""; };
const nameOf = (a: Asker): string => String(a.author || "").trim().replace(/\s+/g, " ");

/** The same person? By WhatsApp's id, then by number. By name only when neither
 *  settles it (a line kept without a number): two members can share a name. */
function same(a: Asker, b: Asker): boolean {
    const la = u.phoneDigits(a.lid), lb = u.phoneDigits(b.lid);
    if (la && lb) return la === lb;
    const da = digitsOf(a), db = digitsOf(b);
    if (da && db) return da === db;
    return !!nameOf(a) && nameOf(a).toLowerCase() === nameOf(b).toLowerCase();
}

/** The one person asking and their number ("" when hidden), or null when there
 *  are several, or nobody. */
export function onlyAsker(askers: Asker[]): { name: string; digits: string } | null {
    if (!askers.length || !askers.every((a, i) => askers.slice(i + 1).every(b => same(a, b)))) return null;
    return { name: askers.map(nameOf).find(Boolean) || "", digits: askers.map(digitsOf).find(Boolean) || "" };
}

/** The title with their name in it, added only when it would not tag them as
 *  it is — judged by the tagging itself (util.tagMembers), so "Ana" is enough
 *  for Ana Pop unless there is another Ana in the group. */
export function named(title: string, name: string, members: string[] = []): string {
    // A plain search only for a name with no letters (🌻), which tagMembers never
    // tags: on any other it finds "Dan" in "Danube".
    if (!name || (!/\p{L}/u.test(name) && title.includes(name))) return title;
    const others = members.filter(m => m !== name).map((m, i) => ({ phone: String(i + 2), name: m }));
    return u.tagMembers(title, [{ phone: "1", name }, ...others]).mentions.includes("1") ? title : `@${name}: ${title}`;
}

const KEEP = ["created", "updated_existing", "unchanged", "reminder_id", "title", "old_title", "due_date", "recurrence", "tell_the_group", "error"];

/** One reminder as the model may see it: no number, and no chat id (an old
 *  group's id starts with the number of whoever made it). */
export function forModel(row: any, asker: ReturnType<typeof onlyAsker>): any {
    if (!row || typeof row !== "object") return row;
    const out: any = {};
    for (const k of KEEP) if (row[k] !== undefined) out[k] = row[k];
    if (row.is_individual === undefined) return out;
    // The same condition that decides where it goes (mongo.fireDueReminders).
    out.is_private = !!(row.is_individual && row.phone_number);
    if (out.is_private) {
        out.private_for = !asker?.digits ? "one member; you can't tell which"
            : u.phoneDigits(row.phone_number) === asker.digits ? "the person asking" : "another member, not the person asking";
    }
    return out;
}

/** A time with no zone is the group's clock. The model leaves the zone out now
 *  and then ("2026-12-30T10:00:00", a replay of this very case), and the server
 *  runs in UTC: 10:00 in Bucharest rang at 12:00. */
export function dueDate(v: unknown, timezone: string): unknown {
    return typeof v === "string" && /^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v.trim()) ? u.localTimeToDate(v, timezone) ?? v : v;
}

const yes = (v: unknown) => v === true || v === "true";

/** One reminder tool call in a group, from the model's arguments to what it is
 *  told. `args` is left as the model wrote it: it goes to the log and to the
 *  playbooks, where the number has no business either. */
export async function run(name: string, args: any, chatId: string, askers: Asker[], members: string[], deps: Deps): Promise<any> {
    const asker = onlyAsker(askers);
    if (name === "list_reminders" || name === "search_reminders") {
        return (await deps.run(name, { ...args, chat_id: chatId })).map((r: any) => forModel(r, asker));
    }
    const { for_me, ...rest } = args || {};
    const call: any = { ...rest, chat_id: chatId };
    if (!u.phoneDigits(call.phone_number)) delete call.phone_number;   // "" is not a number, nor "no longer theirs"
    if (call.due_date !== undefined) call.due_date = dueDate(call.due_date, deps.timezone);
    let tell = "";
    if (yes(for_me)) {
        if (!asker) return { error: SEVERAL_ASKING };
        delete call.phone_number;
        if (asker.digits) {
            call.is_individual = true;
            call.phone_number = `+${asker.digits}`;
            tell = "It will reach the person asking in their private chat with you, not here: say when, and that it comes in private, in one short line.";
        } else {
            call.is_individual = false;
            const title = String(call.title || "") || (name === "update_reminder" ? await deps.title(chatId, String(call.reminder_id || "")) : "");
            if (title) call.title = named(title, asker.name, members);
            tell = "You can't write to them privately (WhatsApp hides their number), so it will be posted HERE, in the group, with their name on it: say when, and that it comes here, in one short line. Don't ask for their number.";
        }
    }
    let row: any;
    try { row = await deps.run(name, call); }
    catch (e: any) {
        if (/phone_number is required/.test(String(e?.message))) return { error: NO_RECIPIENT };
        throw e;
    }
    // A repeat answers with the reminder already there (createGroupReminder),
    // without saying who it is for: the same audience as this call, or it
    // would not have matched.
    const out = forModel({ is_individual: !!call.is_individual, phone_number: call.phone_number, ...row }, asker);
    if (tell) out.tell_the_group = [out.tell_the_group, tell].filter(Boolean).join(" ");
    return out;
}

export default { TOOLS, NO_RECIPIENT, SEVERAL_ASKING, onlyAsker, named, dueDate, forModel, run };
