// Gepetel phones a business for someone (off unless VOICE_ENABLED=1 and
// VOICE_OUTBOUND=1; family only for now): "sună la Bun și rezervă o masă".
//
// The 1:1 chat finds the number and confirms with them first (dm.txt), then
// calls call_business. Twilio rings the business from Gepetel's verified
// number; once they pick up, its TwiML dials OpenAI's SIP endpoint with a
// signed x-gepetel-mission header, and the incoming-call webhook (voice.ts)
// accepts that leg with the brief below instead of the usual call prompt. The
// audio never passes through this process.
//
// After the call the transcript goes into their chat, an outcome is read out
// of it, and an ordinary 1:1 turn tells them how it went and does the next
// sensible things (the calendar, the people going) under the chat's own rules.
import crypto from "crypto";
import OpenAI from "openai";
import p from "./prompts.js";
import u from "./util.js";
import vm from "./voiceMinutes.js";
import calls from "./callLog.js";

export type Mission = {
    id: string;
    /** Whose errand: their 1:1 chat. */
    chatId: string;
    author: string;
    timezone: string;
    business_name: string;
    /** Digits with the country code, no "+". */
    phone: string;
    goal: string;
    must_have: string;
    acceptable_range: string;
    may_share: { name?: string; phone_for_booking?: string };
    questions_to_ask: string[];
    /** The language to speak to the business in. */
    call_language: string;
    createdAt: number;
    /** From the admin page: the creator plays the business in the browser. */
    test?: boolean;
    /** The creator, from his Claude connector, may have any number called —
     *  a person too. Never set from the tool's arguments. */
    anyNumber?: boolean;
};

export function outboundEnabled(env: Record<string, string | undefined> = process.env): boolean {
    return env.VOICE_ENABLED === "1" && env.VOICE_OUTBOUND === "1";
}

/** The group prompt's line on phoning a business ({{businesscalls}} in
 *  group-reply.txt). call_business only exists in a 1:1 chat, and a group that
 *  was never told so improvised "nothing is connected here, my boss sold the
 *  feature" (GEP-144). So with calls on he points the asker to his private chat;
 *  with calls off he says plainly he can't, rather than sending them there for
 *  nothing. */
export function groupCallsLine(on: boolean = outboundEnabled()): string {
    return on
        ? "- Phoning a business (book a table, ask them something, check they're open) is real, but it happens in a private chat: whoever wants it writes to you 1:1 and you call from there. Asked here — \"sună-i și rezervă\", \"call them and book\", or told someone said you can — answer in ONE short line pointing them to your private chat (\"Scrie-mi în privat și sun eu să rezerv.\"). Never say you have no phone, can't call, or that nothing is connected. Then do the part you can do here: count who's coming, find the place with `get_place_info`, a poll. Phoning a private person (a friend, someone's wife) stays a no."
        : "- You can't phone places (a restaurant, a shop) yet. Asked to call and book, say so plainly in one line — no reason invented, nothing about what is or isn't connected, no blame on anyone — then do the part you can do here: count who's coming, find the place and its number with `get_place_info` so someone can call, a poll.";
}

/** Everything a real outbound call needs is set. */
export function outboundConfigured(env: Record<string, string | undefined> = process.env): boolean {
    return outboundEnabled(env) && ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "VOICE_CALLER_ID", "OPENAI_PROJECT_ID", "VOICE_CALLBACK_SECRET"].every(k => !!env[k]);
}

/** A phone number as digits with the country code; "" if it isn't one.
 *  "+40 21 …", "0040…", "021 …" (national, takes `cc`) all work. */
export function businessNumber(raw: string, cc: string = "40"): string {
    const s = String(raw || "").trim();
    if (!s || /[^\d+\s().\/-]/.test(s)) return "";
    let d = s.replace(/\D/g, "");
    if (!d) return "";
    if (s.startsWith("+")) { /* international */ }
    else if (d.startsWith("00")) d = d.slice(2);
    else if (d.startsWith("0")) d = cc + d.slice(1);
    return d.length >= 8 && d.length <= 15 ? d : "";
}

/** Whether someone's call plan is `direct` (voiceMinutes.ts); injectable for tests. */
/** Their call plan, as far as phoning a business goes: trusted or not, and
 *  the call time left today. A plain boolean (old callers, tests) means
 *  trusted-or-not with time to spare. */
export type PlanOf = (chatId: string) => Promise<boolean | { direct: boolean; remainingS: number }>;
export type IsDirect = PlanOf;
const planOf: PlanOf = async chatId => { const p = await vm.plan(chatId); return { direct: p.direct, remainingS: p.remainingS }; };
async function readPlan(chatId: string, f: PlanOf): Promise<{ direct: boolean; remainingS: number }> {
    const p = await f(chatId);
    return typeof p === "boolean" ? { direct: p, remainingS: p ? 3600 : 0 } : p;
}
/** Whether a number is publicly listed for that business (oai.verifyBusinessPhone). */
export type VerifyBusiness = (name: string, digits: string) => Promise<{ verified: boolean; listing?: string }>;

/** A business call needs at least this much of today's call time. */
export const MIN_CALL_S = 60;

/** call_business is offered in anyone's 1:1 chat: the call's minutes come
 *  off their own call time (startMission checks there's enough), so it is
 *  open to all, the way calling Gepetel is. */
export async function toolAvailable(chatId: string, env: Record<string, string | undefined> = process.env, _plan?: PlanOf): Promise<boolean> {
    return outboundEnabled(env) && /^\d{8,15}@s\.whatsapp\.net$/.test(String(chatId || ""));
}

// --- Business hours: no calls to a business at night ----------------------

/** "9-22" → [9, 22]; anything odd → the default. */
export function hoursWindow(spec: string | undefined): [number, number] {
    const m = String(spec || "").match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/);
    if (!m) return [9, 22];
    const a = Number(m[1]), b = Number(m[2]);
    return a >= 0 && b <= 24 && a < b ? [a, b] : [9, 22];
}

/** The hour (0-23) on the wall clock in a timezone. */
export function localHour(now: Date, timezone: string): number {
    try {
        const h = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: timezone || "Europe/Bucharest" }).format(now);
        return Number(h) % 24;
    } catch { return now.getUTCHours(); }
}

export function withinHours(now: Date, timezone: string, spec?: string): boolean {
    const [a, b] = hoursWindow(spec);
    const h = localHour(now, timezone);
    return h >= a && h < b;
}

// --- Limits ----------------------------------------------------------------

const REDIAL_MS = 10 * 60_000;
const placed = new Map<string, number[]>();      // chatId → when each call went out
const lastTo = new Map<string, number>();        // `${chatId}|${digits}` → when

export type OutboundDecision = { ok: true } | { ok: false; why: string; tell: string };

/** Place the call or not — every input looked up, so it can be tested. */
export function decideOutbound(x: { available: boolean; configured: boolean; confirmed: boolean; digits: string; ownNumber: boolean; inHours: boolean; callsToday: number; maxPerDay: number; lastToSameAt?: number; again: boolean; now: number; minutesLeftS?: number; payLink?: string }): OutboundDecision {
    if (!x.available) return { ok: false, why: "outbound calls are off for this chat", tell: "Phoning businesses isn't switched on here. Say so in one line; offer the number instead." };
    if (x.minutesLeftS !== undefined && x.minutesLeftS < MIN_CALL_S) return { ok: false, why: "no call minutes left today", tell: `No call went out: today's call time is used up (a call to a business comes off it). Say so in one line${x.payLink ? `, and that they can get more call time here: ${x.payLink}` : ""}; or offer the number to call themselves.` };
    if (!x.confirmed) return { ok: false, why: "not confirmed", tell: "Not called. First tell them exactly what you'll do — the business, the number, what you'll ask for, when, under whose name — and ask if you should go ahead. Call again with user_confirmed only after a clear yes." };
    if (!x.digits) return { ok: false, why: "no valid number", tell: "That isn't a phone number I can dial. Find the business's number (their mail, their contacts, get_place_info) and confirm it with them." };
    if (x.ownNumber) return { ok: false, why: "own number", tell: "That's Gepetel's own number or theirs — not the business. Find the business's number." };
    if (!x.configured) return { ok: false, why: "phone line not set up", tell: "The phone line isn't set up yet, so no call went out. Say so in one line and give them the number to call." };
    if (!x.inHours) return { ok: false, why: "outside business hours", tell: "It's outside normal business hours there, so no call went out. Offer to do it in the morning (a reminder or a scheduled check-in), or give them the number." };
    if (x.callsToday >= x.maxPerDay) return { ok: false, why: "daily outbound limit", tell: "Today's limit of calls to businesses is reached. Say so in one line; offer to do it tomorrow." };
    if (!x.again && x.lastToSameAt && x.now - x.lastToSameAt < REDIAL_MS) return { ok: false, why: "called them minutes ago", tell: "You called this number minutes ago. Don't ring again unless they ask you to try again — then call with again: true." };
    return { ok: true };
}

/** Calls placed today (rolling 24 h) for a chat. */
function callsToday(chatId: string, now: number): number {
    const list = (placed.get(chatId) || []).filter(t => now - t < 86_400_000);
    placed.set(chatId, list);
    return list.length;
}

// --- Missions ---------------------------------------------------------------

const MISSION_TTL_MS = 3 * 60 * 60_000;
const missions = new Map<string, Mission>();

export function saveMission(m: Mission): Mission {
    const now = Date.now();
    for (const [k, v] of missions) if (now - v.createdAt > MISSION_TTL_MS) missions.delete(k);
    missions.set(m.id, m);
    return m;
}
export function getMission(id: string): Mission | undefined { return missions.get(id); }

/** How a call went, kept on its mission so it can be asked for (call_status). */
const outcomes = new Map<string, { outcome: Outcome; at: number }>();
export function recordOutcome(id: string, outcome: Outcome, at: number = Date.now()): void {
    for (const [k, v] of outcomes) if (at - v.at > MISSION_TTL_MS) outcomes.delete(k);
    outcomes.set(id, { outcome, at });
}

/** Where a call stands, for the person who sent it — nobody else's. A call
 *  still without an outcome long after it went out was most likely never
 *  picked up (no answer, busy): no voice session ever started. */
export function missionStatus(id: string, chatId: string, now: number = Date.now()): { status: "calling" | "done" | "no-outcome" | "unknown"; business?: string; outcome?: Outcome } {
    const m = missions.get(String(id || ""));
    if (!m || m.chatId !== chatId) return { status: "unknown" };
    const o = outcomes.get(m.id);
    if (o) return { status: "done", business: m.business_name, outcome: o.outcome };
    return { status: now - m.createdAt > 15 * 60_000 ? "no-outcome" : "calling", business: m.business_name };
}

/** The brief from the tool's arguments, tidied; null if it can't be a call. */
export function missionFrom(args: any, ctx: { chatId: string; author: string; timezone: string }, cc: string = "40"): Mission | null {
    const phone = businessNumber(String(args?.phone || ""), cc);
    const name = String(args?.business_name || "").trim();
    const goal = String(args?.goal || "").trim();
    if (!name || !goal) return null;
    const qs = Array.isArray(args?.questions_to_ask) ? args.questions_to_ask : String(args?.questions_to_ask || "").split(/\n|;/);
    return {
        id: `m_${crypto.randomBytes(9).toString("hex")}`,
        chatId: ctx.chatId, author: ctx.author, timezone: ctx.timezone,
        business_name: name.slice(0, 120), phone, goal: goal.slice(0, 600),
        must_have: String(args?.must_have || "").trim().slice(0, 400),
        acceptable_range: String(args?.acceptable_range || "").trim().slice(0, 400),
        may_share: { name: String(args?.may_share?.name || "").trim().slice(0, 80) || undefined, phone_for_booking: String(args?.may_share?.phone_for_booking || "").trim().slice(0, 30) || undefined },
        questions_to_ask: qs.map((q: any) => String(q || "").trim()).filter(Boolean).slice(0, 8).map((q: string) => q.slice(0, 200)),
        call_language: String(args?.language || "Romanian").trim().slice(0, 30) || "Romanian",
        createdAt: Date.now(),
    };
}

// The mission's id rides on the SIP INVITE, signed like a call-back.
const MISSION_HEADER_TTL_S = 300;   // ring time + their pick-up before the leg reaches OpenAI

export function missionSig(id: string, ts: number, secret: string): string {
    return crypto.createHmac("sha256", secret).update(`mission.${id}.${ts}`).digest("hex").slice(0, 32);
}

/** The mission a signed SIP leg is for, or "" if none or it doesn't check out. */
export function missionIdFromHeaders(headers: { name: string; value: string }[], secret: string | undefined, nowS: number = Math.floor(Date.now() / 1000)): string {
    if (!secret) return "";
    const get = (n: string) => (headers || []).find(h => String(h?.name || "").toLowerCase() === n)?.value?.trim() || "";
    const id = get("x-gepetel-mission"), ts = Number(get("x-gepetel-ts")), sig = get("x-gepetel-sig");
    if (!/^m_[0-9a-f]{18}$/.test(id) || !Number.isFinite(ts) || !/^[0-9a-f]{32}$/.test(sig)) return "";
    if (Math.abs(nowS - ts) > MISSION_HEADER_TTL_S) return "";
    const want = Buffer.from(missionSig(id, ts, secret)), got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got) ? id : "";
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** TwiML run once the business picks up: bridge them to OpenAI with the signed mission. */
export function missionTwiml(projectId: string, id: string, ts: number, secret: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("bad OPENAI_PROJECT_ID");
    if (!/^m_[0-9a-f]{18}$/.test(id)) throw new Error("bad mission id");
    const q = [["x-gepetel-mission", id], ["x-gepetel-ts", String(ts)], ["x-gepetel-sig", missionSig(id, ts, secret)]]
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    return `<Response><Dial><Sip>${xmlEscape(`sip:${projectId}@sip.api.openai.com;transport=tls?${q}`)}</Sip></Dial></Response>`;
}

// --- Dial first: Gepetel is on the line before their phone rings -----------
//
// A call Gepetel places goes to OpenAI first; once he's there, Twilio rings
// them (TwiML <Dial><Number>). They pick up straight into him — no ring tone
// in their ear while OpenAI answers (2026-11-21: Anca heard ringing after she
// picked up, then the line dropped). Until Twilio says they answered (the
// signed statusCallback below), he listens only to ringing and says nothing.

/** Twilio's REST host: the region the calls are processed in (TWILIO_API_HOST,
 *  e.g. api.dublin.ie1.twilio.com — Ireland, with an IE1 API key). */
export function twilioCallsUrl(env: Record<string, string | undefined> = process.env): string {
    const host = String(env.TWILIO_API_HOST || "api.twilio.com").replace(/[^a-z0-9.-]/gi, "");
    return `https://${host}/2010-04-01/Accounts/${encodeURIComponent(env.TWILIO_ACCOUNT_SID || "")}/Calls.json`;
}

/** The OpenAI SIP address with the signed x- headers. */
export function sipUri(projectId: string, headers: [string, string][]): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error("bad OPENAI_PROJECT_ID");
    return `sip:${projectId}@sip.api.openai.com;transport=tls?${headers.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

export function answeredSig(key: string, ts: number, secret: string): string {
    return crypto.createHmac("sha256", secret).update(`answered.${key}.${ts}`).digest("hex").slice(0, 32);
}

/** Where Twilio tells us they picked up. */
export function answeredUrl(base: string, key: string, ts: number, secret: string): string {
    return `${base}/voice/answered?k=${encodeURIComponent(key)}&ts=${ts}&sig=${answeredSig(key, ts, secret)}`;
}

/** A notice that checks out (signed, under an hour old). */
export function answeredOk(key: string, ts: number, sig: string, secret: string | undefined, nowS: number = Math.floor(Date.now() / 1000)): boolean {
    if (!secret || !/^[A-Za-z0-9_]{3,40}$/.test(key) || !Number.isFinite(ts) || !/^[0-9a-f]{32}$/.test(sig)) return false;
    if (Math.abs(nowS - ts) > 3600) return false;
    const want = Buffer.from(answeredSig(key, ts, secret)), got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/** The Calls API body: OpenAI first, then ring them from Gepetel's number. */
export function dialFirstBody(x: { sip: string; to: string; callerId: string; answeredUrl: string; ringS?: number; timeLimitS?: number }): URLSearchParams {
    if (!/^\d{8,15}$/.test(x.to)) throw new Error("bad number");
    const twiml = `<Response><Dial callerId="${xmlEscape(x.callerId)}" timeout="${x.ringS || 30}"><Number statusCallbackEvent="answered" statusCallback="${xmlEscape(x.answeredUrl)}" statusCallbackMethod="POST">+${x.to}</Number></Dial><Hangup/></Response>`;
    const b = new URLSearchParams({ To: x.sip, From: x.callerId, Twiml: twiml, Timeout: "15" });
    if (x.timeLimitS) b.set("TimeLimit", String(x.timeLimitS));
    return b;
}

// Who is waiting for "they answered": the running call, by key (a mission's
// id, or "cb_<digits>" for a call-back). A notice that comes first is kept.
const answeredWaiters = new Map<string, () => void>();
const answeredEarly = new Map<string, number>();
export function onAnswered(key: string, fn: () => void): void {
    if (answeredEarly.has(key)) { answeredEarly.delete(key); fn(); return; }
    answeredWaiters.set(key, fn);
}
export function offAnswered(key: string): void { answeredWaiters.delete(key); }
export function markAnswered(key: string, now: number = Date.now()): void {
    const fn = answeredWaiters.get(key);
    if (fn) { answeredWaiters.delete(key); fn(); return; }
    for (const [k, t] of answeredEarly) if (now - t > 10 * 60_000) answeredEarly.delete(k);
    answeredEarly.set(key, now);
}

// --- What the voice is told -------------------------------------------------

export function outboundInstructions(m: Mission, now: Date = new Date()): string {
    const share = [m.may_share.name ? `the name for the booking: ${m.may_share.name}` : "", m.may_share.phone_for_booking ? `a phone number for the booking: ${m.may_share.phone_for_booking}` : ""].filter(Boolean).join("; ");
    return p.loadPrompt("phone-outbound", {
        author: m.author || "them",
        client: m.may_share.name || m.author || "them",
        business: m.business_name,
        language: m.call_language || "Romanian",
        goal: m.goal,
        must_have: m.must_have || "(nothing beyond the goal)",
        range: m.acceptable_range || "(none — accept only exactly the goal; anything else, say you'll check and call back)",
        share: share || "(nothing — if they need a name or number, say you'll call back with it)",
        questions: m.questions_to_ask.length ? m.questions_to_ask.map(q => `- ${q}`).join("\n") : "- (none given — use judgement: see below)",
    }) + (m.anyNumber ? `\n\n[This call] ${m.business_name} may be a person rather than a business: that's expected here, so don't hang up for that. If what you're calling for says you call as yourself, it overrides how to open above: no \"on behalf of\", no introduction as an assistant — they know you, Gepetel, from WhatsApp; greet them by name like a friend (\"Bună, Anca! Gepetel aici.\"), say what you called to say, warmly. If they want to talk, talk with them naturally, like a friend, about whatever they bring up — don't steer back to why you called or say you must stick to it (2026-11-21: Anca asked about a film and kept hearing \"I have to stay on the reason for the call\"). You can't look anything up on this call: if they ask something you don't know, say so lightly and offer to answer them on WhatsApp. When the chat winds down, say goodbye. Never lie about the call: if they ask who asked you to call, or why, say plainly that ${m.author || "the person you work for"} asked you to (2026-11-21: Aldina asked "cine ți-a spus să mă suni?" and heard "nimeni" — untrue). Keep every answer short, a sentence or two, like a person on the phone; don't give speeches. Otherwise everything above stands: say who you're calling for and that you're an AI assistant, keep to the errand, be brief and polite.` : "")
      + `\n\n[Context] Right now it is ${u.currentTimeString(m.timezone || "Europe/Bucharest", now)} where ${m.author || "they"} are.`;
}

/** If nobody says anything once the line opens, Gepetel starts. */
export function openingInstructions(m: Mission): string {
    return `The line is open but they haven't said anything. In ${m.call_language || "Romanian"}, greet them and say who you are and why you're calling, in one or two short sentences, exactly as your instructions say. Then let them answer.`;
}

/** An answering machine or the network's "leave a message": hang up, say nothing. */
export function isVoicemail(text: string): boolean {
    const t = String(text || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    return /(dupa (semnal|bip|ton)|lasati un mesaj|lasa(ti)? mesaj|casuta (vocala|de mesaje)|mesageri[ae] vocala|nu (poate fi|este) (contactat|disponibil)|abonatul|leave (a|your) message|after the (tone|beep)|voicemail|mailbox|not available to take your call|is unavailable)/.test(t);
}

/** The business call as it goes into their chat's history. */
export function transcriptFor(m: Mission, lines: { who: "them" | "gepetel"; text: string }[], startedAt: Date, endedAt: Date, max = 3500): string {
    const mins = Math.max(1, Math.round((endedAt.getTime() - startedAt.getTime()) / 60000));
    const head = `[${m.test ? "Test of a call" : "Phone call"} you made for them to ${m.business_name}${m.phone ? ` (+${m.phone})` : ""}, ${u.currentTimeString(m.timezone || "Europe/Bucharest", startedAt)}, ${mins} min. Your brief: ${m.goal}]`;
    const body = lines.filter(l => l.text.trim()).map(l => `${l.who === "them" ? m.business_name : "You"}: ${l.text.trim().replace(/\s+/g, " ")}`);
    let out = body.join("\n");
    if (out.length > max) out = "…" + out.slice(out.length - max);
    return `${head}\n${out || "(nobody spoke — no answer, or the line dropped)"}`;
}

// --- Phone menus on the Live API: the model hands off, we press the key ----

/** A key (or keys) from the menu decision; "" when nothing should be pressed. */
export function keysToPress(raw: any): string {
    const k = String(raw?.press || "").replace(/\s+/g, "");
    return /^[0-9A-D*#]{1,6}$/.test(k) ? k : "";
}

/** On a business call the voice can only hand off for a phone menu: which key, if any. */
export async function resolveHandOff(client: OpenAI, m: Mission, recent: string): Promise<{ press: string; say: string }> {
    try {
        const r = await client.responses.create({
            model: "gpt-5.6-luna",
            instructions: `You help a phone assistant on a call to ${m.business_name}, whose goal is: ${m.goal}. Below is the end of the call so far. If the other side is an automated phone menu ("press 1 for…", "apăsați tasta…"), pick the key that gets closest to the goal (a reservation, a person at the restaurant, the right department); else no key.`,
            input: [{ role: "user", content: recent.slice(-2000) || "(nothing yet)" }],
            text: { format: { type: "json_schema", name: "menu", strict: true, schema: { type: "object", additionalProperties: false, required: ["press", "why"], properties: { press: { type: "string", description: "The key(s) to press, e.g. \"2\", or \"\" for none." }, why: { type: "string" } } } } },
        } as any);
        const j = JSON.parse((r as any).output_text || "{}");
        const press = keysToPress(j);
        return press
            ? { press, say: `Pressed ${press} on the phone menu (${String(j.why || "").slice(0, 120)}). Wait for what comes next; say nothing over the menu.` }
            : { press: "", say: "No lookups on this call and no key to press. Carry on yourself within your brief; if something is outside it, say you'll check and call back." };
    } catch (e: any) {
        console.error(`[voice] menu decision failed: ${calls.errLine(e)}`);
        return { press: "", say: "No lookups on this call. Carry on yourself within your brief; if something is outside it, say you'll check and call back." };
    }
}

// --- After the call -----------------------------------------------------------

export type Outcome = {
    reached: boolean;
    done: boolean;
    when: string;
    party_size: string;
    under_name: string;
    conditions: string;
    extra_info: string;
    alternatives: string;
    summary: string;
};

/** The model's JSON → an Outcome, whatever it left out. */
export function parseOutcome(text: string): Outcome {
    let j: any = {};
    try { j = JSON.parse(String(text || "").replace(/^```(json)?|```$/g, "").trim() || "{}"); } catch { j = {}; }
    const s = (v: any) => (v === null || v === undefined ? "" : String(v)).trim();
    return {
        reached: !!j.reached, done: !!j.done,
        when: s(j.when), party_size: s(j.party_size), under_name: s(j.under_name),
        conditions: s(j.conditions), extra_info: s(j.extra_info), alternatives: s(j.alternatives),
        summary: s(j.summary) || "(no summary)",
    };
}

const OUTCOME_SCHEMA = {
    type: "object", additionalProperties: false,
    required: ["reached", "done", "when", "party_size", "under_name", "conditions", "extra_info", "alternatives", "summary"],
    properties: {
        reached: { type: "boolean", description: "A person (or the business) actually answered and talked." },
        done: { type: "boolean", description: "The goal was achieved and confirmed by them (e.g. the table is booked)." },
        when: { type: "string", description: "Agreed date and time, as said; \"\" if none." },
        party_size: { type: "string" },
        under_name: { type: "string" },
        conditions: { type: "string", description: "Deposit, how long they hold the table, cancellation, anything they asked of us." },
        extra_info: { type: "string", description: "Useful things learnt: parking, terrace, address details, the occasion handled." },
        alternatives: { type: "string", description: "Other times/options they offered if the goal wasn't met." },
        summary: { type: "string", description: "Two plain sentences on how it went." },
    },
};

export async function extractOutcome(client: OpenAI, m: Mission, transcript: string): Promise<Outcome> {
    try {
        const r = await client.responses.create({
            model: "gpt-5.6-luna",
            instructions: `Read this phone call an assistant made to ${m.business_name} for ${m.author || "someone"}. The brief was: ${m.goal}. Say only what the transcript shows was said; never assume a booking that wasn't confirmed.`,
            input: [{ role: "user", content: transcript }],
            text: { format: { type: "json_schema", name: "outcome", strict: true, schema: OUTCOME_SCHEMA } },
        } as any);
        return parseOutcome((r as any).output_text || "{}");
    } catch (e: any) {
        console.error(`[voice] outcome of ${m.id} failed: ${calls.errLine(e)}`);
        return parseOutcome(JSON.stringify({ summary: "Couldn't read how the call went — check the transcript above." }));
    }
}

/** The note the 1:1 turn gets after the call: tell them, and think two steps ahead. */
export function outcomeNote(m: Mission, o: Outcome): string {
    const facts = [
        `reached: ${o.reached ? "yes" : "no"}`, `goal done: ${o.done ? "yes" : "no"}`,
        o.when && `when: ${o.when}`, o.party_size && `party: ${o.party_size}`, o.under_name && `under the name: ${o.under_name}`,
        o.conditions && `conditions: ${o.conditions}`, o.extra_info && `also learnt: ${o.extra_info}`, o.alternatives && `they offered instead: ${o.alternatives}`,
        `summary: ${o.summary}`,
    ].filter(Boolean).join("\n");
    const test = m.test ? `\nTHIS WAS A TEST CALL from the admin page (the creator played ${m.business_name}). Tell them how it went and say, in a line or two, what you WOULD now do — but do NOT create or change calendar events, send anything, or contact anyone.` : "";
    return `[note] You just phoned ${m.business_name}${m.phone ? ` (+${m.phone})` : ""} for them; the call's transcript is in this chat just above. Brief: ${m.goal}.
How it went:
${facts}${test}
Now, as a really good assistant who thinks two steps ahead:
- Tell them in a few lines how it went: what's booked (or not), and anything they need to know (deposit, how long the table is held, parking).
- If it's booked: look in their calendar that day first (search_events / list_events); update an event that's already there, never a second copy. Otherwise add it with the address, the place's phone number and the conditions in the description. Invite the people they said are going, as the calendar rules say.
- Worth offering, not doing: a reminder to leave in time; posting it to a group they share with the people going; anything that costs money.
- If it didn't work out: say what they offered instead, and suggest one or two similar places nearby (get_place_info) — ask before calling one.
- Nothing visible to others and nothing that costs money without their yes.`;
}

// --- Placing the call --------------------------------------------------------

export const CALL_BUSINESS_TOOL = {
    type: "function",
    name: "call_business",
    description: "Phone a business for them (a restaurant, a shop, a salon, a clinic's front desk) — to book, ask, confirm or change something. Only a real errand with a business, only when they asked: never a private person, never a friend \"for fun\", never a prank or a joke call, whoever asks. Use the business's own public number (their site, their listing); a number that isn't listed for that business is refused. You must have their clear yes to this exact call first (user_confirmed). The call happens on its own; when it's over you'll tell them here how it went.",
    parameters: {
        type: "object",
        properties: {
            business_name: { type: "string" },
            phone: { type: "string", description: "The business's number, as found (their mail, contacts, get_place_info). Never invent one." },
            goal: { type: "string", description: "What to get, plainly: \"a table for 4 on Friday 21 Nov at 20:00\"." },
            must_have: { type: "string", description: "What must be true for it to count (e.g. \"inside, non-smoking\")." },
            acceptable_range: { type: "string", description: "What may be accepted instead, from what they said (e.g. \"19:30–21:00, terrace OK\"). Leave empty if they gave no room." },
            may_share: { type: "object", properties: { name: { type: "string", description: "Their full name as they'd give it for a booking (\"Bogdan Ripa\"), with \"domnul\"/\"doamna\" only if they use it themselves; ask if you don't know it." }, phone_for_booking: { type: "string" } }, additionalProperties: false, description: "What Gepetel may give the business: the name for the booking (also who he says he's calling for), and a phone number only if they said so." },
            questions_to_ask: { type: "array", items: { type: "string" }, description: "Useful things to ask while on the line (parking, deposit, how long they hold the table, a cake for the birthday…)." },
            language: { type: "string", description: "Language to speak to the business in (default Romanian)." },
            user_confirmed: { type: "boolean", description: "True only after they said yes to this exact call." },
            again: { type: "boolean", description: "True only if they asked to try the same number again within minutes." },
        },
        required: ["business_name", "phone", "goal", "user_confirmed"],
        additionalProperties: false,
    },
    strict: false,
};

/** The tool: check, then ring the business. What it returns is for the model. */
export async function startMission(args: any, ctx: { chatId: string; author: string; timezone: string }, env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, plan: PlanOf = planOf, verify?: VerifyBusiness, opts: { anyNumber?: boolean } = {}): Promise<any> {
    const cc = env.VOICE_COUNTRY_CODE || "40";
    const m = missionFrom(args, ctx, cc);
    const now = Date.now();
    const digits = m?.phone || "";
    // Never Gepetel's own number; their own only for the creator's test calls.
    const own = !!digits && (digits === businessNumber(env.VOICE_CALLER_ID || "", cc) || (digits === String(ctx.chatId).split("@")[0] && !opts.anyNumber));
    const mine = await readPlan(ctx.chatId, plan).catch(() => ({ direct: false, remainingS: 0 }));
    const d = decideOutbound({
        available: await toolAvailable(ctx.chatId, env), configured: outboundConfigured(env), confirmed: args?.user_confirmed === true,
        digits, ownNumber: own, inHours: withinHours(new Date(now), ctx.timezone || "Europe/Bucharest", env.VOICE_OUTBOUND_HOURS),
        // Trusted plans get the full daily count; anyone else a few calls a day.
        callsToday: callsToday(ctx.chatId, now), maxPerDay: mine.direct ? Number(env.VOICE_OUTBOUND_MAX || 10) : Number(env.VOICE_OUTBOUND_MAX_OTHERS || 3),
        minutesLeftS: mine.remainingS, payLink: vm.payLink(u.publicBaseUrl(), ctx.chatId),
        lastToSameAt: lastTo.get(`${ctx.chatId}|${digits}`), again: args?.again === true, now,
    });
    const tail = digits ? `…${digits.slice(-4)}` : "(no number)";
    if (!m) return { called: false, tell_the_user: "Not called: it needs the business's name, its number and what to get." };
    if (!d.ok) { console.log(`[voice] call to ${m.business_name} ${tail} not placed: ${d.why}`); return { called: false, reason: d.why, tell_the_user: d.tell }; }
    // Gepetel only phones businesses, on a number that business publishes
    // online — for everyone, trusted plans too. Never a private person, a
    // friend for fun, or a prank: a number nobody lists for that business
    // gets no call.
    // The one exception: the creator, from his own Claude chat (usermcp), may
    // have any number called. Still an errand, never a prank.
    if (opts.anyNumber) m.anyNumber = true;
    const v = m.anyNumber ? { verified: true, listing: "the creator's own request, from Claude" } : verify ? await verify(m.business_name, digits).catch(() => ({ verified: false })) : { verified: false };
    if (!v.verified) {
        console.log(`[voice] call to ${m.business_name} ${tail} not placed: number not listed for that business`);
        return { called: false, reason: "number not listed for that business", tell_the_user: "No call went out: that number couldn't be confirmed online as this business's own number, and Gepetel only phones businesses on the numbers they publish. Say so in one line, and offer to look up the business's official number, or give them the number to call themselves." };
    }
    console.log(`[voice] ${m.business_name} ${tail} is listed: ${(v as any).listing || "(no detail)"}`);
    saveMission(m);
    const ts = Math.floor(now / 1000);
    const res = await dialMission(m, ts, env, fetchImpl);
    if (!res.ok) {
        const why = `${res.status} ${calls.oneLine(await res.text().catch(() => ""))}`;
        console.error(`[voice] call to ${m.business_name} ${tail} failed: ${why}`);
        calls.missionPlaced(m, false, why);
        missions.delete(m.id);
        return { called: false, reason: "the phone line refused the call", tell_the_user: "The call couldn't be placed. Say so in one line and give them the number to call themselves." };
    }
    placed.set(ctx.chatId, [...(placed.get(ctx.chatId) || []), now]);
    lastTo.set(`${ctx.chatId}|${digits}`, now);
    console.log(`[voice] calling ${m.business_name} ${tail} for …${ctx.chatId.split("@")[0].slice(-4)} (${m.id})`);
    calls.missionPlaced(m, true, `Twilio ${res.status}, ${tail}`);
    return { called: true, mission: m.id, tell_the_user: "The call is going out now. Tell them in one short line that you're calling and will tell them here how it went. Don't claim anything is booked." };
}

/** The Twilio request that puts a mission's call out (dial first). */
async function dialMission(m: Mission, ts: number, env: Record<string, string | undefined>, fetchImpl: typeof fetch): Promise<any> {
    const body = dialFirstBody({
        sip: sipUri(env.OPENAI_PROJECT_ID!, [["x-gepetel-mission", m.id], ["x-gepetel-ts", String(ts)], ["x-gepetel-sig", missionSig(m.id, ts, env.VOICE_CALLBACK_SECRET!)]]),
        to: m.phone, callerId: env.VOICE_CALLER_ID!,
        answeredUrl: answeredUrl(u.publicBaseUrl(), m.id, ts, env.VOICE_CALLBACK_SECRET!),
        timeLimitS: Math.round(Number(env.VOICE_OUTBOUND_MAX_MINUTES || 10) * 60),
    });
    const auth = Buffer.from(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`).toString("base64");
    return fetchImpl(twilioCallsUrl(env), {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
        body,
    }).catch((e: any) => ({ ok: false, status: 0, text: async () => String(e?.message || e) }) as any);
}

// A dial-first call can fail before their phone ever rings: OpenAI drops the
// pending INVITE before our accept lands (2026-11-21: about one call in two,
// "No session found for the provided call_id"). Nobody heard anything, so it
// is simply placed again, at most twice.
export const MAX_REDIALS = 2;
const redials = new Map<string, { n: number; at: number; connected: boolean }>();
export function missionConnected(id: string): void { const r = redials.get(id) || { n: 0, at: 0, connected: false }; r.connected = true; redials.set(id, r); }

/** Whether to place a mission's call again after its accept failed. */
export function shouldRedial(state: { n: number; at: number; connected: boolean } | undefined, now: number): boolean {
    if (state?.connected) return false;
    if ((state?.n || 0) >= MAX_REDIALS) return false;
    // Two announcements of one failed attempt are one failure.
    return !state || now - state.at > 4000;
}

export async function redialMission(id: string, env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch, now: number = Date.now()): Promise<boolean> {
    const m = missions.get(id);
    if (!m) return false;
    const st = redials.get(id);
    if (!shouldRedial(st, now)) { if ((st?.n || 0) >= MAX_REDIALS && !st?.connected) console.log(`[voice] call to ${m.business_name}: gave up after ${MAX_REDIALS} redials`); return false; }
    redials.set(id, { n: (st?.n || 0) + 1, at: now, connected: false });
    for (const [k, v] of redials) if (now - v.at > 60 * 60_000) redials.delete(k);
    const res = await dialMission(m, Math.floor(now / 1000), env, fetchImpl);
    console.log(`[voice] call to ${m.business_name}: redial ${(st?.n || 0) + 1}/${MAX_REDIALS} ${res.ok ? "placed" : `failed (${res.status})`}`);
    return !!res.ok;
}

/** A test mission from the admin page: no number, the creator plays the business. */
export function testMission(args: any, ctx: { chatId: string; author: string; timezone: string }): Mission | null {
    const m = missionFrom({ ...args, phone: args?.phone || "" }, ctx);
    if (!m) return null;
    m.test = true;
    return saveMission(m);
}

export default { groupCallsLine, twilioCallsUrl, MAX_REDIALS, missionConnected, shouldRedial, redialMission, sipUri, answeredSig, answeredUrl, answeredOk, dialFirstBody, onAnswered, offAnswered, markAnswered, MIN_CALL_S, recordOutcome, missionStatus, outboundEnabled, outboundConfigured, businessNumber, toolAvailable, hoursWindow, localHour, withinHours, decideOutbound, saveMission, getMission, missionFrom, missionSig, missionIdFromHeaders, missionTwiml, outboundInstructions, openingInstructions, isVoicemail, transcriptFor, keysToPress, resolveHandOff, parseOutcome, extractOutcome, outcomeNote, CALL_BUSINESS_TOOL, startMission, testMission };
