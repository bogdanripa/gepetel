// The big name days, and a note in each group that has someone celebrating.
//
// The owner, on Saint Andrew's (2026-11-30): "Send funny notes to groups where
// Andrei / Andreea exist. And do this as a routine for big name days."
//
// In Romania a name day is kept like a small birthday: people named after the
// saint are wished "La mulți ani" by everyone who knows them. So on each of
// the big ones, every Romanian-speaking group he is in that has a member
// celebrating gets ONE short, funny note that names them. Once per group per
// day, in daytime there, never where the group has told him to keep quiet.
//
// Only the days nearly everyone keeps. A calendar has a saint for every day of
// the year; greeting each of them would be the bot filling silence. To add a
// day, add a line.
//
// Free of I/O imports: what it reads and sends is handed in.

export type NameDay = {
    /** What the day is called, as people say it. */
    saint: string;
    /** First names that celebrate, lower case and without diacritics. */
    names: string[];
};

type Fixed = NameDay & { month: number; day: number };

const FIXED: Fixed[] = [
    { month: 1, day: 1, saint: "Sfântul Vasile", names: ["vasile", "vasilica", "vasilie"] },
    { month: 1, day: 7, saint: "Sfântul Ioan", names: ["ioan", "ion", "ioana", "ionel", "ionela", "ionut", "ionica", "oana", "nelu", "ioanina"] },
    { month: 5, day: 21, saint: "Sfinții Constantin și Elena", names: ["constantin", "constanta", "costel", "costin", "costica", "elena", "ileana", "lenuta", "leana", "ilinca"] },
    { month: 6, day: 29, saint: "Sfinții Petru și Pavel", names: ["petru", "petre", "petra", "petronela", "petrica", "petrut", "petrisor", "pavel", "paul", "paula", "paulina"] },
    { month: 7, day: 20, saint: "Sfântul Ilie", names: ["ilie", "iliuta"] },
    { month: 8, day: 15, saint: "Sfânta Maria", names: ["maria", "marian", "mariana", "marin", "marina", "maricica", "marioara", "mioara", "marilena", "marinela", "mara"] },
    { month: 8, day: 30, saint: "Sfântul Alexandru", names: ["alexandru", "alexandra", "alex", "alexia", "sandu", "sanda", "alexandrina"] },
    { month: 10, day: 26, saint: "Sfântul Dumitru", names: ["dumitru", "dumitra", "dimitrie", "dimitri", "mitica", "mitrut"] },
    { month: 11, day: 8, saint: "Sfinții Mihail și Gavriil", names: ["mihai", "mihail", "mihaela", "mihnea", "mihaita", "gabriel", "gabriela", "gavril", "gabi"] },
    { month: 11, day: 30, saint: "Sfântul Andrei", names: ["andrei", "andreea", "andreia", "andrea", "andra", "andrada", "andreas", "andras"] },
    { month: 12, day: 6, saint: "Sfântul Nicolae", names: ["nicolae", "nicoleta", "nicu", "niculina", "nicusor", "nicola", "nicolas", "niculae", "neculai"] },
    { month: 12, day: 27, saint: "Sfântul Ștefan", names: ["stefan", "stefania", "stefana", "stefanel", "stefanut"] },
];

const GHEORGHE: NameDay = { saint: "Sfântul Gheorghe", names: ["gheorghe", "george", "georgiana", "georgeta", "gheorghita", "georgel"] };
const FLORII: NameDay = {
    saint: "Floriile",
    names: ["florin", "florina", "florentin", "florentina", "florica", "floarea", "florian", "floriana", "viorel", "viorica", "violeta", "margareta", "crina", "lacramioara", "narcis", "narcisa", "camelia", "dalia", "liliana", "bujor", "brandusa", "iris", "rozalia"],
};

const DAY_MS = 24 * 3600_000;
const utc = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d);
const ymd = (t: number) => { const d = new Date(t); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }; };

/** Orthodox Easter Sunday, as a civil (Gregorian) date. Good for 1900–2099. */
export function orthodoxEaster(year: number): { year: number; month: number; day: number } {
    const a = year % 4, b = year % 7, c = year % 19;
    const d = (19 * c + 15) % 30;
    const e = (2 * a + 4 * b - d + 34) % 7;
    const month = Math.floor((d + e + 114) / 31), day = ((d + e + 114) % 31) + 1;   // in the Julian calendar
    return ymd(utc(year, month, day) + 13 * DAY_MS);
}

/** The big name day on this civil date, or null. */
export function nameDayOn(date: { year: number; month: number; day: number }): NameDay | null {
    const t = utc(date.year, date.month, date.day);
    const easter = orthodoxEaster(date.year), e = utc(easter.year, easter.month, easter.day);
    // Palm Sunday: everyone named after a flower.
    if (t === e - 7 * DAY_MS) return FLORII;
    // Saint George is 23 April — unless that falls in Holy Week or on Easter
    // itself, when the church keeps him on the Monday after (as in 2019).
    const g = utc(date.year, 4, 23), moved = g >= e - 6 * DAY_MS && g <= e;
    if (t === (moved ? e + DAY_MS : g)) return GHEORGHE;
    const f = FIXED.find(x => x.month === date.month && x.day === date.day);
    return f ? { saint: f.saint, names: f.names } : null;
}

const fold = (s: string) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/**
 * Who among these members celebrates. Names arrive as phones saved them —
 * "Popescu Andrei", "andrei p", "Andreea 🌸", "Ana-Maria" — so any word of the
 * name counts, whole words only ("Andreescu" is a surname, not an Andrei).
 */
export function celebrants(members: string[], day: NameDay): string[] {
    const wanted = new Set(day.names);
    const out: string[] = [], seen = new Set<string>();
    for (const m of members || []) {
        const name = String(m || "").trim();
        if (!name || seen.has(fold(name))) continue;
        if (fold(name).split(/[^a-z]+/).some(w => wanted.has(w))) { out.push(name); seen.add(fold(name)); }
    }
    return out;
}

// ---------------------------------------------------------------------------
// The routine.

/** Daytime where the group is: a greeting at 7 is early, one at 22 is late. */
export const FROM_HOUR = 9, UNTIL_HOUR = 20;

export type NameDayGroup = {
    chatId: string; name: string; language: string;
    /** Their local date and hour right now. */
    local: { year: number; month: number; day: number; hour: number };
    /** He is in "only when asked" there, or the group pushed back on a post of his. */
    quiet: boolean;
    noFilter: boolean; rules: string[];
};
export type NameDayDeps = {
    groups(now: Date): Promise<NameDayGroup[]>;
    /** Everyone he knows by name in that group. */
    members(chatId: string): Promise<string[]>;
    recent(chatId: string): Promise<{ from: string; text: string; at?: Date }[]>;
    /** True once per group per day, whoever asks first. */
    claim(chatId: string, day: string): Promise<boolean>;
    release(chatId: string): Promise<void>;
    write(x: { group: NameDayGroup; day: NameDay; celebrants: string[]; members: string[]; recent: { from: string; text: string; at?: Date }[] }): Promise<string>;
    /** A name in the note that isn't a member's, or null. */
    stranger(text: string, members: string[]): string | null;
    send(chatId: string, text: string): Promise<boolean>;
    log?(s: string): void;
};
export type NameDayOutcome = { group: string; chatId: string; saint: string; celebrants: string[]; outcome: string; text?: string };

/**
 * For every group where today is a big name day and someone celebrates: one
 * note. `dryRun` writes the notes and sends none (and uses up no group's turn).
 */
export async function runNameDays(deps: NameDayDeps, now: Date = new Date(), opts: { dryRun?: boolean } = {}): Promise<NameDayOutcome[]> {
    const log = deps.log || console.log;
    const out: NameDayOutcome[] = [];
    for (const g of await deps.groups(now)) {
        const day = nameDayOn(g.local);
        if (!day) continue;
        const members = await deps.members(g.chatId).catch(() => [] as string[]);
        const who = celebrants(members, day);
        if (!who.length) continue;
        const row: NameDayOutcome = { group: g.name, chatId: g.chatId, saint: day.saint, celebrants: who, outcome: "" };
        out.push(row);
        // A name day is a Romanian custom: in a group that speaks something
        // else it would need explaining, and a joke that needs explaining isn't one.
        if (g.language !== "Romanian") { row.outcome = `not a Romanian-speaking group (${g.language})`; continue; }
        if (g.quiet) { row.outcome = "the group asked him to keep quiet"; continue; }
        if (g.local.hour < FROM_HOUR || g.local.hour >= UNTIL_HOUR) { row.outcome = `not now (${g.local.hour}h there)`; continue; }
        const key = `${g.local.year}-${String(g.local.month).padStart(2, "0")}-${String(g.local.day).padStart(2, "0")}`;
        if (!opts.dryRun && !await deps.claim(g.chatId, key)) { row.outcome = "already wished today"; continue; }
        let sent = false;
        try {
            const text = String(await deps.write({ group: g, day, celebrants: who, members, recent: await deps.recent(g.chatId).catch(() => []) }) || "").trim();
            if (!text || /^\W*no answer\W*$/i.test(text)) { row.outcome = "nothing written (the room or its rules said no)"; continue; }
            const stranger = deps.stranger(text, members);
            if (stranger) { row.outcome = `not sent: it named "${stranger}", who isn't in the group`; continue; }
            row.text = text;
            if (opts.dryRun) { row.outcome = "dry run"; continue; }
            sent = await deps.send(g.chatId, text);
            row.outcome = sent ? "sent" : "could not be sent";
        } catch (e: any) {
            row.outcome = `failed: ${e?.message || e}`;
        } finally {
            // A turn that produced nothing is given back: the next run tries
            // again — except where the answer was a considered no.
            if (!opts.dryRun && !sent && !/^nothing written/.test(row.outcome)) await deps.release(g.chatId).catch(() => {});
        }
    }
    for (const r of out) log(`[name day] ${r.saint} in "${r.group}" (${r.celebrants.length} celebrating): ${r.outcome}${r.text ? ` — ${r.text}` : ""}`);
    return out;
}

export default { nameDayOn, orthodoxEaster, celebrants, runNameDays, FROM_HOUR, UNTIL_HOUR };
