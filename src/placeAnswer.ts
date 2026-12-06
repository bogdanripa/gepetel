// GEP-138: a place lookup that was asked something specific ("do they do takeaway
// pizza?") answers it on its first line — `Answer: yes|no|not found — <evidence>` —
// and the main model claims the offering only on yes.
//
// Pure, so it is unit-tested without the OpenAI client. It fails closed: a lookup
// whose first line isn't a recognisable verdict is answered "not found", because an
// unparseable answer must never read as a confirmation — the main model would
// otherwise fall back to exactly the guess this exists to stop.

/** What the tool descriptions add, once, so the 1:1 and group wording can't drift. */
export const PLACE_ANSWER_RULE = "When they need something specific from the place (a dish, takeaway, delivery, hours on a given day, a kids' menu), pass it as `question`. The result then starts with `Answer: yes|no|not found`. Say the place has it ONLY on yes. On not found: you may still name the place if it's otherwise useful, but say plainly you couldn't confirm it does that, and suggest calling to check; prefer a place that was confirmed. On no: don't suggest it for that need. To find places for \"where can I get X near Y\", look for X first (web_search, or get_place_info with a question), not for any place near Y checked afterwards.";

/** The question as it may go into the lookup's prompt: model output, so trimmed and capped. */
export function cleanQuestion(question: unknown): string {
    return typeof question === "string" ? question.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

// `Answer: yes — …`, and the markdown variants a model writes anyway: `**Answer:** Yes - …`, `**Answer**: no, …`.
const VERDICT = /^\s*\**\s*answer\s*\**\s*:\s*\**\s*(yes|no|not found)\b\**\s*[-—–:,.]*\s*(.*)$/i;

/** The lookup's text with a normalised `Answer:` first line when a question was asked. */
export function withAnswerLine(question: string, text: string): string {
    if (!cleanQuestion(question)) return text;
    const lines = String(text || "").split("\n");
    const i = lines.findIndex(l => l.trim());
    const m = i >= 0 ? lines[i].match(VERDICT) : null;
    if (!m) return `Answer: not found — the lookup did not confirm or rule it out\n${text || ""}`.trimEnd();
    const verdict = m[1].toLowerCase().replace(/\s+/g, " ");
    const rest = m[2].replace(/\*\*/g, "").trim();
    lines[i] = `Answer: ${verdict}${rest ? ` — ${rest}` : ""}`;
    return lines.slice(i).join("\n");
}
