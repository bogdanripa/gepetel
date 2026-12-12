// The page where an Apple calendar is signed in (appleCal.ts): Apple ID and an
// app-specific password, typed here and never in a chat. Pure: the text and
// the markup, for the two routes in app.ts.

const esc = (s: string) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

type Words = {
    title: string; intro: string; steps: string[]; noOption: string; appleId: string; password: string; passwordHint: string; passwordNote: string; submit: string; keeps: string;
    refused: string; notAppPassword: string; missing: string; tryLater: string; tooMany: string;
    expiredTitle: string; expired: string; doneTitle: (label: string) => string; done: string; failedTitle: string; failed: (why: string) => string;
};
const EN: Words = {
    title: "Connect your Apple Calendar",
    intro: "You need a <b>new password, made by Apple just for Gepetel</b> — an “app-specific password”. It is not your Apple password (<b>your real Apple password is never asked for</b> here) and not one you already have saved: you make it now, in your Apple account, in about a minute, and can remove it whenever you like.",
    steps: [
        'Open <a href="https://account.apple.com" target="_blank" rel="noopener">account.apple.com</a> and sign in.',
        "In <b>Sign-In and Security</b>, choose <b>App-Specific Passwords</b>.",
        "Choose <b>Generate an app-specific password</b> (or <b>+</b>), name it “Gepetel”, and copy what Apple shows you (it looks like <code>abcd-efgh-ijkl-mnop</code>). Apple may ask for your account password once more: that is on their site, not here.",
        "Come back to this page and fill in the two fields below.",
    ],
    noOption: "No “App-Specific Passwords” there? The account needs two-factor authentication turned on first (same page).",
    appleId: "Apple ID (the email you sign in to iCloud with)", password: "The password Apple just made for Gepetel", passwordHint: "abcd-efgh-ijkl-mnop",
    passwordNote: "Paste it as Apple showed it. If your phone offers to fill in a saved password, decline: it is not that one.",
    submit: "Connect the calendar",
    keeps: "The password is kept encrypted on Gepetel's server and used only to read and write your calendar. Removing it at account.apple.com, or telling Gepetel to disconnect the calendar, ends the access.",
    refused: "Apple did not accept that. Check the Apple ID, and that the password is the app-specific one you just generated — not the password you sign in to Apple with.",
    notAppPassword: "That does not look like an app-specific password. It is 16 letters in four groups, like abcd-efgh-ijkl-mnop, made at account.apple.com — not your usual Apple password.",
    missing: "Both fields are needed.",
    tryLater: "Apple's calendar could not be reached just now. Nothing was saved — try again in a minute.",
    tooMany: "Too many tries on this link. Ask Gepetel in WhatsApp to connect the calendar again and you'll get a fresh one.",
    expiredTitle: "This link has expired", expired: "Ask Gepetel in WhatsApp to connect your Apple calendar again and you'll get a fresh one.",
    doneTitle: label => `${label} is connected`, done: "You can close this page and go back to WhatsApp — Gepetel carries on there.",
    failedTitle: "Not connected", failed: why => `Apple accepted the sign-in, but the connection could not be saved (${why}). Nothing was kept. Ask Gepetel in WhatsApp to try again.`,
};
const RO: Words = {
    title: "Conectează-ți calendarul Apple",
    intro: "Ai nevoie de o <b>parolă nouă, făcută de Apple special pentru Gepetel</b> — o „parolă specifică aplicației”. Nu e parola ta de Apple (<b>parola ta reală de Apple nu ți se cere niciodată</b> aici) și nu e una pe care o ai deja salvată: o faci acum, în contul tău Apple, cam într-un minut, și o poți șterge oricând.",
    steps: [
        'Deschide <a href="https://account.apple.com" target="_blank" rel="noopener">account.apple.com</a> și autentifică-te.',
        "La <b>Autentificare și securitate</b> (Sign-In and Security), alege <b>Parole specifice aplicațiilor</b> (App-Specific Passwords).",
        "Alege <b>Generează o parolă specifică aplicației</b> (sau <b>+</b>), numește-o „Gepetel” și copiază ce îți arată Apple (arată ca <code>abcd-efgh-ijkl-mnop</code>). Apple îți poate cere încă o dată parola contului: e pe site-ul lor, nu aici.",
        "Întoarce-te pe pagina asta și completează cele două câmpuri de mai jos.",
    ],
    noOption: "Nu vezi „Parole specifice aplicațiilor” acolo? Contul are nevoie mai întâi de autentificarea în doi pași, care se activează pe aceeași pagină.",
    appleId: "Apple ID (emailul cu care intri în iCloud)", password: "Parola pe care tocmai a făcut-o Apple pentru Gepetel", passwordHint: "abcd-efgh-ijkl-mnop",
    passwordNote: "Lipește-o așa cum ți-a arătat-o Apple. Dacă telefonul îți propune să completeze o parolă salvată, refuză: nu e aceea.",
    submit: "Conectează calendarul",
    keeps: "Parola e ținută criptat pe serverul lui Gepetel și folosită doar ca să-ți citească și să-ți scrie calendarul. Dacă o ștergi din account.apple.com sau îi spui lui Gepetel să deconecteze calendarul, accesul se oprește.",
    refused: "Apple n-a acceptat datele. Verifică Apple ID-ul și că parola e cea specifică aplicației, abia generată — nu parola cu care intri în contul Apple.",
    notAppPassword: "Asta nu arată a parolă specifică aplicației. Are 16 litere în patru grupe, ca abcd-efgh-ijkl-mnop, și se face la account.apple.com — nu e parola ta obișnuită de Apple.",
    missing: "E nevoie de ambele câmpuri.",
    tryLater: "Calendarul Apple n-a putut fi contactat acum. Nu s-a salvat nimic — mai încearcă într-un minut.",
    tooMany: "Prea multe încercări pe linkul ăsta. Cere-i lui Gepetel pe WhatsApp să conecteze din nou calendarul și primești unul nou.",
    expiredTitle: "Linkul a expirat", expired: "Cere-i lui Gepetel pe WhatsApp să-ți conecteze din nou calendarul Apple și primești unul nou.",
    doneTitle: label => `${label} e conectat`, done: "Poți închide pagina și te poți întoarce pe WhatsApp — Gepetel continuă de acolo.",
    failedTitle: "Nu s-a conectat", failed: why => `Apple a acceptat autentificarea, dar conexiunea n-a putut fi salvată (${why}). Nu s-a păstrat nimic. Cere-i lui Gepetel pe WhatsApp să mai încerce.`,
};
export const words = (language: string): Words => /^romanian$/i.test(String(language || "")) ? RO : EN;
export type Problem = "refused" | "notAppPassword" | "missing" | "tryLater" | "tooMany";

const shell = (lang: string, title: string, inner: string) => `<!doctype html><html lang="${/^romanian$/i.test(lang) ? "ro" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#FBF6EC;color:#2A2620;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{max-width:30rem;margin:1rem;padding:1.6rem;background:#fff;border:2.5px solid #2A2620;border-radius:18px;box-shadow:4px 4px 0 #2A2620}
h1{font-size:1.3rem;margin:0 0 .6rem}p,li{line-height:1.5}p{margin:.5rem 0}ol{padding-left:1.2rem;margin:.6rem 0}li{margin:.3rem 0}
label{display:block;font-weight:600;margin:.9rem 0 .25rem}input{width:100%;box-sizing:border-box;font:inherit;padding:.6rem .7rem;border:2px solid #2A2620;border-radius:10px;background:#fff}
button{margin-top:1.1rem;width:100%;font:inherit;font-weight:700;padding:.7rem;border:2.5px solid #2A2620;border-radius:12px;background:#FFD166;color:#2A2620;cursor:pointer;box-shadow:3px 3px 0 #2A2620}
.err{background:#FDECEA;border:2px solid #B3261E;border-radius:10px;padding:.6rem .7rem;margin:.8rem 0}.small{font-size:.85rem;color:#5A544A}.code{font-family:ui-monospace,Menlo,monospace;letter-spacing:.03em}.note{margin:.3rem 0 0}code{background:#F3EEE2;padding:.05rem .3rem;border-radius:5px}a{color:#1B5E9B}</style></head>
<body><div class="card">${inner}</div></body></html>`;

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
    return shell(language, w.title, `<h1>${esc(w.title)}</h1><p>${w.intro}</p><ol>${w.steps.map(s => `<li>${s}</li>`).join("")}</ol><p class="small">${esc(w.noOption)}</p>
${problem ? `<div class="err" role="alert">${esc(w[problem])}</div>` : ""}
${problem === "tooMany" ? "" : `<form method="post" action="${esc(action)}" autocomplete="off">
<label for="apple_id">${esc(w.appleId)}</label><input id="apple_id" name="apple_id" type="email" inputmode="email" autocomplete="email" autocapitalize="none" autocorrect="off" spellcheck="false" required value="${esc(appleId)}">
<label for="app_password">${esc(w.password)}</label><input id="app_password" class="code" name="app_password" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true" data-bwignore required placeholder="${esc(w.passwordHint)}">
<p class="small note">${esc(w.passwordNote)}</p>
<button type="submit">${esc(w.submit)}</button></form>`}
<p class="small">${esc(w.keeps)}</p>`);
}
export function messagePage(language: string, ok: boolean, title: string, body: string): string {
    return shell(language, title, `<h1>${ok ? "✅" : "⚠️"} ${esc(title)}</h1><p>${esc(body)}</p>`);
}

export default { words, formPage, messagePage };
