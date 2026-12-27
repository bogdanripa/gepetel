// GEP-309: Telegram the owner when OpenAI no longer has a model we ask for.
//
// On 2026-12-11 OpenAI shut down a small model we used, and every call to it
// failed, 96 of 96, without anyone noticing: its callers all treat a failure as
// a harmless "no". So the first failed call for a retired (or mistyped) model
// says so.
//
// One message per model, ever. The claim is a document per model in Mongo, so
// two calls failing at once, or a restart, don't send a second one. A message
// Telegram didn't take gives the claim back, and the next failure tries again.
//
// llmUsage.ts calls this wherever it records a failed call, which covers every
// kind of call it counts. Like creditsOutage.ts, nothing here may throw into a
// call or hold one up; with Mongo down the alert waits for the next failure.
import mongoose from "mongoose";
import { fmtWhen } from "./creditsOutage.js";
import tg from "./telegram.js";

/** A claim this old with nothing sent belongs to a process that died in between (a deploy): it's free again. */
export const CLAIM_MS = 5 * 60 * 1000;
const MAX_ERROR = 500;

const alertSchema = new mongoose.Schema({
    _id: { type: String },                         // the model
    claimedAt: { type: Date, default: null },      // somebody is sending it, since then
    sentAt: { type: Date, default: null },         // Telegram took it: never again
    site: { type: String, default: "" },
    error: { type: String, default: "" },
}, { versionKey: false });
export const ModelAlert = mongoose.models.ModelAlert || mongoose.model("ModelAlert", alertSchema);

/** `callStart`: OpenAI refused to start a phone call (GEP-317).
 *  `event`: the error came in an event during a call, not as an HTTP answer (GEP-318). */
export type Failure = { api?: string; site?: string; source?: string; callStart?: boolean; event?: boolean };

const textOf = (e: any) => String(e?.message || e?.error?.message || "");

// "The model x has been deprecated", "The model `x` does not exist or
// you do not have access to it". "model" has to be a word of its own, so a
// missing file called model.csv isn't one.
const GONE = /\bmodel:?\s.{0,200}?\b(deprecated|retired|discontinued|decommissioned|shut ?down|removed|no longer (available|supported|exists)|does(n['’]t| not) exist|not found)\b/is;

/** Did this call fail because its model doesn't exist (any more)? Pure.
 *  Any other 404 (an expired response id, a file) is not that.
 *  When a phone call is refused, the code is enough, on any 4xx but a 429. For a
 *  model it doesn't have, OpenAI answers 400 `invalid_model` on /v1/live/sessions
 *  and /v1/realtime/calls (tried 2026-12-23). The phone line's /accept routes
 *  need a real incoming call and weren't tried, so `model_not_found` counts too. */
export function isModelGone(e: any, callStart = false): boolean {
    const status = Number(e?.status), has = (code: string) => e?.code === code || e?.error?.code === code;
    if (status === 404 && (has("model_not_found") || GONE.test(textOf(e)))) return true;
    return callStart && (has("invalid_model") || has("model_not_found")) && status >= 400 && status < 500 && status !== 429;
}

/** The same question for an error in an event during a call: it has no HTTP status.
 *  Its text counts only when it names the model, since nothing else narrows it down. Pure. */
export function isModelGoneEvent(model: string, e: any): boolean {
    const text = textOf(e);
    return e?.code === "model_not_found" || e?.code === "invalid_model" || (text.includes(model) && GONE.test(text));
}

export function goneMessage(model: string, f: Failure, at: Date, error: string): string {
    const what = [f.site || "unknown", f.api && f.api !== "responses" ? `(${f.api})` : ""].filter(Boolean).join(" ");
    return `🪦 *OpenAI no longer has the model ${tg.escapeMarkdown(model)}* — calls to it fail until it is replaced.\n`
        + `Failed ${fmtWhen(at)}, for ${tg.escapeMarkdown(what)}.\n`
        + `OpenAI says: ${tg.escapeMarkdown(error.slice(0, MAX_ERROR))}`;
}

// One failed call can be reported by more than one wrapper: count its error once,
// or a message Telegram refused would be retried by the same failure.
const seen = new WeakSet<object>();

/** A model call failed. Never throws; resolves when any message is out. */
export async function failure(model: string, e: any, f: Failure = {}): Promise<void> {
    try {
        if ((f.source && f.source !== "relay") || !(f.event ? isModelGoneEvent(model, e) : isModelGone(e, f.callStart))) return;
        if (mongoose.connection.readyState !== 1) return;
        if (seen.has(e)) return;
        seen.add(e);

        const now = new Date(), error = textOf(e);
        // Upsert on the model's own _id: when it was sent, or is being sent, the
        // filter misses, the insert collides, and that is the "not yours" answer.
        try {
            await ModelAlert.updateOne(
                { _id: model, sentAt: null, $or: [{ claimedAt: null }, { claimedAt: { $lte: new Date(now.getTime() - CLAIM_MS) } }] },
                { $set: { claimedAt: now, site: f.site || "", error: error.slice(0, MAX_ERROR) } },
                { upsert: true });
        } catch (err: any) {
            if (err?.code === 11000) return;
            throw err;
        }
        console.error(`[model] OpenAI no longer has ${model} (for ${f.site || "?"}): ${error}`);
        const sent = await tg.notify(goneMessage(model, f, now, error));
        await ModelAlert.updateOne({ _id: model }, { $set: sent ? { sentAt: new Date() } : { claimedAt: null } });
    } catch (err: any) {
        console.warn(`[model] alert failed: ${err?.message || err}`);
    }
}

export default { failure, isModelGone, isModelGoneEvent, goneMessage, ModelAlert, CLAIM_MS };
