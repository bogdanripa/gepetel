// One OpenAI budget for everything agents run: replays and one-off scripts.
//
// Real chats and calls live on the same prepaid balance. Replays ran it dry on
// 2026-12-06; they were then limited by a count of runs, and on 2026-12-27 two
// one-off model trials, which no limit covered, ran it dry again. So both now
// go through guarded(): it adds up what agents spent in the last 24 hours from
// `llmcalls` (every source but "relay"), refuses to start when that plus the
// plan passes BUDGET_USD, and looks again before every call.
//
// --i-know-it-costs (the owner's written yes) lifts the amount and nothing
// else: a run that can't be counted (no database on the production key, a
// model with no price) is refused with or without it.
import OpenAI from "openai";
import mongoose from "mongoose";
import usage from "./llmUsage.js";

/** What all agents together may spend in any 24 hours. */
export const BUDGET_USD = 2;
const WINDOW_MS = 24 * 3600_000;
/** How long a run holds the lock after its last call before another may take it over (a crashed one). */
const LOCK_MS = 30 * 60_000;
/** Calls in the air at once. A call's cost is known when it ends, so this is
 *  also how many can land after the budget is passed. */
export const AT_ONCE = 4;

/** The run may not start, or may not go on. */
export class Refused extends Error {}

type Env = Record<string, string | undefined>;
const testKey = (env: Env) => String(env.OPENAI_TEST_API_KEY || "").trim();
/** Agents' own key when there is one; the production key only when there isn't. */
export const agentKey = (env: Env = process.env) => testKey(env) || String(env.OPENAI_API_KEY || "").trim();
export const saidYes = () => process.argv.includes("--i-know-it-costs");
const usd = (x: number) => `$${x.toFixed(2)}`;

/** Why this plan may not start, or null. Pure. */
export function planGuard(o: { spent: number; plannedUsd: number; models: string[]; counted: boolean; ownKey: boolean; confirmed: boolean }): string | null {
    if (!Number.isFinite(o.plannedUsd) || o.plannedUsd <= 0) return "refused: say what the run is planned to cost, in dollars (plannedUsd).";
    if (!o.models.length) return "refused: name the models the run uses.";
    const unknown = o.models.filter(m => !usage.priced(m));
    if (unknown.length) return `refused: no price for ${unknown.join(", ")}, so its cost can't be counted. Add it to PRICES in src/llmUsage.ts first.`;
    if (!o.counted && !o.ownKey) return "refused: no database (GEPETEL_DATABASE_URL) to count the spending in, on the production key. Run it in the production container, or set OPENAI_TEST_API_KEY.";
    if (!o.confirmed && o.spent + o.plannedUsd > BUDGET_USD) return `refused: agents have spent ${usd(o.spent)} in the last 24 hours, and ${usd(o.plannedUsd)} more would pass the shared ${usd(BUDGET_USD)}. Narrow the run, wait, or ask the owner.`;
    return null;
}

/** What agents spent in the last 24 hours, from the rows. */
export async function agentSpending(now = new Date()): Promise<number> {
    // The raw collection: this is accounting, not anyone's data (wall.ts).
    const [r] = await mongoose.connection.db!.collection("llmcalls").aggregate([
        { $match: { at: { $gt: new Date(now.getTime() - WINDOW_MS) }, source: { $exists: true, $ne: "relay" } } },
        { $group: { _id: null, usd: { $sum: "$usd" } } },
    ]).toArray();
    return Number(r?.usd) || 0;
}

/** Connected (and whether we did it), or no database at all. */
async function connect(): Promise<{ counted: boolean; opened: boolean }> {
    if (mongoose.connection.readyState === 1) return { counted: true, opened: false };
    if (mongoose.connection.readyState === 2) { await mongoose.connection.asPromise(); return { counted: true, opened: false }; }
    const url = process.env["GEPETEL_DATABASE_URL"] || process.env["GEPETEL_DATABASE_URL1"] || "";
    if (!url) return { counted: false, opened: false };
    await mongoose.connect(url);
    return { counted: true, opened: true };
}

const locks = () => mongoose.connection.db!.collection<any>("replaybudget");

/** One agent run at a time, whatever it is. */
async function lock(me: string, name: string, plannedUsd: number): Promise<void> {
    const now = new Date();
    try {
        await locks().findOneAndUpdate({ _id: "lock", $or: [{ until: { $lt: now } }, { until: { $exists: false } }] },
            { $set: { until: new Date(now.getTime() + LOCK_MS), by: me, name, plannedUsd } }, { upsert: true });
    } catch (e: any) {
        if (e?.code !== 11000) throw e;
        const held = await locks().findOne({ _id: "lock" });
        throw new Refused(`refused: another agent run has the budget (${held?.name || held?.only || "a replay"}, until ${held?.until?.toISOString?.() ?? "?"} at the latest). Wait for it.`);
    }
}

export type Plan = {
    /** What /usage shows it as: "replay" or "script". */
    source?: "replay" | "script";
    /** What it is, e.g. "GEP-348 model trial". A script's calls are listed under it. */
    name: string;
    plannedUsd: number;
    /** Every model it will call. */
    models: string[];
    /** The owner said yes in writing. Default: --i-know-it-costs on the command line. */
    confirmed?: boolean;
};
export type Run = {
    /** A metered client on the right key. responses.create, images and transcriptions are counted. */
    client: OpenAI;
    /** Before anything recorded by hand (a Realtime or Live session): throws when the run must stop. */
    check: (model: string) => Promise<void>;
};

/**
 * Run fn inside the agents' budget. Every metered call it makes, on its own
 * client or on any other in the process (oai.ts), uses the agents' key, is
 * checked first and is never retried. Throws Refused when the run may not start,
 * and also when it was stopped partway, even if fn swallowed the error.
 */
export async function guarded<T>(plan: Plan, fn: (run: Run) => Promise<T>): Promise<T> {
    const { name, plannedUsd, models, source = "script", confirmed = saidYes() } = plan;
    const own = testKey(process.env), key = agentKey();
    if (!key) throw new Refused("refused: neither OPENAI_TEST_API_KEY nor OPENAI_API_KEY is set.");
    const me = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const before = usage.spent();
    const mine = () => usage.spent().usd - before.usd;
    let counted = false, opened = false, locked = false, stopped = "", start = 0;

    const total = async () => {
        if (!counted) return mine();
        await usage.flush();
        // The larger of the two: a row that failed to be written still counts.
        return Math.max(await agentSpending(), start + mine());
    };
    const stop = (why: string): never => { stopped ||= why; throw new Refused(stopped); };
    const check = async (model: string) => {
        if (stopped) stop(stopped);
        if (!usage.priced(model)) stop(`stopped: no price for ${model}, so its cost can't be counted. Add it to PRICES in src/llmUsage.ts first.`);
        if (usage.spent().unpriced > before.unpriced) stop("stopped: a call was billed for something with no price on the list (src/llmUsage.ts).");
        let spent: number;
        try {
            if (counted && !(await locks().updateOne({ _id: "lock", by: me }, { $set: { until: new Date(Date.now() + LOCK_MS) } })).matchedCount) stop("stopped: another agent run took over the budget.");
            spent = await total();
        } catch (e: any) {
            if (e instanceof Refused) throw e;
            return stop(`stopped: the spending can't be counted (${String(e?.message || e).slice(0, 120)}).`);
        }
        if (!confirmed && spent >= BUDGET_USD) stop(`stopped: agents have spent ${usd(spent)} in the last 24 hours, the shared limit is ${usd(BUDGET_USD)}.`);
    };

    let flying = 0;
    const waiting: (() => void)[] = [];
    const around = async <R>(model: string, call: () => Promise<R>): Promise<R> => {
        // A slot is handed straight to the next in line, so no newcomer slips in.
        if (flying >= AT_ONCE) await new Promise<void>(go => waiting.push(go)); else flying++;
        try {
            await check(model);
            return await call();
        } catch (e: any) {
            if (e?.status === 429) stopped ||= `stopped: OpenAI answered "${String(e?.message || e).slice(0, 120)}". Report it; don't run this again.`;
            throw e;
        } finally {
            const next = waiting.shift();
            if (next) next(); else flying--;
        }
    };

    const envKey = process.env.OPENAI_API_KEY;
    try {
        try {
            ({ counted, opened } = await connect());
            if (counted) { await lock(me, name, plannedUsd); locked = true; start = await agentSpending(); }
        } catch (e: any) {
            if (e instanceof Refused) throw e;
            throw new Refused(`refused: the spending can't be counted (${String(e?.message || e).slice(0, 120)}).`);
        }
        const refused = planGuard({ spent: start, plannedUsd, models, counted, ownKey: !!own, confirmed });
        if (refused) throw new Refused(refused);
        if (!counted) console.warn("no database: this run is not on /usage, and other runs' spending is not known");
        // For what reads the key itself (a raw fetch, a client built later).
        if (own) process.env.OPENAI_API_KEY = own;
        const client = usage.meter(new OpenAI({ apiKey: key, maxRetries: 0, ...(own ? { project: null } : {}) }));
        const work = () => usage.gated({ key: own, around }, () => fn({ client, check }));
        try {
            const result = await usage.from(source, () => source === "script" ? usage.at(`script:${name}`, work) : work());
            if (stopped) throw new Refused(stopped);
            return result;
        } finally {
            const s = usage.spent(), unpriced = s.unpriced - before.unpriced;
            const all = await total().catch(() => start + mine());
            console.log(`\n${name}: ${s.calls - before.calls} model call(s), $${mine().toFixed(4)}${unpriced ? ` (and ${unpriced} with no price on the list)` : ""}. Agents in the last 24 hours: ${usd(all)} of ${usd(BUDGET_USD)}.`);
        }
    } finally {
        if (own) { if (envKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = envKey; }
        if (locked) await locks().updateOne({ _id: "lock", by: me }, { $set: { until: new Date(0) } }).catch(() => {});
        // A connection left open would keep a finished script running.
        if (opened) await mongoose.disconnect().catch(() => {});
    }
}

export default { guarded, planGuard, agentSpending, agentKey, saidYes, Refused, BUDGET_USD, AT_ONCE };
