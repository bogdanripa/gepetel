// The page where an Apple calendar is signed in (applePage.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import page from "../dist/applePage.js";

test("the form: Apple's own steps, two fields, posted back to the same link", () => {
  const html = page.formPage("English", "/apple/STATE123");
  assert.match(html, /<form method="post" action="\/apple\/STATE123"/);
  assert.match(html, /name="apple_id" type="email"/);
  assert.match(html, /name="app_password" type="text" autocomplete="off"/);
  assert.doesNotMatch(html, /type="password"/, "a password field makes a phone offer whatever it has saved for this site — which is never the one wanted here");
  assert.match(html, /new password, made by Apple just for Gepetel/, "what password? — answered before the steps");
  assert.match(html, /If your phone offers to fill in a saved password, decline/);
  assert.match(html, /two-factor authentication/);
  assert.match(html, /account\.apple\.com/);
  assert.match(html, /Sign-In and Security/);
  assert.match(html, /App-Specific Passwords/);
  assert.match(html, /your real Apple password is never asked for/);
  assert.match(html, /kept encrypted/);
  assert.doesNotMatch(html, /class="err"/);
});

test("in Romanian for someone who writes Romanian", () => {
  const html = page.formPage("Romanian", "/apple/S");
  assert.match(html, /<html lang="ro">/);
  assert.match(html, /Conectează-ți calendarul Apple/);
  assert.match(html, /Parole specifice aplicațiilor/);
  assert.match(html, /parolă nouă, făcută de Apple special pentru Gepetel/);
  assert.match(html, /Dacă telefonul îți propune să completeze o parolă salvată, refuză/);
  assert.match(html, /Sign-In and Security/, "Apple's own English labels are kept beside the Romanian: the site may show either");
});

test("a failed try says why, keeps the Apple ID, and never echoes a password", () => {
  const html = page.formPage("English", "/apple/S", "refused", "ana@example.com");
  assert.match(html, /role="alert">Apple did not accept that/);
  assert.match(html, /value="ana@example\.com"/);
  assert.doesNotMatch(html, /name="app_password"[^>]*value=/);
  assert.match(page.formPage("English", "/apple/S", "notAppPassword"), /does not look like an app-specific password/);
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
