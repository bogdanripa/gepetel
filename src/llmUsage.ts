// What OpenAI costs us: every call, one row each, and the day's totals.
//
// The day-and-model totals were all there was until the balance ran out twice
// in ten days (2026-12-06, 2026-12-15) and "who used it?" had no answer: no
// chat on a row, nothing for images, voice notes, phone calls or replays, and
// a price for the group model that OpenAI had since raised. So now every call
// is a row in `llmcalls` — when, which API and model, what it was for, whose
// chat, the token counts exactly as the API returned them, and the dollars
// those come to on the price list below. A call that failed is a row too.
//
// Nothing here is ever awaited by a reply, and nothing here throws.
import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";
import outage from "./creditsOutage.js";
import modelAlert from "./modelAlert.js";
import { currentGroup } from "./wall.js";

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

/** What a call is billed for. Tokens, except `minutes` (billed by time) and `searches` (per call). */
export const ITEMS = [
    "text_in", "text_cached", "write_30m", "write_12h", "text_out",
    "audio_in", "audio_cached", "audio_out",
    "image_in", "image_cached", "image_out",
    "minutes", "searches",
] as const;
export type Item = typeof ITEMS[number];
export type Items = Partial<Record<Item, number>>;
type Rates = Items & { long?: Items };

/** The day the list below was read off OpenAI's pricing page. */
export const PRICED_ON = "2026-12-27";
/** More input than this in one request and the whole request is billed at the `long` rates. */
export const LONG_CONTEXT = 272_000;
/** One web search call, whatever the model; the pages it reads are input tokens. */
export const SEARCH_USD = 0.01;

/** Dollars per million tokens (per minute for `minutes`), standard tier. */
export const PRICES: Record<string, Rates> = {
    "gpt-6.2-sol": { text_in: 2, text_cached: 0.1, write_30m: 2.5, write_12h: 5, text_out: 10, long: { text_in: 4, text_cached: 0.2, write_30m: 5, write_12h: 10, text_out: 15 } },
    "gpt-6.1-terra": { text_in: 1, text_cached: 0.05, write_30m: 1.25, write_12h: 2.5, text_out: 5, long: { text_in: 2, text_cached: 0.1, write_30m: 2.5, write_12h: 5, text_out: 7.5 } },
    "gpt-6-luna": { text_in: 0.1, text_cached: 0.01, write_30m: 0.125, write_12h: 0.25, text_out: 0.5, long: { text_in: 0.2, text_cached: 0.02, write_30m: 0.25, write_12h: 0.5, text_out: 0.75 } },
    "gpt-5.6-sol": { text_in: 5, text_cached: 0.5, write_30m: 6.25, write_12h: 12.5, text_out: 30, long: { text_in: 10, text_cached: 1, write_30m: 12.5, write_12h: 25, text_out: 45 } },
    "gpt-5.6-terra": { text_in: 2, text_cached: 0.2, write_30m: 2.5, write_12h: 5, text_out: 12, long: { text_in: 4, text_cached: 0.4, write_30m: 5, write_12h: 10, text_out: 18 } },
    "gpt-5.6-luna": { text_in: 0.2, text_cached: 0.02, write_30m: 0.25, write_12h: 0.5, text_out: 1.2, long: { text_in: 0.4, text_cached: 0.04, write_30m: 0.5, write_12h: 1, text_out: 1.8 } },
    // No longer on the price list; the last rates it had.
    "gpt-5-nano": { text_in: 0.05, text_cached: 0.005, text_out: 0.4 },
    "gpt-image-2.6-flare": { text_in: 5, text_cached: 1.25, image_in: 8, image_cached: 2, image_out: 30 },
    // Not asked for since GEP-318; kept for the rows they left.
    "gpt-image-2": { text_in: 5, text_cached: 1.25, image_in: 8, image_cached: 2, image_out: 30 },
    "gpt-4o-transcribe": { audio_in: 6, text_in: 2.5, text_out: 10 },
    "gpt-transcribe": { minutes: 0.0045 },
    "gpt-realtime-2.1": { text_in: 4, text_cached: 0.4, text_out: 24, audio_in: 32, audio_cached: 0.4, audio_out: 64, image_in: 5, image_cached: 0.5 },
    "gpt-realtime-2.1-mini": { text_in: 0.6, text_cached: 0.06, text_out: 2.4, audio_in: 10, audio_cached: 0.3, audio_out: 20, image_in: 0.8, image_cached: 0.08 },
    // By the minute, and this is the rate while someone is talking; a minute
    // on standby is 0.02. We are not told the split, so a Live call is priced
    // as if all of it were active: never under what the bill will say.
    "gpt-live-1": { minutes: 0.05 },   // not asked for since GEP-356; kept for the rows it left
    "gpt-live-1.1": { minutes: 0.05 },
    "gpt-live-1.2": { minutes: 0.05 },   // audio only; 0.07 with video, which we don't send
};

/** Flex and batch are half the standard rate, fast (once "priority") twice it. */
const TIERS: Record<string, number> = { flex: 0.5, batch: 0.5, priority: 2, fast: 2 };

/** A dated snapshot is priced as its model: "gpt-5.6-sol-2026-10-01" → "gpt-5.6-sol". */
function ratesFor(model: string): Rates | null {
    const name = String(model || "");
    return PRICES[name] || PRICES[name.replace(/-\d{4}-\d{2}-\d{2}$/, "")] || null;
}

/** Is there a price for this model? */
export const priced = (model: string) => ratesFor(model) !== null;

/** What these items cost in dollars, or null when there is something in them we have no price for. */
export function usdOf(model: string, items: Items, tier = ""): number | null {
    const rates = ratesFor(model);
    const used = ITEMS.filter(k => (items[k] || 0) > 0);
    if (!used.length) return 0;
    if (!rates && used.some(k => k !== "searches")) return null;
    const input = (items.text_in || 0) + (items.text_cached || 0) + (items.write_30m || 0) + (items.write_12h || 0);
    const table = rates?.long && input > LONG_CONTEXT ? rates.long : rates || {};
    const factor = TIERS[String(tier || "").toLowerCase()] || 1;
    let usd = 0;
    for (const k of used) {
        if (k === "searches") { usd += (items[k] || 0) * SEARCH_USD; continue; }
        const rate = table[k];
        if (rate === undefined) return null;
        usd += k === "minutes" ? (items[k] || 0) * rate : ((items[k] || 0) * rate * factor) / 1e6;
    }
    return usd;
}

// ---------------------------------------------------------------------------
// Reading a usage block
// ---------------------------------------------------------------------------

const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const tidy = (items: Items): Items => Object.fromEntries(Object.entries(items).filter(([, v]) => (v || 0) > 0)) as Items;

/**
 * A Responses call. `cached_tokens` and `cache_write_tokens` are parts of
 * `input_tokens`, and reasoning is part of `output_tokens`: nothing is added
 * twice. A search is each web_search_call the model made.
 */
export function responseItems(res: any): Items {
    const u = res?.usage || {};
    const d = u.input_tokens_details || u.prompt_tokens_details || {};
    const input = n(u.input_tokens ?? u.prompt_tokens), cached = n(d.cached_tokens);
    const w = d.cache_write_tokens_details || {};
    const write12h = n(w.ttl_12h_tokens);
    // A write with no TTL given is the default one, the 30-minute cache.
    const write30m = Math.max(n(d.cache_write_tokens) - write12h, n(w.ttl_30m_tokens));
    // The fee is for a search; opening a page it found, or looking inside one, is not another.
    const searches = Array.isArray(res?.output) ? res.output.filter((i: any) => i?.type === "web_search_call" && (!i.action?.type || i.action.type === "search")).length : 0;
    return tidy({
        text_in: Math.max(0, input - cached - write30m - write12h), text_cached: cached, write_30m: write30m, write_12h: write12h,
        text_out: n(u.output_tokens ?? u.completion_tokens), searches,
    });
}

/** An image made or edited: text and image tokens in, image tokens out. */
export function imageItems(res: any): Items {
    const u = res?.usage || {};
    const d = u.input_tokens_details || {};
    const input = n(u.input_tokens), image = n(d.image_tokens);
    return tidy({ text_in: d.text_tokens !== undefined ? n(d.text_tokens) : Math.max(0, input - image), image_in: image, image_out: n(u.output_tokens) });
}

/** Audio tokens in a second of what was heard: one per 100 ms. */
const AUDIO_TOKENS_PER_S = 10;

/**
 * A transcription: seconds when the API says seconds, tokens otherwise. A
 * model billed by the minute can still answer in tokens; `byMinute` turns the
 * audio tokens back into the time they stand for.
 */
export function transcriptionItems(res: any, byMinute = false): Items {
    const u = res?.usage || {};
    if (u.type === "duration" || (u.seconds !== undefined && u.input_tokens === undefined)) return tidy({ minutes: n(u.seconds) / 60 });
    const d = u.input_token_details || u.input_tokens_details || {};
    const input = n(u.input_tokens), audio = n(d.audio_tokens);
    if (byMinute) return tidy({ minutes: (audio || input) / AUDIO_TOKENS_PER_S / 60 });
    return tidy({ audio_in: audio, text_in: d.text_tokens !== undefined ? n(d.text_tokens) : Math.max(0, input - audio), text_out: n(u.output_tokens) });
}
/** Is this model billed by the minute? */
export const byMinute = (model: string) => ratesFor(model)?.minutes !== undefined;

/** One response of a phone call (response.done): text, audio and image, cached or not. */
export function realtimeItems(usage: any): Items {
    const u = usage || {};
    const i = u.input_token_details || {}, c = i.cached_tokens_details || {}, o = u.output_token_details || {};
    const cachedText = n(c.text_tokens), cachedAudio = n(c.audio_tokens), cachedImage = n(c.image_tokens);
    // Cached tokens with no breakdown are counted as text: the dearer of the two cached rates.
    const loose = Math.max(0, n(i.cached_tokens) - cachedText - cachedAudio - cachedImage);
    return tidy({
        text_in: Math.max(0, n(i.text_tokens) - cachedText - loose), text_cached: cachedText + loose,
        audio_in: Math.max(0, n(i.audio_tokens) - cachedAudio), audio_cached: cachedAudio,
        image_in: Math.max(0, n(i.image_tokens) - cachedImage), image_cached: cachedImage,
        text_out: n(o.text_tokens), audio_out: n(o.audio_tokens),
    });
}

// ---------------------------------------------------------------------------
// What a call was for, and whose it was
// ---------------------------------------------------------------------------

/** What an agent's run puts in front of every call (agentBudget.ts). `key`: its own OpenAI key, "" when it has none. */
export type Gate = { key: string; around: <T>(model: string, call: () => Promise<T>) => Promise<T> };
type Scope = { chatId?: string; site?: string; source?: string; gate?: Gate };
const scope = new AsyncLocalStorage<Scope>();

/** Run fn with every call it makes, and everything it starts, counted on this chat. */
export function inChat<T>(chatId: string, fn: () => T): T {
    return scope.run({ ...scope.getStore(), chatId: String(chatId || "") }, fn);
}
/** Run fn with its calls named `site`, when the stack would not say it (a call made after a wait). */
export function at<T>(site: string, fn: () => T): T {
    return scope.run({ ...scope.getStore(), site }, fn);
}
/** Run fn with every metered call it makes going through this gate, whichever client makes it. */
export function gated<T>(gate: Gate, fn: () => T): T {
    return scope.run({ ...scope.getStore(), gate }, fn);
}
/** Request options under a gate: no retries, and the agents' own key when there is one. The production
 *  project is left out with it, because a key and a project that don't match are refused. */
const gatedOptions = (gate: Gate, options: any = {}) => ({
    ...options, maxRetries: 0,
    ...(gate.key ? { headers: { ...options?.headers, Authorization: `Bearer ${gate.key}`, "OpenAI-Project": null } } : {}),
});
/** Run fn with its calls marked as coming from somewhere other than the relay ("replay", "script"). */
export function from<T>(source: string, fn: () => T): T {
    return scope.run({ ...scope.getStore(), source }, fn);
}

// The plumbing every call goes through: never what a call was "for".
const PLUMBING_FILE = /(^|\/)(llmUsage|creditsOutage|toolLoop|mcpHealth|promptShape|steps)\.[cm]?js$/;
const PLUMBING_NAME = /^(create|createFor|createWithSteps|plainCreate|streamed|rawCreate|run|runMicrotasks|processTicksAndRejections)$/;

/** "oai:generateReply" from a stack: the first function of ours that isn't plumbing. */
export function siteFrom(stack: string): string {
    for (const line of String(stack || "").split("\n").slice(1)) {
        const hit = /^\s*at (?:async )?(?:(.+?) \()?(?:file:\/\/)?([^()]+?):\d+:\d+\)?$/.exec(line);
        if (!hit) continue;
        const [, fn = "", file] = hit;
        if (/node_modules\/|^node:/.test(file) || PLUMBING_FILE.test(file)) continue;
        // "Object.generateReply", "client.responses.create", "new Foo", "x [as y]": the function's own name.
        const name = fn.replace(/ \[as .*\]$/, "").replace(/^new /, "").split(".").pop()!.replace(/^<anonymous>$/, "");
        if (!name || PLUMBING_NAME.test(name)) continue;
        return `${file.split("/").pop()!.replace(/\.[cm]?js$/, "")}:${name}`;
    }
    return "";
}

/** Where this call is being made from, read now: after an await the stack no longer says. */
export function here(): Scope {
    const store = scope.getStore() || {};
    let site = store.site || "";
    if (!site) {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 30;
        try { site = siteFrom(new Error().stack || ""); } finally { Error.stackTraceLimit = limit; }
    }
    return { chatId: store.chatId || currentGroup() || "", site, source: store.source || "relay" };
}

// ---------------------------------------------------------------------------
// The records
// ---------------------------------------------------------------------------

const usageSchema = new mongoose.Schema({
    day: { type: String, required: true },      // YYYY-MM-DD, UTC
    model: { type: String, required: true },
    calls: { type: Number, default: 0 },
    input: { type: Number, default: 0 },
    cached: { type: Number, default: 0 },
    output: { type: Number, default: 0 },
    usd: { type: Number, default: 0 },          // since 2026-12-17; rows before it have none
    at: { type: Date, default: Date.now },
});
usageSchema.index({ day: 1, model: 1 }, { unique: true });
usageSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });
export const LlmUsage = mongoose.models.LlmUsage || mongoose.model("LlmUsage", usageSchema);

const callSchema = new mongoose.Schema({
    at: { type: Date, default: Date.now },
    api: { type: String, default: "responses" },   // responses | image | transcription | realtime | live
    model: { type: String, default: "" },
    site: { type: String, default: "" },           // what it was for: "oai:generateReply"
    chatId: { type: String, default: "" },         // whose turn it was; "" for the relay's own work
    source: { type: String, default: "relay" },    // relay | replay | script
    ok: { type: Boolean, default: true },
    error: { type: String, default: "" },
    items: { type: Object, default: {} },          // what was billed, by kind (ITEMS)
    input: { type: Number, default: 0 },           // tokens in, all of them, cached or not
    output: { type: Number, default: 0 },          // tokens out, reasoning included
    reasoning: { type: Number, default: 0 },
    usd: { type: Number, default: 0 },
    unpriced: { type: Boolean, default: false },   // a model or an item with no price above: usd is 0, and wrong
    tier: { type: String, default: "" },
    ms: { type: Number, default: 0 },
    ref: { type: String, default: "" },            // the response or call id at OpenAI
}, { minimize: false });
callSchema.index({ at: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });
callSchema.index({ chatId: 1, at: 1 });
export const LlmCall = mongoose.models.LlmCall || mongoose.model("LlmCall", callSchema);

export type Call = {
    at: Date; api: string; model: string; site: string; chatId: string; source: string; ok: boolean; error: string;
    items: Items; input: number; output: number; reasoning: number; usd: number; unpriced: boolean; tier: string; ms: number; ref: string;
};
type Facts = { api?: string; site?: string; chatId?: string; source?: string; ms?: number; ref?: string; tier?: string; reasoning?: number; error?: string; at?: Date; callStart?: boolean; event?: boolean };

const INPUTS: Item[] = ["text_in", "text_cached", "write_30m", "write_12h", "audio_in", "audio_cached", "image_in", "image_cached"];
const OUTPUTS: Item[] = ["text_out", "audio_out", "image_out"];
const sum = (items: Items, keys: Item[]) => keys.reduce((a, k) => a + (items[k] || 0), 0);

/** The row for one call. Pure: what is written is exactly this. */
export function callOf(model: string, items: Items, f: Facts = {}): Call {
    const usd = f.error ? 0 : usdOf(model, items, f.tier);
    return {
        at: f.at || new Date(), api: f.api || "responses", model: String(model || "?"), site: f.site || "", chatId: f.chatId || "", source: f.source || "relay",
        ok: !f.error, error: String(f.error || "").slice(0, 200),
        items, input: sum(items, INPUTS), output: sum(items, OUTPUTS), reasoning: f.reasoning || 0,
        usd: usd ?? 0, unpriced: usd === null, tier: f.tier || "", ms: f.ms || 0, ref: f.ref || "",
    };
}

// What this process has spent since it started: a replay says it when it ends.
const tally = { calls: 0, usd: 0, unpriced: 0 };
export function spent(): { calls: number; usd: number; unpriced: number } { return { ...tally }; }

// Rows on their way to the database. Nothing waits for them, except a process about to exit.
const pending = new Set<Promise<unknown>>();
const keep = (p: Promise<unknown>) => { pending.add(p); void p.finally(() => pending.delete(p)); };
/** Every row written so far is in the database (or has failed to be). For a script that exits when done. */
export async function flush(): Promise<void> { await Promise.allSettled([...pending]); }

/** Write one call down: the log line, the row, the day's totals. Never throws. */
export function write(call: Call): void {
    try {
        tally.calls++; tally.usd += call.usd; if (call.unpriced) tally.unpriced++;
        const cached = (call.items.text_cached || 0) + (call.items.audio_cached || 0) + (call.items.image_cached || 0);
        const pct = call.input ? Math.round((100 * cached) / call.input) : 0;
        // A replay prints its own report; a line per call would bury it.
        if (call.source !== "replay") console.log(call.ok
            ? `[usage] ${call.api} model=${call.model} in=${call.input} cached=${cached} (${pct}%) out=${call.output}${call.items.searches ? ` searches=${call.items.searches}` : ""}${call.items.minutes ? ` minutes=${call.items.minutes.toFixed(2)}` : ""} ${call.unpriced ? "usd=? (no price for it)" : `usd=${call.usd.toFixed(5)}`} for=${call.site || "?"}`
            : `[usage] ${call.api} model=${call.model} failed (${call.error}) for=${call.site || "?"}`);
        if (mongoose.connection.readyState !== 1) return;
        keep(LlmCall.create(call).catch(() => {}));
        if (!call.ok) return;
        keep(LlmUsage.updateOne({ day: call.at.toISOString().slice(0, 10), model: call.model },
            { $inc: { calls: 1, input: call.input, cached, output: call.output, usd: call.usd }, $set: { at: call.at } },
            { upsert: true }).catch(() => {}));
    } catch { /* never let counting break a reply */ }
}

const errorOf = (e: any) => [e?.status, e?.code || e?.type, e?.status ? "" : e?.message].filter(Boolean).join(" ") || "error";

/** A failed call also feeds the retired-model alert (GEP-309), which needs the error itself, not errorOf(). */
const noteFailure = (model: string, e: any, f: Facts) => keep(modelAlert.failure(model, e, f));

/** Count one finished Responses call (a streamed one is counted by whoever read the stream). */
export function record(model: string, res: any, f: Facts = {}): void {
    try {
        write(callOf(model, responseItems(res), {
            ...here(), ...f, ref: f.ref || String(res?.id || ""), tier: f.tier ?? String(res?.service_tier || "").replace(/^(default|auto)$/, ""),
            reasoning: n(res?.usage?.output_tokens_details?.reasoning_tokens),
        }));
    } catch { /* counting only */ }
}
/** Count a call that came back as an error: free, and worth seeing. */
export function failed(model: string, e: any, f: Facts = {}): void {
    try {
        const facts = { ...here(), ...f };
        write(callOf(model, {}, { ...facts, error: errorOf(e) }));
        noteFailure(model, e, facts);
    } catch { /* counting only */ }
}
/** Count one response of a phone call, or one stretch of it heard and written down. */
export function recordRealtime(model: string, usage: any, f: Facts = {}): void {
    try { write(callOf(model, realtimeItems(usage), { ...here(), api: "realtime", ...f })); } catch { /* counting only */ }
}
/** Count what a phone call's caller said, written down (billed apart from the call itself). */
export function recordTranscription(model: string, ev: any, f: Facts = {}): void {
    try { if (ev?.usage) write(callOf(model, transcriptionItems(ev, byMinute(model)), { ...here(), api: "transcription", ...f })); } catch { /* counting only */ }
}
/** Count something billed by the minute: a Live call. */
export function recordMinutes(model: string, seconds: number, f: Facts = {}): void {
    try { write(callOf(model, tidy({ minutes: Math.max(0, seconds) / 60 }), { ...here(), api: "live", ...f })); } catch { /* counting only */ }
}

/** fn, counted: `items` reads what it returned. The site is read before the call, not after. */
function counted(api: string, modelOf: (req: any) => string, items: (res: any, model: string) => Items, raw: (...a: any[]) => any) {
    const send = (req: any, ...rest: any[]) => {
        const where = here(), started = Date.now(), model = modelOf(req);
        if (req?.stream) {
            // Not counted here, but one refused before it starts still names its model.
            const stream = raw(req, ...rest);
            void Promise.resolve(stream).catch((e: any) => noteFailure(model, e, { ...where, api }));
            return stream;
        }
        return Promise.resolve().then(() => raw(req, ...rest)).then(
            (res: any) => {
                try {
                    write(callOf(model, items(res, model), {
                        ...where, api, ms: Date.now() - started, ref: String(res?.id || ""),
                        tier: String(res?.service_tier || "").replace(/^(default|auto)$/, ""), reasoning: n(res?.usage?.output_tokens_details?.reasoning_tokens),
                    }));
                } catch { /* counting only */ }
                return res;
            },
            (e: any) => {
                try {
                    write(callOf(model, {}, { ...where, api, ms: Date.now() - started, error: errorOf(e) }));
                    noteFailure(model, e, { ...where, api });
                } catch { /* counting only */ }
                throw e;
            });
    };
    return (req: any, ...rest: any[]) => {
        const gate = scope.getStore()?.gate;
        if (!gate) return send(req, ...rest);
        // Named now: behind the gate's wait the stack no longer says.
        const site = here().site || "";
        return gate.around(modelOf(req), () => at(site, () => send(req, gatedOptions(gate, rest[0]), ...rest.slice(1))));
    };
}

/**
 * Wrap a client so that every call it makes is counted: replies, pictures
 * made or edited, voice notes written down. A streamed reply is passed
 * through untouched — record() it when the stream ends.
 */
export function meter<T extends { responses: { create: any } }>(client: T): T {
    const c: any = client;
    const model = (req: any) => String(req?.model || "?");
    // Failures and successes also feed the out-of-credits alert (GEP-271).
    // Not calls on the agents' own key: its balance is not the one real chats use.
    const create = c.responses.create.bind(c.responses), watched = outage.watch(create);
    c.responses.create = counted("responses", model, responseItems, (...a: any[]) => (scope.getStore()?.gate?.key ? create : watched)(...a));
    if (c.images?.generate) c.images.generate = counted("image", model, imageItems, c.images.generate.bind(c.images));
    if (c.images?.edit) c.images.edit = counted("image", model, imageItems, c.images.edit.bind(c.images));
    if (c.audio?.transcriptions?.create) c.audio.transcriptions.create = counted("transcription", model, (res, name) => transcriptionItems(res, byMinute(name)), c.audio.transcriptions.create.bind(c.audio.transcriptions));
    return client;
}

export default {
    meter, record, failed, recordRealtime, recordTranscription, recordMinutes, byMinute, write, flush, callOf, usdOf, priced, spent, here, siteFrom, inChat, at, from, gated,
    responseItems, imageItems, transcriptionItems, realtimeItems, PRICES, PRICED_ON, LONG_CONTEXT, SEARCH_USD, ITEMS, LlmUsage, LlmCall,
};
