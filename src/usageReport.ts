// "Who used it?" — the answer, from the per-call rows (llmUsage.ts).
//
// The page behind the admin password (/usage, /usage.json): what OpenAI has
// cost over the last days, by day, by model, by what the call was for and by
// chat, and the latest calls one by one. The dollars are the token counts the
// API returned, on the price list in llmUsage.ts — OpenAI's own invoice is the
// last word, and the page says which day the list was read.
import mongoose from "mongoose";
import { LlmCall, PRICED_ON } from "./llmUsage.js";

export type Line = { key: string; calls: number; usd: number; input: number; output: number; failed: number; unpriced: number };
export type Report = {
    since: string; until: string; days: number; pricedOn: string;
    /** What one answer costs, day by day: every call made to write it (its
     *  later rounds too) over the messages answered, a decision to stay quiet
     *  included. Calls to small checks around it are not in it. */
    perReply?: { day: string; kind: "group" | "private"; replies: number; usd: number; each: number }[];
    total: Line; byDay: Line[]; byModel: Line[]; bySite: Line[]; byChat: Line[]; bySource: Line[];
    recent: { at: string; api: string; model: string; site: string; chatId: string; source: string; ok: boolean; error: string; input: number; output: number; usd: number; unpriced: boolean; items: Record<string, number> }[];
};

const GROUPED = {
    calls: { $sum: 1 }, usd: { $sum: "$usd" }, input: { $sum: "$input" }, output: { $sum: "$output" },
    failed: { $sum: { $cond: ["$ok", 0, 1] } }, unpriced: { $sum: { $cond: ["$unpriced", 1, 0] } },
};
const line = (r: any): Line => ({ key: String(r._id ?? ""), calls: r.calls || 0, usd: r.usd || 0, input: r.input || 0, output: r.output || 0, failed: r.failed || 0, unpriced: r.unpriced || 0 });

/** The calls that write an answer, and the log entries that say one was written. */
const WRITES: Record<string, "group" | "private"> = { "oai:groupReplyBehindWall": "group", "oai:generateReply": "private" };
async function repliesByDay(since: Date, now: Date): Promise<NonNullable<Report["perReply"]>> {
    const day = (field: string) => ({ $dateToString: { date: field, format: "%Y-%m-%d" } });
    const [spent, answered] = await Promise.all([
        LlmCall.aggregate([{ $match: { at: { $gte: since, $lte: now }, source: "relay", site: { $in: Object.keys(WRITES) } } }, { $group: { _id: { day: day("$at"), site: "$site" }, usd: { $sum: "$usd" } } }]),
        // Interactions are kept 14 days: an older day has no count, and is left out.
        mongoose.connection.collection("interactions").aggregate([
            { $match: { createdAt: { $gte: since, $lte: now }, action: { $in: ["replied", "silent:no-answer"] }, author: { $nin: ["", "(api)"] } } },
            { $group: { _id: { day: day("$createdAt"), group: "$isGroup" }, n: { $sum: 1 } } },
        ]).toArray(),
    ]);
    const counts = new Map(answered.map((a: any) => [`${a._id.day} ${a._id.group ? "group" : "private"}`, a.n as number]));
    return spent.map((s: any) => {
        const kind = WRITES[s._id.site], replies = counts.get(`${s._id.day} ${kind}`) || 0;
        return { day: s._id.day as string, kind, replies, usd: s.usd as number, each: replies ? s.usd / replies : 0 };
    }).filter(r => r.replies).sort((a, b) => b.day.localeCompare(a.day) || a.kind.localeCompare(b.kind));
}

/** The last `days` days (UTC days, today included), up to `now`. */
export async function report(days = 7, now = new Date()): Promise<Report> {
    const span = Math.max(1, Math.min(180, Math.floor(Number(days)) || 7));
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (span - 1)));
    const match = { $match: { at: { $gte: since, $lte: now } } };
    const by = async (id: any, sort: any, limit = 200) => (await LlmCall.aggregate([match, { $group: { _id: id, ...GROUPED } }, { $sort: sort }, { $limit: limit }])).map(line);
    const [total, byDay, byModel, bySite, byChat, bySource, recent] = await Promise.all([
        by(null, { _id: 1 }),
        by({ $dateToString: { date: "$at", format: "%Y-%m-%d" } }, { _id: -1 }),
        by({ $concat: ["$api", " · ", "$model"] }, { usd: -1 }),
        by("$site", { usd: -1 }, 60),
        by("$chatId", { usd: -1 }, 60),
        by("$source", { usd: -1 }),
        LlmCall.find({ at: { $gte: since, $lte: now } }).sort({ at: -1 }).limit(200).lean(),
    ]);
    const perReply = await repliesByDay(since, now);
    return {
        perReply,
        since: since.toISOString(), until: now.toISOString(), days: span, pricedOn: PRICED_ON,
        total: total[0] || line({}), byDay, byModel, bySite, byChat, bySource,
        recent: (recent as any[]).map(r => ({
            at: new Date(r.at).toISOString(), api: r.api, model: r.model, site: r.site || "", chatId: r.chatId || "", source: r.source || "relay",
            ok: r.ok !== false, error: r.error || "", input: r.input || 0, output: r.output || 0, usd: r.usd || 0, unpriced: !!r.unpriced, items: r.items || {},
        })),
    };
}

const esc = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Cents matter on a row, not on a total: "$0.0042", "$3.18". */
export const money = (usd: number) => `$${usd >= 1 ? usd.toFixed(2) : usd >= 0.01 ? usd.toFixed(3) : usd.toFixed(4)}`;
const count = (x: number) => Math.round(x).toLocaleString("en-US");

function table(title: string, head: string, rows: Line[], name: (key: string) => string = k => k || "—"): string {
    if (!rows.length) return "";
    const body = rows.map(r => `<tr><td>${esc(name(r.key))}</td><td class="n">${count(r.calls)}</td><td class="n">${count(r.input)}</td><td class="n">${count(r.output)}</td><td class="n"><b>${money(r.usd)}</b></td><td class="n q">${r.failed ? `${r.failed} failed` : ""}${r.failed && r.unpriced ? ", " : ""}${r.unpriced ? `${r.unpriced} unpriced` : ""}</td></tr>`).join("");
    return `<h2>${esc(title)}</h2><table><tr><th>${esc(head)}</th><th class="n">calls</th><th class="n">tokens in</th><th class="n">tokens out</th><th class="n">cost</th><th></th></tr>${body}</table>`;
}

/** The page. `names` turns a chat id into who it is ("" → the relay's own work). */
export function render(r: Report, names: Record<string, string> = {}): string {
    const who = (id: string) => (id ? names[id] || `…${id.split("@")[0].slice(-4)}` : "(nobody's turn: the relay's own work)");
    const recent = r.recent.map(c => `<tr><td class="q">${esc(c.at.slice(5, 19).replace("T", " "))}</td><td>${esc(c.api)}<br><span class="q">${esc(c.model)}</span></td><td>${esc(c.site || "—")}${c.source !== "relay" ? ` <span class="q">(${esc(c.source)})</span>` : ""}</td><td>${esc(c.chatId ? who(c.chatId) : "—")}</td><td class="n">${count(c.input)}</td><td class="n">${count(c.output)}</td><td class="n">${c.ok ? (c.unpriced ? "?" : money(c.usd)) : `<span class="bad">${esc(c.error || "failed")}</span>`}</td><td class="q">${esc(Object.entries(c.items).map(([k, v]) => `${k} ${k === "minutes" ? Number(v).toFixed(2) : count(Number(v))}`).join(", "))}</td></tr>`).join("");
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>What OpenAI costs</title>
<style>body{font-family:system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#222}h2{font-size:1.05rem;margin:1.6rem 0 .4rem}table{border-collapse:collapse;width:100%;font-size:.9em}td,th{padding:.3rem .6rem .3rem 0;border-top:1px solid #eee;text-align:left;vertical-align:top}th{border-top:0;color:#888;font-weight:500}.n{text-align:right;white-space:nowrap}.q{color:#888;font-size:.85em}.bad{color:#b00}a{color:#0a58ca;text-decoration:none}</style></head><body>
<h1 style="font-size:1.3rem">What OpenAI costs</h1>
<p>Last ${r.days} day(s), UTC: <b>${money(r.total.usd)}</b> over ${count(r.total.calls)} calls${r.total.failed ? `, ${r.total.failed} of them failed` : ""}.
${[1, 7, 30].map(d => `<a href="?days=${d}">${d}d</a>`).join(" · ")} · <a href="usage.json?days=${r.days}">json</a></p>
<p class="q">Token counts are the ones the API returned for each call; dollars are those counts on OpenAI's price list as read on ${esc(r.pricedOn)}.${r.total.unpriced ? ` <span class="bad">${r.total.unpriced} call(s) used something with no price on the list and are counted as $0.</span>` : ""} A Live call is priced as all active time.</p>
${r.perReply?.length ? `<h2>Cost of one reply</h2><table><tr><th>day</th><th>chat</th><th class="n">replies</th><th class="n">cost</th><th class="n">each</th></tr>${r.perReply.map(x => `<tr><td>${esc(x.day)}</td><td>${x.kind}</td><td class="n">${count(x.replies)}</td><td class="n">${money(x.usd)}</td><td class="n"><b>${money(x.each)}</b></td></tr>`).join("")}</table>` : ""}
${table("By day", "day", r.byDay)}
${table("By model", "api · model", r.byModel)}
${table("By what it was for", "module:function", r.bySite)}
${table("By chat", "chat", r.byChat, who)}
${r.bySource.length > 1 ? table("By source", "source", r.bySource) : ""}
<h2>Latest calls</h2>
<table><tr><th>when (UTC)</th><th>api</th><th>for</th><th>chat</th><th class="n">in</th><th class="n">out</th><th class="n">cost</th><th>billed as</th></tr>${recent}</table>
</body></html>`;
}

export default { report, render, money };
