// The tool loop one reply goes through: run what the model asked for, hand
// the outputs back, fold in what was said meanwhile, and stop with plain text.
//
// The 1:1 reply and the group reply each had their own copy of this, and the
// copies had drifted (the capped 1:1 path stored a thread id the cap check
// never saw; one closed its turn only on success). One loop now; what differs
// between them — which tools exist, what a call does, how the cap is worded —
// is passed in (2026-10-15).
import { withoutQuote } from "./groupPost.js";
import turns, { type Turn } from "./turn.js";
import u from "./util.js";
import { countResults, type Step } from "./steps.js";

// How many extra model rounds a turn will spend folding in messages that landed
// while it was writing. Bounded: in a busy group the messages never stop, and a
// turn that keeps absorbing them never answers anybody.
export const MAX_LATE_ROUNDS = 2;

// How many rounds of tool calls one reply may take. Tools stay available on every
// round (a request often needs "look it up, then act on it"), so this is what
// stops a model that keeps calling them from looping forever.
export const MAX_TOOL_ROUNDS = 6;

// When a threaded conversation gets this big, drop the thread and start fresh.
//
// previous_response_id chains forever, and every turn re-bills the WHOLE history
// as input. Unbounded, that ends where it did: a two-word "mai multe" costing
// 454,000 input tokens, and 8.6M tokens billed uncached across two days — because
// prompts that large mostly miss the cache too.
//
// Resetting loses the older conversation, which is the honest trade: at this size
// the thread holds weeks of history the model barely uses, and a stale thread is
// itself a bug source — it is what kept old refusals alive after the rules changed.
export const MAX_THREAD_INPUT_TOKENS = 100_000;

// The id to store for next time: the real one, or "" to start a new thread.
export function threadIdFor(out: any, label: string): string {
    const used = out?.usage?.input_tokens ?? 0;
    if (used > MAX_THREAD_INPUT_TOKENS) {
        console.log(`[thread] ${label}: ${used} input tokens exceeds ${MAX_THREAD_INPUT_TOKENS} — starting a fresh thread next turn.`);
        return "";
    }
    return out?.id || "";
}

// Newly arrived lines, as input items the model reads as part of this exchange.
// Marked as new so it treats them as "this just came in", not as history it
// already answered.
//
// `draftPending` is the difference between the two moments this is used. Mid-loop
// — riding along with tool results — the model has not written an answer yet, so
// the lines are simply more of the question. After it HAS written one, that draft
// is sitting in the thread as its own last turn, and a model that assumes the
// draft was sent will reply with only an increment ("a, și Ana vine atunci") —
// and the group never sees the actual answer, because only the final output is
// sent. So in that case say plainly that nothing has gone out yet, and ask for
// the one message it wants to send.
export function lateInput(lines: string[], draftPending = false): any[] {
    if (!lines.length) return [];
    const items: any[] = lines.map(line => ({
        role: "user" as const,
        content: `[just arrived, while you were replying] ${line}`,
    }));
    if (draftPending) {
        items.push({
            role: "user" as const,
            content: "[note] Your previous message has NOT been sent — nobody has seen it. Write the single message you want to send now, covering the original point AND what just came in. Do not reply as though the earlier draft had already gone out, and do not refer to it.",
        });
    }
    return items;
}

/** Tell whoever is listening (a phone call) what the reply is doing; never let that break the reply. */
export function reportStep(turn: Turn | null | undefined, step: Step): void {
    try { turn?.onStep?.(step); } catch { /* a listener's problem, not the reply's */ }
}

export type ToolCall = { name: string; args: any; callId: string; item: any };

export type ToolLoopOpts = {
    /** The model call (client.responses.create; a stub in tests). */
    create: (req: any) => Promise<any>;
    /** The response the loop starts from. */
    first: any;
    model: string;
    /** The tools for every later round — read each round, so a refreshed
     *  connector list is the one used. */
    tools: () => any[];
    turn: Turn | null;
    /** Whose reply this is, for the logs: "dm <id>", "group <id>". */
    label: string;
    /** Who the cap message says to tell: "the user", "the group". */
    audience: string;
    /** Run one call. A throw becomes `{ error }` for the model. */
    dispatch: (call: ToolCall) => Promise<any>;
    /** The prompt, as it should stand for a later round of this reply. It is
     *  NOT carried over with previous_response_id: a round sent without it is
     *  written with no voice, no rules and no language (promptShape.ts). */
    instructions?: () => string;
    /** The first call's prompt_cache_key, for every later round. The cache is
     *  kept apart per key: without it, round 2 of every reply wrote the whole
     *  prompt again (2026-12-27: $0.14-0.19 a time in a group). */
    cacheKey?: string;
    /** Input items a call asked for, sent once after its output: the tools a
     *  topic switches on (groupHowTo.ts). */
    extraItems?: () => any[];
    /** Rounds of tool calls allowed, when not MAX_TOOL_ROUNDS. */
    maxRounds?: number;
    /** Every response, before its calls are run (logging hosted MCP items). */
    onResponse?: (out: any) => void;
    /** 1:1: when they're typing as the answer is ready, wait for their message and fold it in. */
    waitForTyping?: boolean;
    /** What an empty answer becomes ("no answer" lets a group stay quiet). */
    emptyAnswer?: string;
    /** Called by name: an answer of "no answer", with nothing done, is looked at once more (SILENT_NOTE). */
    lookAgainWhenSilent?: boolean;
    /** Does this answer say it is doing something right now ("checking your
     *  order now") — true — or that it HAS done something ("I've corrected the
     *  reminder") — "claims"? Asked only of a turn that did nothing. */
    stalls?: (answer: string) => Promise<boolean | "claims">;
    /** URLs the person themselves sent this turn: a product link they pasted
     *  may be echoed back like one a tool returned (GEP-244). */
    knownUrls?: string[];
};

// A reply is the end of the turn: nothing runs after it is sent. So "I'm
// checking your Amazon order now" from a turn that called no tool is a promise
// nobody will keep — he said it, the person waited, and when asked "how?" he
// had to admit he hadn't started (2026-11-08). Caught before it goes out, the
// model gets one more round to actually do it, or to say what it needs.
//
// The note is the system speaking, not the person — and it has to say so. Sent
// as a user line, it was once ANSWERED: someone's very first message ("how do
// I add you to a group?") got back "You're right — I didn't actually perform
// any action… tell me which app you're using, WhatsApp, Telegram, Slack"
// (2026-11-18). He was apologising to the note, in English, to a person who
// had never seen the draft it was about. So it goes in as a developer line and
// tells him who is still waiting.
export const STALL_NOTE = "[note from the system — the person did not write this and cannot see it] Your draft has NOT been sent; they never saw it. It read as if you were doing something now (checking, looking it up, on it), but you have done nothing in this turn, and nothing runs after a message goes out, so that promise would never be kept. If there is something to do, do it now with your tools and answer with what you found. If there is nothing to do — you were only explaining something, or telling them how to do it themselves — just give that answer, without any \"I will\". Write the message for THEM, answering what THEY last asked, in their language. Do not reply to this note, do not apologise, and do not mention a draft, a note or an action you did not perform.";

// The same turn-that-did-nothing, lying the other way: "done", "I've fixed
// the reminder", "added to your calendar". Nothing was called, so nothing
// happened, and the person will find out at the worst moment.
export const CLAIM_NOTE = "[note from the system — the person did not write this and cannot see it] Your draft has NOT been sent; they never saw it. It says you have done something — set, changed, corrected, cancelled, added, sent or saved it — but you called no tool in this turn, so nothing of the kind has happened. Do it now with your tools, then say what the tool actually returned. If you cannot, say plainly that it is not done yet and why. The one exception: if those words are inside a text you wrote FOR them to send to someone else, it is their sentence, not your claim — send your draft again exactly as it was. Write the message for THEM, in their language. Do not reply to this note, do not apologise for it, and do not mention a draft or a note.";

// Called by name and about to say nothing. Mostly that is right (a complaint, a
// laugh), but "@gepetel can you set a reminder for boarding?" got silence too
// (2027-01-02), and to the person that is a bot that doesn't work. So the same
// model looks once more at what it is about to ignore; it may still stay quiet.
export const SILENT_NOTE = "[note from the system — the group did not write this and cannot see it] You are about to send nothing, but the last message calls you by name. Read it again. If it asks you a question or asks you to do something (also as \"can you…?\"), it needs you: do it now, calling `how_do_i` for its topic first if it has one, or ask in one short line for the one thing that is missing. If it asks nothing of you (an objection to your speaking, a laugh, talk about you, a test to see if you bite) or you have already answered it, your whole answer is again exactly: no answer. Write only the message for the group, in the language of that message. Do not reply to this note or mention it.";

/** Is this group message ("Name: text") one that calls him by name, in its own
 *  words, not in the line it quotes? A catch-up note is not one. */
export function callsHim(message: string): boolean {
    const said = /^[^\n\[]{1,80}?: ([\s\S]+)$/.exec(String(message || ""))?.[1];
    return !!said && u.isMentioned(u.ownWords(withoutQuote(said)));
}
export const isNoAnswer = (text: string) => /^\W*no answer\W*$/i.test(text || "");

// Did this response do anything — a function, a hosted connector, a search?
// Asking how a thing is done (groupHowTo.ts), or opening a service (openServices.ts), is not doing it.
function didWork(out: any): boolean {
    return (out?.output || []).some((i: any) => !["how_do_i", "open_service"].includes(i?.name) && ["function_call", "mcp_call", "web_search_call", "computer_call"].includes(i?.type));
}

/**
 * Run the loop to a final answer. The turn is closed however this ends — a
 * thrown model call included, or the chat would swallow every later message
 * into a reply that is never coming.
 */
export async function runToolLoop(o: ToolLoopOpts): Promise<{ answer: string; responseId: string; out: any; leftover?: string[] }> {
    let out = o.first;
    let lateRounds = 0;
    let acted = false;
    let stallChecked = false;
    let silenceChecked = false;
    const again = () => {
        const text = o.instructions?.();
        return { ...(text ? { instructions: text } : {}), ...(o.cacheKey ? { prompt_cache_key: o.cacheKey } : {}) };
    };
    const answerOf = (x: any) => u.cleanUpAnswer(o.emptyAnswer !== undefined ? (x.output_text?.trim() || o.emptyAnswer) : (x.output_text || ""));
    // Every URL a tool or search handed back this turn. A specific product
    // link in the answer has to be one of them, or it goes out as the shop's
    // search link instead (GEP-244): the model made one up once, and a
    // "this exact item" link that 404s takes the whole answer down with it.
    const fromTools: string[] = [...(o.knownUrls || [])];
    const finalAnswer = (x: any) => u.guardProductLinks(answerOf(x), u.productKeys(fromTools), u.logLinkFix(o.label));
    try {
        for (let round = 0; ; round++) {
            o.onResponse?.(out);
            fromTools.push(...u.toolUrlsOf(out));
            acted = acted || didWork(out);
            // Run the tools whenever the model asked for them — NOT only when it
            // stayed silent. Guarding on "no text yet" meant that a reply like
            // "sure, sending it now!" plus a tool call would return the text and
            // quietly drop the call: Gepetel announced things he then never did.
            const calls = (out.output || []).filter((i: any) => i?.type === "function_call");
            if (calls.length) {
                // Past the round cap we stop running tools, but we do NOT stop
                // here: every pending call still needs an output. Returning
                // out.output_text directly would describe work that never ran,
                // and would store a response id whose thread ends in
                // function_calls with no matching output — which the next
                // message has to continue from.
                const capped = round >= (o.maxRounds ?? MAX_TOOL_ROUNDS);
                const toolResults: { call_id: string; output: string }[] = [];
                for (const item of calls) {
                    const callId = (item as any)?.call_id;
                    if (capped) {
                        toolResults.push({
                            call_id: callId,
                            output: JSON.stringify({ error: `Tool round limit reached — this call was NOT executed. Tell ${o.audience} plainly that you could not finish it; do not claim it is done.` }),
                        });
                        continue;
                    }
                    const name = (item as any)?.name ?? (item as any)?.tool_name;
                    const args = u.parseToolArgs((item as any)?.arguments);
                    let result: any;
                    reportStep(o.turn, { phase: "start", kind: "tool", name, args });
                    try {
                        result = await o.dispatch({ name, args, callId, item });
                    } catch (err: any) {
                        result = { error: String(err?.message || err || "tool error") };
                    }
                    reportStep(o.turn, { phase: "done", kind: "tool", name, args, error: !!(result && typeof result === "object" && (result as any).error), count: countResults(result) });
                    fromTools.push(...u.urlsIn(result));
                    toolResults.push({ call_id: callId, output: JSON.stringify(result ?? null) });
                }
                out = await o.create({
                    model: o.model,
                    previous_response_id: out.id,
                    ...again(),
                    // Keep the tools available: most real requests need more than
                    // one round ("send it now" = look it up, THEN run it). Without
                    // this the model can only describe the second step.
                    tools: o.tools(),
                    // At the cap, deny further calls so this turn has to end in plain text.
                    tool_choice: capped ? "none" : "auto",
                    input: [
                        ...toolResults.map(r => ({ type: "function_call_output" as const, call_id: r.call_id, output: r.output })),
                        ...(o.extraItems?.() ?? []),
                        // Whatever they said while that tool ran. Folding it in
                        // here is free — the round was happening anyway.
                        ...lateInput(turns.pullPending(o.turn)),
                    ],
                });
                if (capped) {
                    turns.closeTurn(o.turn);
                    fromTools.push(...u.toolUrlsOf(out));
                    return { answer: finalAnswer(out), responseId: threadIdFor(out, o.label), out };
                }
                continue;
            }
            // About to answer — but something may have landed while the model
            // was writing this very sentence. Rather than send an answer that
            // ignores it and let a second run reply to it separately, spend one
            // more round and say both things at once. Bounded, or a busy group
            // would keep the turn open for ever.
            // They're typing (1:1): hold the answer for what's coming, like a
            // person who sees "typing…" before hitting send.
            if (o.waitForTyping && lateRounds < MAX_LATE_ROUNDS && !o.turn?.pending.length) await turns.waitWhileTyping(o.turn);
            const late = lateRounds < MAX_LATE_ROUNDS ? turns.pullPending(o.turn) : [];
            if (late.length) {
                lateRounds++;
                console.log(`Folding ${late.length} new message(s) into the reply being written for ${o.label}.`);
                out = await o.create({
                    model: o.model,
                    previous_response_id: out.id,
                    ...again(),
                    tools: o.tools(),
                    tool_choice: "auto",
                    input: lateInput(late, true),
                });
                continue;
            }
            // About to send a turn that did nothing: if the text says it's on
            // it, make it do the thing instead. Once — a model that stalls
            // twice gets its second answer sent, and the check fails open.
            if (o.stalls && !acted && !stallChecked) {
                stallChecked = true;
                const draft = answerOf(out);
                const verdict = draft && draft !== o.emptyAnswer ? await o.stalls(draft).catch(() => false as const) : false;
                if (verdict) {
                    console.log(verdict === "claims"
                        ? `[stall] ${o.label}: the reply said something was done, and nothing ran — one more round to do it or take it back.`
                        : `[stall] ${o.label}: the reply announced work it never started — one more round to do it.`);
                    out = await o.create({
                        model: o.model,
                        previous_response_id: out.id,
                        ...again(),
                        tools: o.tools(),
                        tool_choice: "auto",
                        input: [{ role: "developer" as const, content: verdict === "claims" ? CLAIM_NOTE : STALL_NOTE }],
                    });
                    continue;
                }
            }
            if (o.lookAgainWhenSilent && !acted && !silenceChecked && isNoAnswer(answerOf(out))) {
                silenceChecked = true;
                console.log(`[silent] ${o.label}: called by name and about to say nothing — one more look.`);
                out = await o.create({
                    model: o.model,
                    previous_response_id: out.id,
                    ...again(),
                    tools: o.tools(),
                    tool_choice: "auto",
                    input: [{ role: "developer" as const, content: SILENT_NOTE }],
                });
                continue;
            }
            // Nothing left to fold in: this answer is final, so stop accepting.
            // Closing here rather than at the call site leaves no gap in which a
            // message could be taken by a turn that can no longer use it — there
            // is no await between the pull above and this line.
            const { unused } = turns.closeTurn(o.turn);
            if (unused.length) console.warn(`${unused.length} message(s) reached the fold-in cap in ${o.label}; the caller answers them next.`);
            return { answer: finalAnswer(out), responseId: threadIdFor(out, o.label), out, leftover: unused };
        }
    } finally {
        // Already closed on every normal way out; this is for a throw.
        turns.closeTurn(o.turn);
    }
}

export default { runToolLoop, lateInput, threadIdFor, callsHim, isNoAnswer, STALL_NOTE, CLAIM_NOTE, SILENT_NOTE, MAX_TOOL_ROUNDS, MAX_LATE_ROUNDS, MAX_THREAD_INPUT_TOKENS };
