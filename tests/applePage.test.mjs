// The page where an Apple calendar is signed in (applePage.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import page from "../dist/applePage.js";

test("the form: two steps, a button to Apple, two fields, posted back to the same link", () => {
  const html = page.formPage("English", "/apple/STATE123");
  assert.match(html, /<form method="post" action="\/apple\/STATE123"/);
  assert.match(html, /name="apple_id" type="email"/);
  assert.match(html, /name="app_password" type="text" autocomplete="off"/);
  assert.doesNotMatch(html, /type="password"/, "a password field makes a phone offer whatever it has saved for this site — which is never the one wanted here");
  assert.match(html, /<a class="open" href="https:\/\/account\.apple\.com\/[^"]*" target="_blank" rel="noopener">Open account\.apple\.com<\/a>/);
  assert.match(html, /Sign-In and Security → App-Specific Passwords → \+/);
  assert.match(html, /id="paste" hidden>Paste</, "a Paste button, shown only where the browser can paste");
  assert.match(html, /\[hidden\]\{display:none!important\}/, "and really hidden until then: a button's own display rule would otherwise show it");
  assert.doesNotMatch(html, /class="err"/);
});

test("short: what must be read before the form fits in a few lines; the why is folded away", () => {
  for (const lang of ["English", "Romanian"]) {
    const html = page.formPage(lang, "/apple/S");
    const visible = html.slice(html.indexOf("<h1>"), html.indexOf("<details>")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    assert.ok(visible.split(" ").length <= 60, `${lang}: ${visible.split(" ").length} words before the fold — ${visible}`);
    const folded = html.slice(html.indexOf("<details>"), html.indexOf("</details>"));
    assert.match(folded, /real Apple password is never asked for|reală de Apple nu ți se cere niciodată/);
    assert.match(folded, /kept encrypted|ținută criptat/);
    assert.match(folded, /two-factor authentication|autentificarea în doi pași/);
  }
});

test("in Romanian for someone who writes Romanian — with Apple's labels in the PHONE's language", () => {
  const html = page.formPage("Romanian", "/apple/S");
  assert.match(html, /<html lang="ro">/);
  assert.match(html, /Conectează-ți calendarul Apple/);
  assert.match(html, /Parole specifice aplicațiilor/);
  assert.match(html, /dă-i copy/);
  assert.match(html, /Dă-i paste aici/);
  assert.match(html, /id="paste" hidden>Paste</, "copy and paste stay in English: that is what people say, and what the phone shows");
  assert.match(html, /data-en="Sign-In and Security → App-Specific Passwords → \+"/, "Apple's site follows the phone, not the chat: the page swaps to the labels they will actually see");
  assert.match(html, /navigator\.language/);
});

test("a failed try says why, keeps the Apple ID, and never echoes a password", () => {
  const html = page.formPage("English", "/apple/S", "refused", "ana@example.com");
  assert.match(html, /role="alert">Apple did not accept that/);
  assert.match(html, /value="ana@example\.com"/);
  assert.doesNotMatch(html, /name="app_password"[^>]*value=/);
  assert.match(page.formPage("English", "/apple/S", "notAppPassword"), /not the password Apple makes for an app/);
  assert.match(page.formPage("Romanian", "/apple/S", "tryLater"), /Nu s-a salvat nimic/);
});

test("too many tries: no form left to try with", () => {
  const html = page.formPage("English", "/apple/S", "tooMany");
  assert.match(html, /Too many tries/);
  assert.doesNotMatch(html, /<form/);
});

test("what someone typed can't become markup", () => {
  const html = page.formPage("English", "/apple/S\"><script>x</script>", "refused", "\"><img src=x onerror=1>@x.y");
  assert.doesNotMatch(html, /<script>x<\/script>|<img src=x/);
  assert.match(html, /&quot;&gt;&lt;img/);
  assert.doesNotMatch(page.messagePage("English", false, "<b>t</b>", "<i>b</i>"), /<b>t<\/b>|<i>b<\/i>/);
});

test("the page is not to be indexed, framed or leak its address", () => {
  const html = page.formPage("English", "/apple/S");
  assert.match(html, /name="robots" content="noindex"/);
  assert.match(html, /name="referrer" content="no-referrer"/);
});

test("done, and expired", () => {
  const w = page.words("English");
  assert.match(page.messagePage("English", true, w.doneTitle("Apple Calendar (ana@example.com)"), w.done), /✅ Apple Calendar \(ana@example\.com\) is connected/);
  assert.match(page.messagePage("Romanian", false, page.words("Romanian").expiredTitle, page.words("Romanian").expired), /⚠️ Linkul a expirat/);
});
