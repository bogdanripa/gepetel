// Which model does what — one place, so the answer to "can we afford a better
// one here?" is a line and not a search.
//
// Everything ran on the smallest tier until a family group asked him to leave
// a day after he joined (2026-11-19). Replaying that group's own moments under
// the prompt of the day, four runs each: the small model got 9 of 16 right,
// the same model with high reasoning 8, the middle tier 8, the largest 13 —
// and the largest was the only one that stayed out of a line meant for
// someone else without being told to. More reasoning bought nothing.
//
// So the largest went into groups, until its price was looked at: $0.12 a
// reply on average, with 23,000 tokens of prompt and tools each time. With the
// short prompt (groupHowTo.ts) the 76 group replays of 2026-12-27 gave, at the end:
// gpt-6-luna 149 of 152 at $0.0005 a reply, gpt-6.2-sol 74 of 76 at $0.023.
// So groups are on the small one now.
//
// The largest stays on anything he sends that nobody asked for. Private replies
// moved the same day (dmHowTo.ts): gpt-6-luna 126 of 129 at $0.0008 a reply,
// against about $0.013 before. Each is an env var away from being changed without a deploy.
const pick = (name: string, fallback: string) => () => String(process.env[name] || "").trim() || fallback;

export const MODELS = {
    /** A reply in a group: public, and judged by people who did not choose him.
     *  The large model until 2026-12-27, at $0.08-0.16 a reply; see above. */
    group: pick("MODEL_GROUP", "gpt-6-luna"),
    /** How much that reply thinks first ("" = the model's own default). */
    groupEffort: pick("MODEL_GROUP_EFFORT", ""),
    /** Anything nobody asked for: a greeting, a follow-up, a check-in, a nudge, a scheduled or unprompted post. */
    unprompted: pick("MODEL_UNPROMPTED", "gpt-5.6-sol"),
    /** A reply in a private chat. */
    dm: pick("MODEL_DM", "gpt-6-luna"),
    /** Reading a picture someone will act on (a timetable, a document), and looking at it again. */
    vision: pick("MODEL_VISION", "gpt-5.6-terra"),
    /** Looking at a picture AGAIN with a pointed question, before acting on a detail in it. Rare, and the point is to be right. */
    look: pick("MODEL_LOOK", "gpt-5.6-sol"),
    /** The two yes/no checks around a reply: is this for him, and did he do what he says. 65 of 65 in replays. */
    check: pick("MODEL_CHECK", "gpt-6-luna"),
    /** Yes/no checks, digests, anything where the answer is small. */
    small: pick("MODEL_SMALL", "gpt-5.6-luna"),
    /** The quiet pass over a sheet a group asked to have kept up to date (sheetPass.ts). */
    sheet: pick("MODEL_SHEET", "gpt-6-luna"),
};

export default MODELS;
