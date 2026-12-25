// Public holidays of a country, for the dates a recurring post leaves out
// (GEP-325, point 8). Worked out from web pages, some were missed (GEP-331).
//
// Only a lookup: nothing is stored, applied by itself or renewed. The dates are
// `date-holidays`' own (a new version when a country changes its holidays); no
// network. The library is loaded on first use: it takes about 30 MB of memory,
// and most containers never need it.
import type HolidaysClass from "date-holidays";
import u from "./util.js";

const DAY_MS = 86_400_000;
const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WORKDAYS = [1, 2, 3, 4, 5];
/** How far ahead a start date may be: laws change, so later lists would be guesses. */
const MAX_YEARS_AHEAD = 5;

const utc = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`);
const plusDays = (ymd: string, n: number) => new Date(utc(ymd) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (ymd: string) => new Date(utc(ymd)).getUTCDay();

/** The same date a year later; 29 February ends on the 28th. */
function yearLater(ymd: string): string {
    const next = `${Number(ymd.slice(0, 4)) + 1}${ymd.slice(4)}`;
    return u.isValidLocalDate(next) ? next : `${next.slice(0, 4)}-02-28`;
}

/** The whole local days an entry covers. One entry can be several days ("1 January"
 *  in Romania is the 1st and the 2nd) or part of one (from noon on Christmas Eve):
 *  a part isn't a day off, so it doesn't count. */
export function daysCovered(h: { date: string; start: Date; end: Date }): string[] {
    const first = h.date.slice(0, 10), from = Number(h.date.slice(11, 13)) || 0;
    // An hour of slack: the day the clocks go forward has 23.
    const until = from + (h.end.getTime() - h.start.getTime()) / 3_600_000 + 1;
    const out: string[] = [];
    for (let i = from ? 1 : 0; (i + 1) * 24 <= until; i++) out.push(plusDays(first, i));
    return out;
}

type Found = { name: string; note?: string };

export type HolidayList = {
    country: string; from: string; covers_until: string; on: string[];
    holidays: { date: string; weekday: string; name: string; about?: string }[];
    regional_may_be_missing?: true;
    note: string;
};

/**
 * The national public holidays in the 12 months from `start_date` (today, in that
 * country, by default) that fall on `days_of_week` (Monday to Friday by default).
 * Anything unusable is an `error`, never an empty list.
 */
export async function publicHolidays(args: { country?: unknown; start_date?: unknown; days_of_week?: unknown }, now: Date = new Date()): Promise<HolidayList | { error: string }> {
    const asked = String(args.country ?? "").trim().toUpperCase();
    const country = asked === "UK" ? "GB" : asked;
    const Holidays: typeof HolidaysClass = (await import("date-holidays")).default;
    // The library answers an unknown code with an empty list.
    const names = new Holidays().getCountries() as Record<string, string>;
    if (!Object.keys(names).includes(country)) {
        return { error: `No holidays are known here for the country "${asked}". It takes a two-letter code (RO, GB, DE). If the code is right, look the dates up on the web instead.` };
    }

    const national = new Holidays(country);
    const today = u.localParts(now, national.getTimezones()?.[0] || "UTC").ymd;
    const from = String(args.start_date ?? "").trim() || today;
    if (!u.isValidLocalDate(from)) return { error: `"${from}" is not a real date: start_date is a calendar date as YYYY-MM-DD.` };
    if (from < today || Number(from.slice(0, 4)) > Number(today.slice(0, 4)) + MAX_YEARS_AHEAD) {
        return { error: `start_date must be from today (${today}) to ${MAX_YEARS_AHEAD} years ahead.` };
    }
    const until = yearLater(from);

    let days = WORKDAYS;
    if (Array.isArray(args.days_of_week) ? args.days_of_week.length : args.days_of_week != null) {
        try { days = u.normalizeDaysOfWeek(args.days_of_week); } catch (e: any) { return { error: String(e?.message || e) }; }
    }

    // One year back too: an entry of several days can start before `from`'s year does.
    const years: number[] = [];
    for (let y = Number(from.slice(0, 4)) - 1; y <= Number(until.slice(0, 4)); y++) years.push(y);
    const read = (h: InstanceType<typeof HolidaysClass>): Map<string, Found[]> => {
        const out = new Map<string, Found[]>();
        for (const x of years.flatMap(y => h.getHolidays(y))) {
            if (x.type !== "public") continue;
            const note = (x as { note?: string }).note;   // "only for women", "tentative"; missing from its typings
            for (const d of daysCovered(x)) {
                if (d < from || d > until) continue;
                const known = out.get(d) || [];
                if (!known.some(k => k.name === x.name)) known.push({ name: x.name, ...(note ? { note } : {}) });
                out.set(d, known);
            }
        }
        return out;
    };

    const all = read(national);
    // Has any state or region a day off the national list doesn't? Stops at the first.
    const regional = Object.keys(national.getStates(country) || {}).some(s =>
        [undefined, ...Object.keys(national.getRegions(country, s) || {})].some(r =>
            [...read(r ? new Holidays(country, s, r) : new Holidays(country, s)).keys()].some(d => !all.has(d))));

    const holidays = [...all].filter(([d]) => days.includes(weekdayOf(d))).sort(([a], [b]) => a < b ? -1 : 1).map(([date, found]) => {
        const about = found.map(f => f.note).filter(Boolean).join("; ");
        return { date, weekday: WEEKDAY[weekdayOf(date)], name: found.map(f => f.name).join(" / "), ...(about ? { about } : {}) };
    });
    return {
        country: names[country], from, covers_until: until, on: days.map(d => WEEKDAY[d]), holidays,
        ...(regional ? { regional_may_be_missing: true as const } : {}),
        note: "Use every date here that the post would fall on: leave none out, add none. In your reply name each one, and say the list goes up to covers_until (day, month, year)."
            + (regional ? " These are the national holidays only: say in a few words that regional ones may be missing." : ""),
    };
}

export default { publicHolidays, daysCovered };
