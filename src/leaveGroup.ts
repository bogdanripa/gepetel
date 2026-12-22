// Leaving a group when asked to (GEP-198). The order is the whole design:
//
//   1. quiet mode first — if anything below fails he is already quiet, which
//      is the honest fallback state (an admin can still remove him);
//   2. the goodbye, sent while he is still a member (a failed send does not
//      stop the leave: they asked him to go);
//   3. the gateway's leave;
//   4. botPresent:false, so nothing he owns posts there again.
//
// After step 4 nothing may be sent to that group in the same turn: say.ts
// calls confirmBotPresent after every successful group send, which would flip
// the flag straight back to true. The caller enforces that with `left`.
//
// All I/O is injected, so the order is unit-tested without a socket or a
// database (tests/leaveGroup.test.mjs).

import { stripCredit } from "./util.js";

export type LeaveResult = { ok: true } | { ok: false; notMember: boolean; error: string };

export type LeaveDeps = {
    setAskedOnly(chatId: string): Promise<unknown>;
    say(chatId: string, text: string): Promise<boolean>;
    leave(chatId: string): Promise<LeaveResult>;
    setBotPresent(chatId: string, present: boolean): Promise<unknown>;
    log?: (line: string) => void;
    error?: (line: string) => void;
};

/** What the model is told when the leave did not happen (Part A's line). */
export const COULD_NOT_LEAVE =
    "You could NOT leave the group (the attempt failed). Do not say you left. Say in ONE line, in the group's language, that you can't leave on your own after all and an admin can remove you: Group info → Gepetel → Remove. You are in quiet mode now.";

export async function leaveOnRequest(chatId: string, goodbye: string, deps: LeaveDeps): Promise<{ left: boolean; result: any }> {
    const log = deps.log || ((l: string) => console.log(l));
    const error = deps.error || ((l: string) => console.error(l));
    try { await deps.setAskedOnly(chatId); } catch (e: any) { error(`leave_group ${chatId}: setAskedOnly failed: ${e?.message || e}`); }
    // Without a "— via @Name" of the model's own (GEP-296).
    const line = stripCredit(String(goodbye || "").trim());
    if (line) {
        const sent = await deps.say(chatId, line).catch(() => false);
        if (!sent) error(`leave_group ${chatId}: the goodbye did not go out; leaving anyway`);
    }
    let r: LeaveResult;
    try { r = await deps.leave(chatId); } catch (e: any) { r = { ok: false, notMember: false, error: String(e?.message || e) }; }
    if (r.ok || r.notMember) {
        await deps.setBotPresent(chatId, false);
        log(`Left group ${chatId} on request${r.ok ? "" : " (the gateway says he was no longer a member)"}.`);
        return { left: true, result: { ok: true, left: true, tell_the_group: "nothing — you have left and already said goodbye; your whole answer is: no answer" } };
    }
    error(`leave_group ${chatId} failed: ${r.error}`);
    return { left: false, result: { ok: false, left: false, tell_the_group: COULD_NOT_LEAVE } };
}

export default { leaveOnRequest, COULD_NOT_LEAVE };
