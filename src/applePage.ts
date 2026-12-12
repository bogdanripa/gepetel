// The page where an Apple calendar is signed in (appleCal.ts): Apple ID and an
// app-specific password, typed here and never in a chat. Pure: the text and
// the markup, for the two routes in app.ts.
//
// Short on purpose. The first version explained everything before the form,
// and the first person to open it said nobody would read that much: now it is
// two steps with a button each, and the why is folded away for whoever wants it.

const esc = (s: string) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

/** Where Apple makes the password. Their site falls back to the account's front page if the section moves. */
export const APPLE_ACCOUNT_URL = "https://account.apple.com/account/manage/section/security";
// Apple's own labels, as their site shows them: it follows the phone's language, not the chat's.
const PATH = { en: "Sign-In and Security → App-Specific Passwords → +", ro: "Autentificare și securitate → Parole specifice aplicațiilor → +" };

type Words = {
    title: string; lead: string; make: string; open: string; nameIt: string; bring: string;
    appleId: string; password: string; passwordHint: string; paste: string; submit: string;
    why: string; whyText: string; noOption: string;
    refused: string; notAppPassword: string; missing: string; tryLater: string; tooMany: string;
    expiredTitle: string; expired: string; doneTitle: (label: string) => string; done: string; failedTitle: string; failed: (why: string) => string;
};
const EN: Words = {
    title: "Connect your Apple Calendar",
    lead: "Apple gives you a separate password, just for Gepetel. It takes a minute.",
    make: "Make the password at Apple", open: "Open account.apple.com", nameIt: "Name it “Gepetel” and copy it.",
    bring: "Bring it here",
    appleId: "Apple ID (your iCloud email)", password: "The password from Apple", passwordHint: "abcd-efgh-ijkl-mnop", paste: "Paste",
    submit: "Connect the calendar",
    why: "Why this way? Is it safe?",
    whyText: "Apple offers no other way to connect a calendar to another app. Your real Apple password is never asked for here. The one made for Gepetel is kept encrypted, used only to read and write your calendar, and you can remove it at account.apple.com whenever you like: the access ends there and then.",
    noOption: "No “App-Specific Passwords” at Apple? Turn on two-factor authentication first, on the same page.",
    refused: "Apple did not accept that. Check the Apple ID, and that the password is the one just made for Gepetel — not the one you sign in to Apple with.",
    notAppPassword: "That is not the password Apple makes for an app: it has 16 letters in four groups, like abcd-efgh-ijkl-mnop. Your usual Apple password is not wanted here.",
    missing: "Both fields are needed.",
    tryLater: "Apple's calendar could not be reached just now. Nothing was saved — try again in a minute.",
    tooMany: "Too many tries on this link. Ask Gepetel in WhatsApp to connect the calendar again and you'll get a fresh one.",
    expiredTitle: "This link has expired", expired: "Ask Gepetel in WhatsApp to connect your Apple calendar again and you'll get a fresh one.",
    doneTitle: label => `${label} is connected`, done: "You can close this page and go back to WhatsApp — Gepetel carries on there.",
    failedTitle: "Not connected", failed: why => `Apple accepted the sign-in, but the connection could not be saved (${why}). Nothing was kept. Ask Gepetel in WhatsApp to try again.`,
};
const RO: Words = {
    title: "Conectează-ți calendarul Apple",
    lead: "Apple îți dă o parolă separată, doar pentru Gepetel. Durează un minut.",
    make: "Fă parola la Apple", open: "Deschide account.apple.com", // "Copy" and "paste" as people here say them, and as the phone itself labels them.
    nameIt: "Numește-o „Gepetel” și dă-i copy.",
    bring: "Dă-i paste aici",
    appleId: "Apple ID (emailul de iCloud)", password: "Parola de la Apple", passwordHint: "abcd-efgh-ijkl-mnop", paste: "Paste",
    submit: "Conectează calendarul",
    why: "De ce așa? E sigur?",
    whyText: "Apple nu oferă alt mod de a conecta calendarul la o altă aplicație. Parola ta reală de Apple nu ți se cere niciodată aici. Cea făcută pentru Gepetel e ținută criptat, folosită doar ca să-ți citească și să-ți scrie calendarul, și o poți șterge oricând din account.apple.com: accesul se oprește pe loc.",
    noOption: "Nu vezi „Parole specifice aplicațiilor” la Apple? Activează întâi autentificarea în doi pași, pe aceeași pagină.",
    refused: "Apple n-a acceptat datele. Verifică Apple ID-ul și că parola e cea abia făcută pentru Gepetel — nu cea cu care intri în contul Apple.",
    notAppPassword: "Asta nu e parola pe care o face Apple pentru o aplicație: aceea are 16 litere în patru grupe, ca abcd-efgh-ijkl-mnop. Parola ta obișnuită de Apple nu se cere aici.",
    missing: "E nevoie de ambele câmpuri.",
    tryLater: "Calendarul Apple n-a putut fi contactat acum. Nu s-a salvat nimic — mai încearcă într-un minut.",
    tooMany: "Prea multe încercări pe linkul ăsta. Cere-i lui Gepetel pe WhatsApp să conecteze din nou calendarul și primești unul nou.",
    expiredTitle: "Linkul a expirat", expired: "Cere-i lui Gepetel pe WhatsApp să-ți conecteze din nou calendarul Apple și primești unul nou.",
    doneTitle: label => `${label} e conectat`, done: "Poți închide pagina și te poți întoarce pe WhatsApp — Gepetel continuă de acolo.",
    failedTitle: "Nu s-a conectat", failed: why => `Apple a acceptat autentificarea, dar conexiunea n-a putut fi salvată (${why}). Nu s-a păstrat nimic. Cere-i lui Gepetel pe WhatsApp să mai încerce.`,
};
const isRo = (language: string) => /^romanian$/i.test(String(language || ""));
export const words = (language: string): Words => isRo(language) ? RO : EN;
export type Problem = "refused" | "notAppPassword" | "missing" | "tryLater" | "tooMany";

const shell = (lang: string, title: string, inner: string) => `<!doctype html><html lang="${isRo(lang) ? "ro" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#FBF6EC;color:#2A2620;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{width:100%;max-width:26rem;margin:1rem;padding:1.4rem;background:#fff;border:2.5px solid #2A2620;border-radius:18px;box-shadow:4px 4px 0 #2A2620}
h1{font-size:1.3rem;margin:0 0 .4rem}p{line-height:1.45;margin:.4rem 0}
.step{display:flex;gap:.7rem;margin-top:1.2rem}.n{flex:none;width:1.7rem;height:1.7rem;border-radius:50%;background:#2A2620;color:#fff;font-weight:700;display:flex;align-items:center;justify-content:center}
.step>div{flex:1;min-width:0}.step b.t{display:block;font-size:1.05rem;line-height:1.7rem}
label{display:block;font-weight:600;font-size:.9rem;margin:.7rem 0 .2rem}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem .7rem;border:2px solid #2A2620;border-radius:10px;background:#fff}
.lab{display:flex;align-items:flex-end;justify-content:space-between;gap:.5rem;margin:.7rem 0 .2rem}.lab label{margin:0}
button,.open{display:block;box-sizing:border-box;width:100%;font:inherit;font-weight:700;text-align:center;text-decoration:none;padding:.7rem;border:2.5px solid #2A2620;border-radius:12px;color:#2A2620;cursor:pointer;box-shadow:3px 3px 0 #2A2620}
button{margin-top:1rem;background:#FFD166}.open{margin:.5rem 0;background:#fff}
button.paste{width:auto;margin:0;padding:.15rem .7rem;font-size:.9rem;background:#fff;box-shadow:none;border-width:2px;border-radius:999px}
.err{background:#FDECEA;border:2px solid #B3261E;border-radius:10px;padding:.6rem .7rem;margin:.9rem 0 0}.small{font-size:.85rem;color:#5A544A}
[hidden]{display:none!important}details{margin-top:1.2rem}summary{cursor:pointer;font-size:.85rem;color:#5A544A}</style></head>
<body><div class="card">${inner}</div></body></html>`;

// What the page does by itself: Apple's labels in the phone's language, a Paste
// button where the browser allows one, and the code put into Apple's own shape.
// Nothing here is needed for the form to work.
const SCRIPT = `<script>(function(){var d=document,p=d.getElementById("path"),f=d.getElementById("app_password"),b=d.getElementById("paste"),l=(navigator.language||"").slice(0,2).toLowerCase();
if(p&&p.dataset[l])p.textContent=p.dataset[l];
if(b&&f&&navigator.clipboard&&navigator.clipboard.readText){b.hidden=false;b.addEventListener("click",function(){navigator.clipboard.readText().then(function(t){if(t&&t.trim())f.value=t.trim().slice(0,60);else f.focus()},function(){f.focus()})})}})();</script>`;

/**
 * The form. `appleId` is kept across a failed try; the password never is.
 *
 * The password field is a plain text field on purpose. As a password field,
 * a phone takes the page for a sign-in to gepetel.com: it slides up an offer
 * to fill in whatever it has saved for this site (the first person to try it
 * was offered an unrelated password, and asked "what password?"), and
 * afterwards offers to save Apple's password as Gepetel's. What is typed here
 * is a code Apple has just shown them in the clear, pasted once.
 */
export function formPage(language: string, action: string, problem: Problem | "" = "", appleId = ""): string {
    const w = words(language);
    const path = isRo(language) ? PATH.ro : PATH.en;
    return shell(language, w.title, `<h1>${esc(w.title)}</h1><p>${esc(w.lead)}</p>
${problem ? `<div class="err" role="alert">${esc(w[problem])}</div>` : ""}
${problem === "tooMany" ? "" : `<div class="step"><span class="n">1</span><div><b class="t">${esc(w.make)}</b>
<a class="open" href="${APPLE_ACCOUNT_URL}" target="_blank" rel="noopener">${esc(w.open)}</a>
<p class="small"><span id="path" data-en="${esc(PATH.en)}" data-ro="${esc(PATH.ro)}">${esc(path)}</span><br>${esc(w.nameIt)}</p></div></div>
<div class="step"><span class="n">2</span><div><b class="t">${esc(w.bring)}</b>
<form method="post" action="${esc(action)}" autocomplete="off">
<label for="apple_id">${esc(w.appleId)}</label><input id="apple_id" name="apple_id" type="email" inputmode="email" autocomplete="email" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${esc(appleId)}">
<div class="lab"><label for="app_password">${esc(w.password)}</label><button type="button" class="paste" id="paste" hidden>${esc(w.paste)}</button></div><input id="app_password" name="app_password" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore required placeholder="${esc(w.passwordHint)}">
<button type="submit">${esc(w.submit)}</button></form></div></div>
<details><summary>${esc(w.why)}</summary><p class="small">${esc(w.whyText)}</p><p class="small">${esc(w.noOption)}</p></details>${SCRIPT}`}`);
}
export function messagePage(language: string, ok: boolean, title: string, body: string): string {
    return shell(language, title, `<h1>${ok ? "✅" : "⚠️"} ${esc(title)}</h1><p>${esc(body)}</p>`);
}

export default { words, formPage, messagePage, APPLE_ACCOUNT_URL };
