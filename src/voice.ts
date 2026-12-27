// Phone calls (off unless VOICE_ENABLED=1).
//
// A call to Gepetel's number is forwarded by the carrier to a SIP number, whose
// trunk points at OpenAI's SIP endpoint. OpenAI posts `live.transport.incoming`
// (a gpt-live model, the default) or `realtime.call.incoming` (VOICE_MODEL=gpt-realtime-*)
// here; we decide who is calling, accept with a voice prompt, and watch the
// call over the sideband WebSocket. The audio never passes through this
// process.
//
// The voice model knows nothing by itself. Everything that needs their data or
// does something goes through ONE tool, ask_gepetel, which runs an ordinary
// 1:1 turn (oai.generateReply) — the same prompt, memory, connectors, tools,
// wall and confirmations as their WhatsApp chat — and hands back the answer to
// be said out loud. Nothing about tools is duplicated here, and a call can
// never see more than the chat could.
import crypto from "crypto";
import WebSocket from "ws";
import OpenAI from "openai";
import p from "./prompts.js";
import u from "./util.js";
import quality from "./voiceQuality.js";
import steps, { type Step } from "./steps.js";
import vm from "./voiceMinutes.js";
import outbound, { type Mission } from "./voiceOutbound.js";
import calls, { type Direction } from "./callLog.js";
import { askLine, NOTHING_TO_ADD, SAID_GOODBYE } from "./voiceAsk.js";
import usage from "./llmUsage.js";
import modelAlert from "./modelAlert.js";

/** Who a call is with, and — on a call Gepetel placed to a business — the brief. */
export type Who = { author: string; language: string; timezone: string; aboutThem: string; mission?: Mission; calledBack?: boolean; dialled?: boolean; reason?: string };

/** A header from the SIP INVITE, as OpenAI sends it. */
export type SipHeader = { name: string; value: string };

export function enabled(env: Record<string, string | undefined> = process.env): boolean {
    return env.VOICE_ENABLED === "1";
}

/** A number as WhatsApp keys a person: digits with the country code, no "+".
 *  "+40722…", "0040722…", "40722…" and the national "0722…" all give
 *  "40722…" (the national form takes `cc`). "" for anything that isn't one. */
export function normalizeNumber(raw: string, cc: string = "40"): string {
    let s = String(raw || "").trim();
    s = s.replace(/^(sips?|tel):/i, "").split(/[@;?]/)[0];
    if (/[^\d+\s().-]/.test(s)) return "";
    const plus = s.trim().startsWith("+");
    let d = s.replace(/\D/g, "");
    if (!d) return "";
    if (plus) { /* already international */ }
    else if (d.startsWith("00")) d = d.slice(2);
    else if (d.startsWith("0")) d = cc + d.slice(1);
    return d.length >= 8 && d.length <= 15 ? d : "";
}

/** The caller's number from the INVITE. P-Asserted-Identity is the network's
 *  own claim and wins; then Remote-Party-ID; then From. Untrusted either way —
 *  a caller ID can be spoofed — which is why only a `direct` plan is answered on it. */
export function callerDigits(headers: SipHeader[], cc: string = "40"): string {
    const get = (n: string) => (headers || []).find(h => String(h?.name || "").toLowerCase() === n)?.value || "";
    for (const name of ["p-asserted-identity", "remote-party-id", "from"]) {
        const v = get(name);
        if (!v) continue;
        // Inside <…> if there is one: `"Ana" <sip:+40722…@host>;tag=…`.
        const uri = (v.match(/<([^>]+)>/)?.[1] || v).trim();
        const d = normalizeNumber(uri, cc);
        if (d) return d;
    }
    return "";
}

export type Decision = { accept: true } | { accept: false; status: number; why: string };

/** Accept or not — every input already looked up, so it can be tested. */
export function decide(x: { enabled: boolean; digits: string; allowed: boolean; knownUser: boolean; busy: boolean; quotaAllowed: boolean }): Decision {
    if (!x.enabled) return { accept: false, status: 480, why: "voice is off" };
    if (!x.digits) return { accept: false, status: 403, why: "no caller number" };
    if (!x.allowed) return { accept: false, status: 403, why: "not answered on this caller ID" };
    if (!x.knownUser) return { accept: false, status: 403, why: "no 1:1 chat with this number" };
    if (x.busy) return { accept: false, status: 486, why: "already on a call" };
    if (!x.quotaAllowed) return { accept: false, status: 486, why: "1:1 limit reached" };
    return { accept: true };
}

/** The voice model's instructions: the phone prompt, now, and their card. */
export function instructions(x: { author: string; language: string; timezone: string; aboutThem: string; now?: Date }): string {
    return p.loadPrompt("phone-call", { author: x.author || "them", language: x.language || "Romanian" })
        + `\n\n[Context] Right now it is ${u.currentTimeString(x.timezone, x.now || new Date())}.`
        + (x.aboutThem ? `\n${x.aboutThem}` : "");
}

/** Voices that read as a young guy; the test page lets the creator compare them. */
export const MALE_VOICES = ["verse", "cedar", "ash", "echo", "ballad"];

/** The name to greet them by: the first word of how they're known. */
export function firstName(author: string): string {
    const n = String(author || "").trim().split(/\s+/)[0] || "";
    return /^[\p{L}][\p{L}'’-]*$/u.test(n) ? n : "";
}

/** What to say on picking up. On a call-back Gepetel is the caller, so he
 *  waits for them: this is what he says once they've answered. */
export function greeting(language: string, calledBack: boolean, author = ""): string {
    const n = firstName(author);
    const ro = n ? `Salut ${n}, Ge-Pe-Tel aici` : "Salut, Ge-Pe-Tel aici";
    const en = n ? `Hey ${n}, this is Jeh-Peh-Tel` : "Hey, this is Jeh-Peh-Tel";
    return calledBack
        ? `You rang them back: they tried to call you on WhatsApp, which you can't answer, so you called their phone. They have just picked up and said hello. Answer in ${language} with just this: in Romanian "${ro}, am văzut că m-ai sunat", in English "${en}, saw you called", in another language the same few words, once: these are your first words of the call (after "hello?" if you already asked it), never repeated later. Then stop and let them talk.`
        : `Answer the phone in ${language} with exactly this and nothing more: in Romanian "${ro}", in English "${en}", in another language the same few words. Then stop and let them talk.`;
}

/** A call-back they picked up but haven't said anything on yet. */
export function silentLine(language: string, author = ""): string {
    const n = firstName(author);
    return `They picked up but haven't said anything yet. Ask only this, in ${language}: in Romanian "${n ? `Alo, vorbesc cu ${n}?` : "Alo?"}", in English "${n ? `Hello? Is this ${n}?` : "Hello?"}". Then wait for them.`;
}

/** How a phone call hears turns (see sessionConfig). */
// "high" cut him off on every breath of line noise; "low" left long pauses
// after a short "Alo?" (2026-11-21). "medium" is the middle.
export const TURN_DETECTION = { type: "semantic_vad" as const, eagerness: "medium" as const };

/** After a dialled call is answered and nobody speaks: opening, "are you there?", goodbye. */
// The first step is short: a caller who waits 4 s after "Alo" sounds like a
// dead line (2026-11-21: Aldina almost hung up).
export const SILENCE_LADDER_MS = [1500, 8000, 14_000];

export function stillThereLine(language: string): string {
    return `They still haven't said anything. Ask once, briefly, in ${language}, whether they can hear you: in Romanian "Alo? Mă auziți?", in English "Hello? Can you hear me?". Then wait.`;
}

export function silentByeLine(language: string): string {
    return `Nobody has answered on the line. Say only, in ${language}, that it seems they can't hear you and you'll try again later: in Romanian "Se pare că nu se aude. Revin mai târziu. O zi bună!", in English "Seems you can't hear me, I'll try again later. Bye!". Nothing else.`;
}

/** On a call-back he waits this long for them to speak first. */
export const CALLBACK_WAIT_MS = 4000;

/** What a call-back's session knows from the start, so the first thing they
 *  say gets the right opening without a separate nudge. */
function callbackOpening(who: { author: string; language: string; calledBack?: boolean; reason?: string }): string {
    if (!who.calledBack) return "";
    return `\n\n[This call] ${who.reason ? askedCallOpening(who.language || "Romanian", who.author, who.reason) : greeting(who.language || "Romanian", true, who.author)}`;
}

/** A call THEY asked for — "sună-mă la 9 să-mi amintești de pastile", "call
 *  me now" — rather than one rung back after a missed WhatsApp call. He is
 *  the one phoning, so he says why at once: nobody should have to ask a
 *  caller what the call is about. */
export function askedCallOpening(language: string, author: string, reason: string): string {
    const n = firstName(author);
    const why = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300);
    return `YOU are phoning THEM, because they asked you to call them at this time. What they asked the call for, in their own words: «${why}». They have just picked up and said hello. In ${language}: greet them${n ? ` by name (${n})` : ""}, say it is Ge-Pe-Tel, and say straight away why you are calling, as one natural sentence said TO them, not read out as a note — in Romanian like "Salut${n ? ` ${n}` : ""}, Ge-Pe-Tel aici. Te sun cum mi-ai zis: e timpul să…", in English like "Hey${n ? ` ${n}` : ""}, Jeh-Peh-Tel here, calling like you asked: it's time to…". If they only asked to be called, with nothing to be reminded of, say you are calling as they asked and ask what they need. Then let them talk. If there is nothing else, a short goodbye and end the call.`;
}

export const ASK_TOOL = {
    type: "function" as const,
    name: "ask_gepetel",
    description: "Everything that needs their data or does something: mail, calendar, reminders, contacts, memory, groups, their computer, the web, sending anything. Runs exactly like their WhatsApp chat and returns the answer to say back to them.",
    parameters: {
        type: "object",
        properties: { request: { type: "string", description: "What they asked, in their words, with anything from this call that it needs." } },
        required: ["request"],
    },
};

export const END_TOOL = {
    type: "function" as const,
    name: "end_call",
    description: "Hang up, after you've said goodbye.",
    parameters: { type: "object", properties: {} },
};

export type Line = { who: "them" | "gepetel"; text: string };

/** The name as spoken ("Ge-Pe-Tel", "Jeh-Peh-Tel", "Ge Pe Tel") written back as Gepetel. */
export function writtenName(text: string): string {
    return String(text).replace(/\b(?:Ge|Je|Jeh|Dje|Dge)[\s\-‐–.]+(?:Pe|Peh)[\s\-‐–.]+Tel\b/gi, "Gepetel");
}

/** The call as it goes into the chat's history: one message, newest kept. */
export function transcript(lines: Line[], startedAt: Date, endedAt: Date, timezone: string, max = 3500): string {
    const mins = Math.max(1, Math.round((endedAt.getTime() - startedAt.getTime()) / 60000));
    const head = `[Phone call with them, ${u.currentTimeString(timezone, startedAt)}, ${mins} min]`;
    const body = lines.filter(l => l.text.trim()).map(l => `${l.who === "them" ? "Them" : "You"}: ${writtenName(l.text.trim().replace(/\s+/g, " "))}`);
    let out = body.join("\n");
    if (out.length > max) out = "…" + out.slice(out.length - max);
    return `${head}\n${out || "(nothing was said)"}`;
}

/** In an answer during a call: what follows this line goes to their WhatsApp. */
export const CHAT_MARK = "[[whatsapp]]";

/** An answer during a call, split into what is said and what is sent to the
 *  chat. Without the mark it is all said (2026-11-21: "Ți-am pus și în chat
 *  informația" — nothing ever went, a call's answer was only spoken). */
export function splitForChat(answer: string): { spoken: string; chat: string } {
    const t = String(answer || "");
    const i = t.toLowerCase().indexOf(CHAT_MARK);
    if (i < 0) return { spoken: t.trim(), chat: "" };
    return { spoken: t.slice(0, i).trim(), chat: t.slice(i + CHAT_MARK.length).trim() };
}

/** What the voice is handed after the chat part went out, or didn't. */
export function spokenAfterSend(spoken: string, chat: string, sent: boolean): string {
    if (!chat) return spoken;
    return `${spoken}\n(${sent ? "The written details were just sent to their WhatsApp chat; you may say so." : "Sending the written details to WhatsApp FAILED: don't say they were sent."})`;
}

/** They want something sent to them in writing. Only then does the note say
 *  where that goes: on 2026-12-07 "say hi to me on WhatsApp" was posted into a
 *  group instead, but the same line in every request made a repeated question
 *  get answered again (6/9 against 17/18 without it). */
export function toThem(request: string): boolean {
    return /whats ?app|\b(text|message|send|write) (me|it to me)\b|\b(trimite|scrie)-?mi\b|\bmesaj/i.test(String(request || "").normalize("NFD").replace(/[\u0300-\u036f]/g, ""));
}

/** The note an ask_gepetel request carries into the chat turn. */
export function askNote(request: string, lines: Line[], also = ""): string {
    const so = lines.slice(-12).map(l => `${l.who === "them" ? "Them" : "You"}: ${l.text.trim()}`).join("\n");
    return `[On a phone call with them right now. What you answer is read out loud to them: a few short plain sentences, no lists, no links, no numbers or codes to copy. Anything they should have in writing (a link, an address, a number, a list) goes AFTER a line with just ${CHAT_MARK} at the end of your answer: that part is sent to them on WhatsApp, the rest is said. Only say you've sent something if it's below that line.${toThem(request) ? " They are asking for something on WhatsApp: write it below that line. Only what is below it reaches their WhatsApp; saying it out loud is not sending it." : ""}${so ? `\nSo far in the call:\n${so}` : ""}]${also ? `\n${also}` : ""}\n${request}`;
}

/** What writes down what the caller says, during a call: billed apart from the call. */
const TRANSCRIBE_MODEL = "gpt-transcribe";

/** A hint, not a lock, for writing down what the caller says. Locking one
 *  language broke callers who switch mid-call; no hint at all wrote spoken
 *  Romanian down as Turkish ("Tadık çare var", 2026-11-17). */
export function transcriptionHint(language: string): string {
    const l = String(language || "").trim() || "Romanian";
    return `The speaker is talking to an assistant named Gepetel (said Ge-Pe-Tel); write that name as Gepetel. The speaker usually speaks ${l}, and may switch to English or another language mid-call, even mid-sentence. Write every phrase in the language actually spoken, with its own spelling and diacritics; never translate.`;
}

// The languages gpt-transcribe takes as a hint. Any other value ("Romanian",
// "xx", an empty list) and OpenAI refuses the whole session: no call (GEP-348).
const TRANSCRIBE_LANGUAGES = "af ar az be bg bs ca cs cy da de el en es et fa fi fr gl he hi hr hu hy id is it ja kk kn ko lt lv mi mk mr ms ne nl no pl pt ro ru sk sl sr sv sw ta th tl tr uk ur vi zh".split(" ");
const sameName = (s: string) => s.trim().normalize("NFC").toLowerCase();
/** "romanian" and "română" → "ro": each language's English name and its own. */
const LANGUAGE_CODES = new Map(TRANSCRIBE_LANGUAGES.flatMap(code => ["en", code].map(inLang =>
    [sameName(new Intl.DisplayNames([inLang], { type: "language" }).of(code) || code), code] as [string, string])));

/** The codes for the language they usually speak, then English. Undefined for a
 *  name we can't map: `language` can be free text the model wrote. Pure. */
export function transcriptionLanguages(language: string): string[] | undefined {
    const code = LANGUAGE_CODES.get(sameName(String(language || "")) || "romanian");
    return code ? [...new Set([code, "en"])] : undefined;
}

/** How what the caller says is written down. */
function transcriptionConfig(language: string) {
    const languages = transcriptionLanguages(language);
    return { model: TRANSCRIBE_MODEL, prompt: transcriptionHint(language), keywords: ["Gepetel"], ...(languages ? { languages } : {}) };
}

/** What the call runs with: the same for a phone call and a browser test call. */
export function sessionConfig(who: Who, env: Record<string, string | undefined> = process.env) {
    return {
        type: "realtime" as const,
        model: realtimeModel(env),
        instructions: who.mission ? outbound.outboundInstructions(who.mission) : instructions({ author: who.author, language: who.language, timezone: who.timezone, aboutThem: who.aboutThem }) + callbackOpening(who),
        audio: {
            // A phone line carries noise, breathing and echo of his own voice: on
            // "high" every bit of it cut him off mid-sentence (2026-11-21, the
            // call to Anca). Filter it, and wait for real speech.
            input: { transcription: transcriptionConfig(who.language), noise_reduction: { type: "near_field" }, turn_detection: who.dialled ? { ...TURN_DETECTION, create_response: false, interrupt_response: false } : TURN_DETECTION },
            output: { voice: env.VOICE_VOICE || LIVE_VOICE, speed: Math.min(1.5, Math.max(0.25, Number(env.VOICE_SPEED) || 1.2)) },
        },
        // A business call has nothing to look up: only hanging up.
        tools: who.mission ? [END_TOOL] : [ASK_TOOL, END_TOOL],
        tool_choice: "auto" as const,
    };
}

// ---------------------------------------------------------------------------
// Narration while ask_gepetel runs: a spoken "thinking" line, like a status
// box, driven by what the reply is actually doing (steps.ts) — "Mă uit în
// calendarul de mâine…", "Am găsit trei, acum le citesc…" — with a timed
// "still on it" when a step goes quiet. Long silences on a call are awkward.

/** What the voice model is told to say for a step, or for a quiet stretch. */
export function progressInstructions(language: string, what: string, fallback: boolean): string {
    const lang = language || "Romanian";
    const head = fallback
        ? (what
            ? `ask_gepetel is still running (last step: ${what}). In one short sentence in ${lang}, say what you're still doing, naming it (e.g. "Încă mă uit prin calendar…").`
            // Nothing has been looked at yet: naming a place would be made up.
            : `ask_gepetel is still running. In a few words in ${lang}, say you're still on it ("Încă puțin…", "Imediat, mai caut."). Don't name any place you're looking — not their mail, not their calendar: you don't know where it is looking.`)
        : `ask_gepetel is working: ${what}. In one very short sentence in ${lang}, say that, as what you're doing right now (e.g. "Mă uit în calendarul de mâine…", "Am găsit trei, acum le citesc…").`;
    return `${head} Don't answer yet, don't repeat an earlier line, and say nothing from inside their mail, calendar or files beyond what they asked about. If they spoke a different language just now, use theirs.`;
}

/** Times one ask, says its steps, and keeps the line from going silent. */
export class Narrator {
    private startedAt = 0;
    private lastSpokenAt = 0;
    private lastStepAt = 0;
    private pending = "";
    private lastWhat = "";
    private fallbacks = 0;
    private resultIn = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private timeline: string[] = [];
    constructor(private speak: (what: string, fallback: boolean) => void, private speaking: () => boolean, private now: () => number = Date.now) {}
    start(): void {
        this.startedAt = this.lastSpokenAt = this.now();
        this.timer = setInterval(() => this.tick(), 500);
    }
    step(st: Step): void {
        if (this.resultIn) return;
        const what = steps.describeStep(st);
        this.timeline.push(`+${((this.now() - this.startedAt) / 1000).toFixed(1)} ${st.phase} ${st.kind}${st.server ? ` ${st.server}` : ""}${st.name ? `.${st.name}` : ""}${typeof st.count === "number" ? ` (${st.count})` : ""}`);
        if (!what) return;
        this.pending = this.lastWhat = what;
        this.lastStepAt = this.now();
        this.tick();
    }
    tick(): void {
        if (this.resultIn) return;
        const now = this.now();
        const speaking = this.speaking();
        // A gap is counted from the end of anything said, not its start.
        if (speaking) this.lastSpokenAt = now;
        const d = steps.progressDecision({ now, askStartedAt: this.startedAt, lastSpokenAt: this.lastSpokenAt, lastStepAt: this.lastStepAt, pendingStep: !!this.pending, speaking, resultIn: this.resultIn, fallbacks: this.fallbacks });
        if (d === "none") return;
        if (d === "step") { this.speak(this.pending, false); this.pending = ""; }
        else { this.speak(this.lastWhat, true); this.fallbacks++; }
        this.lastSpokenAt = now;
    }
    /** The answer is in: stop, and say where the time went. */
    finish(): string {
        this.resultIn = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        return `${((this.now() - this.startedAt) / 1000).toFixed(1)}s${this.timeline.length ? ` [${this.timeline.join(" · ")}]` : " [no steps]"}`;
    }
}

/** The call id from the Location of a WebRTC call ("/v1/realtime/calls/rtc_123"). */
export function callIdFromLocation(location: string | null | undefined): string {
    const last = String(location || "").split("?")[0].split("/").filter(Boolean).pop() || "";
    return /^[A-Za-z0-9_-]+$/.test(last) ? last : "";
}

/** The head of a call's transcript; a browser test call says it is one. */
export function markTest(text: string, test: boolean): string {
    return test ? text.replace(/^\[Phone call with them/, "[Test call from the admin page (not a real phone call)") : text;
}

// ---------------------------------------------------------------------------
// A test call from the admin page: the browser's microphone over WebRTC, the
// same session, greeting, tools and sideband as a phone call. Always as the
// creator's own chat — the page is behind the admin password and never speaks
// as anyone else.

/** What OpenAI answered to a `fetch` it refused, as the error its SDK would throw. No status: it never answered. */
export function refusal(status: number, body: string): Error {
    let error: any;
    try { error = JSON.parse(body)?.error; } catch { /* not JSON: the text is all there is */ }
    const said = calls.oneLine(String((typeof error === "string" ? error : error?.message) || body || "no body"));
    return Object.assign(new Error(status ? `${status} ${said}` : said), status ? { status, code: error?.code, type: error?.type, error } : {});
}

/** Count a call OpenAI didn't start (GEP-317): a failed row, and the alert if its model is gone. Never throws or waits. */
function countRefused(api: "live" | "realtime", model: string, e: any, chatId: string, ref = ""): void {
    usage.failed(model, e, { api, site: "voice:callStart", chatId, ref, callStart: true });
}

/** The same for a Realtime call, whose session names two models: the voice, and
 *  the one that writes down what they say. The failure goes to the one OpenAI names. */
function countRealtimeRefused(model: string, e: any, chatId: string, ref: string): void {
    if (!String(e?.message || "").includes(TRANSCRIBE_MODEL)) { countRefused("realtime", model, e, chatId, ref); return; }
    usage.failed(TRANSCRIBE_MODEL, e, { api: "transcription", site: "voice:callStart", chatId, ref, callStart: true });
}

/** A Realtime call OpenAI didn't start. When its transcription model is missing,
 *  /v1/realtime/calls answers a bare 504 (GEP-348), so after a 5xx or no answer
 *  the same session is sent once to client_secrets, which says what is wrong and
 *  is free. In the background: never throws into the call or holds it up. */
function realtimeRefused(client: OpenAI, session: ReturnType<typeof sessionConfig>, e: any, chatId: string, ref = ""): void {
    countRealtimeRefused(session.model, e, chatId, ref);
    const status = Number(e?.status) || 0;
    if (status && status !== 408 && status < 500) return;
    void (async () => {
        try {
            // What it answers when all is well holds a secret: not kept, never logged.
            await client.realtime.clientSecrets.create({ session: session as any }, { maxRetries: 0, timeout: 30_000 });
        } catch (why: any) {
            if (modelAlert.isModelGone(why, true)) countRealtimeRefused(session.model, why, chatId, ref);
        }
    })();
}

/** Browser SDP offer → OpenAI's SDP answer; the call then runs like a phone call. */
export async function startBrowserCall(offerSdp: string, chatId: string, deps: VoiceDeps, env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, mission?: Mission): Promise<{ status: number; sdp?: string; why?: string }> {
    if (!offerSdp.startsWith("v=")) return { status: 400, why: "not an SDP offer" };
    if (!chatId) return { status: 400, why: "CREATOR_PHONE is not set" };
    if (live.has(chatId)) return { status: 409, why: "already on a call" };
    const found = await deps.lookup(chatId);
    if (!found.known) return { status: 404, why: "no 1:1 chat with Gepetel on this number" };
    // The outbound test: the creator plays the business, in the call's language.
    const who = mission ? { ...found, language: mission.call_language, mission } : found;
    if (phoneUsesLive(env)) return startLiveBrowserCall(offerSdp, chatId, who, deps, env, fetchImpl);
    const fd = new FormData();
    fd.set("sdp", offerSdp);
    const session = sessionConfig(who, env);
    fd.set("session", JSON.stringify(session));
    const r = await fetchImpl("https://api.openai.com/v1/realtime/calls", { method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}` }, body: fd })
        .catch(e => { realtimeRefused(deps.client, session, e, chatId); throw e; });
    const body = await r.text();
    if (!r.ok) { realtimeRefused(deps.client, session, refusal(r.status, body), chatId); console.error(`[voice] test call refused by OpenAI: ${r.status} ${calls.oneLine(body)}`); return { status: 502, why: `OpenAI said ${r.status}` }; }
    const callId = callIdFromLocation(r.headers.get("location"));
    if (!callId) return { status: 502, why: "no call id from OpenAI" };
    live.set(chatId, callId);
    console.log(`[voice] test call from the admin page (${callId})`);
    void runCall(callId, chatId, { ...who, test: true }, deps, env).catch(e => console.error(`[voice] test call ${callId}: ${calls.errLine(e)}`)).finally(() => live.delete(chatId));
    return { status: 200, sdp: body };
}

// ---------------------------------------------------------------------------
// The gpt-live models (OpenAI's newer Live API). A different
// protocol for the same call: the session is created with JSON at
// /v1/live/sessions and watched at /v1/live/sessions/{id}/attach; there are no
// function tools — the model *delegates* (session.delegation.created, with no
// text: the request is what they just said), and the answer goes back as
// session.commentary.append on that delegation, which the model puts into its
// own words. Progress lines go the same way. It can't hang up by itself.

/** The Live model a call runs on when VOICE_MODEL doesn't name one (chosen in GEP-355). */
export const LIVE_MODEL = "gpt-live-1.2";
/** Every Live model VOICE_MODEL can name. */
export const LIVE_MODELS = [LIVE_MODEL, "gpt-live-1.1"];
/** The model before it, which OpenAI shuts down on 2027-06-01: never asked for, even when VOICE_MODEL still names it. */
const RETIRED_LIVE_MODEL = "gpt-live-1";
let warnedRetired = false;
/** What VOICE_MODEL picks: the retired model is replaced by the default, and the log says so once. */
function pickedModel(env: Record<string, string | undefined>): string | undefined {
    if (env.VOICE_MODEL !== RETIRED_LIVE_MODEL) return env.VOICE_MODEL;
    if (!warnedRetired) {
        warnedRetired = true;
        console.warn(`[voice] VOICE_MODEL names ${RETIRED_LIVE_MODEL}, which OpenAI is retiring: calls run on ${LIVE_MODEL}. Remove it, or name another model.`);
    }
    return LIVE_MODEL;
}
export function isLiveModel(model: string | undefined): boolean { return !!model && LIVE_MODELS.includes(model); }
/** The model a Live call runs on. */
export function liveModel(env: Record<string, string | undefined> = process.env): string {
    const picked = pickedModel(env);
    return isLiveModel(picked) ? picked! : LIVE_MODEL;
}
/**
 * The model a Realtime call runs on. Legs we dial, and calls Live never
 * announced, run on Realtime even while VOICE_MODEL names a Live model, which
 * that API doesn't take.
 */
export function realtimeModel(env: Record<string, string | undefined> = process.env): string {
    const picked = pickedModel(env);
    return picked && !isLiveModel(picked) ? picked : "gpt-realtime-2.1";
}

const LIVE_NOTE = `

On this line you have no tools called ask_gepetel or end_call. Wherever these instructions say to call ask_gepetel, hand the request off (delegate) instead: your backend is Gepetel's WhatsApp brain, with their mail, calendar, reminders and computer, and what it finds comes back to you to say. Say your short lead-in first, as above. Never hand off a remark about how you sound — "louder", "I can't hear you", "slower", "say that again": that is yours, and you answer it with your own voice at once. Hand off only a request: something new to find out or to do. A reaction to what you just said — a comment, surprise, a laugh, disagreement, "what calendar?", "really?", thinking out loud — is conversation, and you answer it yourself in a line, from what you were just told. And one at a time: while a hand-off is still being answered, don't hand the same question off again because they repeated it or kept talking; tell them in a few words you're on it. You can't hang up: when they say goodbye, just say goodbye.`;

/** The phone voice, picked by ear (2026-11-17), and again on gpt-live-1.2 (2026-12-27). OpenAI
 *  accepts it but doesn't list it for the Live models: if it is dropped, calls are refused with
 *  "Session access denied." and this needs a listed voice (specs/GEP-351.md, Voice). */
export const LIVE_VOICE = "ballad";

/** Calls go through the Live API unless VOICE_MODEL names a Realtime model. */
export function phoneUsesLive(env: Record<string, string | undefined> = process.env): boolean {
    const picked = pickedModel(env);
    return !picked || isLiveModel(picked);
}

/** The Live session: same instructions as any call, delegation for the lookups. */
const LIVE_OUTBOUND_NOTE = `

On this line you have no end_call tool and can't hang up: after your goodbye, just stop — the line is cut for you. If the other side is an automated phone menu, hand off (delegate) and the right key is pressed for you; for anything else, don't hand off.`;

export function liveSession(who: Who, env: Record<string, string | undefined> = process.env) {
    return {
        model: liveModel(env),
        instructions: who.mission ? outbound.outboundInstructions(who.mission) + LIVE_OUTBOUND_NOTE : instructions({ author: who.author, language: who.language, timezone: who.timezone, aboutThem: who.aboutThem }) + callbackOpening(who) + LIVE_NOTE,
        audio: { output: { voice: env.VOICE_VOICE || LIVE_VOICE } },
        delegation: { type: "client" },
    };
}

/** POST /v1/live/sessions body for a browser (WebRTC) test call. */
export function liveSessionBody(who: Who, offerSdp: string, env: Record<string, string | undefined> = process.env) {
    return { session: liveSession(who, env), transport: { type: "webrtc", sdp: offerSdp } };
}

/** POST /v1/live/sessions/{id}/accept body for a phone (SIP) call: SIP negotiates the audio format. */
export function liveAcceptBody(who: Who, env: Record<string, string | undefined> = process.env) {
    return { session: { type: "live", ...liveSession(who, env) } };
}

/**
 * Is this a goodbye? A Live model can't hang up by itself, so the relay does it
 * once a goodbye has been said. Looks at the end of a line only, without
 * diacritics, Romanian and English.
 */
export function isGoodbye(text: string): boolean {
    const t = String(text || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
    if (!t) return false;
    const tail = t.split(" ").slice(-6).join(" ");
    return /\b(la revedere|pa pa|ciao|pe curand|ne auzim|ne vedem|o zi buna|o seara buna|noapte buna|te pup|va pup|numai bine|bye|goodbye|bye bye|see you|see ya|talk (to you )?(soon|later)|take care|have a (good|nice|great) (one|day|evening|night))\b/.test(tail)
        || /(^| )pa$/.test(tail);
}

/** How long after a goodbye's last word the line is cut: the audio trails the transcript. */
export const GOODBYE_GRACE_MS = 2500;

/** What they asked for in a delegation: their words since the last hand-off. */
export function delegatedRequest(lines: Line[], from: number): string {
    const said = lines.slice(from).filter(l => l.who === "them").map(l => l.text.trim()).filter(Boolean);
    if (said.length) return said.join(" ");
    const last = [...lines].reverse().find(l => l.who === "them");
    return last ? last.text.trim() : "";
}

/** A transcript delta onto the running lines: same speaker continues the line. */
export function addDelta(lines: Line[], who: Line["who"], delta: string): void {
    const last = lines[lines.length - 1];
    if (last && last.who === who) last.text += delta;
    else lines.push({ who, text: delta });
}

/** The index of a speaker's latest line, or -1. */
function lastLineOf(lines: Line[], who: Line["who"]): number { return lines.map(l => l.who).lastIndexOf(who); }

/**
 * What they said, onto the running lines of a Live call, and what it does to
 * the hang-up timer. The transcript of their words trails: a last ".", a space
 * or the "Bye" he was answering often comes after his own goodbye, and
 * cancelling on those left the line open (GEP-355).
 */
export function hearThem(lines: Line[], delta: string, theyByeAt: number): { theyByeAt: number; timer: "keep" | "restart" | "cancel" } {
    if (!/[\p{L}\p{N}]/u.test(delta)) {
        const theirs = lastLineOf(lines, "them");
        if (theirs >= 0) lines[theirs].text += delta;
        return { theyByeAt, timer: "keep" };
    }
    addDelta(lines, "them", delta);
    const at = lines.length - 1;
    if (!isGoodbye(lines[at].text)) return { theyByeAt: theyByeAt === at ? -1 : theyByeAt, timer: "cancel" };
    const mine = lastLineOf(lines, "gepetel");
    return { theyByeAt: at, timer: mine >= 0 && isGoodbye(lines[mine].text) ? "restart" : "cancel" };
}

/** Is the call over: his last line is a goodbye, or came after theirs. */
export function goodbyeSaid(lines: Line[], theyByeAt: number): boolean {
    const mine = lastLineOf(lines, "gepetel");
    return mine >= 0 && (isGoodbye(lines[mine].text) || (theyByeAt >= 0 && mine > theyByeAt));
}

async function startLiveBrowserCall(offerSdp: string, chatId: string, who: Who, deps: VoiceDeps, env: Record<string, string | undefined>, fetchImpl: typeof fetch): Promise<{ status: number; sdp?: string; why?: string }> {
    const model = liveModel(env);
    const r = await fetchImpl("https://api.openai.com/v1/live/sessions", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}`, "Content-Type": "application/json" },
        body: JSON.stringify(liveSessionBody(who, offerSdp, env)),
    }).catch(e => { countRefused("live", model, e, chatId); throw e; });
    const text = await r.text();
    if (!r.ok) { countRefused("live", model, refusal(r.status, text), chatId); console.error(`[voice] live test call refused by OpenAI: ${r.status} ${calls.oneLine(text)}`); return { status: 502, why: `OpenAI said ${r.status}: ${text.slice(0, 200)}` }; }
    let j: any = {};
    try { j = JSON.parse(text); } catch { /* below */ }
    const sessionId = String(j?.session?.id || "");
    const sdp = String(j?.transport?.sdp || "");
    if (!sessionId || !sdp) return { status: 502, why: "no session id or SDP answer from OpenAI" };
    live.set(chatId, sessionId);
    console.log(`[voice] live test call from the admin page on ${model} (${sessionId})`);
    void runLiveCall(sessionId, chatId, { ...who, test: true }, deps, env).catch(e => console.error(`[voice] live test call ${sessionId}: ${calls.errLine(e)}`)).finally(() => { live.delete(chatId); closers.delete(chatId); });
    return { status: 200, sdp };
}

function runLiveCall(sessionId: string, chatId: string, who: { author: string; language: string; timezone: string; test?: boolean; calledBack?: boolean; sip?: boolean; limitS?: number; mission?: Mission; lineKey?: string }, deps: VoiceDeps, env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch): Promise<void> {
    return new Promise(resolve => {
        const startedAt = new Date();
        const model = liveModel(env);
        const q = quality.begin(sessionId, model);
        const rec = callRecord(sessionId, chatId, who, model, who.sip ? "live" : "webrtc");
        let sessionSeconds: number | null = null;   // the session's own count of what it bills
        const lines: Line[] = [];
        const seenEvents = new Set<string>();
        let handedOffAt = 0;          // lines index of the last hand-off
        let lastOut = 0, lastIn = 0;  // when each side last said something
        let greeted = false, finished = false, closing = false;
        let theyByeAt = -1;           // lines index of their goodbye, if any
        let byeTimer: ReturnType<typeof setTimeout> | undefined;
        const asks = askLine();
        const ws = new WebSocket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/attach`, {
            headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}` },
        });
        let n = 0;
        const send = (o: any) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event_id: `gep_${Date.now()}_${n++}`, ...o })); };
        // A phone call is hung up (the docs: keep the sideband open until
        // session.closed); a browser session is closed from the socket.
        const close = (why = "hung up from the admin page") => {
            if (closing) return;
            closing = true;
            rec.hungUp(why);
            if (who.sip) {
                void fetchImpl(`https://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/hangup`, { method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}` } })
                    .then(async r => { if (!r.ok) { const t = calls.oneLine(await r.text().catch(() => "")); console.error(`[voice] ${sessionId} hangup failed: ${r.status} ${t}`); rec.ev("hangup failed", `${r.status} ${t}`); } })
                    .catch(e => { console.error(`[voice] ${sessionId} hangup failed: ${calls.errLine(e)}`); rec.ev("hangup failed", calls.errLine(e)); });
                setTimeout(() => ws.close(), 15_000);
            } else {
                send({ type: "session.close" });
                setTimeout(() => ws.close(), 5000);
            }
        };
        closers.set(who.lineKey || chatId, close);
        // A cap on the cost of one call, and today's minutes.
        const timers = vm.callTimers(who.test ? undefined : who.limitS, Number(who.mission ? env.VOICE_OUTBOUND_MAX_MINUTES || 10 : env.VOICE_MAX_MINUTES || 15));
        const cap = setTimeout(() => { console.log(`[voice] ${sessionId}: time limit, closing`); close("time limit"); }, timers.endAtMs);
        // A business call: they speak first; on hold for 5 minutes, give up.
        let heardThem = false;
        const idleMs = 5 * 60_000;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const stillThere = () => { if (!who.mission) return; clearTimeout(idle); idle = setTimeout(() => { console.log(`[voice] ${sessionId}: nobody for 5 minutes, giving up`); close("nobody for 5 minutes"); }, idleMs); };
        const wrap = timers.wrapAtMs !== null ? setTimeout(() => {
            console.log(`[voice] ${sessionId}: today's call time almost up, wrapping up`);
            rec.ev("wrap-up sent");
            send({ type: "session.commentary.append", delegation_id: null, content: wrapUpInstructions(who.language) });
        }, timers.wrapAtMs) : undefined;
        // It can't hang up by itself: once Gepetel's line ends in a goodbye, or
        // ends after theirs did, cut the line when its audio has played out.
        const startByeTimer = () => {
            clearTimeout(byeTimer);
            byeTimer = setTimeout(() => {
                if (goodbyeSaid(lines, theyByeAt)) {
                    console.log(`[voice] ${sessionId}: goodbye said, hanging up`);
                    close("goodbye");
                }
            }, GOODBYE_GRACE_MS);
        };
        const greet = () => {
            if (greeted) return;
            greeted = true;
            if (who.mission) {
                // They pick up and speak first; only a silent line gets our opening.
                if (!heardThem) { rec.ev("opening sent", "nobody spoke first"); send({ type: "session.commentary.append", delegation_id: null, content: outbound.openingInstructions(who.mission) }); }
                return;
            }
            if (who.calledBack) {
                // We rang them: they speak first; a silent line gets "alo?".
                if (!heardThem) { rec.ev("silent-line sent", "nobody spoke first"); send({ type: "session.commentary.append", delegation_id: null, content: silentLine(who.language, who.author) }); }
                return;
            }
            rec.ev("greeting sent");
            send({ type: "session.commentary.append", delegation_id: null, content: greeting(who.language, false, who.author) });
        };
        const finish = async () => {
            if (finished) return;
            finished = true;
            clearTimeout(cap);
            clearTimeout(wrap);
            clearTimeout(byeTimer);
            clearTimeout(idle);
            const billed = await countMinutes(chatId, who, startedAt, deps);
            // What OpenAI bills is its own count of the session's seconds; ours only if it never said.
            usage.recordMinutes(model, sessionSeconds ?? (Date.now() - startedAt.getTime()) / 1000, { chatId, site: "voice:liveCall", ref: sessionId });
            const said = lines.map(l => ({ ...l, text: l.text.trim() })).filter(l => l.text);
            rec.end(said, billed);
            const text = who.mission ? outbound.transcriptFor(who.mission, said, startedAt, new Date()) : markTest(transcript(said, startedAt, new Date(), who.timezone), !!who.test);
            console.log(`[voice] ${sessionId} ended after ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s, ${lines.length} lines`);
            { const log = q.end(s => { rec.quality = s; rec.flush(); }); if (who.test) quality.finishTest(chatId, log); else log(); }
            rec.flush();
            await usage.inChat(chatId, () => deps.remember(chatId, sessionId, text, who.author, who.mission ? undefined : { lines, test: !!who.test })).catch(e => console.error(`[voice] saving the call failed: ${calls.errLine(e)}`));
            if (who.mission && deps.missionDone) void usage.inChat(chatId, () => deps.missionDone!(who.mission!, text)).catch(e => console.error(`[voice] after the call to ${who.mission?.business_name}: ${calls.errLine(e)}`));
            resolve();
        };
        // The docs: greet once the session has started; attaching replays the
        // last 3 s, which may or may not include session.started. A business
        // call waits longer: whoever picks up says hello first.
        ws.on("open", () => { rec.connected(); setTimeout(greet, who.mission ? 5000 : who.calledBack ? CALLBACK_WAIT_MS : 1500); stillThere(); });
        ws.on("message", async (buf: WebSocket.RawData) => {
            let ev: any;
            try { ev = JSON.parse(buf.toString()); } catch { return; }
            if (ev.event_id) {
                if (seenEvents.has(ev.event_id)) return;
                seenEvents.add(ev.event_id);
            }
            q.event(ev);
            // Each one replaces the last: a running total, not something to add up.
            if ((ev.type === "session.usage.updated" || ev.type === "session.closed") && Number.isFinite(Number(ev.usage?.seconds))) sessionSeconds = Number(ev.usage.seconds);
            if (ev.type === "session.started") { rec.ev("session started"); if (!who.mission && !who.calledBack) greet(); }
            else if (ev.type === "session.input_transcript.delta" && ev.delta) {
                const heard = hearThem(lines, String(ev.delta), theyByeAt);
                theyByeAt = heard.theyByeAt; lastIn = Date.now(); rec.them();
                heardThem = true; stillThere();
                if (heard.timer === "restart") startByeTimer();
                else if (heard.timer === "cancel") clearTimeout(byeTimer);   // they're still talking
                if (who.mission && heard.timer !== "keep" && outbound.isVoicemail(lines[lines.length - 1].text)) { console.log(`[voice] ${sessionId}: voicemail, hanging up`); close("voicemail"); return; }
            }
            else if (ev.type === "session.output_transcript.delta" && ev.delta) { addDelta(lines, "gepetel", String(ev.delta)); lastOut = Date.now(); rec.us(); startByeTimer(); }
            else if (ev.type === "session.delegation.created" && who.mission) {
                // On a business call the only hand-off is a phone menu: press the key.
                const delegationId = String(ev.delegation?.id || ev.delegation_id || ev.id || "");
                const recent = lines.slice(-8).map(l => `${l.who === "them" ? who.mission!.business_name : "You"}: ${l.text.trim()}`).join("\n");
                // A socket's event is outside inChat: say whose call it is, or the row has no chat.
                const h = await usage.inChat(who.mission.chatId, () => outbound.resolveHandOff(deps.client, who.mission!, recent));
                if (h.press && who.sip) for (const k of h.press) send({ type: "transport.dtmf.send", event: k });
                console.log(`[voice] ${sessionId} hand-off on a business call: ${h.press ? `pressed ${h.press}` : "no key"}`);
                rec.ev("hand-off (phone menu)", h.press ? `pressed ${h.press}` : "no key");
                send({ type: "session.commentary.append", delegation_id: delegationId, content: who.sip || !h.press ? h.say : `(Test call, no real keypad: imagine you pressed ${h.press}.) ${h.say}` });
            }
            else if (ev.type === "session.delegation.created") {
                const delegationId = String(ev.delegation?.id || ev.delegation_id || ev.id || "");
                const request = delegatedRequest(lines, handedOffAt);
                handedOffAt = lines.length;
                console.log(`[voice] ${sessionId} hand-off ${delegationId}: ${request.slice(0, 200)}`);
                rec.ev("ask", request.slice(0, 200));
                if (asks.busy()) rec.ev("ask waits", "another is being answered");
                let asked = false;
                const answer = await asks.run(request, async also => {
                    // The line was cut while this one waited: nobody to answer.
                    if (closing || finished) return "";
                    asked = true;
                    const askedAt = Date.now();
                    const narrator = new Narrator(
                        (what, fallback) => send({ type: "session.commentary.append", delegation_id: delegationId, content: progressInstructions(who.language, what, fallback) }),
                        () => Date.now() - lastOut < 800 || Date.now() - lastIn < 800,
                    );
                    narrator.start();
                    let got = "";
                    try { got = await usage.inChat(chatId, () => deps.ask(chatId, who.author, askNote(request, lines, also), st => narrator.step(st))); }
                    catch (e: any) { got = "Something went wrong on my side — tell them to try again in a minute, or write in the chat."; console.error(`[voice] ${sessionId} ask failed: ${calls.errLine(e)}`); rec.ev("ask failed", calls.errLine(e)); }
                    const took = narrator.finish();
                    console.log(`[voice] ${sessionId} ask took ${took}`);
                    rec.ask(request, Date.now() - askedAt, took);
                    return got;
                });
                if (!asked) return;
                if (!answer) rec.ev("nothing new", request.slice(0, 120));
                // They said goodbye while he was looking: an answer started now
                // is talked over and cut off mid-sentence when the line closes.
                if (answer && theyByeAt >= 0 && theyByeAt >= lines.length - 2) {
                    rec.ev("answer not said", "they had said goodbye");
                    send({ type: "session.commentary.append", delegation_id: delegationId, content: SAID_GOODBYE });
                    return;
                }
                send({ type: "session.commentary.append", delegation_id: delegationId, content: answer ? `The answer (say it back faithfully, spoken): ${answer}` : NOTHING_TO_ADD });
            } else if (ev.type === "session.closed") {
                console.log(`[voice] ${sessionId} closed: ${calls.oneLine(ev.reason || "?")}`);
                rec.ev("session closed", ev.reason || "?");
                rec.hungUp(`closed: ${calls.oneLine(ev.reason || "?", 200)}`);
                ws.close();
            } else if (ev.type === "error") {
                console.error(`[voice] ${sessionId} error: ${calls.oneLine(JSON.stringify(ev.error || ev))}`);
                rec.ev("error", JSON.stringify(ev.error || ev));
            }
        });
        ws.on("close", (code: number) => { rec.ev("socket closed", String(code || "")); void finish(); });
        ws.on("error", (e: any) => { console.error(`[voice] ${sessionId} socket: ${calls.errLine(e)}`); rec.hungUp(`socket error: ${calls.errLine(e, 200)}`); void finish(); });
    });
}

/** What the voice is told when today's call time is nearly over. */
export function wrapUpInstructions(language: string): string {
    return `Today's call time is almost up — about half a minute left. In ${language}, in one or two short sentences: tell them warmly the time's nearly up, finish what you were saying, mention that they'll get a link on WhatsApp if they want more call time, and say goodbye. Don't start anything new.`;
}

/** A limited call's seconds go on today's count; used up → the note with the link. */
async function countMinutes(chatId: string, who: { test?: boolean; limitS?: number; mission?: Mission }, startedAt: Date, deps: VoiceDeps): Promise<number> {
    // A call to a business counts too: on the time of whoever sent it.
    if (who.test || who.mission?.test || (who.limitS === undefined && !who.mission) || !deps.minutes) return 0;
    const billed = vm.billedSeconds(startedAt, new Date());
    try {
        const left = await deps.minutes.used(chatId, billed);
        console.log(`[voice] …${chatId.split("@")[0].slice(-4)}: ${left}s of call time left today`);
        if (left <= 0) await deps.minutes.limitNote(chatId);
    } catch (e: any) { console.error(`[voice] counting call minutes failed: ${calls.errLine(e)}`); }
    return billed;
}

/** Which way a call goes, for its record. */
export function callDirection(who: { test?: boolean; mission?: Mission; calledBack?: boolean }): Direction {
    return who.test || who.mission?.test ? "browser-test" : who.mission ? "outbound-mission" : who.calledBack ? "callback" : "inbound";
}

/** The call's record (callLog.ts): the one its announcement opened, or a new one. */
function callRecord(id: string, chatId: string, who: { author: string; test?: boolean; mission?: Mission; calledBack?: boolean }, model: string, route: string) {
    const rec = calls.ensure(id, { direction: callDirection(who), model, chatId, name: who.author, business: who.mission?.business_name, missionId: who.mission?.id, test: !!who.test || !!who.mission?.test });
    if (!rec.route) rec.set({ route });
    if (!rec.tail && chatId) rec.set({ tail: `…${chatId.split("@")[0].slice(-4)}` });
    return rec;
}

// ---------------------------------------------------------------------------
// Calling back after a WhatsApp call.
//
// WhatsApp calls can't be answered (the gateway rejects them). Instead Twilio
// rings the person on the phone line from Gepetel's own number (a verified
// caller ID) and connects them to OpenAI's SIP endpoint. On that leg the SIP
// From is Gepetel's number, not theirs, so the call carries who it is for in
// x- headers, signed: x-gepetel-for (digits), x-gepetel-ts (unix seconds),
// x-gepetel-sig (HMAC of both). Without a valid signature the header is
// ignored and the usual caller-ID rules apply.

const CALLBACK_TTL_S = 120;

export function callbackSig(digits: string, ts: number, secret: string): string {
    return crypto.createHmac("sha256", secret).update(`${digits}.${ts}`).digest("hex").slice(0, 32);
}

/** The number a signed call-back is for, or "" if there is none or it doesn't check out. */
export function callbackFor(headers: SipHeader[], secret: string | undefined, nowS: number = Math.floor(Date.now() / 1000)): string {
    if (!secret) return "";
    const get = (n: string) => (headers || []).find(h => String(h?.name || "").toLowerCase() === n)?.value?.trim() || "";
    const digits = get("x-gepetel-for"), ts = Number(get("x-gepetel-ts")), sig = get("x-gepetel-sig");
    if (!/^\d{8,15}$/.test(digits) || !Number.isFinite(ts) || !/^[0-9a-f]{32}$/.test(sig)) return "";
    if (Math.abs(nowS - ts) > CALLBACK_TTL_S) return "";
    const want = Buffer.from(callbackSig(digits, ts, secret)), got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? digits : "";
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** TwiML for the call-back leg: dial OpenAI's SIP endpoint with the signed x- headers. */
export function callbackTwiml(projectId: string, digits: string, ts: number, secret: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("bad OPENAI_PROJECT_ID");
    if (!/^\d{8,15}$/.test(digits)) throw new Error("bad number");
    const q = [["x-gepetel-for", digits], ["x-gepetel-ts", String(ts)], ["x-gepetel-sig", callbackSig(digits, ts, secret)]]
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    const uri = `sip:${projectId}@sip.api.openai.com;transport=tls?${q}`;
    return `<Response><Dial><Sip>${xmlEscape(uri)}</Sip></Dial></Response>`;
}

/** Everything a call-back needs is set. */
export function callbackConfigured(env: Record<string, string | undefined> = process.env): boolean {
    return enabled(env) && ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "VOICE_CALLER_ID", "OPENAI_PROJECT_ID", "VOICE_CALLBACK_SECRET"].every(k => !!env[k]);
}

const calledBack = new Map<string, number>();   // digits → when we last rang them

export type CallbackDecision = { ring: true } | { ring: false; why: string; note?: boolean };

/** Ring them back or not — inputs looked up, so it can be tested. */
export function decideCallback(x: { configured: boolean; group: boolean; digits: string; direct: boolean; knownUser: boolean; busy: boolean; lastAt?: number; now: number; free?: number; remainingS?: number }): CallbackDecision {
    if (!x.configured) return { ring: false, why: "call-back not configured" };
    if (x.group) return { ring: false, why: "group call" };
    if (!x.digits) return { ring: false, why: "no number" };
    if (!x.knownUser) return { ring: false, why: "no 1:1 chat with this number" };
    // Anyone who talks to Gepetel 1:1 is rung back within today's minutes
    // (voiceMinutes.ts); with none left they get the note with the link.
    const left = (x.remainingS || 0) > 0;
    if (!left && !x.direct && !((x.free || 0) > 0)) return { ring: false, why: "calls are off" };
    if (!left) return { ring: false, why: "no call minutes left today", note: true };
    if (x.busy) return { ring: false, why: "already on a call" };
    if (x.lastAt && x.now - x.lastAt < CALLBACK_TTL_S * 1000) return { ring: false, why: "rang them back moments ago" };
    return { ring: true };
}

/**
 * A WhatsApp call came in (already rejected by the gateway). Returns true when
 * it is handled here — rung back, or deliberately left alone (busy, just rung)
 * — and false when the caller should get the usual "write to me" note.
 */
export async function callBack(from: string, opts: { group?: boolean; knownUser: (chatId: string) => Promise<boolean>; fetchImpl?: typeof fetch; env?: Record<string, string | undefined>; minutes?: VoiceMinutesDeps }): Promise<boolean> {
    const env = opts.env || process.env;
    const digits = normalizeNumber(from.startsWith("+") ? from : `+${u.phoneDigits(from)}`);
    const chatId = digits ? `${digits}@s.whatsapp.net` : "";
    const configured = callbackConfigured(env);
    // Without call minutes nobody is rung back.
    const mayAsk = configured && !opts.group && !!digits && !!opts.minutes;
    const knownUser = mayAsk ? await opts.knownUser(chatId) : false;
    const remainingS = knownUser && opts.minutes ? await opts.minutes.remaining(chatId) : 0;
    const direct = knownUser && opts.minutes ? await opts.minutes.direct(chatId) : false;
    // Their own daily minutes matter only to tell "used up" from "calls are off".
    const free = knownUser && opts.minutes && remainingS <= 0 ? await allowanceOf(opts.minutes, chatId, env) : 0;
    const d = decideCallback({
        configured, group: !!opts.group, digits, direct, knownUser,
        busy: live.has(chatId), lastAt: calledBack.get(digits), now: Date.now(),
        free, remainingS,
    });
    const tail = digits ? `…${digits.slice(-4)}` : "(no number)";
    if (!d.ring) {
        console.log(`[voice] call from ${tail}: not calling back (${d.why})`);
        if (d.note && opts.minutes) { await opts.minutes.limitNote(chatId).catch(e => console.error(`[voice] limit note for ${tail} failed: ${calls.errLine(e)}`)); return true; }
        return configured && (d.why === "already on a call" || d.why === "rang them back moments ago");
    }
    return ring(digits, chatId, env, opts.fetchImpl, `call from ${tail}: calling them back`);
}

/** Ring their phone from his number: Gepetel first, then them (voiceOutbound.dialFirstBody). */
async function ring(digits: string, chatId: string, env: Record<string, string | undefined>, fetchImpl: typeof fetch | undefined, said: string): Promise<boolean> {
    const tail = `…${digits.slice(-4)}`;
    calledBack.set(digits, Date.now());
    for (const [k, t] of calledBack) if (Date.now() - t > 3_600_000) calledBack.delete(k);
    const ts = Math.floor(Date.now() / 1000);
    const body = outbound.dialFirstBody({
        sip: outbound.sipUri(env.OPENAI_PROJECT_ID!, [["x-gepetel-for", digits], ["x-gepetel-ts", String(ts)], ["x-gepetel-sig", callbackSig(digits, ts, env.VOICE_CALLBACK_SECRET!)]]),
        to: digits, callerId: env.VOICE_CALLER_ID!,
        answeredUrl: outbound.answeredUrl(u.publicBaseUrl(), `cb_${digits}`, ts, env.VOICE_CALLBACK_SECRET!),
    });
    const auth = Buffer.from(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`).toString("base64");
    const res = await (fetchImpl || fetch)(outbound.twilioCallsUrl(env), {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
        body,
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        console.error(`[voice] call to ${tail} failed: ${res.status} ${calls.oneLine(text)}`);
        calls.callbackRung(digits, ts, chatId, false, `${res.status} ${text}`);
        calledBack.delete(digits);
        return false;
    }
    console.log(`[voice] ${said}`);
    calls.callbackRung(digits, ts, chatId, true, `Twilio ${res.status}`);
    return true;
}

// A call they asked for: "sună-mă la 9 să-mi amintești de pastile", "call me
// now". It is their own phone and their own request, so it rings whenever they
// said — no business hours — and only ever the number of the chat that asked.
// What the call is for waits here for the leg to be answered (seconds).
const askedFor = new Map<string, { reason: string; at: number }>();
export const ASKED_CALL_TTL_MS = 3 * 60_000;

/** The reason a leg to these digits was dialled for, once. */
export function takeAskedReason(digits: string, now: number = Date.now()): string {
    const x = askedFor.get(digits);
    if (!x) return "";
    askedFor.delete(digits);
    return now - x.at <= ASKED_CALL_TTL_MS ? x.reason : "";
}

export type CallThemResult = { called: true } | { called: false; why: string };

/** May he phone this chat's own number now — inputs looked up, so it can be tested. */
export function decideCallThem(x: { configured: boolean; digits: string; group: boolean; remainingS: number; busy: boolean }): CallThemResult {
    if (!x.configured) return { called: false, why: "phone calls are not set up" };
    if (x.group) return { called: false, why: "a group can't be phoned" };
    if (!x.digits) return { called: false, why: "no phone number is known for this chat" };
    if (x.remainingS <= 0) return { called: false, why: "no call minutes left today" };
    if (x.busy) return { called: false, why: "already on a call with them" };
    return { called: true };
}

/** Whether a call to this chat could be placed at all (told to the model when it sets one up). */
export async function canCallThem(chatId: string, remaining: (chatId: string) => Promise<number>, env: Record<string, string | undefined> = process.env): Promise<CallThemResult> {
    const group = u.isGroupChatId(chatId), lid = /@lid$/i.test(chatId);
    const digits = group || lid ? "" : normalizeNumber(`+${u.phoneDigits(chatId.split("@")[0])}`);
    const configured = callbackConfigured(env);
    const line = digits ? `${digits}@s.whatsapp.net` : "";
    return decideCallThem({ configured, digits, group, remainingS: configured && digits ? await remaining(line) : 0, busy: !!line && live.has(line) });
}

/** Phone the person of this 1:1 chat, saying what the call is for. */
export async function callThem(chatId: string, reason: string, opts: { remaining: (chatId: string) => Promise<number>; env?: Record<string, string | undefined>; fetchImpl?: typeof fetch }): Promise<CallThemResult> {
    const env = opts.env || process.env;
    const d = await canCallThem(chatId, opts.remaining, env);
    const digits = u.isGroupChatId(chatId) || /@lid$/i.test(chatId) ? "" : normalizeNumber(`+${u.phoneDigits(chatId.split("@")[0])}`);
    const tail = digits ? `…${digits.slice(-4)}` : "(no number)";
    if (!d.called) { console.log(`[voice] asked to call ${tail}: not calling (${d.why})`); return d; }
    for (const [k, v] of askedFor) if (Date.now() - v.at > ASKED_CALL_TTL_MS) askedFor.delete(k);
    askedFor.set(digits, { reason: String(reason || "").trim() || "they asked to be called", at: Date.now() });
    const ok = await ring(digits, `${digits}@s.whatsapp.net`, env, opts.fetchImpl, `calling ${tail} as they asked`);
    if (!ok) { askedFor.delete(digits); return { called: false, why: "the call could not be placed" }; }
    return { called: true };
}

// ---------------------------------------------------------------------------

/** Everyone's call time and plan (voiceMinutes.ts). */
export type VoiceMinutesDeps = {
    /** Seconds left today. */
    remaining: (chatId: string) => Promise<number>;
    /** Their plan trusts their caller ID: answered directly, may phone businesses. */
    direct: (chatId: string) => Promise<boolean>;
    /** Their minutes a day; absent: VOICE_FREE_MINUTES. */
    allowance?: (chatId: string) => Promise<number>;
    /** Count a finished call; seconds left after it. */
    used: (chatId: string, seconds: number) => Promise<number>;
    /** The once-a-day "today's call time is used up" note, with the link. */
    limitNote: (chatId: string) => Promise<void>;
};

export type VoiceDeps = {
    /** Absent: no call is answered and nobody is rung back. */
    minutes?: VoiceMinutesDeps;
    client: OpenAI;
    /** Is there a 1:1 chat with them, and what to call them. */
    lookup: (chatId: string) => Promise<{ known: boolean; author: string; language: string; timezone: string; aboutThem: string }>;
    /** Count the call against their 1:1 limit. */
    claimQuota: (chatId: string) => Promise<boolean>;
    /** One ordinary 1:1 turn; the answer, not sent. */
    ask: (chatId: string, author: string, text: string, onStep?: (s: Step) => void) => Promise<string>;
    /** The finished call into their chat history. */
    remember: (chatId: string, callId: string, text: string, author: string, call?: { lines: Line[]; test: boolean }) => Promise<void>;
    /** After a call Gepetel placed to a business: tell them how it went, and the next steps. */
    missionDone?: (mission: Mission, transcript: string) => Promise<void>;
};

const live = new Map<string, string>();       // chatId → callId
const closers = new Map<string, () => void>(); // chatId → how to end a Live session

/** A call on another transport (Grok) holds the line like any other: one at a time, Hang up ends it. */
export function holdLine(chatId: string, id: string, close: () => void): boolean {
    if (live.has(chatId)) return false;
    live.set(chatId, id);
    closers.set(chatId, close);
    return true;
}
export function releaseLine(chatId: string): void { live.delete(chatId); closers.delete(chatId); }

/** End the call someone is on (the test page's Hang up). */
export async function hangUp(chatId: string, deps: { client: OpenAI }): Promise<void> {
    const close = closers.get(chatId);
    if (close) { close(); return; }
    const callId = live.get(chatId);
    if (callId) {
        calls.byId(callId)?.hungUp("hung up from the admin page");
        await deps.client.realtime.calls.hangup(callId).catch(e => console.error(`[voice] ${callId} hangup failed: ${calls.errLine(e)}`));
    }
}
const seen = new Map<string, number>();       // webhook-id → when

/** The call someone is on now, if any. */
export function liveCall(chatId: string): string { return live.get(chatId) || ""; }

/** POST body from OpenAI (raw text) → status to answer with. */
export async function handleWebhook(raw: string, headers: Record<string, any>, deps: VoiceDeps, env: Record<string, string | undefined> = process.env): Promise<number> {
    try {
        await deps.client.webhooks.verifySignature(raw, headers, env.OPENAI_WEBHOOK_SECRET);
    } catch (e: any) {
        console.error(`[voice] webhook rejected: ${calls.errLine(e)}`);
        return 400;
    }
    const id = String(headers["webhook-id"] || "");
    if (id) {
        if (seen.has(id)) { console.log(`[voice] webhook ${id} delivered again, ignored`); return 200; }
        seen.set(id, Date.now());
        for (const [k, t] of seen) if (Date.now() - t > 3_600_000) seen.delete(k);
    }
    const event = JSON.parse(raw);
    // The same pending call is announced by both APIs; exactly one of them
    // decides it (the first accept or reject wins), picked by VOICE_MODEL.
    const type = String(event?.type || "");
    const route = webhookRoute(type, String(event?.data?.type || "sip"), env);
    // Every announcement goes on its call's record (callLog.ts), the ones
    // left alone too: an ignored event used to leave no line at all.
    const note = (annId: string, sh: SipHeader[]) => {
        try {
            const callbackDigits = callbackFor(sh, env.VOICE_CALLBACK_SECRET);
            return calls.announcement(type, annId, sh, { callbackDigits, missionId: outbound.missionIdFromHeaders(sh, env.VOICE_CALLBACK_SECRET), digits: callbackDigits ? "" : callerDigits(sh, env.VOICE_COUNTRY_CODE || "40") });
        } catch (e: any) { console.error(`[voice] call log for ${annId}: ${calls.errLine(e)}`); return calls.ensure(annId); }
    };
    const failed = (annId: string) => (e: any) => { const why = calls.errLine(e); console.error(`[voice] call ${annId} failed: ${why}`); const r = calls.byId(annId); if (r) { r.ev("failed", why); if (!r.acceptedAt) { r.acceptFailed = r.acceptFailed || why; r.end([], 0); } r.flush(); } };
    if (route === "live") {
        const sessionId = String(event.data?.session_id || "");
        if (!sessionId) { console.log(`[voice] webhook ${type} without a session id, ignored`); return 200; }
        // Announced under both Live names during the migration: one decision.
        if (seen.has(`live:${sessionId}`)) { console.log(`[voice] ${sessionId}: announced again (${type}), ignored`); calls.byId(sessionId)?.ev("ignored", `${type}: announced again`); return 200; }
        seen.set(`live:${sessionId}`, Date.now());
        // A leg we dialled ourselves (a call-back, a call to a business) goes
        // out through Twilio's <Dial><Sip>, which has no SRTP, and Live SIP
        // requires it (2026-11-21: "Live SIP calls require SRTP", the line
        // dropped as Anca picked up). Leave it to the realtime announcement.
        const sh = event.data?.sip_headers || [];
        const rec = note(sessionId, sh);
        if (callbackFor(sh, env.VOICE_CALLBACK_SECRET) || outbound.missionIdFromHeaders(sh, env.VOICE_CALLBACK_SECRET)) {
            // The realtime announcement doesn't always come (2026-11-21: only
            // Live ones, the call rang out). The same pending call has the
            // realtime id with the same tail: take it on realtime from here.
            const rtc = realtimeIdFor(sessionId);
            console.log(`[voice] ${sessionId}: a leg we dialled, answering it on realtime as ${rtc || "(no realtime id)"}`);
            rec.ev("to realtime", `a leg we dialled (Live SIP needs SRTP): ${rtc || "no realtime id"}`);
            if (rtc) takeDialled(rtc, sh, deps, env, failed);
            return 200;
        }
        lastLiveEventAt = Date.now();
        rec.set({ route: "live" });
        void takeLiveCall(sessionId, sh, deps, env).catch(failed(sessionId));
    } else if (route === "realtime") {
        const callId = String(event.data?.call_id || "");
        if (!callId) { console.log(`[voice] webhook ${type} without a call id, ignored`); return 200; }
        note(callId, event.data?.sip_headers || []).set({ route: "realtime" });
        void takeCall(callId, event.data?.sip_headers || [], deps, env).catch(failed(callId));
    } else if (route === "realtime-fallback") {
        const callId = String(event.data?.call_id || "");
        if (!callId) { console.log(`[voice] webhook ${type} without a call id, ignored`); return 200; }
        // A leg we dialled ourselves never goes to Live (no SRTP): take it now,
        // every second counts before OpenAI drops the INVITE.
        const sh = event.data?.sip_headers || [];
        const rec = note(callId, sh);
        if (callbackFor(sh, env.VOICE_CALLBACK_SECRET) || outbound.missionIdFromHeaders(sh, env.VOICE_CALLBACK_SECRET)) {
            console.log(`[voice] ${callId}: a leg we dialled, taking it on realtime now`);
            rec.set({ route: "realtime" }).ev("taking it now", "a leg we dialled: realtime at once");
            takeDialled(callId, sh, deps, env, failed);
            return 200;
        }
        // Live gets first go; if no Live announcement shows up, take it here
        // rather than let it ring out.
        const since = Date.now();
        rec.ev("waiting for Live", `${LIVE_GRACE_MS} ms`);
        setTimeout(() => {
            // A Live announcement just before or during the wait has it, unless that accept failed.
            if (lastLiveEventAt >= since - 10_000) {
                console.log(`[voice] ${callId}: Live has this call, realtime announcement ignored`);
                rec.ev("ignored", "Live has this call");
                rec.flush();
                return;
            }
            console.log(`[voice] ${callId}: no Live announcement, answering on realtime`);
            rec.set({ route: "realtime-fallback" }).ev("no Live announcement", "answering on realtime");
            void takeCall(callId, event.data?.sip_headers || [], deps, env).catch(failed(callId));
        }, LIVE_GRACE_MS);
    } else {
        const annId = String(event?.data?.session_id || event?.data?.call_id || event?.id || "?");
        console.log(`[voice] webhook ${type || "?"} (${String(event?.data?.type || "-")}, ${annId}) ignored: not an incoming call this route takes`);
    }
    return 200;
}

/** end_call is honoured only after a goodbye: his last line says one, or theirs does. */
export function mayHangUp(lines: Line[]): boolean {
    // His goodbye counts if he said it at any point since they last spoke, not
    // only in his very last line: on 2026-12-07 he said "Take care, and goodbye
    // for now", added "Quick update on that WhatsApp message." in the next
    // breath, and end_call was refused, though they had asked him to end it.
    const lastThem = lines.map(l => l.who).lastIndexOf("them");
    const mineSince = lines.slice(lastThem + 1).filter(l => l.who === "gepetel");
    const theirs = lines.filter(l => l.who === "them").slice(-3);
    return mineSince.some(l => isGoodbye(l.text))
        || (!!theirs.length && isGoodbye(theirs[theirs.length - 1].text))
        // They asked him to end it — a few lines back still counts: what
        // follows is often noise the transcription invents.
        || theirs.some(l => asksToEndCall(l.text));
}

/** "end this call", "you can hang up", "închide", "poți să închizi". */
export function asksToEndCall(text: string): boolean {
    const t = String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return /\b(end (the|this) call|hang up|close the call|inchide(ti)?( (apelul|telefonul))?\b|poti (sa )?inchizi|inchizi tu)/.test(t);
}

/** The realtime call id of a Live SIP session: the same pending call, the same tail. */
export function realtimeIdFor(liveSessionId: string): string {
    const m = String(liveSessionId || "").match(/^live_(u\d+_[A-Za-z0-9]+)$/);
    return m ? `rtc_${m[1]}` : "";
}

// A dialled leg is announced up to three times (Live and realtime, and again
// when Twilio retries the INVITE); it is taken once per call id.
const dialledTaken = new Map<string, number>();
function takeDialled(callId: string, sh: SipHeader[], deps: VoiceDeps, env: Record<string, string | undefined>, failed: (id: string) => (e: any) => void): void {
    const now = Date.now();
    for (const [k, t] of dialledTaken) if (now - t > 10 * 60_000) dialledTaken.delete(k);
    if (dialledTaken.has(callId)) return;
    dialledTaken.set(callId, now);
    void takeCall(callId, sh, deps, env).catch(failed(callId));
}

/** Which handler decides an incoming-call webhook, or none. With Live as the
 *  choice, a realtime announcement is the fallback ("realtime-fallback"): the
 *  project's webhook may only send realtime.call.incoming (2026-11-21: every
 *  call was answered 200 and dropped, because Live never got its event). */
export function webhookRoute(type: string, transport: string, env: Record<string, string | undefined> = process.env): "live" | "realtime" | "realtime-fallback" | null {
    if (phoneUsesLive(env)) {
        if ((type === "live.transport.incoming" || type === "live.call.incoming") && transport === "sip") return "live";
        return type === "realtime.call.incoming" ? "realtime-fallback" : null;
    }
    return type === "realtime.call.incoming" ? "realtime" : null;
}

/** How long a realtime announcement waits for the Live one before taking the call itself. */
export const LIVE_GRACE_MS = 2000;
let lastLiveEventAt = 0;

/** Who is calling, and may they — the same checks for both APIs. */
async function screenCall(headers: SipHeader[], deps: VoiceDeps, env: Record<string, string | undefined>) {
    // A signed call-back says who it is for; otherwise the caller ID.
    const forWhom = callbackFor(headers, env.VOICE_CALLBACK_SECRET);
    const digits = forWhom || callerDigits(headers, env.VOICE_COUNTRY_CODE || "40");
    const chatId = digits ? `${digits}@s.whatsapp.net` : "";
    const who = chatId ? await deps.lookup(chatId) : null;
    // Everyone talks within today's minutes (voiceMinutes.ts). A `direct` plan
    // is answered on its caller ID; anyone else only on our own signed
    // call-back — their caller ID alone proves nothing.
    const known = !!who?.known && !!deps.minutes;
    const direct = known ? await deps.minutes!.direct(chatId) : false;
    const remainingS = known ? await deps.minutes!.remaining(chatId) : 0;
    const free = known && remainingS <= 0 ? await allowanceOf(deps.minutes!, chatId, env) : 0;
    const route = vm.routeCall({ digits, direct, knownUser: !!who?.known, signedLeg: !!forWhom, free, remainingS });
    const allowed = route.route === "answer";
    let d = decide({
        enabled: enabled(env), digits, allowed,
        knownUser: !!who?.known, busy: live.has(chatId),
        // Counted only for a call that would otherwise be taken.
        quotaAllowed: allowed && !!who?.known && !live.has(chatId) ? await deps.claimQuota(chatId) : true,
    });
    if (!d.accept && enabled(env) && digits && !allowed) {
        d = route.route === "callback" ? { accept: false, status: 603, why: "caller ID not trusted: ringing them back on their own number" }
            : route.route === "limit-note" ? { accept: false, status: 603, why: "no call minutes left today" }
            : route.route === "reject" ? { accept: false, status: 403, why: route.why } : d;
    }
    const limitS = route.route === "answer" && route.limited ? route.remainingS : undefined;
    return { d, who, chatId, digits, route: route.route, limitS, calledBack: !!forWhom, tail: digits ? `…${digits.slice(-4)}` : "(no number)" };
}

/** Their minutes a day, for telling "used up" from "calls are off". */
async function allowanceOf(minutes: VoiceMinutesDeps, chatId: string, env: Record<string, string | undefined>): Promise<number> {
    return minutes.allowance ? minutes.allowance(chatId) : vm.freeMinutes(env);
}

/** After turning a call down: someone not answered on their caller ID is rung back, or told today's time is used up. */
function afterReject(route: string, digits: string, deps: VoiceDeps, env: Record<string, string | undefined>): void {
    if (!deps.minutes || (route !== "callback" && route !== "limit-note")) return;
    void callBack(`+${digits}`, { knownUser: async () => true, minutes: deps.minutes, env })
        .catch(e => console.error(`[voice] ringing …${digits.slice(-4)} back failed: ${calls.errLine(e)}`));
}

/** A signed leg of a call Gepetel placed to a business (voiceOutbound.ts), if this is one. */
function missionOf(headers: SipHeader[], env: Record<string, string | undefined>): Mission | undefined {
    if (!outbound.outboundEnabled(env)) return undefined;
    const id = outbound.missionIdFromHeaders(headers, env.VOICE_CALLBACK_SECRET);
    return id ? outbound.getMission(id) : undefined;
}

/** The business on the line, as the call code sees "who". */
async function missionWho(m: Mission, deps: VoiceDeps): Promise<Who> {
    // The brief already has what the call needs; looking them up (history,
    // memory) took seconds the other side spent hearing a ring tone, and
    // OpenAI dropped the call before it was accepted (2026-11-21).
    const them = m.author && m.timezone ? null : await deps.lookup(m.chatId).catch(() => null);
    return { author: m.author || them?.author || "", language: m.call_language, timezone: m.timezone || them?.timezone || "Europe/Bucharest", aboutThem: "", mission: m };
}

/** The screen's decision onto the call's record. */
function screened(rec: ReturnType<typeof calls.ensure>, d: Decision, who: { author: string } | null, chatId: string, tail: string, route: string, limitS: number | undefined, calledBack: boolean): void {
    rec.set({ chatId, name: who?.author || "", tail: tail.startsWith("…") ? tail : "", direction: calledBack ? "callback" : undefined });
    rec.ev("screened", d.accept ? `accept (${route}${limitS !== undefined ? `, ${limitS}s left today` : ""})` : `reject ${d.status}: ${d.why} (${route})`);
}

/** A call turned down: its record is finished (a call-back, if any, is its own record). */
function rejected(rec: ReturnType<typeof calls.ensure>, route: string): void {
    rec.rejected = rec.timeline.filter(e => e.event === "screened").pop()?.detail?.replace(/^reject /, "") || "rejected";
    if (route === "callback") rec.ev("ringing them back");
    else if (route === "limit-note") rec.ev("limit note");
    rec.end([], 0);
    rec.flush();
}

/** Exported for the tests: handleWebhook sends every call to a business to Realtime (Live SIP needs SRTP), so no webhook reaches that half. */
export async function takeLiveCall(sessionId: string, headers: SipHeader[], deps: VoiceDeps, env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch): Promise<void> {
    const api = (what: string, body: any) => fetchImpl(`https://api.openai.com/v1/live/sessions/${encodeURIComponent(sessionId)}/${what}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const model = liveModel(env);
    const rec = calls.ensure(sessionId).set({ model, route: "live" });
    const acceptFailed = async (r: any, what: string, forChat: string) => {
        const raw = await r.text().catch(() => "");
        countRefused("live", model, refusal(r.status, raw), forChat, sessionId);
        const body = calls.oneLine(raw);
        rec.acceptFailed = `${r.status} ${body}`;
        rec.ev("accept failed", rec.acceptFailed);
        rec.flush();
        console.error(`[voice] ${sessionId} accept failed for ${what}: ${r.status} ${body}`);
    };
    const mission = missionOf(headers, env);
    if (mission) {
        // Our own call to a business: the brief, not the caller checks.
        const mw = await missionWho(mission, deps);
        rec.set({ direction: "outbound-mission", chatId: mission.chatId, name: mw.author, business: mission.business_name, missionId: mission.id, test: !!mission.test }).ev("screened", `the call to ${mission.business_name}`);
        const key = `mission:${mission.id}`;
        live.set(key, sessionId);
        rec.ev("accept sent");
        const r = await api("accept", liveAcceptBody(mw, env)).catch(e => ({ ok: false, status: 0, text: async () => calls.errLine(e) }) as any);
        if (!r.ok) { live.delete(key); await acceptFailed(r, `the call to ${mission.business_name}`, mission.chatId); return; }
        console.log(`[voice] ${sessionId} accepted in ${rec.accepted()} ms (route ${rec.route}, call to ${mission.business_name})`);
        rec.flush();
        console.log(`[voice] call to ${mission.business_name} connected on ${model} (${sessionId})`);
        await runLiveCall(sessionId, mission.chatId, { ...mw, sip: true, lineKey: key }, deps, env, fetchImpl)
            .finally(() => { live.delete(key); closers.delete(key); });
        return;
    }
    const { d, who, chatId, digits, route, limitS, calledBack, tail } = await screenCall(headers, deps, env);
    screened(rec, d, who, chatId, tail, route, limitS, calledBack);
    if (!d.accept) {
        console.log(`[voice] call from ${tail} rejected: ${d.why}`);
        const r = await api("reject", { status_code: d.status }).catch(e => { console.error(`[voice] ${sessionId} reject failed: ${calls.errLine(e)}`); rec.ev("reject failed", calls.errLine(e)); return null; });
        if (r && !r.ok) { const t = calls.oneLine(await r.text().catch(() => "")); console.error(`[voice] ${sessionId} reject failed: ${r.status} ${t}`); rec.ev("reject failed", `${r.status} ${t}`); }
        rejected(rec, route);
        afterReject(route, digits, deps, env);
        return;
    }
    live.set(chatId, sessionId);
    rec.ev("accept sent");
    const r = await api("accept", liveAcceptBody({ ...who!, calledBack }, env)).catch(e => ({ ok: false, status: 0, text: async () => calls.errLine(e) }) as any);
    if (!r.ok) {
        live.delete(chatId);
        lastLiveEventAt = 0;   // Live couldn't take it: the realtime announcement may
        await acceptFailed(r, tail, chatId);
        return;
    }
    console.log(`[voice] ${sessionId} accepted in ${rec.accepted()} ms (route ${rec.route})`);
    rec.flush();
    console.log(`[voice] call from ${tail} accepted on ${model} (${sessionId})`);
    await runLiveCall(sessionId, chatId, { ...who!, calledBack, sip: true, limitS }, deps, env, fetchImpl)
        .finally(() => { live.delete(chatId); closers.delete(chatId); });
}

async function takeCall(callId: string, headers: SipHeader[], deps: VoiceDeps, env: Record<string, string | undefined>): Promise<void> {
    const model = realtimeModel(env);
    const rec = calls.ensure(callId).set({ model });
    const acceptFailed = (e: any, session: ReturnType<typeof sessionConfig>, what: string, forChat: string) => {
        realtimeRefused(deps.client, session, e, forChat, callId);
        rec.acceptFailed = calls.errLine(e);
        rec.ev("accept failed", rec.acceptFailed);
        rec.flush();
        console.error(`[voice] ${callId} accept failed for ${what}: ${rec.acceptFailed}`);
    };
    const mission = missionOf(headers, env);
    if (mission) {
        const mw = await missionWho(mission, deps);
        rec.set({ direction: "outbound-mission", chatId: mission.chatId, name: mw.author, business: mission.business_name, missionId: mission.id, test: !!mission.test }).ev("screened", `the call to ${mission.business_name}`);
        rec.ev("accept sent");
        const session = sessionConfig({ ...mw, dialled: true }, env);
        try { await deps.client.realtime.calls.accept(callId, session as any); }
        catch (e: any) {
            acceptFailed(e, session, `the call to ${mission.business_name}`, mission.chatId);
            // Their phone never rang: place it again (voiceOutbound.redialMission).
            if (!mission.test) void outbound.redialMission(mission.id, env).catch(err => console.error(`[voice] redial failed: ${calls.errLine(err)}`));
            return;
        }
        outbound.missionConnected(mission.id);
        console.log(`[voice] ${callId} accepted in ${rec.accepted()} ms (route ${rec.route || "realtime"}, call to ${mission.business_name})`);
        rec.flush();
        console.log(`[voice] call to ${mission.business_name} connected (${callId})`);
        await runCall(callId, mission.chatId, mw, deps, env);
        return;
    }
    const { d, who, chatId, digits, route, limitS, calledBack: calledBackLeg, tail } = await screenCall(headers, deps, env);
    screened(rec, d, who, chatId, tail, route, limitS, calledBackLeg);
    // A call they asked for (callThem) rather than a missed call rung back.
    const reason = calledBackLeg ? takeAskedReason(digits) : "";
    if (reason) rec.ev("a call they asked for", reason);
    if (!d.accept) {
        console.log(`[voice] call from ${tail} rejected: ${d.why}`);
        await deps.client.realtime.calls.reject(callId, { status_code: d.status }).catch(e => { console.error(`[voice] ${callId} reject failed: ${calls.errLine(e)}`); rec.ev("reject failed", calls.errLine(e)); });
        rejected(rec, route);
        afterReject(route, digits, deps, env);
        return;
    }
    live.set(chatId, callId);
    rec.ev("accept sent");
    const session = sessionConfig({ ...who!, calledBack: calledBackLeg, dialled: calledBackLeg, reason }, env);
    try {
        await deps.client.realtime.calls.accept(callId, session as any);
    } catch (e: any) {
        live.delete(chatId);
        acceptFailed(e, session, tail, chatId);
        return;
    }
    console.log(`[voice] ${callId} accepted in ${rec.accepted()} ms (route ${rec.route || "realtime"})`);
    rec.flush();
    console.log(`[voice] call from ${tail} accepted (${callId})`);
    await runCall(callId, chatId, { ...who!, calledBack: calledBackLeg, limitS }, deps, env).finally(() => live.delete(chatId));
}

/**
 * How a call's control socket is reached and ended. The default is OpenAI's
 * sideband for a Realtime call; Grok (voiceGrok.ts) brings its own socket,
 * session setup and audio relay but shares everything else — the tools, the
 * narration, the transcript into history.
 */
export type CallIO = {
    open: () => WebSocket;
    hangup: () => void | Promise<unknown>;
    /** First thing on open (default: the greeting). */
    onOpen?: (send: (o: any) => void) => void;
    /** Extra fields on a status line's response.create (OpenAI: no tools). */
    progressExtra?: Record<string, any>;
    /** Every event, before the shared handling; may add lines of its own. */
    onEvent?: (ev: any, lines: Line[]) => void;
    /** A finished ask, for the test page's timing. */
    onAsk?: (request: string, seconds: number) => void;
};

export function runCall(callId: string, chatId: string, who: { author: string; language: string; timezone: string; calledBack?: boolean; test?: boolean; limitS?: number; mission?: Mission }, deps: VoiceDeps, env: Record<string, string | undefined>, io?: CallIO): Promise<void> {
    return new Promise(resolve => {
        const startedAt = new Date();
        const model = realtimeModel(env);
        const q = quality.begin(callId, io ? "grok-voice" : model);
        const rec = callRecord(callId, chatId, who, io ? "grok-voice" : model, io ? "grok" : "webrtc");
        const lines: Line[] = [];
        const ws = io ? io.open() : new WebSocket(`wss://api.openai.com/v1/realtime?call_id=${encodeURIComponent(callId)}`, {
            headers: { Authorization: `Bearer ${env.OPENAI_API_KEY || ""}` },
        });
        const send = (o: any) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
        const hangup = () => io ? Promise.resolve(io.hangup()) : deps.client.realtime.calls.hangup(callId).catch(() => {});
        // A cap on the cost of one call, and today's minutes.
        const timers = vm.callTimers(who.test ? undefined : who.limitS, Number(who.mission ? env.VOICE_OUTBOUND_MAX_MINUTES || 10 : env.VOICE_MAX_MINUTES || 15));
        const cap = setTimeout(() => { console.log(`[voice] ${callId}: time limit, hanging up`); rec.hungUp("time limit"); void hangup(); }, timers.endAtMs);
        // A business call: they speak first; on hold for 5 minutes, give up.
        let heardThem = false;
        let idle: ReturnType<typeof setTimeout> | undefined;
        const stillThere = () => { if (!who.mission) return; clearTimeout(idle); idle = setTimeout(() => { console.log(`[voice] ${callId}: nobody for 5 minutes, giving up`); rec.hungUp("nobody for 5 minutes"); void hangup(); }, 5 * 60_000); };
        let opener: ReturnType<typeof setTimeout> | undefined;
        // A leg we dialled (dial-first): their phone is still ringing when the
        // session opens. Nothing is said, and nothing they "say" counts, until
        // Twilio reports the answer; then the silence ladder runs.
        const dialled = !io && !who.test && (!!who.mission || !!who.calledBack);
        const answerKey = who.mission ? who.mission.id : `cb_${chatId.split("@")[0]}`;
        let answered = !dialled;
        const ladder: ReturnType<typeof setTimeout>[] = [];
        const say = (instructions: string, what: string) => { if (heardThem || responding) return; responding = true; rec.ev(what, "nobody spoke"); send({ type: "response.create", response: { instructions } }); };
        const onAnswer = () => {
            if (answered) return;
            answered = true;
            rec.ev("they answered");
            console.log(`[voice] ${callId}: they answered`);
            // Explicitly back on: a partial update kept create_response:false from
            // the ringing phase and he never answered (2026-11-21, test call).
            // The greeting can't be cut off by a second "Alo" (it still hasn't reached
            // them over the line); interruptions come back once it's done.
            send({ type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: { ...TURN_DETECTION, create_response: true, interrupt_response: false } } } } });
            ladder.push(setTimeout(() => say(who.mission ? outbound.openingInstructions(who.mission) : silentLine(who.language, who.author), who.mission ? "opening sent" : "silent-line sent"), SILENCE_LADDER_MS[0]));
            ladder.push(setTimeout(() => say(stillThereLine(who.language), "are-you-there sent"), SILENCE_LADDER_MS[1]));
            ladder.push(setTimeout(() => {
                if (heardThem) return;
                console.log(`[voice] ${callId}: silence after the answer, hanging up`);
                say(silentByeLine(who.language), "silent-bye sent");
                rec.hungUp("silence after the answer");
                setTimeout(() => void hangup(), 4000);
            }, SILENCE_LADDER_MS[2]));
        };
        let wrapPending = false;
        const wrapUp = () => {
            console.log(`[voice] ${callId}: today's call time almost up, wrapping up`);
            if (responding) { wrapPending = true; return; }
            rec.ev("wrap-up sent");
            responding = true;
            send({ type: "response.create", response: { instructions: wrapUpInstructions(who.language), ...(io ? io.progressExtra || {} : { tool_choice: "none" }) } });
        };
        const wrap = timers.wrapAtMs !== null ? setTimeout(wrapUp, timers.wrapAtMs) : undefined;
        let finished = false;
        const finish = async () => {
            if (finished) return;
            finished = true;
            clearTimeout(cap);
            clearTimeout(wrap);
            clearTimeout(idle);
            clearTimeout(opener);
            for (const t of ladder) clearTimeout(t);
            if (dialled) outbound.offAnswered(answerKey);
            const billed = await countMinutes(chatId, who, startedAt, deps);
            rec.end(lines, billed);
            const text = who.mission ? outbound.transcriptFor(who.mission, lines, startedAt, new Date()) : markTest(transcript(lines, startedAt, new Date(), who.timezone), !!who.test);
            console.log(`[voice] ${callId} ended after ${Math.round((Date.now() - startedAt.getTime()) / 1000)}s, ${lines.length} lines`);
            { const log = q.end(s => { rec.quality = s; rec.flush(); }); if (who.test) quality.finishTest(chatId, log); else log(); }
            rec.flush();
            await usage.inChat(chatId, () => deps.remember(chatId, callId, text, who.author, who.mission ? undefined : { lines, test: !!who.test })).catch(e => console.error(`[voice] saving the call failed: ${calls.errLine(e)}`));
            if (who.mission && deps.missionDone) void usage.inChat(chatId, () => deps.missionDone!(who.mission!, text)).catch(e => console.error(`[voice] after the call to ${who.mission?.business_name}: ${calls.errLine(e)}`));
            resolve();
        };

        // Who is talking: a response being produced, or them. A status line
        // never cuts in on either, and a new response waits for the last one.
        let responding = false, theyTalk = false, createWhenDone = false, lastResponseAt = 0, spokeAt = 0;
        let pendingEnd: string | null = null;
        const asks = askLine();
        let openedReply = false, interruptOn = false;
        const respond = () => { if (responding) createWhenDone = true; else { responding = true; send({ type: "response.create" }); } };
        ws.on("open", () => {
            rec.connected();
            if (io?.onOpen) { io.onOpen(send); return; }
            if (dialled) {
                // Their phone rings now; wait for the answer (or their first words).
                stillThere();
                outbound.onAnswered(answerKey, onAnswer);
                return;
            }
            if (who.mission) {
                // Whoever picks up says hello first; a silent line gets our opening.
                stillThere();
                opener = setTimeout(() => { if (!heardThem && !responding) { responding = true; rec.ev("opening sent", "nobody spoke first"); send({ type: "response.create", response: { instructions: outbound.openingInstructions(who.mission!) } }); } }, 5000);
                return;
            }
            if (who.calledBack) {
                // We rang them: they speak first; a silent line gets "alo?".
                opener = setTimeout(() => { if (!heardThem && !responding) { responding = true; rec.ev("silent-line sent", "nobody spoke first"); send({ type: "response.create", response: { instructions: silentLine(who.language, who.author) } }); } }, CALLBACK_WAIT_MS);
                return;
            }
            // Pick up the phone: a short greeting, in their language.
            rec.ev("greeting sent");
            send({ type: "response.create", response: { instructions: greeting(who.language, false, who.author) } });
        });
        ws.on("message", async (buf: WebSocket.RawData) => {
            let ev: any;
            try { ev = JSON.parse(buf.toString()); } catch { return; }
            io?.onEvent?.(ev, lines);
            q.event(ev);
            if (ev.type === "response.created") { responding = true; lastResponseAt = Date.now(); }
            // On SIP the audio doesn't come over this socket; its transcript does, as it plays.
            if ((ev.type === "response.output_audio.delta" || ev.type === "response.output_audio_transcript.delta") && !spokeAt) { spokeAt = Date.now(); rec.ev("Gepetel starts speaking"); }
            if (ev.type === "response.done") spokeAt = 0;
            // The bill, as it accrues (llmUsage.ts). Not ours to count when the voice is someone else's (io).
            if (!io && ev.type === "response.done" && ev.response?.usage) usage.recordRealtime(model, ev.response.usage, { chatId, site: "voice:call", ref: callId });
            if (!io && ev.type === "conversation.item.input_audio_transcription.completed") usage.recordTranscription(TRANSCRIBE_MODEL, ev, { chatId, site: "voice:call", ref: callId });
            // What they said is lost to the transcript, but the voice model heard it: the call goes on.
            if (!io && ev.type === "conversation.item.input_audio_transcription.failed") {
                rec.ev("transcription failed", calls.errLine(ev.error || ev));
                usage.failed(TRANSCRIBE_MODEL, ev.error || {}, { api: "transcription", site: "voice:call", chatId, ref: callId, event: true });
            }
            if (ev.type === "response.done" && dialled && answered && !interruptOn) {
                interruptOn = true;
                send({ type: "session.update", session: { type: "realtime", audio: { input: { turn_detection: { ...TURN_DETECTION, create_response: true, interrupt_response: true } } } } });
            }
            if (ev.type === "response.done" && pendingEnd !== null) {
                const id = pendingEnd; pendingEnd = null;
                // This response's own words: its transcript may land after response.done.
                const said = (ev.response?.output || []).flatMap((o: any) => (o?.content || []).map((c: any) => String(c?.transcript || c?.text || ""))).join(" ");
                if (mayHangUp(said.trim() ? [...lines, { who: "gepetel" as const, text: said }] : lines)) {
                    rec.hungUp("end_call (goodbye)");
                    setTimeout(() => void hangup(), 2500);
                } else {
                    console.log(`[voice] ${callId}: end_call without a goodbye, kept the line open`);
                    rec.ev("end_call refused", "no goodbye said yet");
                    send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: id, output: "Not hung up: nobody has said goodbye yet. Keep the conversation going — wait for their answer. Hang up only after you've both said goodbye." } });
                }
            }
            else if (ev.type === "response.done") {
                responding = false;
                if (wrapPending) { wrapPending = false; wrapUp(); }
                else if (createWhenDone) { createWhenDone = false; respond(); }
            } else if (ev.type === "input_audio_buffer.speech_started") theyTalk = true;
            else if (ev.type === "input_audio_buffer.speech_stopped") theyTalk = false;
            if (ev.type === "input_audio_buffer.speech_started" && answered) { heardThem = true; stillThere(); rec.them(); }
            // Before the answer it's the ring tone — unless real words come
            // through (the notice got lost): then they did pick up.
            if (!answered && ev.type === "conversation.item.input_audio_transcription.completed" && /\p{L}{2,}/u.test(String(ev.transcript || ""))) { onAnswer(); heardThem = true; lines.push({ who: "them", text: String(ev.transcript) }); rec.them(); respond(); }
            // A dialled leg: they spoke and nothing started answering them —
            // answer anyway rather than leave them saying "alo?" into silence.
            // Their first "Alo": answer the moment it ends, no waiting to see if
            // they go on.
            // Not once turn detection answers on its own (interruptOn): the server
            // starts that response itself, and a second response.create on top of
            // it is refused (2026-12-07: "conversation_already_has_active_response",
            // and the greeting said twice).
            if (dialled && answered && !openedReply && !interruptOn && ev.type === "input_audio_buffer.speech_stopped" && !responding) {
                openedReply = true;
                rec.ev("answering their hello at once");
                respond();
            }
            if (dialled && answered && ev.type === "input_audio_buffer.speech_stopped") {
                const at = Date.now();
                setTimeout(() => { if (!responding && lastResponseAt < at && !finished) { rec.ev("nudged a reply", "turn detection didn't start one"); respond(); } }, 800);
            }
            if (ev.type === "error") { console.error(`[voice] ${callId} realtime error: ${calls.errLine(ev.error || ev)}`); rec.ev("realtime error", calls.errLine(ev.error || ev)); }
            if (ev.type === "conversation.item.input_audio_transcription.completed" && ev.transcript && answered) {
                lines.push({ who: "them", text: String(ev.transcript) });
                rec.them();
                if (who.mission && outbound.isVoicemail(String(ev.transcript))) { console.log(`[voice] ${callId}: voicemail, hanging up`); rec.hungUp("voicemail"); void hangup(); }
            } else if (ev.type === "response.output_audio_transcript.done" && ev.transcript) {
                lines.push({ who: "gepetel", text: String(ev.transcript) });
                rec.us();
            } else if (ev.type === "response.function_call_arguments.done") {
                let args: any = {};
                try { args = JSON.parse(ev.arguments || "{}"); } catch { /* empty */ }
                if (ev.name === "end_call") {
                    // Decided once this response is done and its words are in:
                    // a goodbye must actually have been said (2026-11-21: he
                    // asked "Cum ți se pare?" and hung up in the same breath).
                    pendingEnd = String(ev.call_id || "");
                    return;
                }
                let output = "";
                if (ev.name === "ask_gepetel") {
                    const request = String(args.request || "").trim();
                    console.log(`[voice] ${callId} ask: ${request.slice(0, 200)}`);
                    rec.ev("ask", request.slice(0, 200));
                    if (asks.busy()) rec.ev("ask waits", "another is being answered");
                    output = await asks.run(request, async also => {
                        const narrator = new Narrator((what, fallback) => {
                            responding = true;
                            send({ type: "response.create", response: { instructions: progressInstructions(who.language, what, fallback), ...(io ? io.progressExtra || {} : { tool_choice: "none" }) } });
                        }, () => responding || theyTalk);
                        narrator.start();
                        const askedAt = Date.now();
                        let got = "";
                        try { got = await usage.inChat(chatId, () => deps.ask(chatId, who.author, askNote(request, lines, also), st => narrator.step(st))); }
                        catch (e: any) { got = "Something went wrong on my side — tell them to try again in a minute, or write in the chat."; console.error(`[voice] ${callId} ask failed: ${calls.errLine(e)}`); rec.ev("ask failed", calls.errLine(e)); }
                        const took = narrator.finish();
                        console.log(`[voice] ${callId} ask took ${took}`);
                        rec.ask(request, Date.now() - askedAt, took);
                        io?.onAsk?.(request, (Date.now() - askedAt) / 1000);
                        return got;
                    });
                    if (!output) { rec.ev("nothing new", request.slice(0, 120)); output = NOTHING_TO_ADD; }
                } else {
                    console.log(`[voice] ${callId}: unknown tool ${String(ev.name || "?")}`);
                    rec.ev("unknown tool", String(ev.name || "?"));
                    output = `unknown tool: ${ev.name}`;
                }
                send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: ev.call_id, output: output || "(nothing to say)" } });
                respond();
            } else if (ev.type === "error") {
                console.error(`[voice] ${callId} error: ${calls.oneLine(JSON.stringify(ev.error || ev))}`);
                rec.ev("error", JSON.stringify(ev.error || ev));
            }
        });
        ws.on("close", (code: number) => { rec.ev("socket closed", String(code || "")); rec.hungUp("line closed"); void finish(); });
        ws.on("error", (e: any) => { console.error(`[voice] ${callId} socket: ${calls.errLine(e)}`); rec.hungUp(`socket error: ${calls.errLine(e, 200)}`); void finish(); });
    });
}

export default { askedCallOpening, takeAskedReason, decideCallThem, canCallThem, callThem, ASKED_CALL_TTL_MS, mayHangUp, realtimeIdFor, TURN_DETECTION, SILENCE_LADDER_MS, stillThereLine, silentByeLine, CHAT_MARK, splitForChat, spokenAfterSend, wrapUpInstructions, holdLine, releaseLine, runCall, MALE_VOICES, LIVE_MODEL, LIVE_MODELS, LIVE_VOICE, isLiveModel, liveModel, realtimeModel, phoneUsesLive, liveSession, liveSessionBody, liveAcceptBody, isGoodbye, hearThem, goodbyeSaid, asksToEndCall, toThem, GOODBYE_GRACE_MS, webhookRoute, delegatedRequest, addDelta, hangUp, progressInstructions, Narrator, transcriptionHint, transcriptionLanguages, writtenName, firstName, silentLine, CALLBACK_WAIT_MS, liveCall, sessionConfig, callIdFromLocation, markTest, startBrowserCall, enabled, normalizeNumber, callerDigits, decide, instructions, greeting, transcript, askNote, handleWebhook, callbackSig, callbackFor, callbackTwiml, callbackConfigured, decideCallback, callBack, ASK_TOOL, END_TOOL };
