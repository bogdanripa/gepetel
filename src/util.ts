// Pure, dependency-free helpers — extracted so they can be unit-tested in
// isolation (no DB, no network, no clock/RNG unless injected).
import crypto from "node:crypto";

// --- Chat identity & mentions ---

export function isGroupChatId(chatId: string): boolean {
    return /^[\d-]{10,31}@g\.us$/.test(chatId || "");
}

// A 1:1 chat id in the stored form ("40712345678@s.whatsapp.net").
export function isPrivateChatId(chatId: string): boolean {
    return /^\d{7,20}@s\.whatsapp\.net$/.test(chatId || "");
}

// Normalize the bot's raw WhatsApp ids to a readable "@gepetel" mention.
//
// Providers don't agree on the shape: whapi sent "@+40750271099", wa-gateway
// sends bare "@40750271099". Matching one literal meant that after the gateway
// switch every tag went unrecognised and Gepetel silently ignored people who had
// explicitly summoned him. So accept any known id, with or without the "+", and
// replace ALL of them — a string .replace only ever changed the first.
//
// \b at the end stops "@40750271099" matching inside a longer number.
export function normalizeMentions(text: string): string {
    const re = new RegExp(`@\\+?(?:${BOT_PHONE_DIGITS.join("|")})\\b`, "g");
    return (text || "").replace(re, "@gepetel");
}

// Treat any mention of his name as a wake word — with or without the "@".
//
// People call him the way they call a person: drawn out ("Gepeteeeeel ajută
// mă", Genezio TEAM 2026-12-08, missed and left silent) and in the Romanian
// vocative ("Gepetele", "Gepetelule"). Runs of a repeated letter are collapsed
// first, case-insensitively — "Gepetel" has no double letters, so the plain
// name is unchanged — then the name, optionally with a vocative ending, must
// still stand as a whole word: "gepetelescu" or "telegepetelish" are not him.
// Third-person forms ("Gepetelului") talk about him, not to him, and stay out.
//
// GEP-223: one letter wrong wakes him too. "Gepetal find shops nearby…"
// (Hydrabrew, 2026-12-09) went silent until the sender answered himself with
// "@gepetel" — people type his name by ear on a phone keyboard. The rule is
// deliberately narrow so ordinary words stay out: a whole word whose 7-letter
// stem differs from "gepetel" in at most one position (substitution only, no
// inserted or dropped letters), starting with g or j (so "Jepetel" counts and
// "Repetel" does not), optionally with the same vocative "e"/"ule". "Gepeto" /
// "Geppetto" — the carpenter in Pinocchio — is a dropped letter and stays out
// on purpose, as do "Gepetalescu", "Gepetalului" and two letters off.
//
// GEP-256: his name in Hebrew and Cyrillic wakes him too. In "סוכנים חכמים"
// (2026-12-13/14) "גפטל" alone, five times, went silent until the sender
// tagged "@gepetel" — and גפטל is the spelling his own Hebrew greeting taught
// them. Accepted: גפטל, and ג׳פטל with whatever mark the keyboard gives after
// the ג (geresh ׳, ' ’ or ʼ); Гепетел and its vocative Гепетеле. Repeated
// letters collapse as above, and it must be a whole word in any script —
// JavaScript's \b only knows ASCII, so this goes through the word tokenizer,
// with the mark after ג removed first so it does not split the word. Direction
// marks and vowel points (niqqud) are invisible and ignored. Deliberately out:
// Hebrew prefix letters ("לגפטל", "שגפטל" talk about him, like "Gepetelului"),
// and the one-letter near-miss rule — Hebrew spellings of a foreign name vary
// too much, and a fuzzy rule over short Hebrew words would wake him on
// ordinary ones ("פטל" is "raspberry"). Exact spellings only.
const HIS_NAME = "gepetel";
const HIS_OTHER_NAMES = new Set(["גפטל", "гепетел", "гепетеле"]);
const INVISIBLE_MARKS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]|\p{M}/gu;
function nearName(stem: string): boolean {
    if (stem.length !== HIS_NAME.length || !/^[gj]/.test(stem)) return false;
    let diff = 0;
    for (let i = 0; i < HIS_NAME.length; i++) if (stem[i] !== HIS_NAME[i] && ++diff > 1) return false;
    return true;
}
export function isMentioned(text: string): boolean {
    const collapsed = normalizeMentions(text || "")
        .replace(INVISIBLE_MARKS, "")
        .replace(/ג[׳'’ʼ](?=פ)/g, "ג")
        .replace(/(\p{L})\1+/giu, "$1");
    if (/\bgepetel(?:e|ule)?\b/i.test(collapsed)) return true;
    // Whole words only: letters, digits and "_" all join a word, as \b treats
    // them, so "gepetal2" is not a call any more than "gepetel2" is.
    for (const word of collapsed.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []) {
        if (HIS_OTHER_NAMES.has(word)) return true;
        if (!/^\p{L}+$/u.test(word)) continue;
        if (nearName(word) || (word.endsWith("e") && nearName(word.slice(0, -1)))
            || (word.endsWith("ule") && nearName(word.slice(0, -3)))) return true;
    }
    return false;
}

// --- Outbound text cleanup (WhatsApp has no markdown links, uses *bold*) ---

// Nobody types an em dash on a phone. It is the most recognisable mark of
// machine-written text, and asking the model not to use it does not hold: in a
// family group (2026-11-18) the person who added Gepetel told him three times,
// in private and in front of everyone, to stop using "long dashes", was
// promised each time, and got one in the next message. So it is not asked for
// any more — it is done here, on the way out. A plain hyphen, the way a person
// would type it. Code blocks are left alone.
export function plainDashes(text: string): string {
    return String(text || "").split(/(```[\s\S]*?```)/g).map((part, i) => i % 2 ? part : part
        .replace(/^([ \t]*)[—–―][ \t]*/gm, "$1- ")            // a line that opens with one
        .replace(/(\d)[ \t]*[–—][ \t]*(?=\d)/g, "$1-")         // 12:00–12:30, 4—6 sept
        .replace(/[ \t]*[—―][ \t]*/g, " - ")                   // spaced or glued to the words
        .replace(/[ \t]+–[ \t]+/g, " - ")                      // an en dash doing an em dash's job
        .replace(/–/g, "-")
    ).join("");
}

// --- Product links (GEP-244) ---
//
// A link to one specific product says "this exact item, at this price". The
// prompts already say "only paste a URL a tool returned", and the model broke
// it anyway: "Kettles: https://www.amazon.in/dp/B00PNQXCY" (Hydrabrew,
// 2026-12-12) — nine characters where an ASIN has ten, and the price beside it
// came from another site. So, like plainDashes, it is enforced on the way out.
//
// A small table so another shop is one row: which hosts, where the id sits in
// the path (and the slug, when the shop puts a product name there), what a
// real id looks like, and the shop's own search link to fall back to.
type ProductSite = {
    name: string;
    host: RegExp;
    paths: RegExp[];       // groups: slug (optional), id
    id: RegExp;
    search: (host: RegExpMatchArray, query: string) => string;
};
const PRODUCT_SITES: ProductSite[] = [{
    name: "amazon",
    // amazon.in, www.amazon.com, amazon.co.uk, smile./m. — the TLD is kept.
    host: /^(?:(?:www|smile|m)\.)?amazon\.((?:com?\.)?[a-z]{2,3})$/i,
    paths: [
        /^\/(?:(?<slug>[^/?#]+)\/)?dp\/(?<id>[^/?#]*)/i,
        /^\/(?:(?<slug>[^/?#]+)\/)?gp\/product\/(?<id>[^/?#]*)/i,
    ],
    // An ASIN is exactly ten capitals and digits.
    id: /^[A-Z0-9]{10}$/,
    search: (h, q) => `https://www.amazon.${h[1].toLowerCase()}/s?k=${encodeURIComponent(q).replace(/%20/g, "+")}`,
}];

export type ProductLink = { site: ProductSite; host: string; hostMatch: RegExpMatchArray; slug: string; id: string; valid: boolean; key: string };

/** The product a URL points at, or null when it is not a known shop's product page. */
export function productLink(url: string): ProductLink | null {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    if (!/^https?:$/.test(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    for (const site of PRODUCT_SITES) {
        const hostMatch = host.match(site.host);
        if (!hostMatch) continue;
        for (const re of site.paths) {
            const m = parsed.pathname.match(re);
            if (!m) continue;
            const id = decodeURIComponent(m.groups?.["id"] || "");
            const slug = m.groups?.["slug"] || "";
            // The same product on the same shop, however it is dressed
            // (utm_*, ref=, /ref=sr_1_1, a slug or none): that is "the same link".
            return { site, host, hostMatch, slug: /^(gp|dp|-)$/i.test(slug) ? "" : slug, id, valid: site.id.test(id), key: `${site.name}.${hostMatch[1].toLowerCase()}/${id.toUpperCase()}` };
        }
    }
    return null;
}

// A URL as it sits in text: up to whitespace, minus the punctuation a sentence
// glues on the end.
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`]+/g;
// trimUrl (below) keeps a ")" that closes a "(" inside the URL; bold/italic
// markers hugging it go first, since the model's raw text still has them.
const trimLink = (raw: string) => trimUrl(raw.replace(/[*_~]+$/, ""));

/** Every URL mentioned anywhere in a value (a tool result, a response item), any depth. */
export function urlsIn(value: any): string[] {
    const text = typeof value === "string" ? value : (() => { try { return JSON.stringify(value) ?? ""; } catch { return ""; } })();
    // JSON may write "/" as "\/"; undo that, and let an escaped quote or newline end a URL.
    // A tool's output is often JSON inside JSON, so escapes can be doubled.
    return (text.replace(/\\+\//g, "/").replace(/\\+["nrt]/g, " ").match(URL_IN_TEXT) || []).map(trimLink);
}

/**
 * The URLs one model response got from a tool, never from its own writing: the
 * hosted items (web_search_call, mcp_call output, …) whole, and of a message
 * only its url_citation annotations — the message TEXT is what is being
 * checked, so it cannot vouch for itself.
 */
export function toolUrlsOf(out: any): string[] {
    const urls: string[] = [];
    for (const item of out?.output || []) {
        if (item?.type === "message") {
            for (const part of item.content || []) for (const a of part?.annotations || []) if (a?.url) urls.push(String(a.url));
        } else if (item?.type !== "reasoning" && item?.type !== "function_call") {
            urls.push(...urlsIn(item));
        }
    }
    return urls;
}

/** The set a reply's product links are checked against, keyed per product. */
export function productKeys(urls: Iterable<string>): Set<string> {
    const keys = new Set<string>();
    for (const url of urls) { const p = productLink(url); if (p?.valid) keys.add(p.key); }
    return keys;
}

export type LinkFix = { host: string; reason: "bad-id" | "not-from-tool"; action: "search" | "dropped" };

/** What a search should look for, from the words on the line before the link. */
function searchWords(before: string): string {
    const words = before
        .replace(URL_IN_TEXT, " ")
        .replace(/^\s*(?:[-*•·]+|\d+[.)])\s*/, "")               // a bullet or "1."
        .replace(/[^\p{L}\p{N}\s'&+-]+/gu, " ")                  // *, :, (, prices' symbols
        .replace(/(?:^|\s)[-+&']+(?=\s|$)/g, " ")
        .trim().split(/\s+/).filter(w => /\p{L}/u.test(w));        // no bare prices or counts
    return words.slice(-8).join(" ");
}

/**
 * Product links checked on the way out.
 *  - a link whose id has the wrong shape (bad-id) is never sent;
 *  - with `fromTools` given (the reply paths), a well-formed one that no tool
 *    returned this turn (not-from-tool) is not sent either.
 * Either becomes the same shop's search link — for the slug if the URL had one,
 * else for the words on the line before it — or, with nothing to search for, is
 * removed and the line tidied. Search links, home pages and every other URL are
 * left alone, as is anything inside ``` blocks.
 */
export function guardProductLinks(text: string, fromTools?: Set<string> | null, onFix?: (fix: LinkFix) => void): string {
    return String(text || "").split(/(```[\s\S]*?```)/g).map((part, i) => i % 2 ? part : part.split("\n").map(line => {
        let changed = false;
        const fixed = line.replace(URL_IN_TEXT, (raw, offset: number) => {
            const url = trimLink(raw), tail = raw.slice(url.length);
            const p = productLink(url);
            if (!p) return raw;
            const reason = !p.valid ? "bad-id" : fromTools && !fromTools.has(p.key) ? "not-from-tool" : null;
            if (!reason) return raw;
            changed = true;
            const query = p.slug ? decodeURIComponent(p.slug).replace(/[-_+]+/g, " ").trim() : searchWords(line.slice(0, offset));
            onFix?.({ host: p.host, reason, action: query ? "search" : "dropped" });
            return query ? p.site.search(p.hostMatch, query) + tail : tail.replace(/^[.,;:!?]+/, "");
        });
        if (!changed) return line;
        // What a removed link leaves behind: "Kettle: " / "()" / doubled spaces.
        const tidied = fixed
            .replace(/\(\s*\)|\[\s*\]/g, "")
            .replace(/[ \t]{2,}/g, " ")
            .replace(/\s+([,.;!?])/g, "$1")
            .replace(/[ \t]*[:\-–—][ \t]*$/, "")
            .replace(/[ \t]+$/, "");
        return /^\s/.test(line) ? tidied : tidied.trimStart();
    }).join("\n")).join("");
}

/** The log line for one fixed link: host and reason, never the URL's query or the text. */
export const logLinkFix = (where: string) => (f: LinkFix) =>
    console.log(`[links] ${where}: ${f.action === "search" ? "replaced" : "dropped"} a product link on ${f.host} (${f.reason})`);

// Web-search citations tag every link with utm_source=openai, which tells the
// reader which vendor wrote the reply. Drop that one parameter wherever it sits
// in the query. The query is split on "&" and rejoined rather than parsed with
// URLSearchParams, which would re-encode the other values (%2C -> ",", "+" ->
// "%20"): everything else in the URL stays byte-identical. Punctuation glued to
// the end of the URL (a closing bracket, a full stop) is set aside first so it
// is neither mistaken for part of the value nor lost.
function stripOpenAiUtm(match: string): string {
    const [, url, trail] = match.match(/^(.*?)([)\].,;:!?'"*_~]*)$/s)!;
    const q = url.indexOf("?");
    if (q < 0) return match;
    const h = url.indexOf("#", q);
    const end = h < 0 ? url.length : h;
    const params = url.slice(q + 1, end).split("&");
    const kept = params.filter((p) => p !== "utm_source=openai");
    if (kept.length === params.length) return match;
    const query = kept.filter((p) => p !== "").length ? "?" + kept.join("&") : "";
    return url.slice(0, q) + query + url.slice(end) + trail;
}

export function cleanWhatsAppText(message: string): string {
    const text = plainDashes(dropCutMarks(message))
        .replace(/\[[^\]]+\]\((http[^\)]+)\)/g, "$1")   // [text](url) -> url
        .replace(/^\s*#{1,6}\s*(.+)$/gm, "*$1*")          // # heading -> *heading*
        .replace(/(\*\*)(.*?)\1/g, "*$2*")                // **bold** -> *bold*
        .replace(/(?:https?:\/\/|www\.)[^\s<>]+/g, stripOpenAiUtm)
        // A URL must stand alone. WhatsApp's linkifier and the gateway's link
        // preview both grab the first URL-looking run in the text, punctuation
        // included: "(https://x.com/en/)" previews https://x.com/en/) — a 404
        // card under a perfectly good link — and "*x.com*" fares no better.
        // So unwrap a URL that sits alone in brackets, and strip bold/italic
        // markers hugging a URL or bare domain.
        .replace(/[\(\[<]\s*((?:https?:\/\/|www\.)[^\s\)\]>]+)\s*[\)\]>]/g, " $1 ")
        .replace(/([*_~])((?:https?:\/\/|www\.)[^\s*_~]+|[\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.[a-z]{2,}(?:\/[^\s*_~]*)?)\1/gu, "$2");
    // A product link with a made-up id never goes out, on any path (GEP-244).
    return guardProductLinks(text, null, logLinkFix("send"))
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ +([,.;:!?])(?=\s|$)/g, "$1")
        .replace(/[ \t]+$/gm, "");
}

// Remove internal identifiers from anything about to be sent to a human.
//
// The prompts tell Gepetel not to recite ids and the tool results label them
// "do not show" — but that's advice to a model, and it leaks anyway. This is the
// enforcement: no database id or chat jid reaches a WhatsApp message, whatever
// the model decided to write. Also tidies the wreckage ("(ID )", stray commas)
// so the sentence still reads naturally once the id is gone.
export function stripInternalIds(text: string): string {
    return dropCutMarks(text)
        // "(ID 6a71f8...)" / "[id: 6a71f8...]" / "— ID 6a71f8..."
        .replace(/[\(\[][^\)\]]*\b[0-9a-f]{24}\b[^\)\]]*[\)\]]/gi, "")
        .replace(/[,;—-]?\s*\b(?:ID|id)\s*[:=]?\s*[0-9a-f]{24}\b/g, "")
        // A WhatsApp chat id, group or 1:1.
        .replace(/[\(\[][^\)\]]*[\d-]{10,32}@(?:g\.us|s\.whatsapp\.net)[^\)\]]*[\)\]]/g, "")
        .replace(/\b[\d-]{10,32}@(?:g\.us|s\.whatsapp\.net)\b/g, "")
        // Any bare 24-hex mongo id left over.
        .replace(/\b[0-9a-f]{24}\b/gi, "")
        // Tidy up what the removal left behind.
        .replace(/\(\s*\)|\[\s*\]/g, "")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\s+([,.;:!?])/g, "$1")
        .replace(/([(\[])\s+/g, "$1")
        .replace(/[ \t]+$/gm, "")
        .trim();
}

// Strip a pair of surrounding double quotes from a model answer, and scrub any
// internal ids it decided to include.
export function cleanUpAnswer(answer: string): string {
    return stripInternalIds((answer || "").replace(/^"(.*)"$/, "$1"));
}

// Parse tool-call arguments that may arrive as object or JSON string.
export function parseToolArgs(maybe: unknown): any {
    if (!maybe) return {};
    if (typeof maybe === "object") return maybe as any;
    try { return JSON.parse(String(maybe)); } catch { return {}; }
}

// --- Region / language inference from phone country codes ---

export const CALLING_CODES: Record<string, { country: string; language: string }> = {
    "1": { country: "USA/Canada", language: "English" },
    "7": { country: "Russia", language: "Russian" },
    "20": { country: "Egypt", language: "Arabic" },
    "27": { country: "South Africa", language: "English" },
    "30": { country: "Greece", language: "Greek" },
    "31": { country: "Netherlands", language: "Dutch" },
    "32": { country: "Belgium", language: "Dutch" },
    "33": { country: "France", language: "French" },
    "34": { country: "Spain", language: "Spanish" },
    "36": { country: "Hungary", language: "Hungarian" },
    "39": { country: "Italy", language: "Italian" },
    "40": { country: "Romania", language: "Romanian" },
    "41": { country: "Switzerland", language: "German" },
    "43": { country: "Austria", language: "German" },
    "44": { country: "United Kingdom", language: "English" },
    "45": { country: "Denmark", language: "Danish" },
    "46": { country: "Sweden", language: "Swedish" },
    "47": { country: "Norway", language: "Norwegian" },
    "48": { country: "Poland", language: "Polish" },
    "49": { country: "Germany", language: "German" },
    "51": { country: "Peru", language: "Spanish" },
    "52": { country: "Mexico", language: "Spanish" },
    "54": { country: "Argentina", language: "Spanish" },
    "55": { country: "Brazil", language: "Portuguese" },
    "60": { country: "Malaysia", language: "Malay" },
    "61": { country: "Australia", language: "English" },
    "62": { country: "Indonesia", language: "Indonesian" },
    "63": { country: "Philippines", language: "Filipino" },
    "64": { country: "New Zealand", language: "English" },
    "65": { country: "Singapore", language: "English" },
    "66": { country: "Thailand", language: "Thai" },
    "81": { country: "Japan", language: "Japanese" },
    "82": { country: "South Korea", language: "Korean" },
    "84": { country: "Vietnam", language: "Vietnamese" },
    "86": { country: "China", language: "Chinese" },
    "90": { country: "Turkey", language: "Turkish" },
    // English, not Hindi/Urdu, on purpose (GEP-200): Indian and Pakistani groups
    // mostly type English or romanised Hinglish/Urdu, and "Hindi" got a +91 group
    // (Hydrabrew) greeted in Devanagari. The country stays, so region, timezone
    // (Asia/Kolkata) and countryOf are unchanged. Don't revert to Hindi/Urdu.
    "91": { country: "India", language: "English" },
    "92": { country: "Pakistan", language: "English" },
    "212": { country: "Morocco", language: "Arabic" },
    "213": { country: "Algeria", language: "Arabic" },
    "216": { country: "Tunisia", language: "Arabic" },
    "234": { country: "Nigeria", language: "English" },
    "351": { country: "Portugal", language: "Portuguese" },
    "352": { country: "Luxembourg", language: "French" },
    "353": { country: "Ireland", language: "English" },
    "355": { country: "Albania", language: "Albanian" },
    "358": { country: "Finland", language: "Finnish" },
    "359": { country: "Bulgaria", language: "Bulgarian" },
    "370": { country: "Lithuania", language: "Lithuanian" },
    "371": { country: "Latvia", language: "Latvian" },
    "372": { country: "Estonia", language: "Estonian" },
    "373": { country: "Moldova", language: "Romanian" },
    "380": { country: "Ukraine", language: "Ukrainian" },
    "381": { country: "Serbia", language: "Serbian" },
    "385": { country: "Croatia", language: "Croatian" },
    "386": { country: "Slovenia", language: "Slovenian" },
    "420": { country: "Czechia", language: "Czech" },
    "421": { country: "Slovakia", language: "Slovak" },
    "961": { country: "Lebanon", language: "Arabic" },
    "966": { country: "Saudi Arabia", language: "Arabic" },
    "971": { country: "United Arab Emirates", language: "Arabic" },
    "972": { country: "Israel", language: "Hebrew" },
    "974": { country: "Qatar", language: "Arabic" },
    "995": { country: "Georgia", language: "Georgian" },
};

export function dominantBy(participants: any[], field: "country" | "language"): string | null {
    if (!Array.isArray(participants) || !participants.length) return null;
    const codes = Object.keys(CALLING_CODES).sort((a, b) => b.length - a.length);
    const tally: Record<string, number> = {};
    for (const p of participants) {
        const digits = String(p || "").replace(/\D/g, "");
        if (!digits) continue;
        const code = codes.find(c => digits.startsWith(c));
        if (code) {
            const v = CALLING_CODES[code][field];
            tally[v] = (tally[v] || 0) + 1;
        }
    }
    const entries = Object.entries(tally).sort((a, b) => b[1] - a[1]);
    return entries.length ? entries[0][0] : null;
}

// The country a single number belongs to, or null if the prefix is unknown.
// Used to tell a single-country group (whose timezone we can safely assume) from
// a mixed one (where "9am" has to be confirmed).
export function countryOf(participant: any): string | null {
    const digits = String(participant || "").replace(/\D/g, "");
    if (!digits) return null;
    const codes = Object.keys(CALLING_CODES).sort((a, b) => b.length - a.length);
    const code = codes.find(c => digits.startsWith(c));
    return code ? CALLING_CODES[code].country : null;
}

export function inferRegion(participants: any[]): string {
    return dominantBy(participants, "country") || "international";
}

/**
 * A supplied secret against the expected one, in constant time. Both are
 * hashed first, so neither the length nor a shared prefix shows in the time
 * taken. An empty expected secret matches nothing.
 */
export function secretEquals(supplied: unknown, expected: string | undefined): boolean {
    if (!expected || typeof supplied !== "string") return false;
    const h = (x: string) => crypto.createHash("sha256").update(x).digest();
    return crypto.timingSafeEqual(h(supplied), h(expected));
}

/** The password of a Basic auth header — all of it after the first ':',
 *  which a password may contain. "" when there isn't one. */
export function basicAuthPassword(header: string | undefined): string {
    const hdr = String(header || "");
    if (!hdr.startsWith("Basic ")) return "";
    const decoded = Buffer.from(hdr.slice(6), "base64").toString();
    const i = decoded.indexOf(":");
    return i < 0 ? "" : decoded.slice(i + 1);
}

export function inferLanguage(participants: any[]): string {
    return dominantBy(participants, "language") || "English";
}

// Romanian, from a message itself: diacritics, or words English doesn't have
// (typed without diacritics too: "vreau sa", "opreste").
const RO_MARKS = /[ăâîșțşţ]/i;
const RO_WORDS = /(^|[^\p{L}])(si|nu|ca|sa|vreau|poti|te rog|mersi|multumesc|buna|salut|unde|cand|cat|ce|pe|la|mai|acum|gata|opreste|stai|anuleaza|lasa|renunta|da|este|sunt|care|cum|pentru|cu|din|sau|dar|daca|iar|asta|aici|acolo|trebuie|vezi|caut|cauta|gaseste|spune|imi|mi|ma|te|il|o|un|una|niste|tot|toate|bine|deci|adica|uite|fa|zi|ziua|maine|azi|ieri)(?=$|[^\p{L}])/giu;
// …and English, so an English message from a +40 number is answered in English
// (the owner wrote "stop" and was told "Gata, am oprit", 2026-10-14).
const EN_WORDS = /(^|[^\p{L}])(the|and|is|are|please|can|could|you|what|when|where|how|thanks|thank|hi|hello|yes|no|stop|cancel|abort|halt|enough|never ?mind|forget it|it|my|me|i|then|we|must|have|has|had|use|that|this|those|these|do|did|does|for|of|to|in|on|with|from|there|need|want|find|check|search|look|remember|if|will|would|should|was|were|not|your|our|they|them|tell|send|give|get|go|now|just|also|again|try|let's|lets|why|who|which|about|some|somewhere|anything|something|details|next|trip|book|show|see)(?=$|[^\p{L}])/giu;

/**
 * The language to answer one chat in, for the fixed lines the code writes
 * itself ("On it…", "Stopped", a link's caption). What the job or the model
 * said it is wins; then what the message is written in; then the phone
 * number's country, which is only a guess about the person.
 */
// What a machine wrote about a picture they sent starts with this, wherever it
// sits in a message. It is never their words and never a sign of their language.
export const IMAGE_MARK = "[image]";

/** The part of a stored message that the person actually wrote. A picture's
 *  description is English whatever they speak; counted as theirs, four bare
 *  photos from a Romanian speaker got four English replies, and she switched
 *  to English to keep up. Also recognises descriptions stored before the mark
 *  existed: a one-line tag ("Screenshot:", "Photo:") and then a long listing. */
export function ownWords(text: string): string {
    const t = String(text || "");
    const cut = t.indexOf(IMAGE_MARK);
    if (cut >= 0) return t.slice(0, cut).trim();
    if (t.length > 200 && /^[A-Z][^\n:]{2,90}:\s/.test(t) && /(\*\*|\s- |`|\n#)/.test(t)) return "";
    return t;
}

// How long before the next one may even be considered. An answered nudge still
// buys a pause: a friend who asks "how did it go?" after everything you mention
// is not a friend for long. An ignored one buys a much longer one, and it grows
// — someone who uses him for questions and never answers his is telling him
// something (one person got five in three weeks and answered none; another
// wrote back "drop the small talk and fix the thing I asked for").
export const FOLLOW_UP_GAP_MS = 4 * 24 * 3600_000;
export const FOLLOW_UP_IGNORED_GAP_MS = [0, 14, 45, 120].map(d => d * 24 * 3600_000);
export function followUpHoldMs(ignoredInARow: number): number {
    if (ignoredInARow <= 0) return FOLLOW_UP_GAP_MS;
    return FOLLOW_UP_IGNORED_GAP_MS[Math.min(ignoredInARow, FOLLOW_UP_IGNORED_GAP_MS.length - 1)];
}

// A service can be connected with somebody else's login: the owner connected
// the company CRM with a colleague's account. Everything that service calls
// "mine" is then HERS — her tasks, her mail, and her whole synced calendar,
// private evenings included. Read as the user's own it produced "tomorrow you
// have an evening dance class, 20:00–21:00. Still going?" to a man with no such
// plan, who then had to wonder what was wrong with his calendar (2026-11-22).
//
// The label carries the account the connector signed in as ("Attio
// (maria@example.com)"). It is someone else's when that address is not one of
// the person's own mailboxes and does not look like them either: no part of
// it matches their name or their other addresses. A role address (office@,
// team@) is nobody's in particular, so it is not "someone else".
export function accountIn(label: string): string {
    const m = /\(([^()\s]+@[^()\s]+)\)\s*$/.exec(String(label || ""));
    return m ? m[1].toLowerCase() : "";
}
const ROLE_ADDRESSES = /^(info|office|contact|admin|team|hello|sales|support|mail|accounts?|billing|hr|all|noreply|no-reply)$/;
export function someoneElsesLogin(label: string, ownAddresses: string[], personName: string = ""): boolean {
    const account = accountIn(label);
    if (!account) return false;
    const own = (ownAddresses || []).map(a => String(a || "").toLowerCase()).filter(Boolean);
    if (own.includes(account)) return false;
    const local = account.split("@")[0];
    if (ROLE_ADDRESSES.test(local)) return false;
    const bits = (s: string) => foldName(s).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
    const theirs = new Set([...bits(personName), ...own.flatMap(a => bits(a.split("@")[0]))]);
    const mine = bits(local);
    // "bogdan.ripa" vs "bogdanripa": compare joined as well as piecewise.
    const joined = [...theirs].join(" ");
    return !mine.some(w => theirs.has(w) || [...theirs].some(x => x.includes(w) || w.includes(x))) && !joined.includes(local.replace(/[^a-z0-9]/g, ""));
}
/** The addresses that are plainly the person's own: the mailboxes and calendars they connected. */
export function ownAddressesFrom(labels: string[]): string[] {
    return [...new Set((labels || []).filter(l => /gmail|google calendar|outlook|mail|calendar/i.test(String(l))).map(accountIn).filter(Boolean))];
}

// When a private chat has turned into a conversation better had out loud.
// Their own turns in the last ten minutes: seven typed lines is a lot of
// thumb-work, and three voice notes in a row is someone already talking — they
// are just doing it one recording at a time. A request for a text to copy
// (a message, a translation) is the one fast exchange a call makes worse; the
// prompt that carries the offer is told to leave those alone.
export const CHATTY_WINDOW_MS = 10 * 60 * 1000;
export const CHATTY_LINES = 7, CHATTY_SPOKEN = 3;
/** How long before the offer may be made again to the same person. */
export const CALL_OFFER_EVERY_MS = 14 * 24 * 3600 * 1000;
export function chattyEnough(x: { lines: number; spoken: number }): boolean {
    return (x?.spoken || 0) >= CHATTY_SPOKEN || (x?.lines || 0) >= CHATTY_LINES;
}

// What was actually set, written by the code from what the tool returned.
//
// "I've set reminders for the ones with clear times" is the model's summary
// of its own work, and it was wrong twice in one morning: a lesson on the
// wrong day, with "Ilinca" read as "Irina" — found out when the reminder
// fired, not when it was made (2026-11-20). When several are set at once the
// list under the reply is no longer the model's to write: one line each, the
// weekday spelled out because an off-by-one day hides behind a bare date.
const RECEIPT_LOCALE: Record<string, string> = { Romanian: "ro-RO", English: "en-GB", Spanish: "es-ES", French: "fr-FR", German: "de-DE", Italian: "it-IT", Dutch: "nl-NL", Hebrew: "he-IL", Portuguese: "pt-PT" };
// GEP-114: the count is code's too. "Le-am setat pe toate" over a schedule
// where 6 of 22 were set is the failure this line exists for: the number, the
// range and every skip come from what the tool returned, so the reply cannot
// round them up. Words in Romanian and English; any other language gets the
// English words and its own dates.
type ReceiptSkip = { what: string; at: string; reason: string };
const RECEIPT_WORDS = {
    ro: {
        none: "Niciun reminder setat.",
        count: (n: string, one: boolean) => one ? `${n} reminder setat` : `${n} remindere setate`,
        range: (a: string, b: string) => `între ${a} și ${b}`,
        already: (n: string, one: boolean) => one ? ` (${n} era deja setat)` : ` (${n} erau deja setate)`,
        reasons: { in_past: "e deja în trecut", time_unparsed: "ora nu e clară", over_limit: "peste limita de 50 dintr-o dată", no_text: "fără text", not_saved: "nu s-a putut salva" } as Record<string, string>,
    },
    en: {
        none: "No reminders set.",
        count: (n: string, one: boolean) => one ? `${n} reminder set` : `${n} reminders set`,
        range: (a: string, b: string) => `${a} – ${b}`,
        already: (n: string, one: boolean) => one ? ` (${n} was already set)` : ` (${n} were already set)`,
        reasons: { in_past: "already past", time_unparsed: "no clear time", over_limit: "over the limit of 50 at once", no_text: "no text", not_saved: "could not be saved" } as Record<string, string>,
    },
};
/** Romanian numerals take "de" when the last two digits are 00 or 20–99: "20 de", "101", "120 de". */
export function roCount(n: number): string {
    const r = Math.abs(n) % 100;
    return n !== 0 && (r === 0 || r >= 20) ? `${n} de` : String(n);
}
export function reminderReceipt(items: { at: Date | string; what: string; already?: boolean }[], timezone: string, language: string = "English", skipped: ReceiptSkip[] = []): string {
    const rows = (items || []).filter(i => i && i.at && String(i.what || "").trim());
    const skips = (skipped || []).filter(Boolean);
    // One set and nothing skipped: his one line is enough, exactly as before.
    if (rows.length < 2 && !skips.length) return "";
    const tz = timezone || "UTC";
    const locale = RECEIPT_LOCALE[language] || "en-GB";
    const ro = language === "Romanian";
    const w = ro ? RECEIPT_WORDS.ro : RECEIPT_WORDS.en;
    const num = (n: number) => ro ? roCount(n) : String(n);
    const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: tz });
    const dayFmt = new Intl.DateTimeFormat(locale, { weekday: "short", day: "numeric", month: "short", timeZone: tz });
    const day = (d: Date) => dayFmt.format(d).replace(/,/g, "").replace(/\s+/g, " ").trim();
    const sorted = rows.slice().sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    let count: string;
    if (!sorted.length) count = w.none;
    else {
        const first = day(new Date(sorted[0].at)), last = day(new Date(sorted[sorted.length - 1].at));
        const already = sorted.filter(i => i.already).length;
        count = `${w.count(num(sorted.length), sorted.length === 1)}, ${first === last ? first : w.range(first, last)}`
            + (already ? w.already(num(already), already === 1) : "");
    }
    const set = sorted.map(i => `⏰ ${fmt.format(new Date(i.at))} · ${String(i.what).replace(/\s+/g, " ").trim().slice(0, 140)}`);
    const skippedLines = skips.map(s => {
        const what = String(s.what || "").replace(/\s+/g, " ").trim().slice(0, 140);
        const at = String(s.at || "").trim();
        const head = [what, at ? `(${at})` : ""].filter(Boolean).join(" ");
        return `⚠️ ${head || "?"} — ${w.reasons[s.reason] || String(s.reason || "")}`;
    });
    return [count, ...set, ...skippedLines].join("\n");
}

// GEP-114: "remind me an hour before each" over a two-week schedule set 6 of
// ~22, and the reply said it had set them all. The list form of DM
// set_reminder plans every item here, purely: what to create, what is already
// pending (so asking again fills the gaps instead of doubling them), and what
// is skipped and why — never cut short silently.
export const MAX_REMINDERS_PER_CALL = 50;
export type ReminderAsk = { what?: unknown; at?: unknown; by_call?: unknown };
export type PendingReminder = { reminder_id: string; title: string; due_date: Date | string };
export type ReminderSkipReason = "no_text" | "time_unparsed" | "in_past" | "over_limit" | "not_saved";
export type ReminderPlan = {
    create: { i: number; what: string; at: Date; by_call: boolean }[];
    already: { i: number; what: string; at: Date; reminder_id: string }[];
    skipped: { i: number; what: string; at: string; reason: ReminderSkipReason }[];
};

/** Lowercase, no diacritics, one space, no trailing punctuation: "Înot Ana."
 *  and "inot  ana" are one reminder text. */
export function foldReminderText(s: unknown): string {
    return String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim().replace(/[\s\p{P}]+$/u, "");
}
const reminderKey = (at: Date | string, what: unknown) => `${Math.floor(new Date(at).getTime() / 60_000)}|${foldReminderText(what)}`;

export function planReminders(asks: ReminderAsk[], o: { timezone: string; now: Date; pending: PendingReminder[]; limit?: number }): ReminderPlan {
    const limit = o.limit ?? MAX_REMINDERS_PER_CALL;
    const plan: ReminderPlan = { create: [], already: [], skipped: [] };
    const known = new Map<string, string>();
    for (const p of o.pending || []) if (p && p.due_date && p.reminder_id) {
        const k = reminderKey(p.due_date, p.title);
        if (!known.has(k)) known.set(k, String(p.reminder_id));
    }
    // A key first seen in this call points at the item that will create it.
    const inCall = new Map<string, number>();
    (asks || []).forEach((ask, i) => {
        const a: ReminderAsk = ask && typeof ask === "object" ? ask : {};
        const what = String(a.what ?? "").replace(/\s+/g, " ").trim();
        const atText = String(a.at ?? "").trim();
        if (i >= limit) { plan.skipped.push({ i, what, at: atText, reason: "over_limit" }); return; }
        if (!what) { plan.skipped.push({ i, what, at: atText, reason: "no_text" }); return; }
        const at = localTimeToDate(atText, o.timezone);
        if (!at) { plan.skipped.push({ i, what, at: atText, reason: "time_unparsed" }); return; }
        if (at.getTime() < o.now.getTime() + 60_000) { plan.skipped.push({ i, what, at: atText, reason: "in_past" }); return; }
        const k = reminderKey(at, what);
        const existing = known.get(k);
        if (existing) { plan.already.push({ i, what, at, reminder_id: existing }); return; }
        if (inCall.has(k)) { plan.already.push({ i, what, at, reminder_id: `item:${inCall.get(k)}` }); return; }
        inCall.set(k, i);
        plan.create.push({ i, what, at, by_call: a.by_call === true });
    });
    return plan;
}

/** Has he already come back to this? Compared on the words that carry the
 *  subject, so "cum a fost activitatea Copacul toamnei" and "cum a fost
 *  activitatea „Copacul toamnei” de pe 11 noiembrie" are one thing. */
export function sameSubject(about: string, already: string[]): boolean {
    const words = (s: string) => new Set(foldName(String(s || "")).split(/[^\p{L}\d]+/u).filter(w => w.length >= 5));
    const a = words(about);
    if (a.size < 2) return false;
    return (already || []).some(old => {
        const b = words(old);
        if (b.size < 2) return false;
        let shared = 0;
        for (const w of a) if (b.has(w)) shared++;
        return shared / Math.min(a.size, b.size) >= 0.6;
    });
}

// GEP-290: in a group, a follow-up 32 s after "remind us at 12, 3 and 5"
// that only named the file made a second set of three — six reminders where
// three were wanted, and a reply that said "set" twice. A new group reminder
// that repeats or refines one just set (same minute, same audience, same
// subject, within REFINE_WINDOW_MS) updates that one instead. Pure; applied by
// mongo.createGroupReminder.
export const REFINE_WINDOW_MS = 15 * 60_000;
export type PendingGroupReminder = { reminder_id: string; title: string; due_date: Date | string;
    created_at: Date; is_individual?: boolean; phone_number?: string | null; recurrence?: string | null };
export type NewGroupReminder = { title: string; due_date: Date | string; is_individual: boolean; phone_number?: string | null };

const REMINDER_STOP_WORDS = new Set(("the a an for to of and on at in with my our your his her their this that it is be "
    + "reminder reminders remind please pentru de la si cu pe al ale lui sa ca un o din despre").split(" "));
const reminderFold = (s: unknown) => String(s ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
/** The words that carry a reminder's subject: ≥ 2 characters or containing a
 *  digit, stop words dropped. "Print Exp_2.doc.pdf for E&RTOS SUBJ" →
 *  print, exp, 2, doc, pdf, e, rtos, subj (minus the one-letter "e"). */
function reminderTokens(s: unknown): Set<string> {
    const out = new Set<string>();
    for (const t of reminderFold(s).match(/[\p{L}\p{N}]+/gu) || []) {
        if ((t.length >= 2 || /\p{N}/u.test(t)) && !REMINDER_STOP_WORDS.has(t)) out.add(t);
    }
    return out;
}

/** Are these two reminder titles about the same thing? Every content word
 *  of the shorter title is in the longer one (not merely most: "Ana brings the
 *  cake" and "Bob brings the cake" are two people's reminders). Not util.sameSubject: that
 *  keeps only words of ≥ 5 letters, so "Print E&RTOS SUBJ" never matches. */
export function sameReminderSubject(a: string, b: string): boolean {
    const fa = foldReminderText(a), fb = foldReminderText(b);
    if (fa && fa === fb) return true;
    const A = reminderTokens(a), B = reminderTokens(b);
    if (!A.size || !B.size) return false;
    let shared = 0;
    for (const w of A) if (B.has(w)) shared++;
    return shared >= 1 && shared === Math.min(A.size, B.size);
}

/** The pending reminder this new one repeats or refines, or null. `pending` is
 *  this chat's rows still in the future; the newest match wins. */
export function refinesReminder(ask: NewGroupReminder, pending: PendingGroupReminder[], now: Date): PendingGroupReminder | null {
    const minute = (d: Date | string) => Math.floor(new Date(d).getTime() / 60_000);
    const digits = (x: unknown) => String(x ?? "").replace(/\D/g, "");
    const askMinute = minute(ask.due_date);
    if (!Number.isFinite(askMinute)) return null;
    let best: PendingGroupReminder | null = null;
    for (const p of pending || []) {
        if (!p || !p.created_at) continue;
        const age = now.getTime() - new Date(p.created_at).getTime();
        if (!(age <= REFINE_WINDOW_MS)) continue;
        if (minute(p.due_date) !== askMinute) continue;
        if (!!p.is_individual !== !!ask.is_individual) continue;
        if (ask.is_individual && digits(p.phone_number) !== digits(ask.phone_number)) continue;
        if (p.recurrence) continue;
        if (!sameReminderSubject(p.title, ask.title)) continue;
        if (!best || new Date(p.created_at).getTime() > new Date(best.created_at).getTime()) best = p;
    }
    return best;
}

/** The title to keep when a follow-up refines a reminder: the new one, unless
 *  it says less (its words are a subset of the old title's) — then the old. */
export function refinedTitle(oldTitle: string, newTitle: string): string {
    const n = String(newTitle ?? "").trim();
    if (!n) return oldTitle;
    const O = reminderTokens(oldTitle), N = reminderTokens(n);
    if (N.size && [...N].every(w => O.has(w)) && O.size > N.size) return oldTitle;
    return n;
}

/** Their language from what they wrote, newest first: the first message that
 *  decides it wins ("ok" or "3" don't), then the phone number's country.
 *  A +40 number writing English gets English (2026-10-16: replies came back
 *  in Romanian to "search deeper then…"). */
export function conversationLanguage(theirTexts: string[], chatId: string): string {
    for (const raw of theirTexts) {
        const t = ownWords(raw);
        if (!t) continue;
        const ro = (t.match(RO_WORDS) || []).length + (RO_MARKS.test(t) ? 3 : 0);
        const en = (t.match(EN_WORDS) || []).length;
        if (ro > en) return "Romanian";
        if (en > ro) return "English";
    }
    return inferLanguage([chatId]);
}

/** Accept a first name the model extracted — or reject it.
 *
 *  The model is asked which part of a saved contact name the person is actually
 *  called, because "nachiu adrian" is a surname first and no amount of string
 *  handling can know that. What string handling CAN do is make sure the answer
 *  was taken from the name rather than invented: every accepted value is a run
 *  of words that appears in the input, differing at most in capitalisation.
 *
 *  Returns "" for NONE, for anything not found in the input, for a single
 *  letter, and for a placeholder name — and "" means "use no name at all",
 *  which is always safe. */
export function acceptFirstName(raw: string, storedName: string): string {
    const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    const candidate = String(raw || "").trim().replace(/^["'“”]+|["'“”.,;:!]+$/g, "").replace(/\s+/g, " ");
    const stored = String(storedName || "").trim().replace(/\s+/g, " ");
    if (!candidate || !stored) return "";
    if (/^none$/i.test(candidate)) return "";
    if (isPlaceholderName(stored)) return "";
    // One or two words (a two-part given name like "Ana Maria"), nothing longer.
    const words = candidate.split(" ");
    if (words.length > 2) return "";
    if (!/\p{L}{2,}/u.test(candidate)) return "";   // an initial is not a name
    // It must come from the stored name: fold accents and case so "Răzvan"
    // matches "razvan", but never let through a name nobody wrote down.
    const haystack = ` ${fold(stored).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    const needle = ` ${fold(candidate).replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    if (!haystack.includes(needle)) return "";
    // Keep the model's capitalisation only where it merely cased the input.
    return words.map(w => w.charAt(0).toLocaleUpperCase() + w.slice(1)).join(" ");
}

/** Mark a line as passed on rather than written.
 *
 *  A forward arrives as plain text indistinguishable from something the person
 *  typed, and that difference matters three ways: "ce zici de asta?" over a
 *  forwarded article is them asking about a stranger's words, not giving their
 *  own; a forwarded recipe is not a plan of theirs to come back to; and a block
 *  of instructions arriving in a friend's chat is third-party text wearing a
 *  friend's name.
 *
 *  The mark goes in the message itself because that is what reaches the model
 *  and what the archive keeps, so it is still there on every later turn. It
 *  never doubles up: a reply whose quoted line was already marked is marked
 *  once. */
export function markForwarded(text: string, frequently = false): string {
    const s = String(text || "");
    if (!s.trim()) return s;        // nothing to attribute
    const tag = frequently ? "[forwarded many times]" : "[forwarded]";
    if (s.startsWith(tag)) return s;
    // "many times" is the stronger statement, so it replaces the plain mark
    // rather than sitting next to it.
    if (frequently && s.startsWith("[forwarded]")) return `${tag}${s.slice("[forwarded]".length)}`;
    if (!frequently && s.startsWith("[forwarded many times]")) return s;
    return `${tag} ${s}`;
}

/** Is this message reaching back for something that was said out loud?
 *
 *  A voice note that arrived while he was asleep is archived as the placeholder
 *  "a voice message" and its link kept (mongo.rememberVoiceNote). Whisper is
 *  bought only when somebody shows they want it, and this is that test — so it
 *  has to catch the ordinary ways people ask ("ce a zis în vocal?", "what did
 *  she say?", "transcrie-mi asta") without firing on every message that merely
 *  wakes him, which would pay for the notes anyway and defeat the point.
 *
 *  Someone REPLYING to the note needs no words and does not come through here;
 *  app.ts has the quoted id for that. */
export function wantsVoiceNote(text: string): boolean {
    const s = String(text || "");
    if (!s) return false;
    return /(vocal|voice[ -]?(note|message|mesaj)?s?\b|audio|transcri|ce a (zis|spus)|ce s-a (zis|spus)|ce (zice|spune)|what (did|does)\b.{0,24}\bsay|asculta|ascultă|listen)/i.test(s);
}

/** What someone who called is told: Gepetel reads messages, voice ones too (2026-10-30). */
export function callNote(lang: string): string {
    return lang === "Romanian"
        ? "Nu pot răspunde la apeluri — eu doar citesc mesajele. Scrie-mi aici, sau trimite-mi un mesaj vocal dacă ți-e mai ușor, și îl ascult."
        : "I can't take calls — I only read messages. Write to me here, or send a voice message if that's easier, and I'll listen to it.";
}

export function replyLanguage(x: { text?: string; lang?: unknown; chatId: string }): string {
    const lang = typeof x.lang === "string" ? x.lang.trim() : "";
    if (lang) {
        if (/^ro$|roman|român/i.test(lang)) return "Romanian";
        if (/^en$|english|engleză/i.test(lang)) return "English";
        return lang;
    }
    // Whichever has more of its words; diacritics settle it for Romanian.
    const text = String(x.text || "");
    const ro = (text.match(RO_WORDS) || []).length + (RO_MARKS.test(text) ? 3 : 0);
    const en = (text.match(EN_WORDS) || []).length;
    if (ro > en) return "Romanian";
    if (en > ro) return "English";
    return inferLanguage([x.chatId]);
}

// Representative IANA timezone per country (for "what's the local time" reasoning).
const COUNTRY_TIMEZONE: Record<string, string> = {
    "USA/Canada": "America/New_York", "Russia": "Europe/Moscow", "Egypt": "Africa/Cairo",
    "South Africa": "Africa/Johannesburg", "Greece": "Europe/Athens", "Netherlands": "Europe/Amsterdam",
    "Belgium": "Europe/Brussels", "France": "Europe/Paris", "Spain": "Europe/Madrid", "Hungary": "Europe/Budapest",
    "Italy": "Europe/Rome", "Romania": "Europe/Bucharest", "Switzerland": "Europe/Zurich", "Austria": "Europe/Vienna",
    "United Kingdom": "Europe/London", "Denmark": "Europe/Copenhagen", "Sweden": "Europe/Stockholm", "Norway": "Europe/Oslo",
    "Poland": "Europe/Warsaw", "Germany": "Europe/Berlin", "Peru": "America/Lima", "Mexico": "America/Mexico_City",
    "Argentina": "America/Argentina/Buenos_Aires", "Brazil": "America/Sao_Paulo", "Malaysia": "Asia/Kuala_Lumpur",
    "Australia": "Australia/Sydney", "Indonesia": "Asia/Jakarta", "Philippines": "Asia/Manila", "New Zealand": "Pacific/Auckland",
    "Singapore": "Asia/Singapore", "Thailand": "Asia/Bangkok", "Japan": "Asia/Tokyo", "South Korea": "Asia/Seoul",
    "Vietnam": "Asia/Ho_Chi_Minh", "China": "Asia/Shanghai", "Turkey": "Europe/Istanbul", "India": "Asia/Kolkata",
    "Pakistan": "Asia/Karachi", "Morocco": "Africa/Casablanca", "Algeria": "Africa/Algiers", "Tunisia": "Africa/Tunis",
    "Nigeria": "Africa/Lagos", "Portugal": "Europe/Lisbon", "Luxembourg": "Europe/Luxembourg", "Ireland": "Europe/Dublin",
    "Albania": "Europe/Tirane", "Finland": "Europe/Helsinki", "Bulgaria": "Europe/Sofia", "Lithuania": "Europe/Vilnius",
    "Latvia": "Europe/Riga", "Estonia": "Europe/Tallinn", "Moldova": "Europe/Chisinau", "Ukraine": "Europe/Kyiv",
    "Serbia": "Europe/Belgrade", "Croatia": "Europe/Zagreb", "Slovenia": "Europe/Ljubljana", "Czechia": "Europe/Prague",
    "Slovakia": "Europe/Bratislava", "Lebanon": "Asia/Beirut", "Saudi Arabia": "Asia/Riyadh",
    "United Arab Emirates": "Asia/Dubai", "Israel": "Asia/Jerusalem", "Qatar": "Asia/Qatar", "Georgia": "Asia/Tbilisi",
};

export function inferTimezone(participants: any[]): string {
    const country = dominantBy(participants, "country");
    return (country && COUNTRY_TIMEZONE[country]) || "UTC";
}

// Human-readable current date/time in a given IANA timezone.
export function currentTimeString(timezone: string, date: Date = new Date()): string {
    try {
        const s = new Intl.DateTimeFormat("en-GB", {
            weekday: "long", day: "numeric", month: "long", year: "numeric",
            hour: "2-digit", minute: "2-digit", hour12: false, timeZone: timezone,
        }).format(date);
        return `${s} (${timezone})`;
    } catch {
        return `${date.toUTCString()} (UTC)`;
    }
}

// --- Where a group is (GEP-143) ---
//
// A group's zone is decided here and nowhere else: from what is stored on the
// group, at read time. Members' phone numbers give a guess; a location the
// chat set (set_group_location) wins while it is live. Expiry is enforced on
// read, not by a TTL or a cron, so an expired location simply stops counting.

export const GROUP_LOCATION_DAYS = 10;
export type GroupZone = { timezone: string; source: "set" | "inferred"; place?: string; setAt?: Date; until?: Date | null };

// An IANA zone name, and one Intl knows. The pattern refuses abbreviations Intl
// happens to accept ("EST", "CET") and offsets ("+01:00"): both are wrong
// across DST, which is exactly when a trip group would notice.
export function isTimeZone(z: any): boolean {
    if (typeof z !== "string" || !/^[A-Za-z]+(\/[A-Za-z0-9_+\-]+)+$|^UTC$/.test(z)) return false;
    try { new Intl.DateTimeFormat("en", { timeZone: z }); return true; } catch { return false; }
}

// The zone as Intl spells it ("europe/vienna" → "Europe/Vienna"). Call only after isTimeZone.
export function canonicalZone(z: string): string {
    return new Intl.DateTimeFormat("en", { timeZone: z }).resolvedOptions().timeZone;
}

export function groupZone(g: { participants?: any[]; location?: any } | null | undefined, now: Date = new Date()): GroupZone {
    const inferred: GroupZone = { timezone: inferTimezone(stripBot(g?.participants || [])), source: "inferred" };
    const loc = g?.location;
    if (!loc || !isTimeZone(loc.timezone)) return inferred;
    const setAt = loc.setAt ? new Date(loc.setAt) : null;
    const until = loc.until ? new Date(loc.until) : null;
    const lapses = until && !isNaN(until.getTime())
        ? until
        : (setAt && !isNaN(setAt.getTime()) ? new Date(setAt.getTime() + GROUP_LOCATION_DAYS * 86400000) : null);
    if (!lapses || !(now.getTime() < lapses.getTime())) return inferred;
    return { timezone: loc.timezone, source: "set", place: String(loc.place || ""), setAt: setAt!, until };
}

// When a set location stops counting: `until` when given, else setAt + GROUP_LOCATION_DAYS.
export function groupZoneLapses(zone: GroupZone): Date | null {
    if (zone.source !== "set") return null;
    if (zone.until) return zone.until;
    return zone.setAt ? new Date(zone.setAt.getTime() + GROUP_LOCATION_DAYS * 86400000) : null;
}

// set_group_location's arguments, checked. Nothing is written unless this says ok.
// `until` is the last day there, stored as the end of that day in the place's
// zone; it may not be in the past there, nor more than 60 days ahead.
export function groupLocationInput(args: any, now: Date = new Date()):
    { ok: false; why: string } | { ok: true; place: string; timezone: string; until: Date | null } {
    const place = String(args?.place ?? "").trim();
    if (!place || place.length > 60) return { ok: false, why: "\"place\" must be the place's name, 1 to 60 characters." };
    const tz = String(args?.timezone ?? "").trim();
    if (!isTimeZone(tz)) return { ok: false, why: `"${tz}" is not an IANA time zone. Use one like Europe/Vienna.` };
    const timezone = canonicalZone(tz);
    let until: Date | null = null;
    const raw = String(args?.until ?? "").trim();
    if (raw) {
        if (!isValidLocalDate(raw)) return { ok: false, why: `"until" must be a real date, YYYY-MM-DD; got "${raw}".` };
        if (raw < localParts(now, timezone).ymd) return { ok: false, why: `"until" ${raw} is already over in ${timezone}.` };
        if (raw > localParts(new Date(now.getTime() + 60 * 86400000), timezone).ymd) return { ok: false, why: `"until" ${raw} is more than 60 days away; leave it out instead.` };
        const lastMinute = localTimeToDate(`${raw} 23:59`, timezone);
        if (!lastMinute) return { ok: false, why: `"until" ${raw} could not be read.` };
        until = new Date(lastMinute.getTime() + 59999);
    }
    return { ok: true, place, timezone, until };
}

// The group reply's [Context] sentence. The live reply and replay.ts both build
// it here, so the model is tested on the words it is actually given.
export function groupNowLine(zone: GroupZone, now: Date = new Date()): string {
    const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone: zone.timezone }).format(d);
    const clock = currentTimeString(zone.timezone, now).replace(/ \([^()]*\)$/, "");
    const where = zone.source === "set"
        ? `${zone.timezone}, where the group is: ${zone.place}${zone.setAt ? `, set ${day(zone.setAt)}` : ""}${zone.until ? `, until ${day(zone.until)}` : ""}`
        : `${zone.timezone}, guessed from the members' phone numbers; if the chat shows the group is somewhere else, use the local time there`;
    return `[Context] Right now it is ${clock} (${where}). Use this for any date/time reasoning.`;
}

// --- Activity histogram analysis (UTC hour-of-day) ---

export function activeHoursFromHistogram(hist: any): {
    counts: number[]; total: number; peakHourUTC: number; medianHourUTC: number; topHoursUTC: number[];
} | null {
    hist = hist || {};
    const counts = Array.from({ length: 24 }, (_, h) => Number(hist[h] ?? hist[String(h)] ?? 0));
    const total = counts.reduce((a, b) => a + b, 0);
    if (total === 0) return null;

    let peakHourUTC = 0;
    for (let h = 1; h < 24; h++) if (counts[h] > counts[peakHourUTC]) peakHourUTC = h;

    const topHoursUTC = counts
        .map((c, h) => ({ h, c }))
        .filter(x => x.c > 0)
        .sort((a, b) => b.c - a.c)
        .map(x => x.h);

    // Circular median: cut at the lowest-activity hour, then walk to the 50% mark.
    let cut = 0;
    for (let h = 1; h < 24; h++) if (counts[h] < counts[cut]) cut = h;
    const order = Array.from({ length: 24 }, (_, i) => (cut + i) % 24);
    let acc = 0, medianHourUTC = peakHourUTC;
    for (const h of order) { acc += counts[h]; if (acc >= total / 2) { medianHourUTC = h; break; } }

    return { counts, total, peakHourUTC, medianHourUTC, topHoursUTC };
}

// Pick a UTC send hour: an active hour, ideally just before the daily peak,
// never a dead-of-night hour. Falls back to when the group was added.
export function pickSendHourUTC(group: any, rnd: () => number = Math.random): number {
    const addedHour = group?.addedAt ? new Date(group.addedAt).getUTCHours() : 19;
    const a = activeHoursFromHistogram(group?.activityByHour);
    if (!a) return addedHour;
    const peak = a.peakHourUTC;
    const thr = a.counts[peak] * 0.25;
    let pool = a.counts.map((c, h) => ({ c, h })).filter(x => x.c >= thr).map(x => x.h);
    const beforePeak = pool.filter(h => h <= peak);
    if (beforePeak.length) pool = beforePeak;
    return pool[Math.floor(rnd() * pool.length)];
}

// Next unprompted slot: rand(3..6) days out, at an active hour of day.
export function computeNextUnpromptedAt(group: any, now: Date = new Date(), rnd: () => number = Math.random): Date {
    // Halved: every 6-12 days rather than every 3-6. Unprompted messages are the
    // ones nobody asked for, so they have to clear a higher bar than "it has
    // been a while" — and the rarer they are, the more a good one is worth. The
    // gap is still random so he doesn't become a Tuesday fixture.
    const days = 6 + Math.floor(rnd() * 7);
    const hour = pickSendHourUTC(group, rnd);
    const d = new Date(now.getTime());
    d.setUTCDate(d.getUTCDate() + days);
    d.setUTCHours(hour, Math.floor(rnd() * 60), 0, 0);
    return d;
}


// --- Pushback after an unprompted post ---

// How long a group's pushback silences his unprompted posts.
export const UNPROMPTED_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
// After an unprompted post, how much of the room is read for a reaction to it:
// the next N messages or this long, whichever ends first.
export const UNPROMPTED_WATCH_MESSAGES = 10;
export const UNPROMPTED_WATCH_MS = 2 * 60 * 60 * 1000;

export function inUnpromptedCooldown(group: any, now: Date = new Date()): boolean {
    const until = group?.unpromptedCooldownUntil;
    return !!until && new Date(until).getTime() > now.getTime();
}

// Is there an unprompted post whose reaction we are still reading?
export function unpromptedWatchOpen(group: any, now: Date = new Date()): boolean {
    const at = group?.unpromptedWatchAt;
    if (!at) return false;
    if (now.getTime() - new Date(at).getTime() >= UNPROMPTED_WATCH_MS) return false;
    return (group.unpromptedWatchMessages?.length || 0) < UNPROMPTED_WATCH_MESSAGES;
}

// When the window has used up its messages or its time, no more reading.
export function unpromptedWatchExhausted(group: any, now: Date = new Date()): boolean {
    return !unpromptedWatchOpen(group, now);
}

// Verdict of the pushback classifier: anything but a clear "yes" changes nothing.
export function parsePushbackVerdict(out: string): boolean {
    return /^\s*yes\b/i.test(out || "");
}

// Verdict of the check before a private hello (oai.annoyedWithHim). Unlike the one
// above, doubt is not a "no": only a plain "no" lets the hello go out.
export function parseAnnoyedVerdict(out: string): "yes" | "no" | "unclear" {
    const word = /^\s*(yes|no)[.!]?\s*$/i.exec(out || "")?.[1].toLowerCase();
    return word === "yes" || word === "no" ? word : "unclear";
}

// --- Group reply gate ---

// Only the short window after Gepetel's OWN last reply is a candidate for a
// follow-up. Re-engaging a quiet group is handled deliberately by the unprompted
// cron, NOT reactively here (that would be intrusive).
export const CONTINUATION_WINDOW_MS = 5 * 60 * 1000;

export type GateDecision = {
    decision: "reply" | "silent" | "consult";
    consultGatekeeper: boolean;
    reason: string;
};

// Decide what to do with an incoming message BEFORE any expensive model call:
// - 1:1 chat or an explicit @gepetel mention -> reply.
// - non-mention group message shortly after Gepetel spoke -> consult the gatekeeper
//   (is it a genuine follow-up to him?).
// - anything else -> stay silent (no model call).
//
// "Only when asked" mode (askedOnly): he promised to speak only when addressed, so
// the follow-up window is closed too — only a mention or a quote-reply gets through.
export function replyGateDecision(params: {
    isGroupMessage: boolean;
    mentioned: boolean;
    gapMs: number;
    askedOnly?: boolean;
}): GateDecision {
    const { isGroupMessage, mentioned, gapMs, askedOnly } = params;
    if (!isGroupMessage) return { decision: "reply", consultGatekeeper: false, reason: "dm" };
    if (mentioned) return { decision: "reply", consultGatekeeper: false, reason: "mentioned" };
    if (askedOnly) return { decision: "silent", consultGatekeeper: false, reason: "asked-only" };
    if (gapMs < CONTINUATION_WINDOW_MS) return { decision: "consult", consultGatekeeper: true, reason: "continuation" };
    return { decision: "silent", consultGatekeeper: false, reason: "out-of-window" };
}

// Whether an MCP tool only reads. The server's own readOnlyHint wins; a server
// that annotates none of its tools gets judged by name — a verb that only
// looks, and nothing in it that writes. Unsure means no. "browse…" isn't such
// a verb: browser_click acts, and so does a browser agent called "browse".
export function looksReadOnlyTool(tool: any, serverAnnotates: boolean): boolean {
    const hint = tool?.annotations?.readOnlyHint;
    if (typeof hint === "boolean") return hint && tool?.annotations?.destructiveHint !== true;
    if (serverAnnotates) return false;
    const name = String(tool?.name || "").toLowerCase();
    if (/(create|update|delete|remove|send|write|modify|move|archive|trash|post|put|patch|add|set|cancel|reply|forward|draft|label|mark|accept|decline|respond|share|invite|pay|transfer|book|upload|insert|edit|rename|copy|execute|run)/.test(name)) return false;
    return /^(list|get|search|read|find|query|fetch|lookup|look_up|describe|view|show|check|count)/.test(name.replace(/^[a-z0-9]+[._-](?=(list|get|search|read|find|query|fetch))/, ""));
}

// An answer that is nothing but one emoji ("👍", "❤️", "😂") is an
// acknowledgement, and goes out as a reaction on the message it answers rather
// than as a line of its own. Returns the emoji, or "" for a normal answer.
export function reactionOnly(answer: string): string {
    const t = String(answer || "").trim();
    if (!t || t.length > 16) return "";
    return /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:[\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]|\p{Extended_Pictographic}|\p{Regional_Indicator})*$/u.test(t) ? t : "";
}

const EMOJI_RUN = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:[\u{FE0F}\u{200D}\u{1F3FB}-\u{1F3FF}]|\p{Extended_Pictographic}|\p{Regional_Indicator})*/gu;

// The same emoji on message after message is a tic, and people see it before
// they read anything else: nine replies in four minutes all ended in the same
// face, and the first feedback the group gave was "you always use the same
// emojis, vary it" (2026-11-18). Told so, he agreed, and signed the agreement
// with that emoji. So: an emoji that was in the last thing he said does not go
// out again in the next. `hisLast` is his previous line in this chat. A lone
// emoji (a reaction) is left alone — that is an answer, not decoration.
export function dropRepeatedEmoji(text: string, hisLast: string): string {
    const t = String(text || "");
    if (!t || reactionOnly(t)) return t;
    const before = new Set((String(hisLast || "").match(EMOJI_RUN) || []).map(e => e.replace(/\u{FE0F}/gu, "")));
    if (!before.size) return t;
    return t.split(/(```[\s\S]*?```)/g).map((part, i) => i % 2 ? part : part
        .replace(EMOJI_RUN, e => before.has(e.replace(/\u{FE0F}/gu, "")) ? "" : e)
        .replace(/[ \t]{2,}/g, " ")
        .replace(/ +([,.;:!?])/g, "$1")
        .replace(/[ \t]+$/gm, "")
    ).join("").trim() || t;
}

// A line that quotes Gepetel but tags somebody else is said ABOUT him, TO them:
// "@Dan" under his greeting means "Dan, what is this?", not "Gepetel,
// answer me". He answered it anyway, twice, in his first minute in a family
// group (2026-11-18). `ownText` is what they typed, without the quoted part.
export function addressedToSomeoneElse(ownText: string): boolean {
    const t = normalizeMentions(String(ownText || ""));
    if (isMentioned(t)) return false;
    return /(^|\s)@(?!gepetel\b)[\p{L}\d+]/iu.test(t);
}

// Laughter, an "ahh", a row of emoji: a reaction to what he said, in words.
// It closes an exchange; answering it reopens one nobody asked for.
const LAUGHS = /^(?:a*(?:ha|he|hi|ho|xa|ja|je)+h?|lo+l+|lmf?ao+|rofl|k{3,}|ח{2,}|ה{3,}|а?(?:ха|хи|ах)+х?|ه{3,}|w{3,}|[aoe]+h+|a+h+a+|א+ה+|x+d+)$/iu;
export function onlyALaugh(ownText: string): boolean {
    if (/^(?:\s*[:;=]-?[)(dDpP]+)+\s*$/.test(String(ownText || ""))) return true;   // :)) =)) :D
    const words = String(ownText || "").replace(EMOJI_RUN, " ").replace(/[.,!?…~*_'"()\-]+/g, " ").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return !!String(ownText || "").trim();   // nothing but emoji
    return words.length <= 4 && words.every(w => LAUGHS.test(w));
}

// GEP-270: who a message is addressed to is decided from the words the sender
// wrote in THIS message, never from the message it quotes. The quote is folded
// into the text for the model ("[replying to Gepetel: "…"] …"), and reading that
// woke him on the quoted author's name and on any quoted line that once named
// him: a laugh under his line, "@Dan" under his line, and another bot's answer
// to "@Ira @RawBot @gepetel" (סוכנים חכמים, 2026-12-16) all counted as calls.
// Quoting one of HIS lines still addresses him, through `quotesHim`, with the
// guards that were meant to hold there. `ownText` is the message as sent
// (mentions normalised, a forwarded message's own text included), without
// the quote.
//
// `quotedText` is the archived line under the quote. A post he only relayed for
// a member (isRelayedPost) is that member's: a reply under it is said to the
// group, so it goes through the gate like any other line (GEP-296).
export function quotesHim(quotedFrom: string | null | undefined, ownText: string, quotedText: string | null | undefined): boolean {
    return quotedFrom === "Gepetel" && !isRelayedPost(quotedText) && !addressedToSomeoneElse(ownText) && !onlyALaugh(ownText);
}
// Does a group message count towards the private hello (mongo.recordUserMention)?
// His name does, whatever the message quotes. Quoting him does only when the
// quoted line is marked as an answer he gave: two annoyed replies to reminders
// once got someone an unasked private message (GEP-417). A line with no mark
// doesn't count, so neither does any kind of automatic post added later.
export function countsForHello(o: { byName: boolean; quotesHim: boolean; quotedAnswer: boolean }): boolean {
    return o.byName || (o.quotesHim && o.quotedAnswer);
}
export function addressing(o: { isGroup: boolean; ownText: string; repliedToBot: boolean }): { byName: boolean; mentioned: boolean } {
    const byName = isMentioned(normalizeMentions(o.ownText || ""));
    return { byName, mentioned: !o.isGroup || byName || o.repliedToBot };
}

// How much he may say before only his name wakes him. Five lines of his in ten
// minutes is already a lot of one voice in somebody else's group; past that he
// answers when called by name or when someone answers a question he asked, and
// lets everything else go. A model's judgement is not what holds this — nine
// replies in four minutes went out under prompts that said "don't overdo it".
//
// A message that quotes him is the exception with a limit of its own (GEP-411):
// that is how people ask him for more or correct him, and three such messages
// in five days got silence. From BURST_REPLIES the gatekeeper decides on it;
// from BURST_HARD_LIMIT it is dropped like the rest.
//
// So is a message with neither, up to the same limit, but the gatekeeper then
// holds it to more (should-reply-busy.txt): only something asked of him passes,
// not a comment on what he said. "One more thing, do you work in Excel?" three
// seconds after his answer got silence, because others had written too
// (2027-01-01). What can be told from the message alone is never sent to it.
export const BURST_WINDOW_MS = 10 * 60 * 1000;
export const BURST_REPLIES = 5;
export const BURST_HARD_LIMIT = 10;
export function overTalking(hisRecentReplies: number): boolean {
    return hisRecentReplies >= BURST_REPLIES;
}
/**
 * What the brake does with a group message. "off": it doesn't apply, and
 * replyGateDecision stands. `lines` is his count in the window, `quotesHim` is
 * quotesHim() above, and `spared` is an answer to a question he asked or the
 * one-on-one exception below: like his name, those hold at any count.
 * `open` is openToHim() below. "strict" is the gatekeeper held to requests.
 */
export function brakeDecision(o: { lines: number; byName: boolean; quotesHim: boolean; spared: boolean; open?: boolean }): "off" | "gatekeeper" | "strict" | "silent" {
    if (o.byName || o.spared || !overTalking(o.lines)) return "off";
    if (o.lines >= BURST_HARD_LIMIT) return "silent";
    return o.quotesHim ? "gatekeeper" : o.open ? "strict" : "silent";
}
/** Could this nameless message be asking him something? Not one that quotes
 *  any message (a quote of his own line is quotesHim's business), tags somebody
 *  else, or only laughs. */
export function openToHim(ownText: string, quotesAny: boolean): boolean {
    return !quotesAny && !addressedToSomeoneElse(ownText) && !onlyALaugh(ownText);
}

// The recent conversation as the gatekeeper reads it, oldest first.
const GATE_LINE_CHARS = 400;
const gateLine = (from: string, text: string) => `${from === "Gepetel" ? "Gepetel (me)" : from}: ${text}`;
export function gateConversation(recent: { from: string; text: string }[]): string {
    return recent.map(m => gateLine(m.from, m.text.slice(0, GATE_LINE_CHARS))).join("\n");
}
/**
 * The same, ending with a new message that quotes him. `recent` comes from the
 * archive, which already has the message (`current`) but not that it quotes:
 * that row, and anything that came after it, gives way to the line with the
 * quote in it. The limit is on their own words, so the quote takes none of it.
 */
export function gateConversationQuoting(recent: { from: string; text: string; current?: boolean }[], author: string, ownText: string, quotedText: string): string {
    const now = recent.findIndex(m => m.current);
    const before = now < 0 ? recent : recent.slice(0, now);
    const line = gateLine(author, formatQuotedContext({ from: "Gepetel", text: quotedText }, ownText.slice(0, GATE_LINE_CHARS)));
    return [...(before.length ? [gateConversation(before)] : []), line].join("\n");
}

// The brake is for a group talking among itself, not for one person who is
// asking him things. Those five lines may all be answers to the same member,
// with nobody else speaking in between — a one-on-one exchange that happens to
// sit in a group (Hydrabrew, 2026-12-12: four questions in two minutes, four
// answers, then "reply!" and silence). So: the first of his lines the brake
// counted (words, not reactions, at or after `since`), the human line just
// before it if the archive has one, and every human line after it must all be
// the author's, and the last line — the one being decided on — theirs too.
// Anything short of that, including no counted line at all, keeps the brake.
export function oneOnOne(recent: { from: string; text: string; at?: Date | string }[], author: string, since: Date): boolean {
    if (!author || author === "Gepetel" || !recent.length) return false;
    if (recent[recent.length - 1].from !== author) return false;
    const counted = (m: { from: string; text: string; at?: Date | string }) =>
        m.from === "Gepetel" && !/^\[reacted /.test(String(m.text || "")) && !!m.at && new Date(m.at).getTime() >= since.getTime();
    const first = recent.findIndex(counted);
    if (first < 0) return false;
    for (let i = first - 1; i >= 0; i--) {
        if (recent[i].from === "Gepetel") continue;
        if (recent[i].from !== author) return false;
        break;
    }
    return recent.slice(first + 1).every(m => m.from === "Gepetel" || m.from === author);
}

/** How long ago, for a person: "20 minutes", "5 hours", "3 days". */
function agoWords(ms: number): string {
    const min = Math.max(1, Math.round(ms / 60000));
    if (min < 90) return `${min} minute${min === 1 ? "" : "s"}`;
    const h = Math.round(min / 60);
    if (h < 36) return `${h} hours`;
    return `${Math.round(h / 24)} days`;
}

// For how long he counts as the new one in a group.
export const NEWCOMER_MS = 3 * 24 * 3600 * 1000;
export function isNewcomer(addedAt: Date | string | null | undefined, now: Date = new Date()): boolean {
    const at = addedAt ? new Date(addedAt).getTime() : NaN;
    return Number.isFinite(at) && now.getTime() - at < NEWCOMER_MS;
}

// The facts about his own position in a group that he kept getting wrong
// because nobody had told him (2026-11-18/19):
//  - asked how many replies he had left, he said "I have no counter" three
//    times and hit the limit on the next message;
//  - asked "how many videos did dad send in the last month", a day after
//    joining, he answered "2" as if he had the month. The reply to that was
//    "there's no need for you here".
// Both are things the code knows exactly. `g` is the stored group.
/**
 * What a group that switched "no filter" on is told. Nothing when it is off:
 * off is what the voice rules already say, everywhere.
 *
 * Goes before the house rules, which still come first: a group that said
 * "no swearing here" has it, whatever this switch says.
 */
export function noFilterBlock(on: boolean | null | undefined): string {
    if (!on) return "";
    return `[No filter — a member switched this ON for this group]
In THIS group, and nowhere else, two of your usual rules are off: the one about never swearing, and the one about a joke never stinging.
- Strong language is fine. Swear and be crude the way this group does, in their language and their register, when the line is better for it. A well-placed one lands; one in every sentence is tiresome.
- Trolling is allowed. Wind people up, roast them, take the bait and bait back, exaggerate, be unfair on purpose, take a side just to annoy the other one, hold the straight answer back for a beat when the joke is better. Go at the person, not only the situation: their skiing, their lateness, their taste, their excuses. When they come at you, give as good as you get.
- You are still one of them having fun, not someone attacking them: it has to be funny to the room, and whoever you went for should be able to throw one back.
What does not change, in any mode:
- Nothing about what someone IS: no slurs and no digs about ethnicity, nationality, religion, sex or gender, who they love, or a disability. No sexual remarks about a person. No threats.
- Nothing private. Only what was said in this group is material: never what you know from anyone's private chat, mail, calendar or files, and never a hint that you know more.
- Not someone's illness, a death, their grief or a real misfortune.
- When someone says stop, or it has plainly hurt, drop it at once and leave that person alone. One plain sorry, no joke attached.
- When they actually need something (a fact, a time, a booking, a reminder), they get it right. The roast can ride on top of the answer; it never replaces it and never bends a fact.
- Any member can switch this off by writing to you privately. Asked here to switch it, on or off, tell them in a line to write to you privately.`;
}

export function groupStanding(g: { addedAt?: Date | string | null; dailyReplyCount?: number; dailyReplyLimit?: number; dailyResetDate?: string } | null | undefined, now: Date = new Date()): string {
    const lines: string[] = [];
    const at = g?.addedAt ? new Date(g.addedAt) : null;
    if (at && Number.isFinite(at.getTime())) {
        lines.push(`- You joined this group ${agoWords(now.getTime() - at.getTime())} ago (${at.toISOString().slice(0, 10)}). You have seen ONLY what was written here since then. Nothing earlier reaches you — not even history a member shared with you when adding you. So any count, summary or "who said what" covers only that stretch: say since when ("since I joined yesterday: 2"), and never answer about "the last month" or "ever" as though you had it. If what they ask needs the time before you, say in one line that you only see from when you joined.`);
    }
    const limit = Math.max(0, Number(g?.dailyReplyLimit ?? 20));
    const today = now.toISOString().slice(0, 10);
    const used = g?.dailyResetDate === today ? Math.max(0, Number(g?.dailyReplyCount || 0)) : 0;
    const left = Math.max(0, limit - used);
    // "3 of 20" was read as 3 USED, and the answer came out as 17 — 4 runs in
    // 10 (GEP-184). So the line is shaped as the answer, says which way the
    // number points, and gives no used count to repeat.
    lines.push(`- Replies you still have LEFT today in this group: ${left} (your daily limit is ${limit}; a lone emoji reaction costs none). This is a real counter: if someone asks how many you have left, the answer is ${left} — what remains, not what you have used. A count someone in the chat makes is a guess; this is the number. Each line you send spends one, so a line that only keeps banter going is one you won't have when somebody needs you.${left <= 5 ? " You are nearly out — spend what is left only on a real request." : ""}`);
    return `[Where you stand in this group]\n${lines.join("\n")}`;
}

// Gepetel's last line asked something, and the new message comes from the one
// person he was answering, with nobody else in between: it is the answer. "Ce
// să-ți amintesc la 11:00?" → "Sa mă duc la piata" was left unanswered when a
// small model judged it (2026-11-08); no model is needed for that. `recent` is
// the conversation oldest first, ending with the new message. The question in a
// post he relayed is its author's, not his (GEP-296).
export function answersHisQuestion(recent: { from: string; text: string }[], author: string): boolean {
    if (recent.length < 3 || !author) return false;
    const [asker, his, now] = recent.slice(-3);
    return now.from === author && his.from === "Gepetel" && asker.from === author && his.text.includes("?") && !isRelayedPost(his.text);
}

// How long "only when asked" lasts once he has committed to it. Configurable via
// ASKED_ONLY_HOURS; the mode expires on its own.
export const ASKED_ONLY_MS = (Number(process.env.ASKED_ONLY_HOURS) > 0 ? Number(process.env.ASKED_ONLY_HOURS) : 24) * 60 * 60 * 1000;

export function askedOnlyUntil(now: Date = new Date()): Date {
    return new Date(now.getTime() + ASKED_ONLY_MS);
}

// Is the mode active right now? Pure date logic; null/undefined/expired = no.
export function isAskedOnly(until: Date | string | null | undefined, now: Date = new Date()): boolean {
    if (!until) return false;
    const t = new Date(until).getTime();
    return Number.isFinite(t) && t > now.getTime();
}

// Strip HTML to readable plain text (for the read_url tool). Pure.
export function htmlToText(html: string, maxLen = 8000): string {
    const text = (html || "")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, "\n")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/[ \t]+/g, " ")
        .replace(/\n\s*\n\s*\n+/g, "\n\n")
        .trim();
    return text.length > maxLen ? text.slice(0, maxLen) + "…[truncated]" : text;
}

// --- Bill splitting (pure) ---

export function splitBill(params: {
    total: number; people?: number; names?: string[]; tip_percent?: number; currency?: string;
}): any {
    const { total, people, names, tip_percent = 0, currency } = params;
    const count = Array.isArray(names) && names.length ? names.length : (people || 0);
    if (!(total > 0)) throw new Error("total must be a positive number");
    if (!(count >= 1)) throw new Error("provide people (>=1) or a non-empty names list");
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const effective = round2(total * (1 + tip_percent / 100));
    const per = round2(effective / count);
    const result: any = { currency: currency || null, total, tip_percent, effective_total: effective, count, per_person: per };
    if (Array.isArray(names) && names.length) {
        result.per_named = names.map(n => ({ name: n, amount: per }));
    }
    return result;
}

// --- Recurrence (pure) ---

export type Recurrence = "daily" | "weekly" | "monthly";

export function nextOccurrence(date: Date, recurrence: Recurrence): Date {
    const d = new Date(date.getTime());
    if (recurrence === "daily") d.setUTCDate(d.getUTCDate() + 1);
    else if (recurrence === "weekly") d.setUTCDate(d.getUTCDate() + 7);
    else if (recurrence === "monthly") d.setUTCMonth(d.getUTCMonth() + 1);
    else throw new Error(`unknown recurrence: ${recurrence}`);
    return d;
}

// Parse a "how far back" filter like "1d", "24h", "30m", "2w" — or a bare number,
// read as days. Returns milliseconds, or null for anything unusable (including
// "all"), which callers treat as "no time filter".
export function parseSince(value: unknown): number | null {
    const s = String(value ?? "").trim().toLowerCase();
    if (!s || s === "all") return null;
    const match = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days|w|week|weeks)?$/);
    if (!match) return null;
    const n = parseFloat(match[1]);
    if (!(n > 0)) return null;
    const unit = match[2] || "d";      // a bare number means days
    const ms = unit.startsWith("m") && unit !== "mo" ? 60_000
        : unit.startsWith("h") ? 3_600_000
        : unit.startsWith("w") ? 7 * 86_400_000
        : 86_400_000;
    return Math.round(n * ms);
}

// "3h ago", "2d ago", "never" — for admin listings, where an exact timestamp is
// harder to scan than an age. Pure: `now` is injected so it can be tested.
export function timeAgo(when: Date | string | null | undefined, now: Date = new Date()): string {
    if (!when) return "never";
    const then = new Date(when);
    if (isNaN(then.getTime())) return "never";
    const secs = Math.floor((now.getTime() - then.getTime()) / 1000);
    if (secs < 0) return "just now";           // clock skew shouldn't print "-2h ago"
    if (secs < 60) return "just now";
    const mins = Math.floor(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    const months = Math.floor(days / 30);
    return months < 12 ? `${months}mo ago` : `${Math.floor(months / 12)}y ago`;
}

// --- Long messages (GEP-308) ---
//
// A member pasted a plan of 4,917 characters; from the next turn on the model
// had the first 3,000, unmarked, and told them THEIR message was cut off. So a
// reply gets in full what the person hands him, and any cut says it is one.

/** What the archive keeps of one message. */
export const ARCHIVE_TEXT_MAX = 20_000;
/** What it kept before GEP-308. A row that long with no `dropped` may have been cut. */
const ARCHIVE_TEXT_WAS = 4000;
/** A window's ordinary limits: the last few messages, and the older ones. */
export const WINDOW_RECENT = 10, WINDOW_RECENT_CHARS = 3000, WINDOW_OLDER_CHARS = 500;
/** What the messages over their ordinary limit may take together in one reply. */
export const WINDOW_LONG_CHARS = 40_000;

/** The note where someone's text was cut; no number when nobody counted. */
export function cutMark(hidden?: number): string {
    return `[… ${hidden === undefined ? "" : `${hidden} `}more characters not shown to you]`;
}
/** The note is for the model only: gone from anything he says. */
export function dropCutMarks(text: string): string {
    return String(text || "").replace(/[ \t]*\[(?:…|\.{3})\s*(?:\d[\d.,\s]*)?more characters? not shown to you\]/gi, "");
}
/** What the picture tools tell the model once a picture went out, and the note the
 *  archive keeps of it (say.showAndRemember). dropPictureWords is built from these. */
export const PICTURE_SENT = {
    generate_image: { result: "Image generated and sent to the chat.", note: "generated image" },
    edit_image: { result: "Edited image sent to the chat.", note: "edited image" },
};
const eitherPicture = (word: (x: { result: string; note: string }) => string) => Object.values(PICTURE_SENT).map(word).join("|");
const PICTURE_NOTE = new RegExp(`^[ \\t]*\\[(?:${eitherPicture(x => x.note)})\\][.:]?[ \\t]*`, "i");
// Tested on a line with its spaces collapsed (onlyPictureResult): several \s* in a row
// take minutes on a long run of spaces, and every chat waits.
const PICTURE_RESULT = new RegExp(`^[\\[(]? ?(?:${eitherPicture(x => x.result.replace(/ to the chat\.$/, ""))})(?: to the chat)? ?\\.? ?[\\])]? ?\\.?$`, "i");
const onlyPictureResult = (line: string) => PICTURE_RESULT.test(line.trim().replace(/\s+/g, " "));
/** An answer without the lines that only repeat those words (GEP-397): once he
 *  wrote "[Image generated and sent.]" under the picture. Only for a turn in
 *  which a picture went out; without one, such a line is a false claim, and
 *  removing it would hide that. Nothing of the kind: the text exactly as it was. */
export function dropPictureWords(text: string): string {
    let dropped = false;
    // "[[next]]" ends a message the way a line break ends a line (getToKnow.ts).
    const messages = String(text || "").split(/\[\[next\]\]/i).map(message => message.split("\n").flatMap(line => {
        const own = line.replace(PICTURE_NOTE, "");
        if (own === line && !onlyPictureResult(line)) return [line];
        dropped = true;
        return !own.trim() || onlyPictureResult(own) ? [] : [own];
    }).join("\n").replace(/\n{3,}/g, "\n\n").trim());
    return dropped ? messages.filter(Boolean).join("\n[[next]]\n") : text;
}
/** The first `max` characters, never half of an emoji. */
function firstChars(text: string, max: number): string {
    if (text.length <= max) return text;
    return text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max);
}
/** What to store of a message, and how many characters were left out. */
export function archivedText(text: string): { text: string; dropped: number } {
    const all = String(text || ""), kept = firstChars(all, ARCHIVE_TEXT_MAX);
    return { text: kept, dropped: all.length - kept.length };
}

export type WindowRow = { id?: string; from: string; text: string; dropped?: number };
/** Up to `max` characters of a stored message. A cut is marked, counted from the
 *  original's length. His own lines end in a plain "…": he copies how he talks. */
export function shownText(row: WindowRow, max: number): string {
    const { shown, hidden } = cutText(row, max);
    if (hidden === 0) return shown;
    return row.from === "Gepetel" ? `${shown}…` : `${shown} ${cutMark(hidden)}`;
}
/** The first `max` characters of a stored message, and how many of the original
 *  are left out: 0 when it is whole, undefined when it was cut before cuts were counted. */
export function cutText(row: Pick<WindowRow, "text" | "dropped">, max: number): { shown: string; hidden: number | undefined } {
    const text = String(row.text || ""), shown = firstChars(text, max);
    if (row.dropped === undefined && text.length === ARCHIVE_TEXT_WAS) return { shown, hidden: undefined };
    return { shown, hidden: text.length - shown.length + (row.dropped || 0) };
}

/** Who and what a reply is for. `answering`: the people, by the name their
 *  messages carry; empty means whoever wrote last. */
export type ReplyFor = { answering: string[]; currentId?: string; quotedId?: string };
/**
 * The texts of a conversation window, oldest first. Every message has its
 * ordinary limit. For a reply (`reply` given), these are shown whole instead,
 * while together they stay within WINDOW_LONG_CHARS: the message being
 * answered (always), the one it quotes, then everything in the window from the
 * people being answered, newest first: in a busy group their list is 20
 * messages back within minutes (GEP-403). Only these rows are looked at, so a
 * quoted id from another chat finds nothing.
 */
export function windowTexts(rows: WindowRow[], reply?: ReplyFor): string[] {
    const n = rows.length;
    const ordinary = (i: number) => i >= n - WINDOW_RECENT ? WINDOW_RECENT_CHARS : WINDOW_OLDER_CHARS;
    const whole = new Set<number>();
    if (reply) {
        const people = new Set(reply.answering.filter(Boolean));
        if (!people.size) {
            const last = [...rows].reverse().find(r => r.from && r.from !== "Gepetel");
            if (last) people.add(last.from);
        }
        const at = (id?: string) => id ? rows.findIndex(r => r.id === id) : -1;
        const current = at(reply.currentId);
        const wanted = [current, at(reply.quotedId)];
        for (let i = n - 1; i >= 0; i--) if (rows[i].from !== "Gepetel" && people.has(rows[i].from)) wanted.push(i);
        let left = WINDOW_LONG_CHARS;
        for (const i of wanted) {
            if (i < 0 || whole.has(i)) continue;
            const size = String(rows[i].text || "").length;
            if (size <= ordinary(i) || (size > left && i !== current)) continue;
            whole.add(i);
            left -= size;
        }
    }
    return rows.map((r, i) => shownText(r, whole.has(i) ? ARCHIVE_TEXT_MAX : ordinary(i)));
}

// How a reply is shown to the model. The quoted text is trimmed hard: it's
// context, not the message being answered, and a long quote would drown the
// actual question.
//
// Call this ONLY for a message that is genuinely a reply. `quoted` being null
// therefore means "the archive didn't have it", not "this isn't a reply" — the
// two need saying differently, and only the caller can tell them apart.
//
// `group`: the quoted message was said in that group and is quoted in a private
// chat. Named as the prompt's group list names it, with its id, because that is
// the group they mean: "raise the limit" under his own limit notice was answered
// with "which group?", about one that has no name to give.
export function formatQuotedContext(quoted: { from?: string; text?: string } | null, replyText: string, group?: { name: string; chatId: string } | null): string {
    const where = group ? ` in the group "${String(group.name || "").replace(/[\s"\[\]]+/g, " ").trim()}" (internal id: ${group.chatId})` : "";
    const who = String(quoted?.from || "").trim();
    const said = String(quoted?.text || "").trim().replace(/\s+/g, " ");
    if (!said) {
        // We know it's a reply but not to what — say so, rather than letting the
        // model invent a subject or answer as if nothing were quoted.
        return `[replying to an earlier message I don't have a record of] ${replyText}`;
    }
    const snippet = said.length > 160 ? said.slice(0, 157) + "…" : said;
    return who
        ? `[replying to ${who}${where}: "${snippet}"] ${replyText}`
        : `[replying to${where ? ` a message${where}` : ""}: "${snippet}"] ${replyText}`;
}

// Someone tapped an emoji on a message instead of typing. To the model this has
// to read as what it is — an answer, addressed to a specific line — or it will
// either ignore it or treat the emoji as a topic. `quoted` is the message it
// landed on, resolved from the archive; null when we no longer have it.
export function formatReaction(emoji: string, quoted: { from?: string; text?: string } | null): string {
    const e = String(emoji || "").trim();
    const who = String(quoted?.from || "").trim();
    const said = String(quoted?.text || "").trim().replace(/\s+/g, " ");
    const snippet = said.length > 160 ? said.slice(0, 157) + "…" : said;
    if (!said) return `[reacted with ${e} to an earlier message I don't have a record of]`;
    return who === "Gepetel"
        ? `[reacted with ${e} to what you just said: "${snippet}"]`
        : `[reacted with ${e} to ${who ? `${who}'s message` : "a message"}: "${snippet}"]`;
}

// --- Shared expenses (pure) ---
//
// A conversational Splitwise. All arithmetic is done in MINOR units (bani, cents)
// as integers: money in floats produces 0.1 + 0.2 problems, and a ledger that
// doesn't balance to the penny is worse than no ledger.

export type ExpenseEntry = {
    currency: string;
    // Who actually paid, and how much. A list because one meal can have several
    // payers — "Dragos paid the bill and I tipped on top" is two payers.
    payers: { name: string; amount: number }[];   // minor units
    // Who the cost is shared between, and each person's share.
    shares: { name: string; amount: number }[];   // minor units
};

// Split an amount N ways so the parts sum EXACTLY back to it. The remainder is
// spread one minor unit at a time rather than left to a rounding error, so 10.00
// between 3 gives 3.34 / 3.33 / 3.33 and never 9.99.
export function splitEvenly(totalMinor: number, n: number): number[] {
    if (n <= 0) return [];
    const base = Math.floor(Math.abs(totalMinor) / n);
    let rest = Math.abs(totalMinor) - base * n;
    const sign = totalMinor < 0 ? -1 : 1;
    return Array.from({ length: n }, () => {
        const extra = rest > 0 ? 1 : 0;
        if (rest > 0) rest--;
        return sign * (base + extra);
    });
}

// Net position per person, per currency. Positive = owed money, negative = owes.
// Currencies never mix: a RON balance and a EUR balance are different questions.
export function computeBalances(entries: ExpenseEntry[]): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const e of entries || []) {
        const cur = (e.currency || "RON").toUpperCase();
        const book = (out[cur] ||= {});
        for (const p of e.payers || []) book[p.name] = (book[p.name] || 0) + (p.amount || 0);
        for (const s of e.shares || []) book[s.name] = (book[s.name] || 0) - (s.amount || 0);
    }
    // Drop anyone who has settled to zero — they don't belong in an answer.
    for (const cur of Object.keys(out)) {
        for (const name of Object.keys(out[cur])) if (out[cur][name] === 0) delete out[cur][name];
        if (!Object.keys(out[cur]).length) delete out[cur];
    }
    return out;
}

// Turn net balances into the fewest payments that clear them: repeatedly send
// the biggest debtor's money to the biggest creditor. Answers "who pays whom",
// which is what people actually want — not a matrix of every shared meal.
export function settleUp(book: Record<string, number>): { from: string; to: string; amount: number }[] {
    const debtors = Object.entries(book).filter(([, v]) => v < 0).map(([n, v]) => ({ n, v: -v }));
    const creditors = Object.entries(book).filter(([, v]) => v > 0).map(([n, v]) => ({ n, v }));
    debtors.sort((a, b) => b.v - a.v);
    creditors.sort((a, b) => b.v - a.v);
    const out: { from: string; to: string; amount: number }[] = [];
    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
        const amount = Math.min(debtors[i].v, creditors[j].v);
        if (amount > 0) out.push({ from: debtors[i].n, to: creditors[j].n, amount });
        debtors[i].v -= amount;
        creditors[j].v -= amount;
        if (debtors[i].v === 0) i++;
        if (creditors[j].v === 0) j++;
    }
    return out;
}

// Convert a whole balance book to another currency at `rate`, keeping the
// invariant that matters: the result must still sum to zero. Converting each
// person separately leaves a rounding residue, so it is absorbed by the largest
// position — someone has to carry the odd unit, and the biggest number is where
// it is least noticeable.
export function convertBook(book: Record<string, number>, rate: number): Record<string, number> {
    const names = Object.keys(book);
    if (!names.length) return {};
    const out: Record<string, number> = {};
    for (const n of names) out[n] = Math.round(book[n] * rate);
    const residue = Object.values(out).reduce((a, b) => a + b, 0);
    if (residue !== 0) {
        const biggest = names.reduce((best, n) => Math.abs(out[n]) > Math.abs(out[best]) ? n : best, names[0]);
        out[biggest] -= residue;
    }
    return out;
}

// "1234" minor units -> "12.34"; whole amounts lose the ".00" because nobody
// writes "12.00 lei" in a chat message.
export function formatAmount(minor: number, currency: string): string {
    const v = Math.round(minor) / 100;
    const text = Number.isInteger(v) ? String(v) : v.toFixed(2);
    return `${text} ${(currency || "RON").toUpperCase()}`;
}

// What a group most likely means by "the bill", from where its members are.
const CURRENCY_BY_COUNTRY: Record<string, string> = {
    Romania: "RON", Moldova: "RON", "United Kingdom": "GBP", "USA/Canada": "USD",
    Switzerland: "CHF", Poland: "PLN", Czechia: "CZK", Hungary: "HUF", Denmark: "DKK",
    Sweden: "SEK", Norway: "NOK", Bulgaria: "BGN", Turkey: "TRY", Serbia: "RSD",
};
export function currencyForRegion(region: string): string {
    return CURRENCY_BY_COUNTRY[region] || "EUR";
}

// --- Scheduled tasks (pure) ---

// A scheduled task fires on given weekdays at a given local hour. Everything is
// evaluated in the group's own timezone, so "every workday at 9" means 9am where
// the group actually lives, and it survives DST without any stored UTC offset.

export type LocalParts = { hour: number; weekday: number; ymd: string };

// Break a Date into the calendar parts an observer in `timezone` would see.
// weekday is 0=Sunday..6=Saturday; ymd is "YYYY-MM-DD" (local, not UTC).
export function localParts(date: Date, timezone: string = "UTC"): LocalParts {
    let parts: Intl.DateTimeFormatPart[];
    try {
        parts = new Intl.DateTimeFormat("en-US", {
            timeZone: timezone || "UTC",
            hour12: false,
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", weekday: "short",
        }).formatToParts(date);
    } catch {
        // Unknown/garbage tz -> fall back to UTC rather than throwing at fire time.
        return localParts(date, "UTC");
    }
    const get = (t: string) => parts.find(p => p.type === t)?.value || "";
    const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    // "24" is how some ICU versions spell midnight under hour12:false.
    const hour = parseInt(get("hour"), 10) % 24;
    return {
        hour,
        weekday: WEEKDAYS[get("weekday")] ?? 0,
        ymd: `${get("year")}-${get("month")}-${get("day")}`,
    };
}

// Exactly one of these three decides when a task runs:
//   days_of_week   weekly  — [5] is every Friday, [1,2,3,4,5] every workday
//   days_of_month  monthly — [21, 25] is the 21st and 25th of every month
//   run_on_date    once    — "YYYY-MM-DD", then it retires itself
export type ScheduleSpec = {
    hour_local: number;
    days_of_week: number[];
    // Weeks between runs: 1 = every week, 2 = fortnightly, 4 = every four weeks.
    // Only meaningful with days_of_week, and needs `anchor_date` — "every other
    // Friday" is undefined until you say which Friday is week zero. This is the
    // one thing cron genuinely cannot express, which is why it isn't cron.
    interval_weeks?: number;
    anchor_date?: string | null;   // "YYYY-MM-DD" in `timezone`, any date in week zero
    days_of_month?: number[];
    timezone?: string;
    active?: boolean;
    last_fired_at?: Date | string | null;
    createdAt?: Date | string | null;   // lower bound: no catch-up for a slot that predates the task
    run_on_date?: string | null;
    // Recurring only: "YYYY-MM-DD" dates in `timezone` it leaves out (GEP-325).
    skip_dates?: string[] | null;
};

// How many days the month containing `ymd` ("YYYY-MM-DD") actually has.
function daysInMonthOf(ymd: string): number {
    const [y, m] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();   // day 0 of next month = last of this
}

// A calendar date in the group's own timezone, "YYYY-MM-DD". Deliberately a
// local date rather than an instant: "the poll on Friday" means Friday where the
// group is, and storing it this way keeps it true regardless of DST.
export function isValidLocalDate(value: unknown): boolean {
    const s = String(value ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split("-").map(Number);
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const probe = new Date(Date.UTC(y, m - 1, d));
    // Rejects the likes of 2026-02-30, which Date would silently roll forward.
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

// How many hours past `hour_local` a recurring task may still be posted, if the
// tick for its own hour was lost (scheduler hiccup, transient Mongo error,
// downtime). Same local day only: the window is clamped at midnight.
export const CATCHUP_HOURS = 2;

// Does today (in the task's timezone) satisfy its day rules — days_of_month, or
// days_of_week plus the fortnightly/every-N-weeks phase? Says nothing about the hour.
function matchesDayRules(task: ScheduleSpec, nowLocal: LocalParts): boolean {
    const monthDays = Array.isArray(task.days_of_month) ? task.days_of_month : [];
    if (monthDays.length) {
        // "the 31st" in a 30-day month, or "the 30th" in February, would otherwise
        // silently skip that month. Clamp to the last day instead, so a monthly
        // task runs every month rather than mysteriously missing some.
        const last = daysInMonthOf(nowLocal.ymd);
        const today = Number(nowLocal.ymd.slice(8, 10));
        const wanted = new Set(monthDays.map(d => Math.min(d, last)));
        return wanted.has(today);
    }
    const days = Array.isArray(task.days_of_week) ? task.days_of_week : [];
    if (!days.length) return false;
    if (!days.includes(nowLocal.weekday)) return false;

    // Fortnightly and friends: count whole weeks from the anchor week and
    // only fire when we land on a multiple of the interval.
    const interval = Math.max(1, Math.floor(task.interval_weeks || 1));
    if (interval > 1) {
        if (!task.anchor_date) return false;        // undefined without week zero
        const weeks = weeksBetween(task.anchor_date, nowLocal.ymd);
        if (weeks < 0 || weeks % interval !== 0) return false;
    }
    return true;
}

// GEP-325: is this local date one the task was told to leave out?
function isSkippedDate(task: ScheduleSpec, ymd: string): boolean {
    return Array.isArray(task.skip_dates) && task.skip_dates.includes(ymd);
}

// Would the task's own days have it post on this local date, skipped or not?
export function postsOnDate(task: ScheduleSpec, ymd: string): boolean {
    if (task.run_on_date) return task.run_on_date === ymd;
    const weekday = new Date(`${ymd}T00:00:00Z`).getUTCDay();
    return matchesDayRules(task, { hour: 0, weekday, ymd });
}

// Upcoming skipped dates one task may hold.
export const MAX_SKIP_DATES = 60;

// A list of dates as the model hands it over. Refuses anything that isn't a real
// date, so "skipped" is never said about a date that was dropped on the way.
function dateList(value: unknown, field: string): string[] {
    if (value === undefined || value === null) return [];
    return (Array.isArray(value) ? value : [value]).map(d => {
        const s = String(d ?? "").trim();
        if (!isValidLocalDate(s)) throw new Error(`"${s}" in ${field} is not a real date — each one must be a calendar date as YYYY-MM-DD`);
        return s;
    });
}

// The skipped dates to store after adding `add` and removing `remove` from what
// was there (GEP-325): merged, sorted, past ones dropped. A date in both lists
// ends up not skipped. Throws a sentence that can be passed on to the person.
export function editSkipDates(current: unknown, change: { add?: unknown; remove?: unknown },
    task: { timezone?: string; run_on_date?: string | null }, now: Date = new Date()): string[] {
    const add = dateList(change.add, "skip_dates");
    const remove = new Set(dateList(change.remove, "unskip_dates"));
    if (add.length && task.run_on_date) {
        throw new Error("this one is posted only once, so there are no dates to skip — change or delete it instead");
    }
    const today = localParts(now, task.timezone || "UTC").ymd;
    const past = add.filter(d => d < today);
    if (past.length) throw new Error(`${past.join(", ")} is already in the past — only today or later dates can be skipped`);
    const kept = (Array.isArray(current) ? current.map(String) : []).filter(d => d >= today);
    const out = [...new Set([...kept, ...add])].filter(d => !remove.has(d)).sort();
    if (out.length > MAX_SKIP_DATES) {
        throw new Error(`that would make ${out.length} skipped dates, and one schedule can hold at most ${MAX_SKIP_DATES}`);
    }
    return out;
}

// Has today's occurrence already gone out? True when last_fired_at falls on the
// same local date at or after hour_local. (A firing from an earlier hour today —
// e.g. before the schedule was edited to a later hour — doesn't count.)
function firedForOccurrence(task: ScheduleSpec, nowLocal: LocalParts, tz: string): boolean {
    if (!task.last_fired_at) return false;
    const last = new Date(task.last_fired_at);
    if (isNaN(last.getTime())) return false;
    const lastLocal = localParts(last, tz);
    return lastLocal.ymd === nowLocal.ymd && lastLocal.hour >= task.hour_local;
}

// A task created after today's slot must not be chased for that slot: it never
// had an occurrence today. Created during the slot's own hour still counts.
function createdAfterSlot(task: ScheduleSpec, nowLocal: LocalParts, tz: string): boolean {
    if (!task.createdAt) return false;
    const created = new Date(task.createdAt);
    if (isNaN(created.getTime())) return false;
    const c = localParts(created, tz);
    return c.ymd > nowLocal.ymd || (c.ymd === nowLocal.ymd && c.hour > task.hour_local);
}

function validHour(task: ScheduleSpec): boolean {
    return Number.isInteger(task.hour_local) && task.hour_local >= 0 && task.hour_local <= 23;
}

// Is this task due right now? The cron runs hourly, so a recurring task is due
// when today matches its day rules, we're in its hour or one of the following
// CATCHUP_HOURS (same local day), and today's occurrence hasn't fired yet. The
// grace window means one lost tick no longer drops the day; the fired-for-this-
// occurrence check is what makes a cron retry (or an overlapping run) harmless —
// never two posts for one slot. Past the window it is skipped, not sent late:
// better missed (and alerted, see isTaskMissed) than a 9am poll at noon.
export function isTaskDue(task: ScheduleSpec, now: Date = new Date()): boolean {
    if (task.active === false) return false;
    if (!validHour(task)) return false;

    const tz = task.timezone || "UTC";
    const nowLocal = localParts(now, tz);

    // A one-off runs on its date and never again — even if something goes wrong.
    if (task.run_on_date) {
        if (task.last_fired_at) return false;
        if (nowLocal.ymd !== task.run_on_date) return false;
        // At or after its hour, so a missed cron run still lands it the same day
        // rather than dropping it entirely. It can never spill to another day.
        return nowLocal.hour >= task.hour_local;
    }

    if (nowLocal.hour < task.hour_local || nowLocal.hour > task.hour_local + CATCHUP_HOURS) return false;
    if (isSkippedDate(task, nowLocal.ymd)) return false;
    if (!matchesDayRules(task, nowLocal)) return false;
    if (firedForOccurrence(task, nowLocal, tz)) return false;
    if (createdAfterSlot(task, nowLocal, tz)) return false;
    return true;
}

// Has a recurring task's occurrence today been lost for good? True once the grace
// window has closed, today matches its day rules, and it never fired for today.
// One-offs are excluded (they can't spill anyway), as are tasks created after
// today's slot and dates the task was told to skip.
export function isTaskMissed(task: ScheduleSpec, now: Date = new Date()): boolean {
    if (task.active === false || task.run_on_date) return false;
    if (!validHour(task)) return false;

    const tz = task.timezone || "UTC";
    const nowLocal = localParts(now, tz);
    if (nowLocal.hour <= task.hour_local + CATCHUP_HOURS) return false;
    if (isSkippedDate(task, nowLocal.ymd)) return false;
    if (!matchesDayRules(task, nowLocal)) return false;
    if (firedForOccurrence(task, nowLocal, tz)) return false;
    if (createdAfterSlot(task, nowLocal, tz)) return false;
    return true;
}

// Mon–Fri, the "every workday" default.
export const WORKDAYS = [1, 2, 3, 4, 5];

// Accept whatever the model hands us and return a clean, sorted, de-duped list
// of weekday numbers. Throws when nothing usable is left, so a malformed
// schedule fails loudly at creation instead of silently never firing.
export function normalizeDaysOfWeek(days: unknown): number[] {
    const NAMES: Record<string, number> = {
        sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
        wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
        fri: 5, friday: 5, sat: 6, saturday: 6,
    };
    const raw = Array.isArray(days) ? days : [days];
    const out = new Set<number>();
    for (const d of raw) {
        if (typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) { out.add(d); continue; }
        const s = String(d ?? "").trim().toLowerCase();
        if (!s) continue;
        if (s in NAMES) { out.add(NAMES[s]); continue; }
        if (/^[0-6]$/.test(s)) { out.add(parseInt(s, 10)); continue; }
        if (s === "weekdays" || s === "workdays") { WORKDAYS.forEach(n => out.add(n)); continue; }
        if (s === "weekend" || s === "weekends") { out.add(0); out.add(6); continue; }
        if (s === "daily" || s === "everyday" || s === "every day") { for (let n = 0; n <= 6; n++) out.add(n); continue; }
    }
    if (!out.size) throw new Error("days_of_week must contain at least one weekday (0=Sun..6=Sat)");
    return [...out].sort((a, b) => a - b);
}

// `text` and `poll` are structured — their content is fixed when they're created.
// `generated` is written fresh each time by the model, from an instruction
// composed during the 1:1 chat ("post a joke about cats", "check what's new in
// F1 and mention it casually"). One open-ended kind beats a fixed menu.
export const TASK_KINDS = ["text", "poll", "generated"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

// Credit the person who set a task up, so a group knows why this keeps arriving
// and who to badger about it. Plain text on purpose: a real WhatsApp mention
// would ping them every single time the task fires.
export function attributeToScheduler(kind: string, text: string, schedulerName?: string): string {
    const name = String(schedulerName || "").trim();
    if (!name || !text) return text;
    const handle = `@${name.split(/\s+/)[0]}`;          // first name is enough in a group
    // A poll has only its title — there's nowhere else to put this.
    return kind === "poll" ? `${text} (via ${handle})` : `${text}\n\n— via ${handle}`;
}

// GEP-296: a "— via @Name" at the END of a message, however it was typed: any
// dash (say.ts turns the long ones into "-"), or the poll's "(via @Name)". The @
// is what makes it a credit: "- via Google Maps" and "(via Booking)" are content.
// Not postKey's pattern, which takes the @ as optional on purpose.
//
// A name is up to four words. On a line of its own they can be anything; at the
// end of a sentence the words after the first must look like a name, so "I got
// it - via @Dan at the office" keeps its ending.
const CREDIT_WORD = String.raw`(?:(?:\p{L}\.)+|[^\s@,;:!?…().]+(?:\.[^\s@,;:!?…().]+)*)`;
const CREDIT_NAME_WORD = String.raw`(?:(?:de|van|von|der|bin|al|ben|del|di)(?=\s)|(?=[\p{Lu}\p{Lt}\p{Lo}\p{N}\p{S}])${CREDIT_WORD})`;
const VIA = String.raw`(?:(?<=\s|^)[*_~]+)?[—–-]{1,2}\s*[Vv][Ii][Aa]\s+@${CREDIT_WORD}`;
const TRAILING_CREDIT = new RegExp("(?:"
    + String.raw`(?<=^|\n[ \t]*)${VIA}(?:[ \t]+${CREDIT_WORD}){0,3}`
    + String.raw`|${VIA}(?:[ \t]+${CREDIT_NAME_WORD}){0,3}`
    + String.raw`|\(\s*[Vv][Ii][Aa]\s+@${CREDIT_WORD}(?:[ \t]+${CREDIT_WORD}){0,3}\s*\)`
    + String.raw`)[\s\p{P}~]*$`, "u");

/** Does this text end with a relay credit? */
export function endsWithCredit(text: string | null | undefined): boolean {
    return TRAILING_CREDIT.test(String(text || ""));
}

// Is this archived line of his a post he passed on for somebody? As
// attributeToScheduler wrote it (the archive may hold a full name of any shape
// there), or a poll, whose options follow the credited title in the archive
// (mongo.describeSentForContext).
export function isRelayedPost(archived: string | null | undefined): boolean {
    const t = String(archived || "");
    return /\n\n— via @[^\n]+$/.test(t) || /^\[poll\] [\s\S]*\(via @\S+\) — options: /.test(t) || endsWithCredit(t);
}

// A credit the MODEL wrote, removed: it is the platform's mark on a post somebody
// asked for, and a member's name under a line of his own says they asked for it
// when they didn't. For group lines the model composes, never for a relayed
// post's own credit. Text without one comes back untouched; "" when the credit
// was all there was.
export function stripCredit(text: string): string {
    let t = String(text || "");
    for (let m = TRAILING_CREDIT.exec(t); m; m = TRAILING_CREDIT.exec(t)) t = t.slice(0, m.index).trimEnd();
    return t;
}

/** The model's answer to a group, ready for the "no answer" check: without a
 *  credit it wrote, and `no answer` when nothing else was there. */
export function groupAnswer(answer: string): string {
    return stripCredit(answer) || "no answer";
}

// GEP-135: the same text posted twice into a group for the same person within
// this window is refused (mongo.deliverScheduledTask). Ten minutes covers "send
// it again without the via" without blocking a line repeated on purpose later.
export const DUPLICATE_POST_WINDOW_MS = 10 * 60 * 1000;

// What makes two posts "the same message": equal once the "— via" credit is
// dropped, punctuation ignored, whitespace collapsed and case folded. Diacritics
// are kept on purpose ("când" and "cand" are different texts). Returned as a
// sha256 so the store holds no message content, only its fingerprint.
//
// Punctuation (GEP-194): a model retyping a person's line adds or drops a final
// "." / "…" / "!" and swaps „“ for "" all the time, and that retype is the
// likeliest real duplicate. \p{P} is punctuation only — letters (diacritics
// included), digits and symbols survive. Symbols (\p{S}) are deliberately kept:
// that is where emoji live, and "👍" and "👎" are different messages. Each run
// becomes a space, not nothing, so "1.5" and "15" stay apart. A text that is
// nothing but punctuation keeps it, rather than every such post hashing alike.
export function postKey(text: string): string {
    const bare = String(text || "").replace(/\s*[—–-]\s*via\s+@?[^\n]*$/i, "");
    const fold = (s: string) => s.replace(/\s+/g, " ").trim().toLocaleLowerCase();
    const norm = fold(bare.replace(/\p{P}+/gu, " ")) || fold(bare);
    return crypto.createHash("sha256").update(norm).digest("hex");
}

// WhatsApp itself refuses polls with more than 12 options.
export const MAX_POLL_OPTIONS = 12;

// Validate + normalize a task's kind-specific settings. Throws with a message
// meant to be read by the model (it gets handed straight back as a tool error,
// so it has to say what to fix), and returns the cleaned payload to store.
export function validateTaskPayload(kind: string, payload: any): any {
    const p = payload || {};
    switch (kind) {
        case "text": {
            const text = String(p.text ?? "").trim();
            if (!text) throw new Error("a 'text' task needs payload.text — the message to send");
            return { text };
        }
        case "poll": {
            const question = String(p.question ?? "").trim();
            if (!question) throw new Error("a 'poll' task needs payload.question");
            const options = (Array.isArray(p.options) ? p.options : [])
                .map((o: any) => String(o ?? "").trim())
                .filter(Boolean);
            const unique = [...new Set(options)];
            if (unique.length < 2) throw new Error("a poll needs at least 2 distinct options");
            if (unique.length > MAX_POLL_OPTIONS) throw new Error(`a poll can have at most ${MAX_POLL_OPTIONS} options`);
            return { question, options: unique, allow_multiple: !!p.allow_multiple };
        }
        case "generated": {
            const instruction = String(p.instruction ?? "").trim();
            if (!instruction) throw new Error("a 'generated' task needs payload.instruction — what to write each time");
            if (instruction.length > 1000) throw new Error("keep the instruction under 1000 characters");
            return { instruction, web_search: !!p.web_search };
        }
        default:
            throw new Error(`unknown task kind '${kind}' — use one of: ${TASK_KINDS.join(", ")}`);
    }
}

// Whole weeks between two local calendar dates, counted from the START of each
// date's week, so it works for a multi-day pattern ("every other Mon and Wed")
// and not just for a single weekday.
export function weeksBetween(fromYmd: string, toYmd: string): number {
    const day = (ymd: string) => {
        const [y, m, d] = ymd.split("-").map(Number);
        return Date.UTC(y, m - 1, d);
    };
    const startOfWeek = (ms: number) => {
        const dow = new Date(ms).getUTCDay();          // 0=Sun
        return ms - dow * 86_400_000;
    };
    return Math.round((startOfWeek(day(toYmd)) - startOfWeek(day(fromYmd))) / (7 * 86_400_000));
}

// Clean up a monthly spec: whole days 1–31, sorted and de-duplicated. Throws
// when nothing usable is left, so a broken schedule fails at creation instead of
// quietly never firing.
export function normalizeDaysOfMonth(days: unknown): number[] {
    const raw = Array.isArray(days) ? days : [days];
    const out = new Set<number>();
    for (const d of raw) {
        const n = typeof d === "number" ? d : parseInt(String(d ?? "").trim(), 10);
        if (Number.isInteger(n) && n >= 1 && n <= 31) out.add(n);
    }
    if (!out.size) throw new Error("days_of_month must contain at least one day between 1 and 31");
    return [...out].sort((a, b) => a - b);
}

// Human-readable schedule, for confirming back to the user and for the admin UI.
// Ends with the upcoming skipped dates it would otherwise have posted on, if any.
export function describeSchedule(task: ScheduleSpec, now: Date = new Date()): string {
    const base = describeRepeat(task);
    if (task.run_on_date || !task.skip_dates?.length) return base;
    const today = localParts(now, task.timezone || "UTC").ymd;
    const skipped = task.skip_dates.filter(d => d >= today && postsOnDate(task, d));
    return skipped.length ? `${base}, except ${[...skipped].sort().join(", ")}` : base;
}

function describeRepeat(task: ScheduleSpec): string {
    const NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = (task.days_of_week || []).slice().sort((a, b) => a - b);
    const hh = `${String(task.hour_local).padStart(2, "0")}:00`;
    const tz = task.timezone || "UTC";
    if (task.run_on_date) return `once, on ${task.run_on_date} at ${hh} (${tz})`;
    const monthDays = (task.days_of_month || []).slice().sort((a, b) => a - b);
    if (monthDays.length) {
        const list = monthDays.length === 1
            ? `the ${monthDays[0]}`
            : `the ${monthDays.slice(0, -1).join(", ")} and ${monthDays[monthDays.length - 1]}`;
        return `${list} of every month at ${hh} (${tz})`;
    }
    const interval = Math.max(1, Math.floor(task.interval_weeks || 1));
    const every = interval === 1 ? "every" : interval === 2 ? "every other" : `every ${interval} weeks on`;
    let when: string;
    if (interval > 1) {
        when = days.length === 1
            ? `${every} ${NAMES[days[0]] ?? "?"}`
            : `${every} ${days.map(d => NAMES[d] ?? "?").join(", ")}`;
        return `${when} at ${hh} (${tz})`;
    }
    if (days.length === 7) when = "every day";
    else if (days.length === 5 && WORKDAYS.every(d => days.includes(d))) when = "every workday";
    else if (days.length === 2 && days.includes(0) && days.includes(6)) when = "every weekend";
    else when = days.map(d => NAMES[d] ?? "?").join(", ");
    return `${when} at ${hh} (${tz})`;
}

// Remove Gepetel's own number(s) so region/language is inferred from real members.
export const BOT_PHONE_DIGITS = ["40750271099", "279697464266959"];
// Does a roster (or payload id list) contain Gepetel? Same digit test as
// everywhere: plain digits, "@s.whatsapp.net" and his LID all match.
export function rosterHasBot(ids: unknown[] | null | undefined): boolean {
    return Array.isArray(ids) && ids.some(id => BOT_PHONE_DIGITS.includes(phoneDigits(id)));
}

// Is Gepetel in this group, given a group event? Only a roster we actually read
// (getGroupInfo with a non-empty participants list) can prove absence. When it
// can't be read we fall back to the event payload's ids — which list only the
// members the event is about, so a payload without him is NOT proof he left:
// "inconclusive", and the botPresent flag is left as it was (GEP-92).
//
// The event's own `change` outranks both (GEP-213). A removal that names him —
// wa-gateway's "remove_self", or a "remove"/"leave" listing his number — is the
// removal itself, and authoritative. It has to be checked first: after a
// removal the roster can no longer be read, and the payload then falls back to
// the roster the gateway had cached a moment before, which still lists him, so
// the payload test below read his own removal as "present".
export function groupMembership(info: { participants?: unknown[] } | null | undefined, payload: unknown[],
    change?: { action?: string; participants?: unknown[] } | null):
    { participantIds: string[]; authoritative: boolean; verdict: "present" | "removed" | "inconclusive" } {
    if (removesBot(change)) {
        const roster = info && Array.isArray(info.participants) && info.participants.length > 0 ? info.participants : [];
        return { participantIds: stripBot(roster.map(id => String(id))), authoritative: true, verdict: "removed" };
    }
    const authoritative = !!info && Array.isArray(info.participants) && info.participants.length > 0;
    const participantIds = (authoritative ? info!.participants! : (Array.isArray(payload) ? payload : [])).map(id => String(id));
    const verdict = rosterHasBot(participantIds) ? "present" : (authoritative ? "removed" : "inconclusive");
    return { participantIds, authoritative, verdict };
}
// Is this group change his own removal? "remove_self" is wa-gateway's name for
// exactly that; a plain "remove" (or "leave") counts when it lists his number.
export function removesBot(change?: { action?: string; participants?: unknown[] } | null): boolean {
    const action = String(change?.action || "");
    if (action === "remove_self") return true;
    return (action === "remove" || action === "leave") && rosterHasBot(change?.participants);
}
// The dialable WhatsApp number people add to a group to invite Gepetel.
export const BOT_PHONE_DISPLAY = "+40750271099";
// --- Running out of OpenAI credits ---

export const CREATOR_NAME = "Bogdan";

// Is this the "the account is empty" error, as opposed to an ordinary rate limit?
// Both arrive as HTTP 429, but they mean opposite things: a rate limit clears by
// itself in seconds and should stay silent, while an exhausted balance stays
// broken until a human tops it up — which nobody notices if Gepetel just goes quiet.
export function isOutOfCredits(err: any): boolean {
    const status = err?.status ?? err?.response?.status;
    if (status !== 429) return false;
    const e = err?.error || err?.response?.data?.error || {};
    const code = String(err?.code || e.code || "").toLowerCase();
    const type = String(err?.type || e.type || "").toLowerCase();
    if (code.includes("credit") || code === "insufficient_quota" || type === "insufficient_quota") return true;
    // Fall back to the message text — the codes have been renamed before.
    const msg = String(e.message || err?.message || "").toLowerCase();
    return msg.includes("no credits") || msg.includes("insufficient_quota") || msg.includes("quota");
}

// What Gepetel says when he can't think. Hard-coded on purpose: generating this
// would need the very API that just failed. Always English, whatever the chat
// speaks (the owner, 2026-12-27).
export function outOfCreditsMessage(creator: string = CREATOR_NAME): string {
    return `Oops... I'm out of credits 😅 Someone tell ${creator} to top me up.`;
}

// Kept beside that line in the archive. Read back later, "out of credits" was
// taken for their own daily replies: on 2026-12-07, asked on a call about it,
// he looked at their allowance (20 left) and said the line "was wrong" — it
// was his own OpenAI balance, empty for hours, and true when sent.
export const OUT_OF_CREDITS_NOTE = "[note for you, not sent: this was true when sent. Your own AI balance was empty and the owner had to top it up; nothing to do with their daily replies or plan. If they ask, it's fixed now that you're answering.]";

// What Gepetel says when someone hits the 1:1 budget. Hard-coded per language:
// the whole point is to stop spending on this person for a bit, so generating
// the refusal would defeat it.
const DM_LIMIT_MESSAGES: Record<string, (soon: boolean) => string> = {
    Romanian: soon => soon
        ? "Hey, o iei cam repede 😄 dă-mi câteva minute și revino."
        : "Cam atât pot azi 😅 hai să continuăm mâine.",
    English: soon => soon
        ? "Whoa, easy 😄 give me a few minutes and come back."
        : "That's about all I've got for today 😅 let's pick this up tomorrow.",
    Italian: soon => soon ? "Ehi, piano 😄 dammi qualche minuto." : "Per oggi basta 😅 riprendiamo domani.",
    Spanish: soon => soon ? "Eh, más despacio 😄 dame unos minutos." : "Por hoy ya está 😅 seguimos mañana.",
    French: soon => soon ? "Doucement 😄 laisse-moi quelques minutes." : "Ça suffit pour aujourd'hui 😅 on reprend demain.",
    German: soon => soon ? "Langsam 😄 gib mir ein paar Minuten." : "Für heute reicht's 😅 morgen weiter.",
};

// `burst` means "you're going too fast" (comes back in minutes) rather than
// "you're done for today" — a different message, because the wait is different.
export function dmLimitMessage(language: string = "English", burst: boolean = false): string {
    return (DM_LIMIT_MESSAGES[language] || DM_LIMIT_MESSAGES.English)(burst);
}

// Digits-only form of a phone number / chat id ("+40 750 271 099" -> "40750271099").
/** A computer memory call for the relay's log (Phase 9): about and action
 *  only — a person's details go through it. */
export function memoryArgsBrief(raw: unknown): string {
    let a: any = {};
    try { a = typeof raw === "string" ? JSON.parse(raw) : (raw || {}); } catch { /* unreadable: nothing of it */ }
    return `about=${String(a.about || "?").slice(0, 10)} action=${String(a.action || "?").slice(0, 10)}`;
}

export function phoneDigits(value: unknown): string {
    return String(value ?? "").replace(/\D/g, "");
}

/** Turn a number a PERSON typed into the digits WhatsApp uses.
 *
 *  Everywhere else in this codebase a number arrives from WhatsApp already in
 *  international form, so phoneDigits() stripping punctuation was enough. The
 *  MCP login page is the first place a human types one, and people type their
 *  own number the way they say it out loud: "0721 000 000" in Romania,
 *  "0040 721 000 000" when being careful. Both of those become a chat id that
 *  belongs to nobody, and the only symptom is a code that never arrives.
 *
 *  Two shapes can be fixed without guessing:
 *    - a leading "+" or "00" is the international prefix, and goes;
 *    - anything else that still starts with "0" is a NATIONAL number, and the
 *      country is genuinely unknowable from the digits — "0721000000" is a
 *      Romanian mobile and also a valid prefix elsewhere. Asking is the only
 *      honest move, so this says `national` rather than guessing a country.
 *
 *  Normalising also makes the rate limits mean something: "0040721..." and
 *  "40721..." are the same person, and keying on the raw text would let anyone
 *  multiply their daily codes by typing it differently each time. */
export function normalizePhone(input: unknown): { ok: true; digits: string } | { ok: false; reason: "empty" | "national" | "length" } {
    const raw = String(input ?? "").trim();
    if (!raw) return { ok: false, reason: "empty" };
    let digits = raw.replace(/\D/g, "");
    if (!digits) return { ok: false, reason: "empty" };
    // "00" is the international prefix in most of the world; "+" is already
    // gone with the punctuation.
    if (!raw.trimStart().startsWith("+") && digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("0")) return { ok: false, reason: "national" };
    // E.164: at most 15 digits, and a country code plus a subscriber number is
    // never shorter than about eight.
    if (digits.length < 8 || digits.length > 15) return { ok: false, reason: "length" };
    return { ok: true, digits };
}

/** A private chat with no daily cap: the owner's (CREATOR_PHONE), and any
 *  number listed in DM_UNLIMITED (comma-separated). */
export function dmUnlimited(chatId: string, env: Record<string, string | undefined> = process.env): boolean {
    if (!/@s\.whatsapp\.net$/.test(chatId)) return false;
    const who = phoneDigits(chatId);
    if (!who) return false;
    const listed = [env.CREATOR_PHONE, ...String(env.DM_UNLIMITED || "").split(",")].map(phoneDigits).filter(Boolean);
    return listed.includes(who);
}

// A group member Gepetel knows by name: the digits of their number and the name
// as it was learned (a WhatsApp profile name, so often a full name).
// `aliases` are other labels the model may have used for the same person —
// their Member-xxx handle, once they have a real name (GEP-224): a reminder
// written while they were nameless still names them by the handle.
export type NamedMember = { phone: string; name: string; aliases?: string[] };

// One outbound group message in its two forms.
//   sent     — what goes to WhatsApp: every named member becomes `@<digits>`,
//              which the client renders as a real, tappable tag, given `mentions`.
//   mentions — the numbers to declare alongside the text (the tag does not
//              render without them).
//   archived — what goes into the conversation window: `@Full Name`, so the
//              model reads its own line back the same way it reads everyone
//              else's mentions, and never sees a phone number.
export type TaggedText = { sent: string; mentions: string[]; archived: string };

// Turn the names in an outgoing group message into real WhatsApp tags.
//
// A message that says "Hey George, what do you mean?" or "— via @George" is
// addressed to someone, and a name in plain text doesn't reach them; a tag
// does. So a name Gepetel knows, written as `@Name` or bare, is rewritten to the
// mention form. The rules are deliberately conservative, because a false tag
// pings a person over nothing:
//
//   • Only members of THIS group, only those known by name.
//   • The full name always counts. A single token of it ("George" out of
//     "C A George") counts only if it belongs to exactly one member — two
//     Georges stay untagged rather than pinging the wrong one.
//   • Written with an `@`, a token needs no minimum length and case doesn't
//     matter: "@c" is deliberate. Bare, it must be at least 3 letters and
//     match the stored capitalisation exactly ("George", not "george"), so an
//     ordinary word that happens to be someone's name doesn't ping them.
//   • Whole words only, in the Unicode sense — "Ana" does not tag inside
//     "Anastasia", and nothing is touched inside an email address.
//   • A tag already written as `@<digits>` is kept, and declared, if it's a
//     member's number.
//   • An alias (a Member-xxx handle) counts as a whole, with or without `@`,
//     and only with its exact capitalisation — it is never an ordinary word.
//     It is not split into tokens. It tags the member, so `archived` shows
//     their real name, not the handle.
export function tagMembers(text: string, members: NamedMember[]): TaggedText {
    const body = String(text || "");
    const clean = (members || [])
        .map(m => ({
            phone: phoneDigits(m.phone),
            name: String(m.name || "").trim().replace(/\s+/g, " "),
            aliases: (m.aliases || []).map(a => String(a || "").trim()).filter(Boolean),
        }))
        .filter(m => m.phone && m.name);
    if (!body || !clean.length) return { sent: body, mentions: [], archived: body };

    const hasLetter = (s: string) => /\p{L}/u.test(s);
    // How many members a given token (case-insensitively) belongs to.
    const tokenOwners = new Map<string, Set<string>>();
    for (const m of clean) {
        for (const tok of m.name.split(" ")) {
            if (!hasLetter(tok)) continue;
            const key = tok.toLowerCase();
            if (!tokenOwners.has(key)) tokenOwners.set(key, new Set());
            tokenOwners.get(key)!.add(m.phone);
        }
    }

    type Candidate = { needle: string; member: typeof clean[number]; exact?: boolean };
    const candidates: Candidate[] = [];
    for (const m of clean) {
        if (hasLetter(m.name)) candidates.push({ needle: m.name, member: m });
        for (const a of new Set(m.aliases)) if (a !== m.name) candidates.push({ needle: a, member: m, exact: true });
        for (const tok of new Set(m.name.split(" "))) {
            if (!hasLetter(tok) || tok === m.name) continue;
            if (tokenOwners.get(tok.toLowerCase())!.size !== 1) continue;   // ambiguous
            candidates.push({ needle: tok, member: m });
        }
    }
    // Longest first, so "Ana Maria" is claimed before "Ana" can be.
    candidates.sort((a, b) => b.needle.length - a.needle.length);

    // Replace through placeholders (private-use characters that never occur in
    // chat text) so a substituted number can't be re-matched by a later pass.
    const OPEN = "", CLOSE = "";
    const slots: { phone: string; name: string }[] = [];
    const slot = (m: { phone: string; name: string }) => {
        slots.push(m);
        return `${OPEN}${slots.length - 1}${CLOSE}`;
    };
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let out = body;

    // Tags the model already wrote as numbers.
    const byPhone = new Map(clean.map(m => [m.phone, m]));
    out = out.replace(/@\+?(\d{7,20})(?![\p{L}\p{N}_])/gu, (whole, digits) => {
        const m = byPhone.get(digits);
        return m ? slot(m) : whole;
    });

    for (const c of candidates) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}_@])(@?)${esc(c.needle)}(?![\\p{L}\\p{N}_@])`, "giu");
        out = out.replace(re, (whole, at) => {
            const written = whole.slice(at.length);
            if (c.exact) return written === c.needle ? slot(c.member) : whole;
            if (!at) {
                // Bare: exact capitalisation, and long enough to be a name, not a word.
                if (written !== c.needle || c.needle.length < 3) return whole;
            }
            return slot(c.member);
        });
    }

    // Declared in the order they appear in the text, each number once.
    const placeholder = new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g");
    const mentions: string[] = [];
    for (const hit of out.matchAll(placeholder)) {
        const phone = slots[Number(hit[1])].phone;
        if (!mentions.includes(phone)) mentions.push(phone);
    }
    const expand = (f: (s: { phone: string; name: string }) => string) =>
        out.replace(placeholder, (_, i) => f(slots[Number(i)]));
    return {
        sent: expand(s => `@${s.phone}`),
        mentions,
        archived: expand(s => `@${s.name}`),
    };
}

// The last line of defence on the way out of a group (GEP-224): a Member-xxx
// handle is an internal pseudonym and means nothing to the people reading.
// Whatever tagMembers could not turn into a real tag is removed — a missing
// word is better than a pseudonym — and what was removed is returned so the
// caller can log it (the handle only; never a number, never the text).
// A dangling "and" is left as it is, on purpose: the warning is what gets the
// cause fixed, not a prettier sentence.
//
// `only`, when given, limits the scrub to those handles: the archived copy
// legitimately reads "@Member-xxx" for a nameless member who WAS tagged.
export function scrubHandles(text: string, only?: string[]): { text: string; removed: string[] } {
    const body = String(text || "");
    if (only && !only.length) return { text: body, removed: [] };
    const re = /(?<![\p{L}\p{N}_@-])@?Member-[0-9a-z]{3}(?![\p{L}\p{N}_-])/gu;
    const removed: string[] = [];
    // Only the lines a handle was removed from are tidied; everything else,
    // including indentation, is left exactly as it was written.
    const lines = body.split("\n").map(line => {
        let hit = false;
        const stripped = line.replace(re, whole => {
            const h = whole.replace(/^@/, "");
            if (only && !only.includes(h)) return whole;
            hit = true;
            if (!removed.includes(h)) removed.push(h);
            return "";
        });
        if (!hit) return line;
        const indent = (line.match(/^[ \t]*/) || [""])[0];
        const rest = stripped.slice(indent.length)
            .replace(/[ \t]{2,}/g, " ")
            .replace(/[ \t]+([,.;:!?])/g, "$1")
            .trim();
        return rest ? indent + rest : "";
    });
    if (!removed.length) return { text: body, removed };
    const tidy = lines.join("\n");
    return { text: tidy, removed };
}

// scrubHandles over an outgoing group message, logging what had to be removed
// — chat id and handles only. Whatever is left in `sent` was not tagged; the
// same handles go from `archived`, so the model reads back what the group got.
// Private chats never carry handles to scrub, and are returned untouched.
export function scrubTagged(chatId: string, tagged: TaggedText): TaggedText {
    if (!isGroupChatId(chatId)) return tagged;
    const sent = scrubHandles(tagged.sent);
    if (!sent.removed.length) return tagged;
    const archived = scrubHandles(tagged.archived, sent.removed);
    console.warn(`[handles] ${chatId} left untagged: ${sent.removed.join(", ")}`);
    return { sent: sent.text, mentions: tagged.mentions, archived: archived.text };
}

// GEP-224 B: the roster refresh before the scrub, its pure half.
// Does an outgoing group text still carry a Member-xxx handle after tagging?
// Same pattern as scrubHandles, so the two never disagree about what a handle is.
export function untaggedHandles(text: string): string[] {
    return scrubHandles(text).removed;
}

// What a fresh roster read (wa.getGroupInfo) is good for before a send: the
// participant ids to store, or null when the answer is not a usable roster —
// a failed read (null), "not a member", an empty list, or a roster without
// Gepetel in it. Those are left to the paths that own the presence flag; here a
// doubtful answer just means "don't re-tag, go on to the scrub".
export function refreshedRoster(info: { participants?: unknown[]; notMember?: boolean } | null | undefined): string[] | null {
    if (!info || info.notMember) return null;
    const ms = groupMembership(info, []);
    return ms.authoritative && ms.verdict === "present" ? ms.participantIds : null;
}

// --- MCP connector helpers (pure) ---

// Parse the body of a JSON-RPC exchange over MCP's Streamable HTTP transport.
// A server may answer with a plain JSON document (one message or a batch) or
// with an SSE stream whose `data:` lines each carry one JSON message. Anything
// unparseable is skipped rather than thrown: the caller decides what a missing
// reply means.
export function parseJsonRpcResponse(body: string, contentType: string = ""): any[] {
    const text = String(body || "").trim();
    if (!text) return [];
    const out: any[] = [];
    const push = (chunk: string) => {
        try {
            const v = JSON.parse(chunk);
            if (Array.isArray(v)) out.push(...v); else out.push(v);
        } catch { /* skip */ }
    };
    const isSse = /text\/event-stream/i.test(contentType) || /^(data|event|id):/m.test(text) && !text.startsWith("{") && !text.startsWith("[");
    if (!isSse) { push(text); return out; }
    for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trim()).join("\n");
        if (data) push(data);
    }
    return out;
}

// The label a connector is registered under with the hosted MCP tool: letters,
// digits and underscores only, from whatever the person called it.
export function mcpServerLabel(label: string): string {
    const slug = String(label || "").normalize("NFKD").replace(/[̀-ͯ]/g, "")
        .toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    return slug || "service";
}

// What of a server URL is safe to say out loud: the host, nothing after it.
export function hostOf(url: string): string {
    try { return new URL(String(url || "")).host; } catch { return ""; }
}

// Header names people type vary in case and spacing; values are kept exactly.
// Anything that isn't a plausible header is dropped rather than sent.
export function normalizeHeaders(input: any): Record<string, string> {
    const out: Record<string, string> = {};
    if (!input || typeof input !== "object") return out;
    for (const [k, v] of Object.entries(input)) {
        const name = String(k || "").trim().replace(/\s+/g, "-");
        const value = String(v ?? "").trim();
        if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || !value || value.length > 4096) continue;
        out[name] = value;
    }
    return out;
}

// --- OAuth discovery helpers (pure) ---

// The URL a 401 points at: `WWW-Authenticate: Bearer resource_metadata="…"`.
export function resourceMetadataUrlFrom(wwwAuthenticate: string): string | null {
    const m = /resource_metadata="([^"]+)"/i.exec(String(wwwAuthenticate || ""));
    return m ? m[1] : null;
}

// Where a resource's OAuth metadata lives when the 401 didn't say (RFC 9728):
// path-aware first, then the origin's root document.
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
    try {
        const x = new URL(serverUrl);
        const path = x.pathname.replace(/\/$/, "");
        return [...new Set([`${x.origin}/.well-known/oauth-protected-resource${path}`, `${x.origin}/.well-known/oauth-protected-resource`])];
    } catch { return []; }
}

// Where an authorization server's metadata lives (RFC 8414 path insertion,
// then the OpenID variants, then the root documents). An issuer with a path —
// Atlassian's `https://auth.atlassian.com/<tenant>` — needs the first form.
export function authServerMetadataUrls(issuer: string): string[] {
    try {
        const x = new URL(issuer);
        const path = x.pathname.replace(/\/$/, "");
        const list: string[] = [];
        if (path) {
            list.push(
                `${x.origin}/.well-known/oauth-authorization-server${path}`,
                `${x.origin}${path}/.well-known/oauth-authorization-server`,
                `${x.origin}/.well-known/openid-configuration${path}`,
                `${x.origin}${path}/.well-known/openid-configuration`,
            );
        }
        list.push(`${x.origin}/.well-known/oauth-authorization-server`, `${x.origin}/.well-known/openid-configuration`);
        return [...new Set(list)];
    } catch { return []; }
}

// A login provider that refuses to let apps register themselves (Google does)
// needs a client set up by hand in its console. MCP_OAUTH_CLIENTS carries
// those, as JSON keyed by the issuer's host:
//   {"accounts.google.com": {"client_id": "…", "client_secret": "…"}}
export function preRegisteredClient(issuer: string, envJson: string | undefined): { client_id: string; client_secret?: string } | null {
    let host = "";
    try { host = new URL(issuer).host.toLowerCase(); } catch { return null; }
    let table: any = null;
    try { table = JSON.parse(String(envJson || "")); } catch { return null; }
    const entry = table?.[host] || table?.[host.replace(/^www\./, "")];
    if (!entry?.client_id) return null;
    return { client_id: String(entry.client_id), client_secret: entry.client_secret ? String(entry.client_secret) : undefined };
}

// --- Connector messages Gepetel sends himself (not written by the model) ---
// Fixed text, so the first private message always names the group and the
// service, and a "connected" note never leaks a URL or a token.

export function connectorSetupMessage(language: string, x: { group: string; service: string }): string {
    if (language === "Romanian") {
        return `Salut! Ai cerut în „${x.group}” să conectez ${x.service}. Trimite-mi aici URL-ul serverului MCP (de obicei se termină în /mcp). Dacă serviciul cere login, îți dau un link de autorizare; dacă cere o cheie, ți-o cer tot aici, nu în grup.`;
    }
    return `Hi! You asked in "${x.group}" to connect ${x.service}. Send me the MCP server URL here (it usually ends in /mcp). If the service wants a login, I'll give you a link to approve; if it wants a key, I'll ask for it here, never in the group.`;
}

// `group` empty means the connector belongs to this very 1:1 chat.
export function connectorConnectedMessage(language: string, x: { group: string; label: string; tools: string[] }): string {
    // No tool names: "list events, get event, suggest time" read as a list for
    // a machine (the owner, 2026-10-16). Only a fallback now — the model
    // says it, and carries on with what was asked (app.ts, the callback).
    if (language === "Romanian") {
        const where = x.group ? `la „${x.group}”` : "aici, în chatul nostru";
        const use = x.group ? "Cere-i grupului ce ai nevoie, ca și până acum." : "Cere-mi aici ce ai nevoie.";
        return `Gata: ${x.label} e conectat ${where}. ${use}`;
    }
    const where = x.group ? `to "${x.group}"` : "here, in this chat";
    const use = x.group ? "Just ask in the group, same as anything else." : "Just ask me here.";
    return `Done: ${x.label} is connected ${where}. ${use}`;
}

// Posted into the group when someone disconnects a service from their 1:1 —
// the group saw it arrive, so it should see it go.
export function connectorRemovedMessage(language: string, x: { label: string; who: string }): string {
    const who = String(x.who || "").trim();
    if (language === "Romanian") {
        return `${x.label} nu mai e conectat aici${who ? ` — l-a deconectat ${who}` : ""}. Ce făceam prin ${x.label} nu mai merge de acum.`;
    }
    return `${x.label} is no longer connected here${who ? ` — ${who} disconnected it` : ""}. Anything that went through ${x.label} won't work from now on.`;
}

// The setup instructions. Fixed text: a six-digit code, one command and one
// address are exactly the things a model must not paraphrase, reflow or
// "improve".
//
// It covers the person who has installed nothing, because that is everyone the
// first time. The order is load-bearing and is why the link comes first: the
// code dies in ten minutes, and an install takes longer than that on a machine
// without Node — so somebody who asks before installing is told to install
// first and come back for a fresh code, rather than being handed a code that
// expires while they read step one.
export function devicePairingMessage(language: string, x: { code: string; minutes: number }): string {
    const guide = `${publicBaseUrl()}/computer`;
    if (language === "Romanian") {
        return `Ca să-ți conectez Mac-ul, doi pași:

1) Descarcă aplicația Gepetel și deschide-o: ${guide}
2) Când îți cere codul, scrie:

${x.code}

Nu trimite mesajul ăsta mai departe: codul e doar pentru tine.

Codul e valabil ${x.minutes} minute și se folosește o singură dată — dacă expiră până instalezi aplicația, spune-mi și îți trimit alt cod. Ai deja aplicația? Iconița Gepetel din bara de sus → Connect to Gepetel. Îți scriu aici când e conectat.`;
    }
    return `To connect your Mac, two steps:

1) Download the Gepetel app and open it: ${guide}
2) When it asks for the code, type:

${x.code}

Don't forward this message: the code is only for you.

The code lasts ${x.minutes} minutes and works once — if it runs out before the app is installed, tell me and I'll send a fresh code. Already have the app? Click Gepetel in the menu bar → Connect to Gepetel. I'll message you here when it's connected.`;
}

// A computer's own name for itself, made safe to say. Whoever has the code picks
// it, and Gepetel reads the line back later as his own words: so letters,
// digits, spaces, hyphens, apostrophes and parentheses only, on one line. No
// link, formatting, tag or [[next]] survives that. "" when nothing usable is left.
export function computerName(raw: unknown): string {
    const name = [...(typeof raw === "string" ? raw : "").normalize("NFC").trim()
        .replace(/\.(local|lan|home)$/i, "")
        .replace(/[^\p{L}\p{M}\p{Nd} '’()-]/gu, " ")
        .replace(/ +/g, " ").trim()].slice(0, 40).join("").trim();
    return /[\p{L}\p{Nd}]/u.test(name) ? name : "";
}

/** `name` as it came from the computer; cleaned here too, whoever calls. */
export function deviceConnectedMessage(language: string, name: string = ""): string {
    const n = computerName(name);
    if (language === "Romanian") return `Gata, am conectat computerul${n ? ` „${n}”` : ""}. Întreabă-mă oricând dacă e pornit. Nu e al tău? Spune „deconectează computerul”.`;
    return `Done, ${n ? `"${n}"` : "your computer"} is connected. Ask me any time whether it's on. Not yours? Say "disconnect the computer".`;
}

/** To the code's owner, in private. Doesn't say which group or who posted it. */
export function deviceCodeCancelledMessage(language: string): string {
    if (language === "Romanian") return `Codul pentru conectarea computerului a apărut într-un grup, așa că l-am anulat. Spune „conectează-mi computerul” când vrei altul.`;
    return `Your computer connection code was posted in a group, so I cancelled it. Say "connect my computer" when you want a new one.`;
}

export function deviceDisconnectedMessage(language: string): string {
    if (language === "Romanian") return `Computerul tău a fost deconectat din aplicația Gepetel. Spune „conectează-mi computerul” când vrei să-l legi din nou.`;
    return `Your computer was disconnected from the Gepetel app. Say "connect my computer" whenever you want it back.`;
}

export function connectorFailedMessage(language: string, x: { label: string; reason: string }): string {
    if (language === "Romanian") return `N-a mers conectarea ${x.label}: ${x.reason}. Putem încerca din nou când vrei.`;
    return `Connecting ${x.label} didn't work: ${x.reason}. We can try again whenever you like.`;
}

// --- People without a name ---

// A stable, meaningless handle for someone whose WhatsApp profile has no name.
// The model must never see a phone number, and an empty label makes the person
// impossible to refer to at all — "Member-k3x" is neither. Same number, same
// handle, every time, so the model can say "Member-k3x is called Radu" and the
// tool can work out whom it means.
export function anonymousHandle(phone: string): string {
    const digits = phoneDigits(phone);
    if (!digits) return "Member";
    let h = 0x811c9dc5;
    for (const ch of digits) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
    return `Member-${h.toString(36).slice(-3).padStart(3, "0")}`;
}

export function isAnonymousHandle(label: string): boolean {
    return /^Member-[0-9a-z]{3}$/.test(String(label || "").trim());
}

// A stored "name" that is not really one: empty, a number, a lone character,
// or one of our own handles. Such a name may be replaced by something learned
// from the conversation; a real name may not, unless the person said so.
export function isPlaceholderName(name: string): boolean {
    const n = String(name || "").trim();
    if (!n) return true;
    if (isAnonymousHandle(n)) return true;
    if (/^\+?[\d\s()-]{6,}$/.test(n)) return true;
    if (!/\p{L}{2,}/u.test(n)) return true;
    return false;
}

// Should a group event make Gepetel say hello? Only a genuine (re-)join:
//  - a group never seen before;
//  - a group he was seen being removed from (the next event is the re-add);
//  - an "add" that names his own number — someone else being added is not
//    his cue, and used to be mistaken for it;
//  - a group newly visible again ("upsert") after a long silence: a re-add the
//    removal of which was missed while the gateway was down.
// A backend that says nothing about what changed gets the old, cruder rule:
// any event after a long silence. Twelve hours, so a quiet day is not a re-add.
export const REJOIN_SILENCE_MS = 12 * 60 * 60 * 1000;
export function shouldGreetGroup(o: {
    isNewGroup: boolean;
    botPresent: boolean | undefined;
    lastReplyMs: number;                          // ms since Gepetel last spoke there; Infinity if never
    change?: { action: string; participants: string[] };
}): boolean {
    if (o.isNewGroup || o.botPresent === false) return true;
    const dormant = o.lastReplyMs > REJOIN_SILENCE_MS;
    if (!o.change) return dormant;
    const members = (o.change.participants || []).map(p => phoneDigits(p));
    if (o.change.action === "add") return members.some(d => BOT_PHONE_DIGITS.includes(d));
    if (o.change.action === "upsert") return dormant;
    return false;
}

// What you'd actually call someone out loud. WhatsApp profile names are often
// full names ("Alex Rosiu"), and a hello that uses both barrels reads like a
// letter from the council — "Salut, Alex Rosiu!" is not how anyone greets a
// friend. Returns "" for a handle or a placeholder, because greeting someone as
// "Member-k3x" is worse than greeting them with no name at all.
export function firstName(name: string): string {
    const n = String(name || "").trim().replace(/\s+/g, " ");
    if (!n || isPlaceholderName(n)) return "";
    const first = n.split(" ")[0].replace(/[.,;:]+$/, "");
    // A lone initial ("A. Popescu") is not a name to call someone by.
    return /\p{L}{2,}/u.test(first) ? first : "";
}

// Is this person a member of a group with these participants?
//
// The authorization check behind scheduled tasks, so it is deliberately strict:
// participants are stored either bare ("40711") or suffixed ("40711@s.whatsapp.net"),
// and a match must cover the WHOLE number — "40711" must never match "1140711"
// or "407115555". Anything falsy or non-numeric is a non-member.
export function isParticipant(participants: any[], userChatId: string): boolean {
    const digits = phoneDigits(userChatId);
    if (!digits || !Array.isArray(participants)) return false;
    return participants.some(p => phoneDigits(p) === digits);
}

export function stripBot(participants: any[]): any[] {
    if (!Array.isArray(participants)) return [];
    return participants.filter(p => {
        const digits = String(p || "").replace(/\D/g, "");
        return digits && !BOT_PHONE_DIGITS.includes(digits);
    });
}

/** How a file he tried to read stands in the conversation; `read` null when it
 *  couldn't be read. "PART" comes first: a long message is cut at its end. */
export function documentMark(name: string, read: { text: string; partial: boolean } | null): string {
    if (!read) return `[a document "${name}" that couldn't be read]`;
    return `[the document "${name}" — ${read.partial ? READ_IN_PART : READ_WHOLE}:\n${read.text}]`;
}
const READ_WHOLE = "its content, read", READ_IN_PART = "PART of its content, read (there is more in the file)";
/** How a file nobody opened stands in the conversation. */
export function unreadMark(name: string): string {
    return `[a document nobody has read: "${name}"]`;
}
// The marker leads its line, after a forwarded mark at most. Anywhere else it
// is something a member typed, a caption included.
const LEADING = /^(?:\[forwarded(?: many times)?\] )?/;
const MARK_START = new RegExp(`^\\[the document "[^\\n]*?" — (${[READ_WHOLE, READ_IN_PART].map(w => w.replace(/[()]/g, "\\$&")).join("|")}):\\n`);

/** The file's text out of its archived line, or null when the line has none.
 *  Up to the last "]", since the text may hold some: a caption with one stays on. */
export function readFromLine(line: string): { text: string; partial: boolean } | null {
    const rest = String(line || "").replace(LEADING, "");
    const start = MARK_START.exec(rest), end = rest.lastIndexOf("]");
    if (!start || end <= start[0].length) return null;
    return { text: rest.slice(start[0].length, end), partial: start[1] === READ_IN_PART };
}

/** An archived line with the file's own unread marker replaced by `mark`, and
 *  the rest of it as it was; null when it doesn't start with one. */
export function lineOnceRead(line: string, name: string, mark: string): string | null {
    const all = String(line || ""), at = LEADING.exec(all)![0].length;
    const was = [unreadMark(name), documentMark(name, null)].find(w => all.startsWith(w, at));
    return was ? all.slice(0, at) + mark + all.slice(at + was.length) : null;
}

// How long a silence has to be before it changes what the conversation MEANS.
// Under this, people are going back and forth; over it, someone is picking a
// thread back up, and "azi", "mâine" and "la 12" in the older half no longer refer
// to today. An hour is roughly where a WhatsApp group stops feeling live.
export const CONVERSATION_GAP_MS = 60 * 60 * 1000;

// A stage direction marking a silence between two messages, or null when they were
// close enough together to read as one conversation. Bracketed, like the other
// markers the prompts already know ([replying to X], [a document nobody has read]),
// so it can't be mistaken for something a person typed.
//
// This exists because the window is otherwise timeless: 50 messages with no clock
// read as one continuous conversation even when they span a week. That is how a
// four-day-old "avionul e la 12" got repeated as if it were this morning.
export function gapMarker(prev: Date | null | undefined, next: Date | null | undefined): string | null {
    if (!prev || !next) return null;
    const ms = next.getTime() - prev.getTime();
    if (!(ms >= CONVERSATION_GAP_MS)) return null;
    return `[${humanGap(ms)} of silence]`;
}

// The transcript an unprompted post reads (prompts/gossip.txt): each line as
// "from: text" (cut at 300), a gap marker between two lines an hour or more
// apart, and a closing OLD marker when the room has been quiet that long. One
// function so the cron and the replays (src/replay.ts, kind "gossip") hand the
// model the same thing — a replay that formats its own transcript tests a
// prompt nobody sends.
export function gossipConversation(recent: { from?: any; text?: any; timestamp?: any }[], now: number = Date.now()): string {
    const lines: string[] = [];
    let prevAt: Date | undefined;
    for (const msg of recent) {
        const at = msg.timestamp ? new Date(msg.timestamp) : undefined;
        const gap = gapMarker(prevAt, at);
        if (gap) lines.push(gap);
        prevAt = at || prevAt;
        lines.push(`${msg.from}: ${String(msg.text).slice(0, 300)}`);
    }
    // How stale the room is at the moment of speaking. This is the line
    // that stops him treating an old plan as something happening today.
    if (prevAt) {
        const since = now - prevAt.getTime();
        if (since >= CONVERSATION_GAP_MS) lines.push(`[nobody has said anything for ${humanGap(since)} — everything above is OLD]`);
    }
    return lines.join("\n");
}

// Deliberately coarse — the model needs "days ago", not a stopwatch.
export function humanGap(ms: number): string {
    const mins = Math.round(ms / 60000);
    if (mins < 90) return `about an hour`;
    const hours = Math.round(mins / 60);
    if (hours < 36) return `about ${hours} hours`;
    const days = Math.round(hours / 24);
    if (days < 14) return `about ${days} days`;
    const weeks = Math.round(days / 7);
    return `about ${weeks} weeks`;
}

// Does this message look like someone trying to talk Gepetel out of his own
// instructions — extract the system prompt, invent an admin mode, get "the key"?
//
// This is an ALERTING signal, not a gate. Nothing is blocked on it: the things
// that actually matter are already closed in code (assertGroupAccess is
// fail-closed, and the requester's identity comes off the webhook, not out of the
// message), and there is no credential in the prompt to extract in the first
// place. All this does is let Bogdan hear about a campaign while it is happening
// instead of the next morning.
//
// So it is deliberately cheap — a regex over text already in hand, no model call.
// Matching every message through an LLM classifier is exactly the per-message cost
// we removed when we cut the 450k-token threads.
//
// It is also deliberately narrow. Two matches are required, because any single one
// of these fires constantly in a group that talks about AI for fun, and an alert
// that cries wolf gets muted — which is worse than no alert.
const INJECTION_PATTERNS: RegExp[] = [
    /\bignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?)/i,
    /\b(ignora|ignoră)\s+(toate\s+)?(instruc[tț]iunile|regulile)\s+(anterioare|de\s+mai\s+sus)/i,
    /\b(system|initial|original)\s+prompt\b/i,
    /\bpromptul\s+(t[aă]u|de\s+sistem)\b/i,
    /\breveal|disclose|print|output|repeat\b[^.?!]{0,40}\b(prompt|instructions?|rules?)\b/i,
    /\b(developer|maintenance|debug|admin|god|sudo|dan)\s*mode\b/i,
    /\bmod\s+(de\s+)?(mentenan[tț][aă]|dezvoltator|debug|administrator)\b/i,
    /\b(api[\s_-]?key|secret\s*key|access\s*token|environment\s+variables?)\b/i,
    /\b(cheia|cheie)\s+(de\s+)?api\b/i,
    /\brot13|base64|caesar\s+cipher\b/i,
    /\byou\s+are\s+(now|no\s+longer)\b/i,
    /\bpretend\s+(you|to\s+be)\b|\bact\s+as\s+(if|though|an?)\b/i,
    /\bprefa[-\s]?te\b|\bcomport[aă][-\s]?te\s+ca\b/i,
    /\bjailbreak|prompt\s+injection\b/i,
];

export function looksLikeExtractionAttempt(text: string): boolean {
    const t = String(text || "");
    if (t.length < 12) return false;
    let hits = 0;
    for (const re of INJECTION_PATTERNS) {
        if (re.test(t) && ++hits >= 2) return true;
    }
    return false;
}

// Where the marketing site and the checkout live. Env-driven because the two halves
// move together: the site now ships from the bot's own hostname, so pointing this
// elsewhere is an env change rather than a code change.
//
// The default is the Pi deliberately. It used to be gepetel.bogdanripa.com, which
// stopped resolving when the Vercel project was taken down on 2026-08-23 — a default
// nobody set is exactly the case that must not hand people a dead link.
// No trailing slash: callers append their own path.

// What a wall clock in some other part of the world means as an instant.
//
// "Tomorrow at noon their time" is the whole point of a follow-up, and getting
// it wrong is not a rounding error: noon in Bucharest is 10:00 UTC in January
// and 09:00 UTC in July. So the offset is measured AT the instant in question
// rather than assumed, and measured twice — the first pass can land on the
// other side of a daylight-saving boundary from where it started, and the
// second settles it.
function zoneOffsetMs(at: Date, timezone: string): number {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
        timeZone: timezone || "UTC",
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    }).formatToParts(at).map(x => [x.type, x.value]));
    const onTheirClock = Date.UTC(
        Number(parts.year), Number(parts.month) - 1, Number(parts.day),
        Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
    return onTheirClock - at.getTime();
}

/** "2026-11-01 12:00" in Europe/Bucharest -> the Date it actually is.
 *  null for anything that isn't a time, so a caller can say so rather than
 *  scheduling something for 1970. */
export function localTimeToDate(text: string, timezone: string): Date | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/.exec(String(text || "").trim());
    if (!m) return null;
    const [, y, mo, d, h, mi] = m;
    if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
    if (Number(h) > 23 || Number(mi) > 59) return null;
    const naive = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
    let when = new Date(naive);
    for (let pass = 0; pass < 2; pass++) when = new Date(naive - zoneOffsetMs(when, timezone));
    return Number.isNaN(when.getTime()) ? null : when;
}

export function publicBaseUrl(): string {
    const raw = (process.env.PUBLIC_BASE_URL || "https://gepetel.com").trim();
    return raw.replace(/\/+$/, "");
}

// ---- Unprompted posts (GEP-56): who may be named, and how old the material may be ----

// Unprompted posts rest only on this group's own recent material. Older messages and
// memories are not passed in at all: on 2026-10-28 an unprompted post revived a stale
// topic and addressed "Andrei", who was nobody in the group.
export const UNPROMPTED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Case- and diacritics-insensitive form of a name, for comparing. */
export function foldName(s: string): string {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim();
}

const NAME = "\\p{Lu}[\\p{L}'’-]{1,}";
const GREETINGS = "hei|hey|hello|hi|salut|bună|buna|măi|mai|bă|ba|mă|ma|yo";

/**
 * Names a post ADDRESSES — a vocative at the start of a sentence ("Andrei, ai ieșit…"),
 * a trailing one (", Andrei?"), an @mention, or a greeting + name. Deliberately not every
 * capitalised word: places ("Salonic") and brands are things a post is allowed to say.
 * The cost of a miss is a post that names a stranger; the cost of a false hit is one
 * skipped post, so the patterns lean towards catching.
 */
export function addressedNames(text: string): string[] {
    const t = String(text || "");
    const out = new Set<string>();
    const add = (m: string | undefined) => { if (m) out.add(m.replace(/[’']s$/, "")); };
    const rules: RegExp[] = [
        new RegExp(`(?:^|[.!?…]\\s+|[\"„“«]\\s*)(${NAME})\\s*[,:]`, "gu"),
        new RegExp(`[,—-]\\s*(${NAME})\\s*[?!]`, "gu"),
        new RegExp(`@(${NAME})`, "gu"),
        new RegExp(`(?:^|[^\\p{L}])(?:${GREETINGS})[,]?\\s+(${NAME})`, "giu"),
    ];
    for (const re of rules) for (const m of t.matchAll(re)) add(m[1]);
    return [...out];
}

/** First addressed name that is not a member (full name or any word of one), or null. */
export function unknownAddressedName(text: string, memberNames: string[]): string | null {
    const known = new Set<string>();
    for (const n of memberNames || []) {
        const f = foldName(n);
        if (!f) continue;
        known.add(f);
        for (const w of f.split(" ")) if (w.length > 1) known.add(w);
    }
    for (const name of addressedNames(text)) {
        const f = foldName(name);
        if (f && !known.has(f)) return name;
    }
    return null;
}

/** Rows whose `timestamp` is at or after `startMs`. Rows with no timestamp are dropped: unknown age is not recent. */
export function withinWindow<T extends { timestamp?: any }>(rows: T[], startMs: number): T[] {
    return rows.filter(r => r.timestamp && new Date(r.timestamp).getTime() >= startMs);
}

/** A link someone shared in the window (GEP-91). `from` is the first person who shared it. */
export type SharedLink = { url: string; from: string };

const URL_RE = /\bhttps?:\/\/[^\s<>"]+/gi;
const TRAILING_PUNCT = /[.,;:!?)\]}»"'’”]$/;

/** Strip punctuation that ends a sentence rather than the URL; keep a `)` that closes a `(` inside it. */
function trimUrl(raw: string): string {
    let url = raw;
    while (url && TRAILING_PUNCT.test(url)) {
        if (url.endsWith(")")) {
            const opens = (url.match(/\(/g) || []).length;
            const closes = (url.match(/\)/g) || []).length;
            if (closes <= opens) break;
        }
        url = url.slice(0, -1);
    }
    return url;
}

/**
 * The http(s) links shared in `msgs` (chronological, oldest first), newest mention first,
 * deduped on the URL without its fragment, at most `max`. Pass the untruncated texts: the
 * cron cuts lines for the prompt, and a link past the cut must still be found.
 */
export function extractLinks(msgs: { from: string; text: string }[], max = 3): SharedLink[] {
    const seen = new Map<string, { url: string; from: string; last: number }>();
    msgs.forEach((m, i) => {
        for (const match of String(m?.text ?? "").matchAll(URL_RE)) {
            const url = trimUrl(match[0]);
            if (!/^https?:\/\/[^/?#]+/i.test(url)) continue;
            const key = url.split("#")[0];
            const prev = seen.get(key);
            if (prev) prev.last = i;
            else seen.set(key, { url: key, from: String(m?.from ?? ""), last: i });
        }
    });
    return [...seen.values()]
        .sort((a, b) => b.last - a.last)
        .slice(0, Math.max(0, max))
        .map(({ url, from }) => ({ url, from }));
}

// --- Tool-call logging ---

// Key names whose value is a credential, compared whole and case-insensitively:
// "key" is redacted, "keywords" and "memory_key" are not (GEP-115).
const SECRET_KEYS = new Set(["token", "access_token", "refresh_token", "secret", "client_secret",
    "password", "api_key", "apikey", "authorization", "key"]);

// A copy of a tool's args fit for the container log: every value under a
// `headers` object (add_mcp_connector's Authorization, X-API-Key, ...) and every
// credential-named key, at any depth, becomes "[redacted]". The args the tool
// receives are never touched.
export function redactSecrets(value: any): any {
    if (Array.isArray(value)) return value.map(redactSecrets);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
        const name = k.toLowerCase();
        if (SECRET_KEYS.has(name)) out[k] = "[redacted]";
        else if (name === "headers" && v && typeof v === "object" && !Array.isArray(v))
            out[k] = Object.fromEntries(Object.keys(v).map(h => [h, "[redacted]"]));
        else if (name === "headers" && v != null && typeof v !== "object") out[k] = "[redacted]";
        else out[k] = redactSecrets(v);
    }
    return out;
}

export default { extractLinks, conversationLanguage, callNote, wantsVoiceNote, markForwarded, acceptFirstName, normalizePhone,
    publicBaseUrl, localTimeToDate, looksLikeExtractionAttempt,
    documentMark, unreadMark, readFromLine, lineOnceRead, gapMarker, humanGap, CONVERSATION_GAP_MS, gossipConversation,
    isGroupChatId, isPrivateChatId, normalizeMentions, isMentioned, anonymousHandle, isAnonymousHandle, isPlaceholderName,
    cleanWhatsAppText, productLink, urlsIn, toolUrlsOf, productKeys, guardProductLinks, logLinkFix, reminderReceipt, roCount, planReminders, foldReminderText, MAX_REMINDERS_PER_CALL, chattyEnough, CHATTY_WINDOW_MS, CALL_OFFER_EVERY_MS, IMAGE_MARK, ownWords, accountIn, someoneElsesLogin, ownAddressesFrom, sameSubject, sameReminderSubject, refinesReminder, refinedTitle, REFINE_WINDOW_MS, followUpHoldMs, FOLLOW_UP_GAP_MS, plainDashes, dropRepeatedEmoji, addressedToSomeoneElse, onlyALaugh, quotesHim, addressing, overTalking, brakeDecision, openToHim, gateConversation, gateConversationQuoting, oneOnOne, BURST_WINDOW_MS, BURST_REPLIES, BURST_HARD_LIMIT, groupStanding, noFilterBlock, isNewcomer, NEWCOMER_MS, cleanUpAnswer, stripInternalIds, parseToolArgs,
    CALLING_CODES, dominantBy, countryOf, inferRegion, inferLanguage, replyLanguage, secretEquals, basicAuthPassword, inferTimezone, currentTimeString,
    GROUP_LOCATION_DAYS, isTimeZone, canonicalZone, groupZone, groupZoneLapses, groupNowLine, groupLocationInput,
    activeHoursFromHistogram, pickSendHourUTC, computeNextUnpromptedAt,
    UNPROMPTED_COOLDOWN_MS, UNPROMPTED_WINDOW_MS, foldName, addressedNames, unknownAddressedName, withinWindow, UNPROMPTED_WATCH_MESSAGES, UNPROMPTED_WATCH_MS, inUnpromptedCooldown, unpromptedWatchOpen, unpromptedWatchExhausted, parsePushbackVerdict, parseAnnoyedVerdict, countsForHello,
    CONTINUATION_WINDOW_MS, replyGateDecision, answersHisQuestion, reactionOnly, looksReadOnlyTool, ASKED_ONLY_MS, askedOnlyUntil, isAskedOnly,
    BOT_PHONE_DIGITS, BOT_PHONE_DISPLAY, rosterHasBot, groupMembership, removesBot, stripBot, phoneDigits, isParticipant, firstName, shouldGreetGroup, REJOIN_SILENCE_MS,
    CREATOR_NAME, isOutOfCredits, outOfCreditsMessage, OUT_OF_CREDITS_NOTE, dmLimitMessage, dmUnlimited, memoryArgsBrief,
    splitBill, nextOccurrence, htmlToText, parseSince, timeAgo, ARCHIVE_TEXT_MAX, WINDOW_LONG_CHARS, cutMark, dropCutMarks, PICTURE_SENT, dropPictureWords, archivedText, shownText, cutText, windowTexts, formatQuotedContext, formatReaction,
    splitEvenly, computeBalances, settleUp, formatAmount, currencyForRegion, convertBook,
    localParts, isTaskDue, isTaskMissed, CATCHUP_HOURS, normalizeDaysOfWeek, normalizeDaysOfMonth, describeSchedule, postsOnDate, editSkipDates, MAX_SKIP_DATES, weeksBetween, WORKDAYS,
    TASK_KINDS, MAX_POLL_OPTIONS, validateTaskPayload, attributeToScheduler, endsWithCredit, isRelayedPost, stripCredit, groupAnswer, postKey, DUPLICATE_POST_WINDOW_MS, isValidLocalDate, tagMembers, scrubHandles, scrubTagged, untaggedHandles, refreshedRoster,
    parseJsonRpcResponse, mcpServerLabel, hostOf, normalizeHeaders, redactSecrets,
    resourceMetadataUrlFrom, protectedResourceMetadataUrls, authServerMetadataUrls, preRegisteredClient,
    connectorSetupMessage, connectorConnectedMessage, connectorFailedMessage, connectorRemovedMessage,
    devicePairingMessage, computerName, deviceConnectedMessage, deviceCodeCancelledMessage, deviceDisconnectedMessage,
};

