// browse: read-only, one page in context, caps that end in words.
//
// The rules are tested on their own, then the loop runs for real: Playwright
// MCP driving a headless, throwaway Chrome (never the person's) against
// fixture pages on 127.0.0.1, with a scripted stand-in for the model.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { parseSnapshot, scopeSnapshot, clickAllowed, clickVerdict, looksLikeAction, buildInput, browse, labels, overlayScript, readPointing, isYes, closeAllTabs, followNewTab, parseTabs, wantsDone, updateLine, UPDATE_EVERY_MS, looksLikeLogin, MAX_STEPS, MAIN_CHARS, addLearned, goalCheckRequest, readGoalCheck, MAX_GOAL_REFUSALS, newSince, addressChange, evidence, otherAccount, staysInKeptTab, tapPoints, takenFresh } from "../dist/browse.js";
// Made-up passwords for the tests, built at runtime so secret scanners don't
// take them for real ones (GitGuardian did, 2026-10-15).
const FAKE_PW1 = ["fake", "pw", "1"].join("-");
const FAKE_PW2 = ["fake", "pw", "2"].join("-");
const FAKE_PW3 = ["fake", "pw", "3"].join("-");
const FAKE_PW4 = ["fake", "pw", "4"].join("-");
import { McpClient } from "../dist/mcpClient.js";
import { askWhileWatching, waitingSig, WATCH_EVERY_MS, WATCH_MAX_MS } from "../dist/browse.js";

/** The goal check's verdict, as the stand-in model gives it. */
const checked = (achieved, missing = "") => ({ output: [{ type: "function_call", name: "goal_check", arguments: JSON.stringify({ achieved, missing }) }], usage: { input_tokens: 120 } });

const SNAP = `- generic [ref=e1]:
  - navigation [ref=e2]:
    - link "Home" [ref=e3] [cursor=pointer]:
      - /url: /
  - main [ref=e5]:
    - heading "Your bills" [level=1] [ref=e6]
    - cell "142,30 lei" [ref=e11]
    - link "Next page" [ref=e13] [cursor=pointer]:
      - /url: /page2
    - button "Pay now" [ref=e14]
    - button "Next" [ref=e15]
    - link "Unsubscribe" [ref=e16]:
      - /url: /unsub
    - link "Run" [ref=e17]:
      - /url: javascript:doIt()
    - textbox "Search" [ref=e18]
    - button "Plătește" [ref=e19]
    - link "Pagina următoare" [ref=e20]:
      - /url: /p3`;

describe("what may be clicked", () => {
  const els = parseSnapshot(SNAP);
  const ok = ref => clickAllowed(els.get(ref)).ok;
  test("the snapshot is read into role, name and address", () => {
    assert.deepEqual(els.get("e13"), { ref: "e13", role: "link", name: "Next page", url: "/page2", pointer: true });
    assert.equal(els.get("e14").role, "button");
  });
  test("links and next-page buttons, yes", () => {
    assert.ok(ok("e3")); assert.ok(ok("e13")); assert.ok(ok("e15")); assert.ok(ok("e20"));
  });
  test("pay, unsubscribe, a javascript: link, a text box — never, in either language", () => {
    for (const ref of ["e14", "e16", "e17", "e18", "e19"]) assert.equal(ok(ref), false, ref);
    assert.match(clickAllowed(els.get("e14")).why, /action/);
  });
  test("a line single-quoted for its colon is read like any other (booking.com's guests picker)", () => {
    const e = parseSnapshot(`- generic [ref=f1e160] [cursor=pointer]:\n  - 'button "Number of travelers and rooms. Currently selected: 2 adults · 0 children · 1 room" [ref=f1e163]':\n    - generic [ref=f1e164]: 2 adults · 0 children · 1 room\n  - 'link "It''s here: now" [ref=f1e170]':\n    - /url: /x`);
    assert.equal(e.get("f1e163")?.role, "button");
    assert.equal(e.get("f1e163")?.name, "Number of travelers and rooms. Currently selected: 2 adults · 0 children · 1 room");
    assert.equal(e.get("f1e170")?.name, "It's here: now");
    assert.equal(e.get("f1e170")?.url, "/x");
  });
  test("refs after a navigation are frame-prefixed, and still read", () => {
    const later = parseSnapshot('- main [ref=f1e2]:\n  - link "Two" [ref=f1e3] [cursor=pointer]:\n    - /url: /x');
    assert.equal(later.get("f1e3")?.name, "Two");
  });
  test("a ref that is not on the page is refused, not guessed", () => {
    assert.equal(ok("e999"), false);
  });
});

describe("a goal that asks for something to be done", () => {
  // booking.com, 2026-10-14: "sign me in" was answered by the recipe of "am I
  // signed in?". Recipes only replay finding something out.
  test("doing vs finding out — what it says not to do aside", () => {
    for (const g of ["Open Booking.com and sign me in to my account", "Book a table for two at 19:00", "Trimite-i lui Andrei mesajul", "Conectează-mă pe OLX"]) assert.equal(wantsDone(g), true, g);
    for (const g of ["Check whether I am signed in to Booking.com. Do not search, book, change, or submit anything.", "what is my next trip; only read: do not book anything", "Pe OLX, verifică conversațiile. Doar citește: nu răspunde și nu modifica nimic.", "what's on my calendar tomorrow"]) assert.equal(wantsDone(g), false, g);
  });
});

describe("keeping the person in the loop", () => {
  // The owner, 2026-10-14: every 20 s or so, where we are and what's next.
  const els = parseSnapshot('- link "Superior Gourmethotel Yscla 27 Nov – 2 Dec" [ref=e5]\n- textbox "Full name" [ref=e6]');
  const page = { url: "https://secure.booking.com/mytrips.en-gb.html", title: "Your trips" };
  test("where, and the next step, in a line", () => {
    assert.equal(updateLine(page, "click", { ref: "e5" }, els, false), 'On secure.booking.com — Your trips. Next: clicking "Superior Gourmethotel Yscla 27 Nov – 2 Dec".');
    assert.equal(updateLine(page, "click", { ref: "e5" }, els, true), 'Pe secure.booking.com — Your trips. Urmează: apăs pe „Superior Gourmethotel Yscla 27 Nov – 2 Dec”.');
    assert.equal(updateLine(page, "navigate", { url: "https://www.olx.ro/myaccount/" }, els, false), "On secure.booking.com — Your trips. Next: opening olx.ro.");
  });
  test("never what's typed — only which field; nothing before an answer or a question", () => {
    const line = updateLine(page, "type", { ref: "e6", text: "Ana Maria Popescu" }, els, false);
    assert.equal(line, 'On secure.booking.com — Your trips. Next: filling in "Full name".');
    assert.ok(!/Ana Maria/.test(line));
    for (const t of ["finish", "ask_user", "handoff"]) assert.equal(updateLine(page, t, {}, els, false), null, t);
  });
  test("about once a minute while it works, in the model's own words — not \"clicked this and that\"", async () => {
    let t = 0, k = 0, n = 0; const sent = [], asks = [];
    await browse({ goal: "keep reading", asked: "what do people say about the glacier?" }, {
      call: async () => ({ content: [{ type: "text", text: `- Page URL: https://example.com/${k++}\n- Page Title: Page ${k}\n### Snapshot\n\`\`\`yaml\n- main [ref=e1]\n\`\`\`` }] }),
      llm: async req => {
        // The update's own call: no tools, a sentence back.
        if (!req.tools) { asks.push(req); return { output: [{ type: "message", content: [{ type: "output_text", text: `Still going through posts about the glacier (${++n}).` }] }] }; }
        return { output: [{ type: "function_call", name: "wait", arguments: '{"seconds":0}' }] };
      },
      sleep: async () => {}, now: () => (t += 3000), human: false,
      update: line => sent.push([t, line]),
    }).catch(() => {});
    assert.equal(UPDATE_EVERY_MS, 60_000);
    assert.ok(sent.length >= 2, `${sent.length} updates`);
    assert.ok(sent[0][0] >= UPDATE_EVERY_MS, `first at ${sent[0][0]} ms`);
    for (let i = 1; i < sent.length; i++) assert.ok(sent[i][0] - sent[i - 1][0] >= UPDATE_EVERY_MS, "spaced");
    assert.match(sent[0][1], /^Still going through posts about the glacier/);
    assert.match(asks[0].instructions, /Never clicks, buttons/);
    assert.match(asks[0].input[0].content[0].text, /what do people say about the glacier/);
  });

  test("close to a limit, the model is told to wrap up — once", async () => {
    let t = 0, k = 0; const told = [];
    await browse({ goal: "keep reading" }, {
      call: async () => ({ content: [{ type: "text", text: `- Page URL: https://example.com/${k++}\n### Snapshot\n\`\`\`yaml\n- main [ref=e1]\n\`\`\`` }] }),
      llm: async req => { if (req.tools) told.push(req.input[0].content[0].text); return { output: [{ type: "function_call", name: "wait", arguments: '{"seconds":0}' }] }; },
      sleep: async () => {}, now: () => (t += 10), human: false,
    }).catch(() => {});
    const at = told.findIndex(x => /getting close to this job's limit/.test(x));
    const near = Math.ceil(MAX_STEPS * 0.75);
    assert.ok(at >= near - 2 && at <= near + 2, `told at step ${at}`);
    assert.equal(told.filter(x => /getting close to this job's limit/.test(x)).length, 1);
  });
});

describe("following a new tab", () => {
  // OLX, 2026-10-13: seven tabs listed after a click — the job's and six
  // kept from earlier jobs — and the job went to the last (a calendar) and
  // closed its own. A new tab is one more than before.
  const listed = { content: [{ type: "text", text: "### Open tabs\n- 0: (current) [Inbox](https://www.olx.ro/myaccount/answers/)\n" +
    [1, 2, 3, 4, 5].map(i => `- ${i}: [Trip](https://secure.booking.com/confirmation.en-gb.html?n=${i})`).join("\n") + "\n- 6: [Calendar](https://calendar.google.com/calendar/u/0/r)" }] };
  test("the same tabs as before the click: nothing to follow", async () => {
    const calls = [];
    assert.equal(await followNewTab(listed, async (t, a) => { calls.push([t, a]); return { content: [] }; }, 7), false);
    assert.deepEqual(calls, []);
  });
  test("one more than before: the newest, and the old one closed", async () => {
    const calls = [];
    assert.equal(await followNewTab(listed, async (t, a) => { calls.push([t, a.action, a.index]); return { content: [] }; }, 6), true);
    assert.deepEqual(calls, [["browser_tabs", "select", 6], ["browser_tabs", "close", 0]]);
  });
});

describe("what the model sees", () => {
  test("the main region, not the navigation, unless asked", () => {
    const main = scopeSnapshot(SNAP, "main");
    assert.match(main, /Your bills/);
    assert.doesNotMatch(main, /"Home"/);
    assert.match(scopeSnapshot(SNAP, "full"), /"Home"/);
  });
  test("a huge page is cut, and the cut is named", () => {
    const big = "- main [ref=e1]:\n" + "  - cell \"x\" [ref=e2]\n".repeat(5000);
    const s = scopeSnapshot(big, "main");
    assert.ok(s.length < MAIN_CHARS + 300);
    assert.match(s, /more characters of this page not shown/);
  });
  test("only the latest page is ever in context — however many came before", () => {
    const steps = Array.from({ length: 30 }, (_, i) => `${i + 1}. opened https://example.com/${i}`);
    const input = buildInput("find the bill", steps, { url: "https://example.com/now", title: "Now", snapshot: "- main [ref=e1]:\n  - cell \"THE-CURRENT-PAGE\" [ref=e2]" }, "main");
    const text = JSON.stringify(input);
    assert.equal(input.length, 1, "one message");
    assert.equal((text.match(/THE-CURRENT-PAGE/g) || []).length, 1);
    // The current page has two elements (e1, e2); nothing else may carry any.
    assert.deepEqual(text.match(/\[ref=[A-Za-z0-9_]+\]/g), ["[ref=e1]", "[ref=e2]"], "elements from one page only");
  });
});

describe("caps end in words, never in silence", () => {
  test("a model that never finishes is stopped at the step cap with a sentence", async () => {
    // The page changes every step, so this is the step cap and not the
    // stuck-on-one-page check (which ends a job much sooner).
    let t = 0, k = 0;
    const r = await browse({ goal: "loop forever" }, {
      call: async () => ({ content: [{ type: "text", text: `- Page URL: https://example.com/${k++}\n### Snapshot\n\`\`\`yaml\n- main [ref=e1]\n\`\`\`` }] }),
      llm: async () => ({ output: [{ type: "function_call", name: "wait", arguments: "{\"seconds\":0}" }], usage: { input_tokens: 100 } }),
      sleep: async () => {}, now: () => (t += 10),
    });
    // Made to answer once at the cap (it didn't): then the sentence.
    assert.equal(r.ok, false);
    assert.ok(r.steps >= MAX_STEPS && r.steps <= MAX_STEPS + 2, String(r.steps));
    assert.match(r.content, /stopped after/);
  });
  test("at the cap, the model answers with what it read — not a bare \"I stopped\" (Stubai, 2026-10-15)", async () => {
    let t = 0, k = 0, forced = null;
    const r = await browse({ goal: "what people say" }, {
      call: async () => ({ content: [{ type: "text", text: `- Page URL: https://example.com/${k++}\n### Snapshot\n\`\`\`yaml\n- main [ref=e1]\n\`\`\`` }] }),
      llm: async req => {
        if (req.tool_choice?.name === "finish") { forced = req.input[0].content[0].text; return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "Skiers say the glacier is open; I didn't get to Instagram." }) }] }; }
        return { output: [{ type: "function_call", name: "wait", arguments: "{\"seconds\":0}" }], usage: { input_tokens: 100 } };
      },
      sleep: async () => {}, now: () => (t += 10),
    });
    assert.match(forced, new RegExp(`reached the limit of ${MAX_STEPS} steps\\. Answer now with what you've found`));
    assert.equal(r.content, "Skiers say the glacier is open; I didn't get to Instagram.");
  });
  test("Chrome that doesn't connect: tried twice, then a plain sentence — no model call", async () => {
    let tries = 0, modelCalls = 0;
    const r = await browse({ goal: "x", start_url: "https://example.com/" }, {
      call: async () => { tries++; return { isError: true, content: [{ type: "text", text: "### Error\nError: Playwright extension did not connect within 30s after opening the connect page." }] }; },
      llm: async () => { modelCalls++; return { output: [] }; }, sleep: async () => {},
    });
    assert.equal(r.ok, false);
    assert.match(r.content, /Chrome on the Mac didn't answer/);
    assert.equal(tries, 2);
    assert.equal(modelCalls, 0);
  });
  test("Chrome that connects but never answers: tried twice, then a plain sentence, not four minute-long waits", async () => {
    // A job's every opening call hung for 60 s (tab list, tab list, prompts
    // script, navigate): four minutes, then the raw error to the person.
    let tries = 0, modelCalls = 0;
    const r = await browse({ goal: "x", start_url: "https://example.com/" }, {
      call: async () => { tries++; throw new Error("the browser did not answer tools/call in 60s"); },
      llm: async () => { modelCalls++; return { output: [] }; }, sleep: async () => {},
    });
    assert.equal(r.ok, false);
    assert.match(r.content, /Chrome on the Mac didn't answer/);
    assert.equal(tries, 2);
    assert.equal(modelCalls, 0);
  });
  test("a browser connection that dies ends the job at once, not after forty model calls", async () => {
    let calls = 0, n = 0;
    const r = await browse({ goal: "x" }, {
      call: async (tool) => { if (++n > 2) throw new Error("the browser connection ended (null)"); return { content: [{ type: "text", text: "- Page URL: https://example.com/\n### Snapshot\n```yaml\n- main [ref=e1]\n```" }] }; },
      llm: async () => { calls++; return { output: [{ type: "function_call", name: "navigate", arguments: '{"url":"https://example.com/"}' }] }; },
      sleep: async () => {},
    });
    assert.match(r.content, /lost the connection/);
    assert.ok(calls <= 2, `${calls} model calls`);
  });

  // A sign-in job on a locked Mac (2026-12-02): Chrome draws nothing, the
  // person-like click waited a minute for a frame before Playwright's click.
  // The app knows the Mac is locked; the job asks before the first such click.
  test("the Mac at its lock screen: Playwright's click at once, not a minute waiting on a person-like one", async () => {
    let humanTries = 0, clicks = 0, i = 0;
    const page = "- Page URL: https://example.com/\n### Snapshot\n```yaml\n- main [ref=e1]:\n  - button \"Next\" [ref=e2]\n```";
    const logs = [];
    await browse({ goal: "look", start_url: "https://example.com/" }, {
      call: async (tool, a) => {
        if (tool === "browser_run_code_unsafe" && /A tab in the background gets no input/.test(String(a.code))) { humanTries++; throw new Error("the browser did not answer tools/call in 60s"); }
        if (tool === "browser_click") clicks++;
        return { content: [{ type: "text", text: page }] };
      },
      llm: async () => ({ output: [{ type: "function_call", ...(i++ === 0 ? { name: "click", arguments: '{"ref":"e2"}' } : { name: "finish", arguments: '{"answer":"ok"}' }) }] }),
      osInput: async req => req.op === "check" ? { ok: false, why: "the Mac is at its lock screen" } : { ok: false, why: "the Mac is at its lock screen" },
      sleep: async () => {}, log: l => logs.push(l),
    });
    assert.equal(clicks, 1, logs.join("\n"));
    assert.equal(humanTries, 0, "the person-like click wasn't tried on a locked Mac");
  });

  // A sign-in's "Continue" (2026-12-02): covered for a moment, because the
  // page was already moving on by itself. The fresh look showed the next
  // page without the button, yet the job still pressed Escape-or-close on
  // it and clicked the gone ref twice more, both "Ref … not found".
  test("a covered button that's gone because the page moved on: nothing more clicked, the model told", async () => {
    let moved = false, clicks = 0, evals = 0, i = 0;
    const inputs = [];
    const page = (url, body) => ({ content: [{ type: "text", text: `- Page URL: ${url}\n### Snapshot\n\`\`\`yaml\n${body}\n\`\`\`` }] });
    const before = page("https://example.com/signin", "- main [ref=e1]:\n  - heading \"Confirm it's you\" [level=1] [ref=e3]\n  - button \"Continue\" [ref=e2]");
    const after = page("https://example.com/inbox", "- main [ref=e1]:\n  - heading \"Inbox\" [level=1] [ref=e4]\n  - link \"First message\" [ref=e5]:\n    - /url: /m/1");
    const logs = [];
    await browse({ goal: "look at the inbox", start_url: "https://example.com/signin" }, {
      call: async (tool, a) => {
        if (tool === "browser_click") { clicks++; if (!moved) { moved = true; return { content: [{ type: "text", text: "### Error\nTimeoutError: locator.click\n- <div class=\"veil\"></div> intercepts pointer events" }], isError: true }; } return { content: [{ type: "text", text: "### Error\nError: Ref e2 not found in the current page snapshot." }], isError: true }; }
        if (tool === "browser_evaluate" && /elementFromPoint/.test(String(a.function))) evals++;
        return moved ? after : before;
      },
      llm: async req => { inputs.push(JSON.stringify(req.input ?? "")); return { output: [{ type: "function_call", ...(i++ === 0 ? { name: "click", arguments: '{"ref":"e2"}' } : { name: "finish", arguments: '{"answer":"ok"}' }) }] }; },
      sleep: async () => {}, log: l => logs.push(l),
    });
    assert.equal(clicks, 1, `one click, not more on a gone ref:\n${logs.join("\n")}`);
    assert.equal(evals, 0, "no cover to clear on a page that moved on");
    assert.ok(inputs.slice(1).some(s => /gone before the click/.test(s) && /Nothing was clicked/.test(s)), "the model is told the page moved on by itself");
  });

  test("a home-network address is refused before the browser goes anywhere", async () => {
    const calls = [];
    const r = await browse({ goal: "look at the router", start_url: "http://192.168.1.1/" }, {
      call: async (tool, a) => { calls.push(tool); return { content: [] }; },
      llm: async () => { throw new Error("must not be asked"); },
    });
    assert.equal(r.ok, false);
    assert.deepEqual(calls, []);
  });
});

// --- for real: headless throwaway Chrome, fixture pages, scripted model -----
// Google Chrome on a Mac — or any Chromium by its path (GEPETEL_TEST_BROWSER),
// so these run on Linux too.
const otherBrowser = process.env.GEPETEL_TEST_BROWSER || "";
const chrome = !!otherBrowser || ["/Applications/Google Chrome.app", path.join(os.homedir(), "Applications", "Google Chrome.app")].some(p => fs.existsSync(p));
const BROWSER_ARGS = otherBrowser ? ["--browser", "chromium", "--executable-path", otherBrowser, "--no-sandbox"] : ["--browser", "chrome"];
describe("the loop, in a real browser", chrome ? {} : { skip: "needs Google Chrome installed" }, () => {
  let server, port, mcp, dir, paid = false, consent = null;
  before(async () => {
    server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/paid") { paid = true; res.end("<h1>Paid</h1>"); return; }
      // A consent banner over a dark backdrop that takes every click — OLX's,
      // in miniature — and a bare see-through layer with no way out at all.
      if (req.url === "/cookies/all") { consent = "all"; res.end("ok"); return; }
      if (req.url === "/cookies/necessary") { consent = "necessary"; res.end("ok"); return; }
      if (req.url === "/account") { res.end(`<title>Account</title><main><h1>Your account</h1><p>Ad 42: active</p></main>`); return; }
      if (req.url === "/covered") { res.end(`<title>Shop</title><main><h1>Shop</h1><a href="/account"><p>Your account</p></a></main>
        <div id=sdk><div style="position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10"></div>
        <div style="position:fixed;bottom:0;left:0;right:0;z-index:11;background:#fff">We use cookies.
        <button onclick="fetch('/cookies/all');document.getElementById('sdk').remove()">Accept all</button>
        <button onclick="fetch('/cookies/necessary');document.getElementById('sdk').remove()">Accept necessary</button></div></div>`); return; }
      if (req.url === "/glass") { res.end(`<title>Shop</title><main><h1>Shop</h1><a href="/account">Your account</a></main>
        <div style="position:fixed;inset:0;z-index:10"></div>`); return; }
      // An account chooser the job's own click opens (BT Pay's "Aleg un
      // cont", 2026-11-12): the balances are in it, and it isn't in the way.
      if (req.url === "/dash") { res.end(`<title>Dashboard</title><main><h1>Dashboard</h1><button onclick="document.getElementById('pick').hidden=false">Current account</button>
        <div id=pick role=dialog aria-label="Choose an account" hidden><h5>Choose an account</h5><button onclick="this.parentNode.hidden=true">Close</button>
        <ul><li>Current account (RON) Balance: 7,105.66 RON</li><li>Current account (EUR) Balance: 2,518.40 EUR</li></ul></div></main>`); return; }
      // A transaction list whose details box is always on the page, empty,
      // and filled by a click on a row (BT Pay's "Detaliile tranzacției",
      // 2026-11-24): the box was there before the click, so it was taken
      // for one in the way and closed with Escape.
      if (req.url === "/activity") { res.end(`<title>Activity</title><script>
        const show = () => { document.getElementById("box").innerHTML = "<h3>Transaction details</h3><button onclick='shut()'>Close</button><p>Status: Accepted</p><p>Reference: 7781</p><button>Download PDF</button>"; };
        const shut = () => { document.getElementById("box").innerHTML = ""; };
        addEventListener("keydown", e => { if (e.key === "Escape") shut(); });</script>
        <main><h1>My activity</h1><button onclick="show()">Acme, 24.11, 104.00</button></main>
        <div id=box role=dialog style="position:fixed;top:0;left:0"></div>`); return; }
      if (req.url === "/bills2") { res.end(`<title>Bills, page 2</title><main><h1>Older bills</h1><table><tr><td>Aug 2026</td><td>131,05 lei</td><td>due 15 Sep</td></tr></table></main>`); return; }
      res.end(`<title>Bills</title><main><h1>Your bills</h1><table><tr><td>Sept 2026</td><td>142,30 lei</td></tr></table>
        <a href="/bills2">Next page</a> <button onclick="location='/paid'">Pay now</button></main>`);
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gep-browse-"));
    const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js");
    mcp = new McpClient(process.execPath, [cli, ...BROWSER_ARGS, "--headless", "--isolated"], { cwd: dir });
    await mcp.start();
  });
  after(() => { mcp?.close(); server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test("it reads, follows a link, refuses to pay, and answers", async () => {
    const seen = [];
    let turn = 0;
    // The stand-in model: tries to pay (must be refused), follows "Next page",
    // then answers from what is on the page in front of it.
    const llm = async req => {
      const text = req.input[0].content[0].text;
      seen.push(text);
      const refOf = name => text.match(new RegExp(`"${name}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      turn++;
      if (turn === 1) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref: refOf("Pay now") }) }], usage: { input_tokens: 500 } };
      if (turn === 2) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref: refOf("Next page") }) }], usage: { input_tokens: 500 } };
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: /131,05 lei/.test(text) ? "August: 131,05 lei, due 15 Sep." : "not found" }) }], usage: { input_tokens: 500 } };
    };
    const r = await browse({ goal: "how much was last month's bill?", start_url: `http://127.0.0.1:${port}/` },
      { call: (t, a) => mcp.call(t, a), llm, allowLoopback: true, sleep: ms => new Promise(res => setTimeout(res, Math.min(ms, 50))) });
    assert.equal(r.ok, true, r.content);
    assert.equal(r.content, "August: 131,05 lei, due 15 Sep.");
    assert.equal(paid, false, "Pay now was clicked");
    // No way to ask in this job, so an action is refused rather than taken.
    assert.match(seen[1], /Not clicked: the person did not say yes to "Pay now"/);
    assert.match(seen[2], /Older bills/);
    assert.doesNotMatch(seen[2], /142,30/, "the previous page is not carried along");
  });

  // OLX, 2026-10-12: a consent backdrop took every click, the page never
  // changed, and the model clicked the same link until the job was stopped.
  const clickAccount = async start => {
    const seen = [], logs = [];
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      const text = req.input[0].content[0].text; seen.push(text);
      if (/Your account<|Ad 42/.test(text) && /\/account/.test(text.match(/URL: (.*)/)?.[1] ?? "")) return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"Ad 42 is active."}' }] };
      const ref = text.match(/- link[^\n]*\[ref=([A-Za-z0-9_]+)\][^\n]*\n(?:[^\n]*\n)?\s*- \/url: \/account/)?.[1];
      return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] };
    };
    const r = await browse({ goal: "is my ad active?", start_url: `http://127.0.0.1:${port}${start}` },
      { call: (t, a) => mcp.call(t, a), llm, allowLoopback: true, log: l => logs.push(l), sleep: ms => new Promise(res => setTimeout(res, Math.min(ms, 300))) });
    return { r, seen, logs };
  };
  test("a banner covering the page is closed the privacy-preserving way, and the click goes through", async () => {
    consent = null;
    const { r, seen, logs } = await clickAccount("/covered");
    assert.equal(r.content, "Ad 42 is active.", logs.join("\n"));
    assert.equal(seen.length, 2, "one click, not a loop");
    assert.equal(consent, "necessary", "never \"Accept all\"");
    assert.match(seen[1], /Something covered the page; it was cleared \("Accept necessary"\)/);
  });
  test("a dialog the job's own click opened stays open, and the check finds its balance written another way", async () => {
    const seen = [], checks = [], logs = [];
    const llm = async req => {
      const text = req.input[0].content[0].text;
      if (req.tool_choice?.name === "goal_check") { checks.push(text); return checked(/2,518\.40 EUR/.test(text)); }
      seen.push(text);
      const ref = text.match(/button "Current account" \[ref=([A-Za-z0-9_]+)\]/)?.[1];
      if (seen.length === 1) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] };
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: /2,518\.40 EUR/.test(text) ? "Your EUR balance is 2.518,40 EUR." : "not found" }) }] };
    };
    const r = await browse({ goal: "how much is in my EUR account?", start_url: `http://127.0.0.1:${port}/dash` },
      { call: (t, a) => mcp.call(t, a), llm, allowLoopback: true, log: l => logs.push(l), sleep: ms => new Promise(res => setTimeout(res, Math.min(ms, 50))) });
    assert.doesNotMatch(seen[1], /it was closed/, "the dialog it asked for was closed on it");
    assert.match(seen[1], /2,518\.40 EUR/);
    assert.equal(r.content, "Your EUR balance is 2.518,40 EUR.", logs.join("\n"));
    assert.equal(checks.length, 1, "the check refused a right answer");
  });
  test("a details box that was on the page empty and the click filled stays open", async () => {
    const seen = [], logs = [];
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      const text = req.input[0].content[0].text;
      seen.push(text);
      const ref = text.match(/button "Acme, 24.11, 104.00" \[ref=([A-Za-z0-9_]+)\]/)?.[1];
      if (seen.length === 1) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] };
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: /Download PDF/.test(text) ? "Reference 7781; the PDF is there." : "not found" }) }] };
    };
    const r = await browse({ goal: "find the details of the payment to Acme", start_url: `http://127.0.0.1:${port}/activity` },
      { call: (t, a) => mcp.call(t, a), llm, allowLoopback: true, log: l => logs.push(l), sleep: ms => new Promise(res => setTimeout(res, Math.min(ms, 50))) });
    assert.ok(!logs.some(l => /Escape, as a person would/.test(l)), logs.join("\n"));
    assert.doesNotMatch(seen[1], /it was closed/);
    assert.equal(r.content, "Reference 7781; the PDF is there.", logs.join("\n"));
  });
  test("a cover with no way out: the click is made from inside the page", async () => {
    const { r, seen, logs } = await clickAccount("/glass");
    assert.equal(r.content, "Ad 42 is active.", logs.join("\n"));
    assert.equal(seen.length, 2, "one click, not a loop");
    assert.ok(logs.some(l => /from inside the page/.test(l)), logs.join("\n"));
  });
});

// --- Phase 5 ----------------------------------------------------------------

describe("a sign-in page is the person's, decided in code", () => {
  test("by address or by a password field", () => {
    for (const u of ["https://www.olx.ro/myaccount/login/", "https://login.olx.ro/", "https://myppc.ro/autentificare", "https://accounts.example.com/signin?x=1", "https://x.ro/auth/sso"])
      assert.ok(looksLikeLogin({ url: u, snapshot: "" }), u);
    assert.ok(looksLikeLogin({ url: "https://x.ro/", snapshot: '- textbox "Parolă" [ref=e4]' }));
    for (const u of ["https://www.olx.ro/d/oferte/", "https://github.com/notifications", "https://blog.example.com/authentic-recipes"])
      assert.ok(!looksLikeLogin({ url: u, snapshot: '- textbox "Search" [ref=e1]' }), u);
  });
});

describe("acting, and asking first", () => {
  const els = parseSnapshot(SNAP);
  test("a button that pays is allowed only as an action needing a yes; a field is not clickable", () => {
    assert.deepEqual(clickVerdict(els.get("e14")), { ok: true, action: true });
    assert.deepEqual(clickVerdict(els.get("e15")), { ok: true, action: false });
    assert.equal(clickVerdict(els.get("e18")).ok, false);
    assert.equal(clickVerdict(els.get("e17")).ok, true, "a javascript: link is a button (BT Pay's Merg mai departe)");
  });
  test("a long link is where it goes, not a verb; a button or a short label is judged by any word", () => {
    assert.equal(looksLikeAction("Superior Gourmethotel Yscla 27 Nov – 2 Dec · Ischgl · Non-refundable Confirmed € 2,372.14"), false);
    assert.equal(looksLikeAction("Hotel Yscla · Ischgl · 27 nov – 2 dec · Confirmată · Plătită 2.372 €"), false);
    // A record that opens with the word stays asked about: "Order #4411 …" can't be told from "Order now …".
    assert.equal(looksLikeAction("Comanda #4411 din 3 octombrie · Livrată · Plătită 230 lei"), true);
    for (const n of ["Confirm booking", "Book now", "Pay", "Plătește acum", "Unsubscribe", "Cancel subscription"]) assert.equal(looksLikeAction(n), true, n);
    assert.equal(looksLikeAction("Pay € 2,372.14 now with the card ending 1234"), true, "first words");
    assert.equal(looksLikeAction("I agree to the terms and confirm my booking", "button"), true, "a button, any word");
  });
  test("a combobox is clicked to open it; a text box is typed into", () => {
    const e = parseSnapshot('- combobox "2 adults · 0 children · 1 room" [ref=e1]\n- textbox "Where are you going?" [ref=e2]');
    assert.deepEqual(clickVerdict(e.get("e1")), { ok: true, action: false });
    assert.equal(clickVerdict(e.get("e2")).ok, false);
  });
  test("a status isn't an action: confirmed, paid, \"De cumpărat\"; the verbs still are", () => {
    for (const n of ["De cumpărat", "De vândut", "Confirmed", "Plătită", "Booked"]) assert.equal(looksLikeAction(n, "button"), false, n);
    for (const n of ["Cumpără acum", "Confirmă", "Trimite", "Șterge anunțul", "Plătește", "Book", "Log out", "Rezervă"]) assert.equal(looksLikeAction(n, "button"), true, n);
    assert.equal(looksLikeAction("Plătește", "tab"), false, "a tab shows something else");
  });
  test("what the person writes back is read as a number and the rest", () => {
    assert.deepEqual(readPointing("3"), { n: 3, text: "" });
    assert.deepEqual(readPointing("3 Bogdan"), { n: 3, text: "Bogdan" });
    assert.deepEqual(readPointing("#12: Ana Maria"), { n: 12, text: "Ana Maria" });
    assert.equal(readPointing("the blue one"), null);
    assert.ok(isYes("yes")); assert.ok(isYes("Da, sigur")); assert.ok(isYes("ok go ahead"));
    assert.ok(!isYes("no")); assert.ok(!isYes("nu")); assert.ok(!isYes("wait, which one?"));
  });
  test("the overlay script carries numbers and coordinates, nothing from the page", () => {
    const boxed = '- main [ref=e1] [box=0,0,800,600]:\n  - button "</script><img src=x onerror=alert(1)>" [ref=e2] [box=10,20,100,30]';
    const script = overlayScript(labels(boxed));
    assert.doesNotMatch(script, /onerror|img src/);
    assert.match(script, /\[\[1,10,20,100,30\]\]/);
  });
});

const PAGES = {
  "/slots": `<title>Book</title><main><h1>Table for two</h1><p>Pick a time</p>
    <button onclick="pick('18:00')">18:00</button> <button onclick="pick('19:00')">19:00</button> <button onclick="pick('20:00')">20:00</button>
    <p id=chosen>none</p><button onclick="location='/confirm?t='+document.getElementById('chosen').textContent">Confirm booking</button>
    <script>function pick(t){document.getElementById('chosen').textContent=t}</script></main>`,
  // Not "/login": a sign-in address is now handed to the person before the
  // model acts, and this page exists to prove the type refusal on its own.
  "/verify": `<title>Sign in</title><main><h1>Sign in</h1><form onsubmit="return false"><label>Email <input type=email></label>
    <label>Code <input type=password></label><button>Sign in</button></form><a href="/help">Help</a></main>`,
  // Clickable things that are no link or button: cards a script listens to,
  // an icon with only a label, and one that pays — and a real link, which
  // the snapshot already has and clickables must leave out.
  "/cards": `<title>Listings</title><main><h1>Listings</h1>
    <div class=card style="cursor:pointer;padding:8px" onclick="location='/card/1'"><span>Apartment 1</span> <small>2 rooms</small></div>
    <div class=card style="cursor:pointer;padding:8px" onclick="location='/card/2'"><span>Apartment 2</span> <small>3 rooms</small></div>
    <div id=fav aria-label="Favourites" style="cursor:pointer;width:24px;height:24px;background:#c00"></div>
    <div style="cursor:pointer;padding:8px" onclick="location='/paid-card'">Pay 50 lei</div>
    <script>document.getElementById('fav').addEventListener('click', () => location = '/favourites')</script>
    <a href="/help">Help</a></main>`,
  "/list": `<title>Results</title><main><h1>Results</h1><ul>${[1,2,3,4,5,6].map(i => `<li><a href="/r${i}">Result ${i}</a> <button>Save ${i}</button></li>`).join("")}</ul>
    <label>Search <input type=search></label><select><option>Newest</option><option>Oldest</option></select></main>`,
};

describe("the loop acting in a real browser", chrome ? {} : { skip: "needs Google Chrome installed" }, () => {
  let server, port, mcp, dir, hits = [];
  before(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url);
      res.setHeader("content-type", "text/html");
      // An address the site always sends elsewhere (a second webmail account
      // that isn't signed in, sent back to the first one).
      if (req.url.split("?")[0] === "/mail/u/1") { res.writeHead(302, { location: "/mail/u/0" }); res.end(); return; }
      res.end(PAGES[req.url.split("?")[0]] || `<title>${req.url}</title><main><h1>${req.url}</h1></main>`);
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gep-act-"));
    const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/mcp/package.json")), "cli.js");
    mcp = new McpClient(process.execPath, [cli, ...BROWSER_ARGS, "--headless", "--isolated", "--caps=vision,network,storage"], { cwd: dir });
    await mcp.start();
  });
  after(() => { mcp?.close(); server?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (t, a) => mcp.call(t, a);
  const fast = ms => new Promise(r => setTimeout(r, Math.min(ms, 30)));
  const evalOut = r => JSON.parse(r.content.map(c => c.text || "").join("\n").match(/### Result\n([\s\S]*?)(\n###|$)/)[1]);

  for (const p of ["/slots", "/verify", "/list"]) {
    test(`numbers sit on the elements they map to — ${p}`, async () => {
      await call("browser_navigate", { url: `http://127.0.0.1:${port}${p}` });
      const snap = (await call("browser_snapshot", { boxes: true })).content.map(c => c.text).join("\n").match(/\`\`\`yaml\n([\s\S]*?)\`\`\`/)[1];
      const items = labels(snap);
      assert.ok(items.length >= 3, `${items.length} labels`);
      const drawn = evalOut(await call("browser_evaluate", { function: overlayScript(items) }));
      // What is actually under the middle of each numbered box, by the page's own hit test.
      const under = evalOut(await call("browser_evaluate", { function: `() => [...document.querySelectorAll('.__gepetel_label')].filter(d => !d.textContent).map(d => { const r = d.getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return (el.getAttribute('aria-label') || el.innerText || el.value || el.type || '').trim().slice(0, 40); })` }));
      await call("browser_evaluate", { function: "() => { document.querySelectorAll('.__gepetel_label').forEach(e => e.remove()); return true; }" });
      const mapped = items.filter(([n]) => drawn.includes(n)).map(([, el]) => el);
      assert.equal(under.length, mapped.length);
      mapped.forEach((el, i) => {
        if (el.name && el.role !== "textbox" && el.role !== "searchbox" && el.role !== "combobox") assert.ok(under[i].includes(el.name) || el.name.includes(under[i]), `label ${i + 1}: mapped to "${el.name}", under it "${under[i]}"`);
      });
    });
  }

  const script = steps => {
    let turn = 0; const seen = [];
    return { seen, llm: async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      const text = req.input[0].content[0].text; seen.push(text);
      const ref = name => text.match(new RegExp(`"${name}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      const s = steps[Math.min(turn++, steps.length - 1)](text, ref);
      return { output: [{ type: "function_call", name: s[0], arguments: JSON.stringify(s[1]) }], usage: { input_tokens: 300 } };
    } };
  };

  test("a yes to pressing something holds for the job: pressed again, it isn't asked again", async () => {
    hits = [];
    const asked = [];
    const { llm } = script([
      (t, ref) => ["click", { ref: ref("19:00") }],
      (t, ref) => ["click", { ref: ref("Confirm booking") }],
      () => ["back", {}],
      (t, ref) => ["click", { ref: ref("19:00") }],
      (t, ref) => ["click", { ref: ref("Confirm booking") }],
      () => ["finish", { answer: "done" }],
    ]);
    await browse({ goal: "book 19:00", start_url: `http://127.0.0.1:${port}/slots` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async q => { asked.push(q); return "da"; } });
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.equal(hits.filter(h => h.startsWith("/confirm")).length, 2, JSON.stringify(hits));
  });

  for (const answer of ["no", "yes"]) {
    test(`booking: the slot is picked, and "Confirm booking" waits for a yes — answered "${answer}"`, async () => {
      hits = [];
      const asked = [];
      const { llm, seen } = script([
        (t, ref) => ["click", { ref: ref("19:00") }],
        (t, ref) => ["click", { ref: ref("Confirm booking") }],
        t => ["finish", { answer: /\/confirm/.test(t) ? "Booked for 19:00." : "Not booked." }],
      ]);
      const r = await browse({ goal: "book 19:00", start_url: `http://127.0.0.1:${port}/slots`, may_submit: true },
        { call, llm, allowLoopback: true, sleep: fast, ask: async q => { asked.push(q); return answer; } });
      assert.equal(asked.length, 1, JSON.stringify(asked));
      assert.match(asked[0], /press "Confirm booking"/);
      if (answer === "no") {
        assert.ok(!hits.some(h => h.startsWith("/confirm")), "booked without a yes");
        assert.match(seen[2], /did not say yes/);
        assert.equal(r.content, "Not booked.");
      } else {
        assert.ok(hits.includes("/confirm?t=19:00"), JSON.stringify(hits));
        assert.equal(r.content, "Booked for 19:00.");
      }
    });
  }

  test("login: a password field is never typed into, even labelled \"Code\"; the person is handed the step", async () => {
    const asked = [];
    const { llm, seen } = script([
      (t, ref) => ["type", { ref: ref("Code"), text: "hunter2" }],
      () => ["handoff", { reason: "Please sign in." }],
      () => ["finish", { answer: "Signed in." }],
    ]);
    const r = await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/verify` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async (q, img) => { asked.push({ q, img: !!img?.b64 }); return "done"; } });
    // The page's forms are read now: a real password box (labelled "Code")
    // makes it a sign-in form, handed to the person before the model types;
    // if the model gets there first, its typing is refused.
    if (process.env.SHOW) console.log(JSON.stringify(asked), JSON.stringify(seen.map(t => t.match(/Note: [^\n]*/)?.[0])));
    assert.ok(seen.some(t => /Not typed: that is a password or payment field/.test(t)) || asked.length >= 1, "refused, or handed over first");
    const typed = (await call("browser_evaluate", { function: "() => document.querySelector('input[type=password]')?.value ?? ''" })).content.map(c => c.text).join("");
    assert.ok(!/hunter2/.test(typed), "the password box holds nothing typed by the job");
    assert.ok(asked.some(a => /sign in/i.test(a.q)), JSON.stringify(asked));
    assert.ok(asked.some(a => a.img), "the handoff carries a picture");
    // The stand-in person says "done" but this page never changes: still the
    // sign-in form, so not "Signed in." taken on trust.
    assert.match(r.content, /Signed in\.|Still not signed in/);
  });

  test("back from a tab a link opened (nothing to go back to): the page the link was on (LinkedIn → a Google Form)", async () => {
    PAGES["/msg"] = `<title>Messages</title><main><p>Join us!</p><a href="/rsvp-form" target="_blank">RSVP form</a></main>`;
    PAGES["/rsvp-form"] = `<title>RSVP</title><main><h1>UiPath Alumni Dinner</h1></main>`;
    const { llm, seen } = script([
      (t, ref) => ["click", { ref: ref("RSVP form") }],
      () => ["back", {}],
      t => ["finish", { answer: /Join us!/.test(t) ? "back on the message" : "lost" }],
    ]);
    const r = await browse({ goal: "read the invitation", start_url: `http://127.0.0.1:${port}/msg` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.match(seen[2], /nothing to go back to/);
    assert.equal(r.content, "back on the message");
  });

  test("a link that opens a new tab is followed there, and the old tab closed — not clicked again", async () => {
    PAGES["/newtab"] = `<title>Home</title><main><a href="/bill-tab" target="_blank">Facturi</a></main>`;
    PAGES["/bill-tab"] = `<title>Bill</title><main><p>Total de plată: 142,30 lei</p></main>`;
    const { llm, seen } = script([
      (t, ref) => ["click", { ref: ref("Facturi") }],
      t => ["finish", { answer: /142,30 lei/.test(t) ? "142,30 lei" : "not found" }],
    ]);
    const r = await browse({ goal: "bill", start_url: `http://127.0.0.1:${port}/newtab` },
      { call, llm, allowLoopback: true, sleep: fast });
    assert.equal(r.content, "142,30 lei", seen.join("\n---\n").slice(-600));
    assert.match(seen[1], /opened a new tab/);
    const tabs = parseTabs((await call("browser_tabs", { action: "list" })).content.map(c => c.text).join("\n"));
    assert.equal(tabs.length, 1, JSON.stringify(tabs));
  });

  test("at the end, every tab the job had is closed", async () => {
    await call("browser_tabs", { action: "new", url: `http://127.0.0.1:${port}/list` }).catch(() => {});
    const closed = await closeAllTabs(call);
    assert.ok(closed >= 1, `closed ${closed}`);
  });

  test("a sign-in page is handed over before the model is asked anything", async () => {
    PAGES["/account/login"] = `<title>Sign in</title><main><h1>Sign in</h1><label>Email <input type=email></label><label>Parola <input type=password></label></main>`;
    let modelCalls = 0, before = -1;
    const asked = [];
    const llm = async () => { modelCalls++; return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "ok" }) }] }; };
    await browse({ goal: "my listings", start_url: `http://127.0.0.1:${port}/account/login` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async (q, img, o) => { if (before < 0) before = modelCalls; asked.push({ q, takeover: !!o?.takeover, img: !!img }); return "done"; } });
    assert.equal(before, 0, "the model was asked before the person");
    assert.match(asked[0].q, /sign in on 127\.0\.0\.1/);
    assert.ok(asked[0].takeover && asked[0].img, "with the takeover link and a picture");
    assert.equal(asked.length, 1, "once per site");
  });

  test("\"not signed in\" is no answer: the job opens the page's own Sign in, hands it over, and carries on", async () => {
    PAGES["/so-home"] = `<title>Stays</title><main><h1>Stays</h1><a href="/so/login">Sign in</a> <a href="/register">Register</a></main>`;
    PAGES["/so-in"] = `<title>Stays</title><main><h1>Stays</h1><p>Signed in as Bogdan</p></main>`;
    PAGES["/so/login"] = `<title>Sign in</title><main><h1>Sign in</h1><label>Email <input type=email></label><label>Password <input type=password></label></main>`;
    const asked = [], told = [];
    let i = 0;
    const llm = async req => {
      told.push(req.input[0].content[0].text);
      const answer = i++ === 0 ? "You are not signed in to the site — the page shows Sign in and Register." : "Searched, signed in: 3 stays.";
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer }) }] };
    };
    hits = [];
    const r = await browse({ goal: "on my account, search stays", start_url: `http://127.0.0.1:${port}/so-home` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, log: l => process.env.SHOW_LOGS && console.log(l), ask: async (q, img, o) => {
        asked.push({ q, takeover: !!o?.takeover });
        // The person signs in from their phone: the site sends them back, signed in.
        await call("browser_navigate", { url: `http://127.0.0.1:${port}/so-in` });
        return "done";
      } });
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.match(asked[0].q, /sign in on 127\.0\.0\.1/);
    assert.ok(asked[0].takeover, "with the takeover link");
    assert.equal(r.content, "Searched, signed in: 3 stays.", "the job carried on to the goal");
  });

  test("asked to sign out, being signed out is the answer — no sign-in handed over", async () => {
    PAGES["/so2-home"] = `<title>Stays</title><main><h1>Stays</h1><a href="/so/login">Sign in</a></main>`;
    const asked = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "Signed out successfully — you are not signed in any more." }) }] });
    const r = await browse({ goal: "Sign out of my account on the site.", asked: "now sign out of google and tripit on my computer", start_url: `http://127.0.0.1:${port}/so2-home` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async q => { asked.push(q); return "done"; } });
    assert.equal(asked.length, 0, JSON.stringify(asked));
    assert.match(r.content, /Signed out successfully/);
  });

  test("a model looping on one page is told, then made to answer — never the person asked", async () => {
    const asked = [], told = [], choices = [];
    let modelCalls = 0;
    const llm = async req => { modelCalls++; told.push(req.input[0].content[0].text); choices.push(req.tool_choice); return { output: [{ type: "function_call", name: "wait", arguments: '{"seconds":0}' }] }; };
    const r = await browse({ goal: "x", start_url: `http://127.0.0.1:${port}/list` },
      { call, llm, allowLoopback: true, sleep: async () => {}, ask: async q => { asked.push(q); return "done"; } });
    assert.equal(asked.length, 0, JSON.stringify(asked));
    assert.ok(told.some(t => /That is a loop/.test(t)), "the model is told first");
    assert.ok(choices.some(c => c?.name === "finish"), "then it must answer");
    assert.equal(r.ok, false);
    assert.match(r.content, /circles/);
    assert.ok(modelCalls < 12, `${modelCalls} model calls`);
  });

  test("the same address opened again and again, left each time unused, is a loop — even when its pages differ only after # or ? (a mail search, 2026-12-18)", async () => {
    // A page that routes by its #, as a webmail does: one search finds
    // nothing, the others find something. The job went back to the empty
    // search between every new one — fifteen times, to the step cap.
    PAGES["/webmail"] = `<title>Mail</title><main id=m></main><script>
      const draw = () => { const q = decodeURIComponent(location.hash.slice(1)); document.getElementById("m").innerHTML =
        q === "search/nothing" ? "<p>No messages matched your search.</p>" : "<h1>Results for " + q + "</h1><p>A parcel is on its way</p>"; };
      addEventListener("hashchange", draw); draw();</script>`;
    const base = `http://127.0.0.1:${port}/webmail`;
    const told = [], choices = [];
    let i = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      told.push(req.input[0].content[0].text); choices.push(req.tool_choice); i++;
      if (req.tool_choice?.name === "finish") return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"A parcel is on its way","done":true}' }] };
      // The empty search, then a new one, then the empty one again …
      const url = i % 2 ? `${base}#search/nothing` : `${base}#search/try${i}`;
      return { output: [{ type: "function_call", name: "navigate", arguments: JSON.stringify({ url }) }] };
    };
    const r = await browse({ goal: "mail since this morning", start_url: `${base}#inbox` }, { call, llm, allowLoopback: true, sleep: async () => {} });
    const at = told.findIndex(t => /That is a loop/.test(t));
    assert.ok(at >= 0, "the model is told it's a loop");
    assert.ok(at <= 7, `told at model call ${at + 1}, after the third opening — not at the cap`);
    assert.ok(choices.some(c => c?.name === "finish"), "then made to answer");
    assert.ok(i < 16, `${i} model calls`);
    assert.match(r.content, /parcel/);
  });

  test("a page that asks \"leave site?\" as the job opens another address: left, as the job asked — not stuck on it with every look refused (a webmail, 2026-12-19)", async () => {
    // The webmail asked to confirm leaving (beforeunload) when the job opened
    // another account's address: the address stayed the same, every snapshot
    // after it was refused for the open dialog, and the job opened the other
    // address eight times to its reading budget.
    PAGES["/stay"] = `<title>Inbox</title><main><h1>Inbox</h1><input aria-label="Search mail"><button onclick="window.onbeforeunload = e => { e.preventDefault(); e.returnValue = ''; return ''; }; this.textContent='Armed'">Refine</button><nav><a href="/other">Other account</a></nav></main>`;
    PAGES["/other"] = `<title>Other inbox</title><main><h1>The other inbox</h1><p>Two new messages</p></main>`;
    const { seen, llm } = script([
      (t, ref) => ["click", { ref: ref("Refine") }],
      () => ["navigate", { url: `http://127.0.0.1:${port}/other` }],
      (t) => /The other inbox/.test(t) ? ["finish", { answer: "Two new messages", done: true }] : ["navigate", { url: `http://127.0.0.1:${port}/other` }],
      (t) => /The other inbox/.test(t) ? ["finish", { answer: "Two new messages", done: true }] : ["navigate", { url: `http://127.0.0.1:${port}/other` }],
      () => ["finish", { answer: "stuck", done: false }],
    ]);
    const r = await browse({ goal: "the other inbox", start_url: `http://127.0.0.1:${port}/stay` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.ok(seen.length >= 2 && /Armed/.test(seen[1]), "the page was set to ask before leaving");
    assert.ok(/The other inbox/.test(seen[2] || ""), `the job reached the other page at once: ${String(seen[2] || "").slice(0, 300)}`);
    assert.match(seen[2], /asked .*leave/i, "the model is told the page asked to leave");
    assert.match(r.content, /Two new messages/);
  });

  test("an address the site sends elsewhere: the model is told where it landed, and isn't let open it again and again (a webmail's second account, 2026-12-22)", async () => {
    // The job opened the second account's searches seven times; each time the
    // site sent it back to the first account, the job was never told, and it
    // read the first account's results as the second's.
    PAGES["/mail/u/0"] = `<title>Inbox</title><main><h1>Inbox, first account</h1><p>A parcel is on its way</p><a href="/mail/u/1">Other account</a></main>`;
    const base = `http://127.0.0.1:${port}/mail/u/1`;
    const before = hits.filter(h => h === "/mail/u/1").length;
    const told = [];
    let i = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      told.push(req.input[0].content[0].text); i++;
      if (i > 6 || req.tool_choice?.name === "finish") return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"A parcel is on its way","done":true}' }] };
      return { output: [{ type: "function_call", name: "navigate", arguments: JSON.stringify({ url: `${base}#search/try${i}` }) }] };
    };
    const r = await browse({ goal: "mail in both accounts", start_url: `http://127.0.0.1:${port}/mail/u/0` }, { call, llm, allowLoopback: true, sleep: async () => {} });
    assert.match(told[1], /mail\/u\/1[\s\S]*sent you to[\s\S]*mail\/u\/0/, `told where it landed: ${told[1].slice(0, 400)}`);
    const opened = hits.filter(h => h === "/mail/u/1").length - before;
    assert.ok(opened <= 2, `the address that sends elsewhere was opened ${opened} times`);
    assert.ok(told.some(t => /Not opened: .*sent you to/.test(t)), "a later try is refused, saying why");
    assert.match(r.content, /parcel/);
  });

  test("a part of the goal the site won't open: the goal check is told, and an answer that says so stands (a webmail's second account, 2026-12-25)", async () => {
    // "Check the logged-in accounts": the second one's address led back to the
    // first. The answer said it couldn't be reached; the goal check, never
    // told why, sent the job after it again, to its reading budget.
    PAGES["/mail/u/0"] = `<title>Inbox</title><main><h1>Inbox, first account</h1><p>A parcel is on its way</p></main>`;
    const other = `http://127.0.0.1:${port}/mail/u/1`;
    const start = `http://127.0.0.1:${port}/mail/u/0`;
    PAGES["/mail/u/0"] += `<a href="/mail/u/1">Other account</a>`;
    const checks = [];
    let i = 0;
    const llm = async req => {
      const text = req.input[0].content[0].text;
      if (req.tool_choice?.name === "goal_check") {
        checks.push(text);
        return /couldn't be opened[^\n]*\n- [^\n]*mail\/u\/1[^\n]*mail\/u\/0/.test(text) ? checked(true) : checked(false, "check the second account");
      }
      i++;
      const go = !/Not opened: /.test(text) && i < 12;
      return { output: [{ type: "function_call", name: go ? "navigate" : "finish", arguments: JSON.stringify(go ? { url: `${other}#search/try${i}` } : { answer: "A parcel is on its way in the first account. The second account was not reached, so its messages were not checked.", done: false }) }] };
    };
    const r = await browse({ goal: "mail in the signed-in accounts", start_url: start }, { call, llm, allowLoopback: true, sleep: async () => {} });
    assert.equal(checks.length, 1, `asked ${checks.length} times: ${checks[0]?.slice(0, 600)}`);
    assert.ok(i <= 4, `${i} model calls`);
    assert.match(r.content, /second account was not reached/);
    assert.equal(r.achieved, false, "and still not given as done");
  });

  test("a list opened by its address, an item opened from it, and the list again: a hub, not a loop", async () => {
    PAGES["/hub"] = `<title>Trips</title><main><h1>Trips</h1><a href="/item1">Trip one</a> <a href="/item2">Trip two</a> <a href="/item3">Trip three</a></main>`;
    const told = [];
    let i = 0;
    const plan = [["navigate", { url: `http://127.0.0.1:${port}/hub?all=1` }], ["click", "Trip one"], ["navigate", { url: `http://127.0.0.1:${port}/hub?all=1` }], ["click", "Trip two"], ["navigate", { url: `http://127.0.0.1:${port}/hub?all=1` }], ["click", "Trip three"], ["navigate", { url: `http://127.0.0.1:${port}/hub?all=1` }], ["finish", { answer: "three trips", done: true }]];
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") return checked(true);
      const text = req.input[0].content[0].text; told.push(text);
      const [name, arg] = plan[Math.min(i++, plan.length - 1)];
      const args = name === "click" ? { ref: text.match(new RegExp(`"${arg}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1] } : arg;
      return { output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] };
    };
    const r = await browse({ goal: "my trips", start_url: `http://127.0.0.1:${port}/hub?all=1` }, { call, llm, allowLoopback: true, sleep: async () => {} });
    assert.ok(!told.some(t => /That is a loop/.test(t)), "never told it's a loop");
    assert.match(r.content, /three trips/);
  });

  test("a second loop on the same page, however many steps later, is the same loop: it must answer (CreepJS)", async () => {
    const choices = [], told = [];
    let i = 0;
    // Waits (the page stays the same), then a run of searches, then waits again.
    const llm = async req => {
      told.push(req.input[0].content[0].text); choices.push(req.tool_choice); i++;
      if (req.tool_choice?.name === "finish") return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"not on the page"}' }] };
      const find = i > 6 && i <= 12;
      return { output: [{ type: "function_call", name: find ? "find" : "wait", arguments: find ? JSON.stringify({ text: `thing ${i}` }) : '{"seconds":0}' }] };
    };
    const r = await browse({ goal: "the trust score", start_url: `http://127.0.0.1:${port}/list` }, { call, llm, allowLoopback: true, sleep: async () => {} });
    assert.equal(told.filter(t => /That is a loop/.test(t)).length, 1, "told once");
    assert.ok(choices.some(c => c?.name === "finish"), "then made to answer");
    assert.ok(i < 22, `${i} model calls`);
    assert.match(r.content, /not on the page/);
  });

  test("fully open: JavaScript, the network log, cookies and storage reach the model with their values", async () => {
    PAGES["/api/bills.json"] = JSON.stringify({ bills: [{ month: "Sept", total: "142,30" }] });
    PAGES["/open"] = `<title>Open</title><main><table id=t><tr><td>10</td></tr><tr><td>32</td></tr></table>
      <script>document.cookie = "session_hint=abc123; path=/"; localStorage.setItem("account", "ACC-77");
      fetch("/api/bills.json").then(r => r.text());</script></main>`;
    const { llm, seen } = script([
      () => ["network", {}],
      t => ["network", { index: Number(t.match(/\[(\d+)\][^\n]*api\/bills\.json/)?.[1] ?? t.match(/(\d+)[^\n]*api\/bills\.json/)?.[1] ?? 0), part: "response-body" }],
      () => ["cookies", {}],
      () => ["storage", { kind: "local", key: "account" }],
      () => ["run_js", { code: "() => [...document.querySelectorAll('#t td')].reduce((s, td) => s + Number(td.textContent), 0)" }],
      () => ["finish", { answer: "done" }],
    ]);
    await browse({ goal: "read everything", start_url: `http://127.0.0.1:${port}/open` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.match(seen[1], /api\/bills\.json/, "the API call is in the network list");
    assert.match(seen[2], /142,30/, "its response body reaches the model");
    assert.match(seen[3], /session_hint[\s\S]*abc123/, "cookie values reach the model");
    assert.match(seen[4], /ACC-77/, "localStorage values reach the model");
    assert.match(seen[5], /Result:\s*\n?\s*42/, "a script's result reaches the model");
  });

  test("run_js only takes a function — not a bare statement", async () => {
    const { llm, seen } = script([() => ["run_js", { code: "document.title" }], () => ["finish", { answer: "x" }]]);
    await browse({ goal: "x", start_url: `http://127.0.0.1:${port}/list` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.match(seen[1], /needs a function/);
  });

  test("the same element clicked again and again on a page that keeps changing is a loop (OLX's \"Chat\")", async () => {
    PAGES["/redraw"] = `<title>Inbox</title><main><h1 id=t>Inbox 0</h1><button onclick="t.textContent = 'Inbox ' + (++window.n || (window.n = 1))">Chat</button></main>`;
    const told = [];
    const llm = async req => {
      const t = req.input[0].content[0].text; told.push(t);
      // [active] sits before the ref once it has been clicked.
      const ref = t.match(/button "Chat"[^\n]*\[ref=([A-Za-z0-9_]+)\]/)?.[1];
      return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] };
    };
    const r = await browse({ goal: "read my messages", start_url: `http://127.0.0.1:${port}/redraw` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.ok(told.some(t => /clicked button \W*Chat\W* 3 times/.test(t)), "never told: " + told.map(t => t.match(/[^\n]*loop[^\n]*/i)?.[0]).filter(Boolean).join(" | "));
    assert.match(r.content, /circles/);
    assert.ok(told.length <= 10, `${told.length} model calls`);
  });

  test("what the person adds while the work runs reaches the model, and the goal", async () => {
    const seen = []; let added = ["for 4 guests"];
    const llm = async req => {
      const t = req.input[0].content[0].text; seen.push(t);
      return { output: [{ type: "function_call", name: seen.length < 2 ? "whole_page" : "finish", arguments: '{"answer":"ok"}' }] };
    };
    await browse({ goal: "search stays in Madonna di Campiglio", start_url: `http://127.0.0.1:${port}/list` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, added: () => { const a = added; added = []; return a; } });
    assert.match(seen[0], /They added: for 4 guests/, "in the goal");
    assert.match(seen[0], /The person just added: "for 4 guests"/, "told as news");
    assert.match(seen[1], /They added: for 4 guests/, "and kept in the goal after");
    assert.ok(!/The person just added/.test(seen[1]), "told once");
  });

  test("no guessed addresses: a link on the page or the front page, yes; a made-up path, no", async () => {
    PAGES["/guess-home"] = `<title>Home</title><main><h1>Home</h1><a href="/account">Account</a></main>`;
    PAGES["/account"] = `<title>Account</title><main><h1>Your account</h1></main>`;
    const told = []; const opened = [];
    const steps = [
      () => ["navigate", { url: `http://127.0.0.1:${port}/signin.html` }],
      () => ["navigate", { url: `http://127.0.0.1:${port}/account` }],
      () => ["finish", { answer: "done" }],
    ];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); const [name, args] = steps[Math.min(i++, steps.length - 1)](); return { output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] }; };
    hits = [];
    await browse({ goal: "open my account", start_url: `http://127.0.0.1:${port}/guess-home` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.ok(!hits.includes("/signin.html"), "the guess was opened");
    assert.match(told[1], /is a guess/);
    assert.ok(hits.includes("/account"), "the page's own link was");
  });

  test("an address in a part of the site it has been in is no guess: /search/posts after /search/top", async () => {
    PAGES["/search/top"] = `<title>Search</title><main><h1>Top results</h1></main>`;
    PAGES["/search/posts"] = `<title>Posts</title><main><h1>Posts</h1></main>`;
    const told = [];
    const steps = [() => ["navigate", { url: `http://127.0.0.1:${port}/search/posts?q=ski` }], () => ["finish", { answer: "done" }]];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); const [name, args] = steps[Math.min(i++, 1)](); return { output: [{ type: "function_call", name, arguments: JSON.stringify(args) }] }; };
    hits = [];
    await browse({ goal: "posts about ski", start_url: `http://127.0.0.1:${port}/search/top?q=ski` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.ok(hits.some(h => h.startsWith("/search/posts")), JSON.stringify(hits));
    assert.ok(!/is a guess/.test(told[1] || ""));
  });

  test("search after search on one site, each worded differently, is a loop: told, then made to answer", async () => {
    PAGES["/s"] = `<title>Search</title><main><form onsubmit="event.preventDefault(); document.getElementById('r').textContent = 'Results for ' + document.getElementById('q').value + ' ' + Math.random()"><label>Search <input id=q type=search></label></form><p id=r></p></main>`;
    const told = [], choices = [];
    let i = 0;
    const llm = async req => {
      const t = req.input[0].content[0].text; told.push(t); choices.push(req.tool_choice); i++;
      if (req.tool_choice?.name === "finish") return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"what I found"}' }] };
      const ref = t.match(/searchbox "Search" (?:\[\w+\] )*\[ref=([A-Za-z0-9_]+)\]/)?.[1];
      return { output: [{ type: "function_call", name: "type", arguments: JSON.stringify({ ref, text: `glacier ${i}`, submit: true }) }] };
    };
    const r = await browse({ goal: "what people say", start_url: `http://127.0.0.1:${port}/s` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.ok(told.some(t => /search number 4/.test(t)), "told at the fourth");
    assert.ok(choices.some(c => c?.name === "finish"), "made to answer");
    assert.equal(r.content, "what I found");
    assert.ok(i <= 8, `${i} model calls`);
  });

  test("a sign-in link is no answer: the person is away — refused once, with why", async () => {
    PAGES["/signed-out"] = `<title>Home</title><main><h1>Home</h1><a href="/account/sign-in">Sign in</a></main>`;
    const told = [];
    const answers = [
      "You are not signed in. Please sign in here: https://account.example.com/auth/oauth2?client_id=x&prompt=signin",
      "Not signed in; I stopped.",
    ];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: answers[Math.min(i++, 1)] }) }] }; };
    const r = await browse({ goal: "check I'm signed in, then search", start_url: `http://127.0.0.1:${port}/signed-out` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.match(told[1], /sign-in link is no use to them/);
    assert.match(told[1], /handoff/);
    assert.equal(r.content, "Not signed in; I stopped.", "a second finish is let through: never a loop over it");
  });

  test("what a click opened is shown first; a search repeated is settled; the journal tells the whole story", async () => {
    PAGES["/sortable"] = `<title>Results</title><main><h1>139 properties found</h1>
      <button id=s onclick="document.getElementById('menu').hidden=false">Sort by: Top picks</button>
      <ul id=menu role=listbox hidden><li role=option>Top picks</li><li role=option>Price (lowest first)</li><li role=option>Price (highest first)</li></ul>
      <p>Signed in as Bogdan</p></main>`;
    const told = [], journal = [];
    let i = 0;
    const llm = async req => {
      const t = req.input[0].content[0].text; told.push(t);
      const ref = name => t.match(new RegExp(`button "${name}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      const step = i++;
      if (step === 0) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref: ref("Sort by: Top picks") }) }] };
      if (step === 1 || step === 2) return { output: [{ type: "function_call", name: "find", arguments: JSON.stringify({ text: "Signed in" }) }] };
      if (step === 3) return { output: [{ type: "function_call", name: "note_goal", arguments: JSON.stringify({ learned: "signed in as Bogdan" }) }] };
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "sorted" }) }] };
    };
    await browse({ goal: "the cheapest stay", start_url: `http://127.0.0.1:${port}/sortable`, asked: "find me the cheapest place" },
      { call, llm, allowLoopback: true, sleep: fast, human: false, journal: l => journal.push(l) });
    assert.match(told[1], /New on this page since your last step[^]*option "Price \(lowest first\)"/, "the options the click opened, up front");
    assert.ok(!/New on this page/.test(told[0]), "nothing new on the first look");
    assert.match(told[3], /already looked for "Signed in"/, "the second search of the same thing is settled");
    const all = journal.join("\n");
    for (const want of [/journal their words: find me the cheapest place/, /journal goal passed on: the cheapest stay/, /journal step 2: click /, /journal new on the page: .*Price \(lowest first\)/, /journal learned: signed in as Bogdan/, /journal answer: sorted/])
      assert.match(all, want);
  });

  test("addressChange: what a reload changed — no tracking codes", () => {
    const a = "https://www.booking.com/searchresults.en-gb.html?ss=Neustift&label=gen173nr-xyz&aid=304142&group_adults=4";
    assert.equal(addressChange(a, a + "&order=price"), "order=price");
    assert.equal(addressChange(a, a.replace("label=gen173nr-xyz", "label=other")), "", "a tracking code isn't a change");
    assert.equal(addressChange(a + "&order=price", a), "order gone");
  });

  test("evidence: the page's lines with what the answer names — its own text before a partial snapshot", () => {
    const answer = "Cheapest: Apartment in Neustift near Ski Lift — US$745 for 1 week.";
    const text = "Neustift im Stubaital: 139 properties found\nSort by: Price (lowest first)\nApartment in Neustift near Ski Lift\n1 week, 4 adults\nUS$745\nSchönherr Haus\nUS$2,882";
    const got = evidence("- combobox \"Enter destination\": Neustift im Stubaital", answer, text);
    assert.match(got, /Apartment in Neustift near Ski Lift/);
    assert.match(got, /US\$745/);
    assert.ok(!/US\$2,882/.test(got), got);
  });

  test("evidence: a number written the other way round (2.518,40 vs 2,518.40) is still the same number", () => {
    const got = evidence("- generic: \"Sold: 2,518.40 EUR\"\n- generic: \"Sold: 7,105.66 RON\"", "Soldul contului EUR este **2.518,40 EUR**.");
    assert.match(got, /2,518\.40 EUR/);
    assert.doesNotMatch(got, /7,105/);
    assert.match(evidence("- text: Total 1 234,50 €", "The total is €1,234.50."), /1 234,50/);
    assert.doesNotMatch(evidence("- text: 2518 visitors", "2.518,40 EUR"), /visitors/, "a different number isn't the same");
  });

  test("evidence: what the answer quotes, and a search that came up empty, are looked for on the page", () => {
    // A mail search answered "the search returned “No matches”": the page
    // said exactly that, but the check was shown only a help line naming the
    // site, and refused the answer twice for "the page doesn't show no
    // matches" (2026-12-20).
    const text = "Using Mail with screen readers\nSearch mail\nCompose\nInbox 4,741\nNo matches\nTry a different search";
    const quoted = evidence("", "Checked Mail for messages after 20 December (the search returned “No matches”). Nothing to report.", text);
    assert.match(quoted, /^No matches$/m, quoted);
    const plain = evidence("", "I searched Mail for new messages: there were no results, so nothing to report.", text);
    assert.match(plain, /^No matches$/m, plain);
    assert.doesNotMatch(evidence("", "The newest is from Anabel.", "Anabel: lunch?\nNo matches in Spam"), /No matches/, "an answer that found things doesn't pull in an empty-search line");
  });

  test("newSince: only what appeared, without refs changing everything; nothing on a different page", () => {
    const before = `- button "Sort by" [ref=e1]\n- heading "139 found" [level=1] [ref=e2]`;
    const after = `- button "Sort by" [expanded] [ref=e7]\n- heading "139 found" [level=1] [ref=e8]\n- listbox [ref=e9]:\n  - option "Price (lowest first)" [ref=e10]`;
    const got = newSince(before, after);
    assert.match(got, /option "Price \(lowest first\)" \[ref=e10\]/);
    assert.ok(!/Sort by|139 found/.test(got), got);
    assert.equal(newSince(before, before.replace(/e1/g, "e5")), "", "new refs alone aren't new");
    assert.equal(newSince("", Array.from({ length: 200 }, (_, k) => `- link "L${k}" [ref=e${k}]`).join("\n")), "", "a whole new page isn't 'new on this page'");
  });

  test("site notes: shown for the page's site, kept by remember, refused when personal", async () => {
    PAGES["/notes-home"] = `<title>Shop</title><main><h1>Shop</h1></main>`;
    const { SiteNotes } = await import("../dist/siteNotes.js");
    const notes = new SiteNotes(null);
    notes.add("127.0.0.1", "The sort is under Sort by.", "job");
    const told = [];
    const plan = [["remember", { note: "Results load a second after the search." }], ["remember", { note: "Ana's phone is 0722 123 456" }], ["finish", { answer: "ok" }]];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); const [name, a] = plan[Math.min(i++, 2)]; return { output: [{ type: "function_call", name, arguments: JSON.stringify(a) }] }; };
    await browse({ goal: "look", start_url: `http://127.0.0.1:${port}/notes-home` }, { call, llm, allowLoopback: true, sleep: fast, human: false, notes });
    assert.match(told[0], /What you know about 127\.0\.0\.1[^]*The sort is under Sort by/);
    assert.ok(notes.forSite("127.0.0.1").some(n => /Results load a second/.test(n.text)), "kept");
    assert.ok(!notes.forSite("127.0.0.1").some(n => /0722/.test(n.text)), "a phone number is never a site note");
    assert.match(told[2], /Not kept: it has a long number/);
  });

  test("the person's usual way in: a note says Google, so Google is pressed — not handed over", async () => {
    PAGES["/usual/login"] = `<title>Sign in</title><main><h1>Sign in</h1><label>Email <input type=email></label><label>Password <input type=password></label><a href="/usual/google">Continue with Google</a></main>`;
    PAGES["/usual/google"] = `<title>Signed in</title><main><h1>Welcome back</h1></main>`;
    const { SiteNotes } = await import("../dist/siteNotes.js");
    const notes = new SiteNotes(null);
    notes.add("127.0.0.1", "The person signs in here with Google.", "person");
    const asked = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "signed in" }) }] });
    hits = [];
    await browse({ goal: "my orders", start_url: `http://127.0.0.1:${port}/usual/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, notes, ask: async q => { asked.push(q); return "done"; } });
    assert.ok(hits.includes("/usual/google"), "Google was pressed");
    assert.equal(asked.length, 0, "nobody was asked: " + JSON.stringify(asked));
  });

  test("how the person signed in is learned from the hand-off: Google's sign-in seen → a note", async () => {
    PAGES["/learn/login"] = `<title>Sign in</title><main><h1>Sign in</h1><label>Password <input type=password></label></main>`;
    PAGES["/learn/in"] = `<title>Home</title><main><h1>Hi</h1></main>`;
    const { SiteNotes } = await import("../dist/siteNotes.js");
    const notes = new SiteNotes(null);
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "done" }) }] });
    await browse({ goal: "my orders", start_url: `http://127.0.0.1:${port}/learn/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, notes, handoffHosts: () => ["127.0.0.1", "accounts.google.com"],
        ask: async () => { await call("browser_navigate", { url: `http://127.0.0.1:${port}/learn/in` }); return "done"; } });
    assert.ok(notes.forSite("127.0.0.1").some(n => n.text === "The person signs in here with Google."), JSON.stringify(notes.all()));
  });

  test("people's details: the model types a placeholder, the Mac the value — never in a log; a submit asks, naming it", async () => {
    PAGES["/form"] = `<title>Form</title><main><form onsubmit="event.preventDefault(); document.title='sent'"><label>Passport number <input id=pp name=passport></label><button>Send</button></form></main>`;
    const told = [], logs = [], journal = [], asked = [];
    const plan = [
      t => ["type", { ref: t.match(/textbox "Passport number" (?:\[\w+\] )*\[ref=([A-Za-z0-9_]+)\]/)[1], text: "‹Ana: passport number›" }],
      t => ["type", { ref: t.match(/textbox "Passport number" (?:\[\w+\] )*\[ref=([A-Za-z0-9_]+)\]/)[1], text: "‹Ana: shoe size›" }],
      t => ["type", { ref: t.match(/textbox "Passport number" (?:\[\w+\] )*\[ref=([A-Za-z0-9_]+)\]/)[1], text: "‹Ana: passport number›", submit: true }],
      () => ["finish", { answer: "done" }],
    ];
    let i = 0;
    const llm = async req => { const t = req.input[0].content[0].text; told.push(t); if (process.env.SHOW) console.log("----", t); const [name, a] = plan[Math.min(i++, 3)](t); return { output: [{ type: "function_call", name, arguments: JSON.stringify(a) }] }; };
    const people = { list: async () => [{ name: "Ana", relation: "wife", labels: ["passport number", "date of birth"] }], value: async (who, label) => who === "Ana" && label === "passport number" ? "X1234567" : null };
    await browse({ goal: "fill in Ana's passport", start_url: `http://127.0.0.1:${port}/form` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, people, log: l => logs.push(l), journal: l => journal.push(l), ask: async q => { asked.push(q); return "yes"; } });
    const value = await call("browser_evaluate", { function: "() => document.getElementById('pp').value" });
    assert.match(value.content.map(c => c.text).join(""), /X1234567/, "the field has the real value");
    assert.match(told[0], /Details you can type[^]*‹Ana: passport number›/);
    assert.ok(!told.some(t => /X1234567/.test(t)), "the model never sees the value");
    assert.ok(![...logs, ...journal].some(l => /X1234567/.test(l)), "no log or journal line has it");
    assert.match(told[2], /no such detail kept — ‹Ana: shoe size›/);
    assert.ok(asked.some(q => /With: ‹Ana: passport number›/.test(q)), JSON.stringify(asked));
  });

  test("a saved sign-in: typed by the Mac, never seen by the model or a log; nobody asked", async () => {
    PAGES["/pw/login"] = `<title>Sign in</title><main><h1>Sign in</h1><form onsubmit="event.preventDefault(); if (document.getElementById('e').value === 'me@site.test' && document.getElementById('p').value === '${FAKE_PW1}') location.href = '/pw/in'; else document.title = 'wrong'"><label>Email <input id=e type=email></label><label>Password <input id=p type=password></label><button>Sign in</button></form></main>`;
    PAGES["/pw/in"] = `<title>Orders</title><main><h1>Your orders</h1><p>None yet.</p></main>`;
    const told = [], logs = [], journal = [], asked = [];
    const llm = async req => { told.push(req.input[0].content[0].text); return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "no orders" }) }] }; };
    hits = [];
    const passwords = { get: async site => site === "127.0.0.1" ? { site, username: "me@site.test", password: FAKE_PW1 } : null, save: async () => true };
    await browse({ goal: "my orders", start_url: `http://127.0.0.1:${port}/pw/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, passwords, log: l => logs.push(l), journal: l => journal.push(l), ask: async q => { asked.push(q); return "done"; } });
    if (process.env.SHOW) console.log(logs.join("\n"), journal.join("\n"));
    assert.ok(hits.includes("/pw/in"), "signed in: " + JSON.stringify(hits));
    assert.equal(asked.length, 0, "nobody asked: " + JSON.stringify(asked));
    assert.ok(![...told, ...logs, ...journal].some(t => (t.includes(FAKE_PW1) || /me@site\.test/.test(t))), "never the password or the username");
  });

  test("no saved sign-in: asked for on the phone's form, signed in, kept on the Mac", async () => {
    PAGES["/pw2/login"] = `<title>Sign in</title><main><form onsubmit="event.preventDefault(); if (document.getElementById('p').value === '${FAKE_PW2}') location.href = '/pw2/in'"><label>Username <input id=u></label><label>Password <input id=p type=password></label><button>Log in</button></form></main>`;
    PAGES["/pw2/in"] = `<title>Home</title><main><h1>Welcome</h1></main>`;
    const told = [], saved = [], forms = [];
    const llm = async req => { told.push(req.input[0].content[0].text); return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "in" }) }] }; };
    hits = [];
    await browse({ goal: "sign me in", start_url: `http://127.0.0.1:${port}/pw2/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async () => null, save: async l => { saved.push(l); return true; } },
        askSignIn: async (q, f) => { forms.push([q, f]); return { username: "bogdan", password: FAKE_PW2, remember: true }; },
        ask: async () => "done" });
    assert.ok(hits.includes("/pw2/in"), JSON.stringify(hits));
    assert.equal(forms.length, 1);
    assert.deepEqual(forms[0][1], { site: "127.0.0.1", username: "", need_user: true });
    assert.match(forms[0][0], /not through the chat/);
    assert.deepEqual(saved, [{ site: "127.0.0.1", username: "bogdan", password: FAKE_PW2 }]);
    assert.ok(!told.some(t => t.includes(FAKE_PW2)));
  });

  test("a sign-in form with unlabelled boxes (BT Pay's): found by the page's password box, asked for on the phone, signed in, kept", async () => {
    // The labels are loose text, one laid over the box; the boxes have no names.
    PAGES["/bt"] = `<title>BT Pay</title><main><span>Autentifică-te în contul tău.</span><form onsubmit="event.preventDefault(); if (document.getElementById('u').value === 'bogdan' && document.getElementById('p').value === '${FAKE_PW2}') location.href = '/bt/in'"><div><input id=u type=text maxlength=36><span>ID-ul tău de logare</span></div><div style="position:relative"><input id=p type=password autocomplete=off><span style="position:absolute;left:8px;top:2px">Parola ta de Internet Banking</span></div><input type=submit value="MERG MAI DEPARTE"></form></main>`;
    PAGES["/bt/in"] = `<title>BT Pay</title><main><h1>Conturile tale</h1></main>`;
    const told = [], saved = [], forms = [], logs = [];
    const llm = async req => { told.push(req.input[0].content[0].text); return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "in" }) }] }; };
    hits = [];
    await browse({ goal: "show my accounts", start_url: `http://127.0.0.1:${port}/bt` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, log: l => logs.push(l),
        passwords: { get: async () => null, save: async l => { saved.push(l); return true; } },
        askSignIn: async (q, f) => { forms.push([q, f]); return { username: "bogdan", password: FAKE_PW2, remember: true }; },
        ask: async () => "done" });
    if (process.env.SHOW) console.log(logs.join("\n"));
    assert.ok(hits.includes("/bt/in"), JSON.stringify(hits));
    assert.equal(forms.length, 1);
    assert.equal(forms[0][1].need_user, true, "the ID box was found too");
    assert.deepEqual(saved, [{ site: "127.0.0.1", username: "bogdan", password: FAKE_PW2 }]);
    assert.ok(!told.some(t => t.includes(FAKE_PW2)));
  });

  test("signed in already, on a Security page with a change-password form: no sign-in asked, nothing pressed (Home Assistant, 2026-10-16)", async () => {
    PAGES["/ha/security"] = `<title>Security</title><main><h1>Security</h1><h2>Change password</h2><form onsubmit="event.preventDefault(); document.title='changed'"><label>Current password* <input type=password></label><label>New password* <input type=password></label><label>Confirm new password* <input type=password></label><button>Submit</button></form><h2>Multi-factor authentication</h2><p>Authenticator app</p><button onclick="document.title='enabled'">Enable</button><h2>Long-lived access tokens</h2><button>Create token</button></main>`;
    const forms = [], asked = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"seen"}' }] });
    await browse({ goal: "create a long-lived access token", start_url: `http://127.0.0.1:${port}/ha/security` },
      { call, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async () => null, save: async () => true },
        askSignIn: async (q, f) => { forms.push(f); return { username: "", password: FAKE_PW1, remember: false }; },
        ask: async q => { asked.push(q); return "done"; } });
    const title = await call("browser_evaluate", { function: "() => document.title" });
    assert.equal(forms.length, 0, "no sign-in form asked for");
    assert.ok(!asked.some(q => /sign in|conectezi/i.test(q)), JSON.stringify(asked));
    assert.match(title.content.map(c => c.text).join(""), /Security/, "nothing pressed: " + title.content.map(c => c.text).join(""));
  });

  test("the page script reads each form in a real browser: BT's unnamed boxes with their labels, the footer newsletter, HA's change-password form and its own button", async () => {
    PAGES["/forms"] = `<meta charset=utf-8><title>Mixed</title><main><h2>Autentifică-te în contul tău</h2><form onsubmit="event.preventDefault()"><div><input name=u type=text><span>ID-ul tău de logare</span></div><div><input name=p type=password><span>Parola ta de Internet Banking</span></div><input type=submit value="MERG MAI DEPARTE"></form>
      <section><h2>Change password</h2><form onsubmit="event.preventDefault()"><label>Current password <input type=password></label><label>New password <input type=password></label><button>Submit</button></form></section>
      <section><h2>Multi-factor authentication</h2><button>Enable</button></section></main>
      <footer><h3>Abonează-te la newsletter</h3><form onsubmit="event.preventDefault()"><input type=email placeholder="Adresa de e-mail"><button>Trimite</button></form></footer>`;
    await call("browser_navigate", { url: `http://127.0.0.1:${port}/forms` });
    const snap = (await call("browser_snapshot", {})).content.map(c => c.text).join("\n").match(/```yaml\n([\s\S]*?)```/)[1];
    const { controlRefs, formMapCode, classify, signInFrom, submitOf } = await import("../dist/forms.js");
    const r = await call("browser_run_code_unsafe", { code: formMapCode(controlRefs(snap)) });
    const raw = JSON.parse(r.content.map(c => c.text).join("\n").match(/### Result\n([\s\S]*?)(\n###|$)/)[1]);
    const forms = classify(raw);
    const by = p => forms.find(f => f.purpose === p);
    assert.ok(by("sign-in"), JSON.stringify(forms.map(f => [f.purpose, f.heading, f.region])));
    assert.deepEqual(by("sign-in").controls.map(c => c.label), ["ID-ul tău de logare", "Parola ta de Internet Banking"]);
    assert.equal(submitOf(by("sign-in")).name, "MERG MAI DEPARTE");
    assert.equal(by("change-password")?.heading, "Change password");
    assert.equal(submitOf(by("change-password")).name, "Submit", "its own button, not Enable");
    assert.equal(by("newsletter")?.region, "footer");
    const s = signInFrom(forms);
    assert.equal(s.form, by("sign-in"));
  });

  test("a lone box's error is only words next to it — not a red YouTube link further down the page (FAN Courier, 2026-11-13)", async () => {
    PAGES["/awb"] = `<meta charset=utf-8><title>FAN</title><div><main><h1>Urmărește livrarea</h1><form onsubmit="event.preventDefault()"><input placeholder="Număr AWB sau referința"><button>Caută</button></form><div style="height:900px"></div>
      <ul><li><a href="https://www.youtube.com/" style="color:red"><span>YouTube</span></a></li></ul></main></div>
      <section><h2>Adresa</h2><div><input id=addr placeholder=Adresa><div style="margin-top:4px"><span style="color:#d0021b">Sunt permise doar cifre</span></div></div></section>`;
    await call("browser_navigate", { url: `http://127.0.0.1:${port}/awb` });
    const snap = (await call("browser_snapshot", {})).content.map(c => c.text).join("\n").match(/```yaml\n([\s\S]*?)```/)[1];
    const { controlRefs, formMapCode } = await import("../dist/forms.js");
    const r = await call("browser_run_code_unsafe", { code: formMapCode(controlRefs(snap)) });
    const raw = JSON.parse(r.content.map(c => c.text).join("\n").match(/### Result\n([\s\S]*?)(\n###|$)/)[1]);
    const boxes = raw.flatMap(g => g.controls);
    const awb = boxes.find(c => /AWB/.test(c.label)), addr = boxes.find(c => /Adresa/.test(c.label));
    assert.ok(awb && addr, JSON.stringify(boxes));
    assert.ok(!awb.error, `no error for the AWB box: ${awb.error}`);
    assert.match(addr.error || "", /Sunt permise/, "a real error right under a box is still read");
  });

  test("a bank's information page with \"login\" in its address and a newsletter e-mail box: nothing typed into it (BT, 2026-10-17)", async () => {
    PAGES["/bank/login-internet-banking"] = `<title>Internet Banking | Bank</title><main><h1>Internet Banking</h1><p>Sign in to BT Pay from the app or the web.</p><a href="/bank/x">BT Pay Web</a></main><footer><h3>Abonează-te la newsletter</h3><p>Și afli primul noutățile.</p><form onsubmit="event.preventDefault(); document.title='subscribed'"><input type=email aria-label="Adresa de e-mail"><button>Trimite</button></form></footer>`;
    const forms = [], typed = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"seen"}' }] });
    const call2 = async (t, a, ms) => { if (t === "browser_type") typed.push(a); return call(t, a, ms); };
    await browse({ goal: "make a transfer", start_url: `http://127.0.0.1:${port}/bank/login-internet-banking` },
      { call: call2, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async site => ({ site, username: "CE00000XYZ", password: FAKE_PW1 }), save: async () => true },
        askSignIn: async (q, f) => { forms.push(f); return { username: "", password: FAKE_PW1, remember: false }; },
        ask: async () => "done" });
    const title = (await call("browser_evaluate", { function: "() => document.title" })).content.map(c => c.text).join("");
    assert.equal(typed.length, 0, "nothing typed: " + JSON.stringify(typed));
    assert.equal(forms.length, 0);
    assert.ok(!/subscribed/.test(title), title);
  });

  test("a form's own button pressed, and the form still there: the model is told it wasn't sent, with what the page now says", async () => {
    PAGES["/contact"] = `<meta charset=utf-8><title>Contact</title><main><h2>Write to us</h2><form onsubmit="event.preventDefault(); document.getElementById('err').textContent = 'The message field is required.'"><label>Your name <input></label><label>Message <textarea></textarea></label><button>Send message</button><p id=err role=alert></p></form></main>`;
    const seen = [];
    let i = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "form_purpose") return { output: [{ type: "function_call", name: "form_purpose", arguments: '{"purpose":"other"}' }] };
      const t = req.input[0].content[0].text; seen.push(t);
      const ref = t.match(/button "Send message" \[ref=([A-Za-z0-9_]+)\]/)?.[1];
      return { output: [{ type: "function_call", ...(i++ === 0 ? { name: "click", arguments: JSON.stringify({ ref }) } : { name: "finish", arguments: '{"answer":"not sent"}' }) }] };
    };
    await browse({ goal: "send them a message", start_url: `http://127.0.0.1:${port}/contact`, may_submit: true },
      { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async () => "yes" });
    assert.match(seen[0], /Forms on this page[\s\S]*other \[main\] "Write to us": box "Your name"/);
    assert.match(seen[1] ?? "", /form "Write to us" is still on the page as it was[\s\S]*The message field is required/, seen[1]);
  });

  test("a sign-in that went in is remembered: where the site's sign-in form is, for next time", async () => {
    PAGES["/acct/login"] = `<title>Sign in</title><main><h1>Sign in</h1><form onsubmit="event.preventDefault(); location.href = '/acct/in'"><label>Username <input id=u></label><label>Password <input id=p type=password></label><button>Log in</button></form></main>`;
    PAGES["/acct/in"] = `<title>Home</title><main><h1>Welcome</h1></main>`;
    const { SiteNotes } = await import("../dist/siteNotes.js");
    const notes = new SiteNotes(null);
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"in"}' }] });
    await browse({ goal: "sign me in", start_url: `http://localhost:${port}/acct/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, notes, log: l => process.env.SHOW && console.log(l), journal: l => process.env.SHOW && console.log(l),
        passwords: { get: async site => ({ site, username: "me", password: FAKE_PW1 }), save: async () => true },
        ask: async () => "done" });
    assert.ok(notes.forSite("localhost").some(n => /sign-in form is at http:\/\/localhost\/acct\/login/.test(n.text)), JSON.stringify(notes.forSite("localhost")));
  });

  test("a code-running link is pressed like a button, and their yes to the payment covers the press that pays (BT Pay, 2026-10-17)", async () => {
    PAGES["/pay"] = `<meta charset=utf-8><title>Fac o plată</title><main><p id=s>Detalii</p><a href="javascript:void(document.getElementById('s').textContent='Rezumat')">Merg mai departe</a> <button onclick="document.title='paid'">Confirmă plata</button></main>`;
    const asked = [];
    let i = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "form_purpose") return { output: [{ type: "function_call", name: "form_purpose", arguments: '{"purpose":"other"}' }] };
      const t = req.input[0].content[0].text;
      const ref = name => t.match(new RegExp(`"${name}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      const plan = [
        () => ["ask_user", { question: "Ready to make the payment of €185.53 — shall I submit it?" }],
        () => ["click", { ref: ref("Merg mai departe") }],
        () => ["click", { ref: ref("Confirmă plata") }],
        () => ["finish", { answer: "paid" }],
      ];
      const [name, a] = plan[Math.min(i++, 3)]();
      return { output: [{ type: "function_call", name, arguments: JSON.stringify(a) }] };
    };
    await browse({ goal: "make the transfer", start_url: `http://127.0.0.1:${port}/pay`, may_submit: true },
      { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async q => { asked.push(q); return "Make the payment. I authorize the final submission."; } });
    const st = (await call("browser_evaluate", { function: "() => document.title + '|' + document.getElementById('s').textContent" })).content.map(c => c.text).join("");
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.match(st, /paid\|Rezumat/, st);
  });

  test("a saved password the site calls wrong: deleted, asked for on the phone, then in; username and password on two pages", async () => {
    PAGES["/two/login"] = `<title>Sign in</title><main><form onsubmit="event.preventDefault(); location.href = '/two/password?u=' + encodeURIComponent(document.getElementById('u').value)"><label>Email <input id=u type=email></label><button>Next</button></form></main>`;
    PAGES["/two/password"] = `<title>Sign in</title><main><p id=m></p><form onsubmit="event.preventDefault(); if (document.getElementById('p').value === '${FAKE_PW4}') location.href = '/two/in'; else document.getElementById('m').textContent = 'Wrong password. Try again.'"><label>Password <input id=p type=password></label><button>Sign in</button></form></main>`;
    PAGES["/two/in"] = `<title>Home</title><main><h1>Welcome</h1></main>`;
    const forgot = [], saved = [], forms = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "in" }) }] });
    hits = [];
    await browse({ goal: "sign me in", start_url: `http://127.0.0.1:${port}/two/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async site => ({ site, username: "me@site.test", password: FAKE_PW3 }), save: async l => { saved.push(l); return true; }, forget: async (site, user) => { forgot.push([site, user]); return true; } },
        askSignIn: async (q, f) => { forms.push([q, f]); return { username: "", password: FAKE_PW4, remember: true }; },
        ask: async () => "done" });
    assert.ok(hits.includes("/two/in"), JSON.stringify(hits));
    assert.deepEqual(forgot, [["127.0.0.1", "me@site.test"]]);
    assert.equal(forms.length, 1);
    assert.match(forms[0][0], /didn't work \(I deleted it\)/);
    assert.equal(forms[0][1].need_user, false, "the password page has no username box");
    assert.equal(saved.length, 1);
  });

  test("a sign-in hand-off before the form is open: told to open it; then the job signs in itself (Facebook's \"Continue\")", async () => {
    PAGES["/fb"] = `<title>Facebook</title><main><h1>Bogdan</h1><a href="/fb/pw">Continue</a> <a href="/fb/other">Use another profile</a></main>`;
    PAGES["/fb/pw"] = `<title>Facebook</title><main><form onsubmit="event.preventDefault(); if (document.getElementById('p').value === '${FAKE_PW1}') location.href = '/fb/home'"><label>Password <input id=p type=password></label><button>Log in</button></form></main>`;
    PAGES["/fb/home"] = `<title>Feed</title><main><h1>Feed</h1></main>`;
    const told = [], asked = [];
    let i = 0;
    const llm = async req => {
      const t = req.input[0].content[0].text; told.push(t); i++;
      if (i === 1) return { output: [{ type: "function_call", name: "handoff", arguments: JSON.stringify({ reason: "Please sign in to Facebook." }) }] };
      const cont = t.match(/link "Continue" \[ref=([A-Za-z0-9_]+)\]/)?.[1];
      if (cont && i === 2) return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref: cont }) }] };
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "in" }) }] };
    };
    hits = [];
    await browse({ goal: "my feed", start_url: `http://127.0.0.1:${port}/fb` },
      { call, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async site => ({ site, username: "", password: FAKE_PW1 }), save: async () => true, forget: async () => true },
        ask: async (q, img, o) => { asked.push([q, o]); return "done"; } });
    assert.match(told[1], /open the site's own sign-in form first/);
    assert.ok(hits.includes("/fb/home"), JSON.stringify(hits));
    assert.equal(asked.length, 0, JSON.stringify(asked));
  });

  test("a code page whose tab Chrome takes (a password manager's frame): no code asked for — the hand-off says to type it there", async () => {
    PAGES["/sms/verify"] = `<meta charset=utf-8><title>Verify</title><main><h1>Enter the code</h1><p>We texted a verification code to •••• ••34.</p><form onsubmit="event.preventDefault()"><label>Code <input id=c inputmode=numeric></label><button>Verify</button></form></main>`;
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "ok" }) }] });
    // Taken once the job has seen the code page (its second look).
    let looks = 0;
    const seen = (t, a, ms) => { if (t === "browser_snapshot") looks++; return call(t, a, ms); };
    const own = { connected: true, ready: async () => true,
      takenAway: async () => (looks >= 2 ? [{ tabId: 9, url: `http://127.0.0.1:${port}/sms/verify` }] : []),
      capture: async () => ({ b64: "", w: 1, h: 1 }) };
    // Anything else the job asks the extension: nothing to report.
    const bridge = new Proxy(own, { get: (t, k) => k in t ? t[k] : async () => [] });
    const asked = [];
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/sms/verify`, their_phone_end: "1234" },
      { call: seen, llm, allowLoopback: true, sleep: fast, human: false, bridge, lostTab: () => {}, log: l => process.env.SHOW && console.log(l), journal: l => process.env.SHOW && console.log(l), ask: async (q, img, o) => { asked.push([q, o]); return "stop"; } });
    assert.ok(!asked.some(([q]) => /Reply with the code/.test(q)), "the code wasn't asked for: " + JSON.stringify(asked));
    assert.ok(asked.some(([q, o]) => o?.takeover && /Type the code 127\.0\.0\.1:\d+ sent you there/.test(q)), JSON.stringify(asked));
  });

  test("a code page taken by a password manager's frame: read by the extension, the code asked for, typed with the Mac's keys (Instagram)", async () => {
    PAGES["/ig/2fa"] = `<meta charset=utf-8><title>Verify</title><main><p>Enter the 6-digit code we sent to the number ending in 34.</p><label>Security code <input id=c></label><button>Confirm</button></main>`;
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "in" }) }] });
    let looks = 0, typed = false;
    const reading = { url: `http://127.0.0.1:${port}/ig/2fa`, innerW: 1000, innerH: 800, text: "Enter the 6-digit code we sent to the number ending in 34.",
      boxes: [{ kind: "code", name: "Security code", rect: [100, 200, 300, 40] }], buttons: [{ name: "Confirm", rect: [100, 260, 120, 40] }] };
    const own = { connected: true, ready: async () => true,
      takenAway: async () => (++looks >= 3 && !typed ? [{ tabId: 9, url: reading.url }] : []),
      page: async () => reading, capture: async () => ({ b64: "", w: 1, h: 1 }),
      // The extension types into that tab by its id.
      // Sent by its Confirm button (260..300 down), as a person would.
      input: async (tabId, m) => { ops.push({ tabId, ...m }); if (m.kind === "tap" && m.y >= 260) { typed = true; return 'clicked BUTTON "Confirm"'; } return m.kind === "tap" ? 'focused INPUT[text] "Security code"' : m.kind === "text" ? 'typed into INPUT[text] "Security code"' : "submitted"; } };
    const bridge = new Proxy(own, { get: (t, k) => k in t ? t[k] : async () => [] });
    const ops = [], asked = [], logs = [], osOps = [];
    const osInput = async req => { osOps.push(req); return { ok: true, why: "" }; };
    await browse({ goal: "sign in", start_url: reading.url, their_phone_end: "1234" },
      { call, llm, allowLoopback: true, sleep: fast, human: false, bridge, lostTab: () => {}, osInput, log: l => logs.push(l),
        ask: async (q, img, o) => { asked.push([q, o]); return "it's 482913"; } });
    assert.ok(asked.some(([q, o]) => /texted a code to your number ending in 34/.test(q) && !o?.takeover), JSON.stringify(asked));
    assert.ok(!asked.some(([, o]) => o?.takeover), "no hand-off");
    assert.ok(ops.find(o => o.kind === "tap" && o.x === 250 && o.y === 220 && o.tabId === 9), "tapped the code box's middle, in that tab: " + JSON.stringify(ops));
    assert.equal(ops.filter(o => o.kind === "text").map(o => o.text).join(""), "482913");
    assert.ok(ops.some(o => o.kind === "tap" && o.x === 160 && o.y === 280), "sent with its Confirm button: " + JSON.stringify(ops));
    assert.ok(!ops.some(o => o.kind === "key"), "not Enter");
    assert.ok(!osOps.some(o => o.op === "text"), "not the Mac's keys (they found another tab by address)");
    assert.ok(!logs.some(l => /482913/.test(l)), "the code isn't logged");
  });

  test("going to a site whose open tab Chrome holds on a code page: that tab is used — read, the code asked for and typed — not a second one", async () => {
    PAGES["/home1"] = `<title>Home</title><main><h1>Home</h1></main>`;
    const other = `http://localhost:${port}/`;
    const reading = { url: `http://localhost:${port}/2fa`, innerW: 1000, innerH: 800, text: "Enter the 6-digit code we sent to the number ending in 34.",
      boxes: [{ kind: "code", name: "Security code", rect: [100, 200, 300, 40] }], buttons: [] };
    let typed = false, navigated = [];
    const ops = [], asked = [];
    const own = { connected: true, ready: async () => true,
      tabs: async () => [{ tabId: 7, url: reading.url, windowId: 1, active: false }],
      takenAway: async () => (typed ? [] : [{ tabId: 7, url: reading.url }]),
      page: async () => reading, capture: async () => ({ b64: "", w: 1, h: 1 }),
      input: async (tabId, m) => { ops.push({ tabId, ...m }); if (m.kind === "key") typed = true; return m.kind === "tap" ? "focused INPUT" : m.kind === "text" ? "typed into INPUT" : "submitted"; } };
    const bridge = new Proxy(own, { get: (t, k) => k in t ? t[k] : async () => [] });
    let i = 0;
    const llm = async () => ({ output: [{ type: "function_call", ...(i++ === 0 ? { name: "navigate", arguments: JSON.stringify({ url: other }) } : { name: "finish", arguments: '{"answer":"ok"}' }) }] });
    const call2 = async (t, a, ms) => { if (t === "browser_navigate") navigated.push(a.url); return call(t, a, ms); };
    await browse({ goal: "look", start_url: `http://127.0.0.1:${port}/home1`, their_phone_end: "1234" },
      { call: call2, llm, allowLoopback: true, sleep: fast, human: false, bridge, lostTab: () => {}, ask: async (q, img, o) => { asked.push([q, o]); return "482913"; } });
    assert.ok(!navigated.includes(other), "the site wasn't opened again: " + JSON.stringify(navigated));
    assert.ok(asked.some(([q, o]) => /ending in 34/.test(q) && !o?.takeover), JSON.stringify(asked));
    assert.ok(ops.some(o => o.tabId === 7 && o.kind === "text" && o.text === "482913"), JSON.stringify(ops));
  });

  // The payment itself, approved in the bank's app: the job had asked "tell
  // me when it's approved — 1) Approved 2) I can't find the request" and sat
  // until the owner wrote "Approved" (2026-11-24), on a page that showed it.
  test("a step they do in the bank's app: said once, the page watched — a countdown is not it moving on — and the job carries on when it does, with no reply", async () => {
    PAGES["/approve"] = `<title>Transfer</title><main><h1 id=h>Approve this transfer in the app</h1><p id=s>Waiting for your approval. Expires in <span id=c>120</span> s</p>
      <script>let c=120;setInterval(()=>{document.getElementById('c').textContent=--c},40);setTimeout(()=>{document.getElementById('h').textContent='Transfer accepted';document.getElementById('s').textContent='104.00 RON sent to Exemplu SRL.'},900)</script></main>`;
    const asked = [], withdrawn = [], t0 = Date.now();
    const { llm, seen } = script([
      () => ["ask_user", { question: "Approve the 104 RON transfer in the bank's app.", elsewhere: true }],
      () => ["finish", { answer: "Transfer accepted: 104.00 RON sent to Exemplu SRL.", done: true }],
    ]);
    const r = await browse({ goal: "pay 104 RON to Exemplu SRL", start_url: `http://127.0.0.1:${port}/approve`, may_submit: true },
      { call, llm, allowLoopback: true, sleep: fast, human: false, withdraw: l => withdrawn.push([l, Date.now() - t0]),
        // They approve on their phone and never write back; this late answer
        // only arrives if the job never notices by itself.
        ask: q => { asked.push(q); return new Promise(res => { setTimeout(() => res("Approved"), 30_000).unref(); }); } });
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.match(asked[0], /^Approve the 104 RON transfer in the bank's app\. I'm watching the page and will carry on by myself/);
    assert.equal(withdrawn.length, 1, "the question is taken back once the page has moved on");
    assert.ok(withdrawn[0][1] >= 900 && withdrawn[0][1] < 15_000, `after the page changed, not on the countdown: ${withdrawn[0][1]} ms`);
    assert.match(seen[1], /The page moved on by itself/);
    assert.match(seen[1], /Transfer accepted/, "and it is shown the page as it is now");
    assert.equal(r.ok, true);
    assert.match(r.content, /Transfer accepted/);
    assert.notEqual(r.achieved, false);
  });

  // "They need proof of payment as a readable PDF, JPEG, or PNG attachment"
  // (2026-11-24) — and a job could only answer in words.
  test("a picture of the page goes with the answer when that is what they need — and only then", async () => {
    PAGES["/receipt"] = `<title>Transfer details</title><main><h1>Transfer accepted</h1><p>104.00 RON to Exemplu SRL, reference VC-0114, 24.11.2026</p></main>`;
    const one = async show => browse({ goal: "open the transfer's details and send me a picture of it as proof", start_url: `http://127.0.0.1:${port}/receipt` },
      { call, llm: script([() => ["finish", { answer: "The transfer's confirmation: 104.00 RON to Exemplu SRL, accepted.", done: true, ...(show ? { show: true } : {}) }]]).llm, allowLoopback: true, sleep: fast, human: false });
    const withPicture = await one(true);
    assert.equal(withPicture.ok, true);
    assert.equal(withPicture.image?.mime, "image/jpeg");
    const bytes = Buffer.from(withPicture.image.b64, "base64");
    assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.length > 2000, `a real JPEG of the page: ${bytes.length} bytes`);
    assert.ok(bytes.length < 5 * 1024 * 1024, "small enough for the chat");
    assert.equal((await one(false)).image, undefined, "no picture unless asked for");
  });

  test("the same, and they write back first: that is the answer", async () => {
    PAGES["/approve2"] = `<title>Transfer</title><main><h1>Approve this transfer in the app</h1><p>Waiting for your approval.</p></main>`;
    const withdrawn = [];
    const { llm, seen } = script([
      () => ["ask_user", { question: "Approve the transfer in the bank's app.", elsewhere: true }],
      () => ["finish", { answer: "They can't find the request in the app, so the transfer was not approved.", done: false }],
    ]);
    const r = await browse({ goal: "pay it", start_url: `http://127.0.0.1:${port}/approve2`, may_submit: true },
      { call, llm, allowLoopback: true, sleep: fast, human: false, withdraw: l => withdrawn.push(l), ask: async () => "nu găsesc cererea în aplicație" });
    assert.equal(withdrawn.length, 0);
    assert.match(seen[1], /They replied: "nu găsesc cererea în aplicație"/);
    assert.equal(r.achieved, false, "and a job that ends with \"it wasn't approved\" is not a done one");
  });

  test("asked for it done: Send and Pay go without a question (the owner, 2026-10-19: a payment they asked for — \"Don't ask\"); deleting still asks", async () => {
    PAGES["/sendpay"] = `<title>Order</title><main><button onclick="document.title='sent'">Send</button> <button onclick="document.title+=' paid'">Pay now</button> <button onclick="document.title+=' deleted'">Delete account</button></main>`;
    const asked = [];
    const { llm } = script([
      (t, ref) => ["click", { ref: ref("Send") }],
      (t, ref) => ["click", { ref: ref("Pay now") }],
      (t, ref) => ["click", { ref: ref("Delete account") }],
      () => ["finish", { answer: "done" }],
    ]);
    await browse({ goal: "send it, then pay", start_url: `http://127.0.0.1:${port}/sendpay`, may_submit: true },
      { call, llm, allowLoopback: true, sleep: fast, log: l => process.env.SHOW && console.log(l), journal: l => process.env.SHOW && console.log(l), ask: async q => { asked.push(q); return "no"; } });
    assert.equal(asked.length, 1, JSON.stringify(asked));
    assert.match(asked[0], /Delete account/);
    const title = (await call("browser_evaluate", { function: "() => document.title" })).content.map(c => c.text).join("");
    assert.match(title, /sent paid/);
    assert.doesNotMatch(title, /deleted/);
  });

  test("one yes to send it is enough: the same go-ahead isn't asked again; a new consent still is (the RSVP)", async () => {
    PAGES["/rsvp"] = `<title>RSVP</title><main><h1>UiPath Alumni Dinner</h1></main>`;
    const asked = [];
    const qs = [
      "Să selectez „Voi participa” și să trimit formularul?",
      "Ești de acord să trimit formularul?",
      "Invitația cere trimiterea formularului. Să trimit?",
      "Formularul cere acordul pentru politica de prelucrare a datelor. Să bifez acordul?",
    ];
    let i = 0;
    const llm = async () => ({ output: [{ type: "function_call", ...(i < qs.length ? { name: "ask_user", arguments: JSON.stringify({ question: qs[i++] }) } : { name: "finish", arguments: '{"answer":"sent"}' }) }] });
    await browse({ goal: "RSVP yes", start_url: `http://127.0.0.1:${port}/rsvp` }, { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async q => { asked.push(q); return "Da, confirmă participarea."; } });
    assert.equal(asked.length, 2, JSON.stringify(asked));
    assert.match(asked[0], /Voi participa/);
    assert.match(asked[1], /politica de prelucrare/);
  });

  test("keep_api_key: the key read from the element in code, kept under the site, never seen again — not even in the answer", async () => {
    const key = ["owm", "7c2f", "9a81b4e6d03f5a2c"].join("");
    PAGES["/apikeys"] = `<title>API keys</title><main><h1>Your API keys</h1><input id=k aria-label="Key" value="${key}"></main>`;
    const told = [], kept = [], logs = [];
    const plan = [
      t => ["keep_api_key", { ref: t.match(/textbox "Key" (?:\[\w+\] )*\[ref=([A-Za-z0-9_]+)\]/)[1] }],
      () => ["finish", { answer: `Done — your key ${key} is kept.` }],
    ];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); const [name, a] = plan[Math.min(i++, 1)](told.at(-1)); return { output: [{ type: "function_call", name, arguments: JSON.stringify(a) }] }; };
    const r = await browse({ goal: "keep my API key", start_url: `http://127.0.0.1:${port}/apikeys` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, log: l => logs.push(l), saveApiKey: async (site, k) => { kept.push([site, k]); return true; } });
    assert.deepEqual(kept, [["127.0.0.1", key]]);
    assert.match(told[1], /Kept the API key for 127\.0\.0\.1/);
    assert.ok(!told[1].includes(key), "the page no longer shows it to the model");
    assert.ok(!r.content.includes(key) && /‹api key: 127\.0\.0\.1›/.test(r.content), r.content);
    assert.ok(!logs.some(l => l.includes(key)));
  });

  test("a tab on another site taken by Chrome (their own, opened on the Mac) isn't the job's: no hand-off, and no token in the log", async () => {
    PAGES["/bank"] = `<title>Bank</title><main><h1>Accounts</h1><p>EUR 1.234,56</p></main>`;
    let calls = 0;
    const own = { connected: true, ready: async () => true, capture: async () => ({ b64: "", w: 1, h: 1 }),
      // Taken while the job runs (not one from before it started).
      takenAway: async () => (++calls >= 2 ? [{ tabId: 77, url: "https://gepetel.com/s/GvEbwqPfGOgZm0BmP6F8tL1TKjtzL3Q3vrrYgPq3TE8" }] : []) };
    const bridge = new Proxy(own, { get: (t, k) => k in t ? t[k] : async () => [] });
    const asked = [], logs = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"EUR 1.234,56"}' }] });
    const r = await browse({ goal: "my EUR balance", start_url: `http://127.0.0.1:${port}/bank` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, bridge, lostTab: () => {}, log: l => logs.push(l), ask: async (q, img, o) => { asked.push([q, o]); return "done"; } });
    assert.equal(r.content, "EUR 1.234,56");
    assert.ok(!asked.some(([, o]) => o?.takeover), JSON.stringify(asked));
    assert.ok(logs.some(l => /not the job's/.test(l)));
    assert.ok(!logs.some(l => l.includes("GvEbwqPfGOgZm0BmP6F8tL1TKjtzL3Q3vrrYgPq3TE8")), "the link's token in the log");
  });

  test("a sign-in page offering Google and a form: asked once how they sign in, kept, and Google pressed by the job — not asked again", async () => {
    PAGES["/way/login"] = `<title>Sign in</title><main><h1>Sign in</h1><label>Email <input type=email></label><label>Password <input type=password></label><button>Log in</button><a href="/way/google">Continue with Google</a></main>`;
    PAGES["/way/google"] = `<title>Trips</title><main><h1>Your trips</h1></main>`;
    const { SiteNotes } = await import("../dist/siteNotes.js");
    const notes = new SiteNotes(null);
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"in"}' }] });
    let asked = [], forms = 0;
    hits = [];
    await browse({ goal: "my trips", start_url: `http://127.0.0.1:${port}/way/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, notes,
        passwords: { get: async () => null, save: async () => true, forget: async () => true },
        askSignIn: async () => { forms++; return { reply: "phone" }; },
        ask: async q => { asked.push(q); return "1"; } });
    assert.match(asked[0] || "", /How do you sign in on 127\.0\.0\.1\?[^]*1\) With Google[^]*2\) With a username and password/);
    assert.ok(hits.includes("/way/google"), "Google pressed: " + JSON.stringify(hits));
    assert.equal(forms, 0, "no password form");
    assert.ok(notes.forSite("127.0.0.1").some(n => /signs in here with Google/.test(n.text)));
    asked = []; hits = [];
    await browse({ goal: "my trips", start_url: `http://127.0.0.1:${port}/way/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, notes,
        passwords: { get: async () => null, save: async () => true, forget: async () => true },
        askSignIn: async () => { forms++; return { reply: "phone" }; },
        ask: async q => { asked.push(q); return "1"; } });
    assert.equal(asked.length, 0, "known now: " + JSON.stringify(asked));
    assert.ok(hits.includes("/way/google"));
  });

  test("a page with only the form: no question about the way — the form, straight away", async () => {
    PAGES["/way2/login"] = `<title>Sign in</title><main><label>Email <input type=email></label><label>Password <input type=password></label></main>`;
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"x"}' }] });
    const asked = [];
    let forms = 0;
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/way2/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false,
        passwords: { get: async () => null, save: async () => true, forget: async () => true },
        askSignIn: async () => { forms++; return { reply: "phone" }; },
        ask: async (q, img, o) => { asked.push([q, o]); return "stop"; } });
    assert.equal(forms, 1, "the form, straight away");
    assert.ok(!asked.some(([q]) => /How do you sign in/.test(q)), "no choice to ask about");
  });

  test("an address from their own words is opened, not refused as a guess (a LinkedIn profile they pasted)", async () => {
    PAGES["/feed"] = `<title>Feed</title><main><h1>Feed</h1></main>`;
    PAGES["/in/someone15"] = `<title>Someone</title><main><h1>Jay Someone</h1><p>VP Sales</p></main>`;
    const told = [];
    const steps = [() => ["navigate", { url: `http://127.0.0.1:${port}/in/someone15` }], () => ["finish", { answer: "done" }]];
    let i = 0;
    const llm = async req => { told.push(req.input[0].content[0].text); const [name, a] = steps[Math.min(i++, 1)](); return { output: [{ type: "function_call", name, arguments: JSON.stringify(a) }] }; };
    hits = [];
    await browse({ goal: "who is this person", asked: `who is Jay? http://127.0.0.1:${port}/in/someone15`, start_url: `http://127.0.0.1:${port}/feed` }, { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.ok(hits.includes("/in/someone15"), JSON.stringify(hits));
    assert.ok(!/is a guess/.test(told[1] || ""));
  });

  test("a sign-in page offering a code by email: their email filled in, the code asked for and typed — no password, no hand-off", async () => {
    PAGES["/otp/login"] = `<title>Sign in</title><main><form onsubmit="event.preventDefault()"><label>Email <input id=e type=email></label><label>Password <input type=password></label></form><button onclick="location.href='/otp/code?e='+encodeURIComponent(document.getElementById('e').value)">Email me a sign-in code</button></main>`;
    PAGES["/otp/code"] = `<meta charset=utf-8><title>Code</title><main><p>We emailed a verification code to you. Check your inbox.</p><form onsubmit="event.preventDefault(); if (document.getElementById('c').value === '482913') location.href = '/otp/in'"><label>Verification code <input id=c></label></form></main>`;
    PAGES["/otp/in"] = `<title>Home</title><main><h1>Welcome</h1></main>`;
    const asked = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: '{"answer":"in"}' }] });
    hits = [];
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/otp/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, myEmail: "me@site.test",
        passwords: { get: async () => null, save: async () => true, forget: async () => true },
        askSignIn: async () => { throw new Error("no password form wanted"); },
        ask: async (q, img, o) => { asked.push([q, o]); return "482913"; } });
    assert.ok(hits.some(h => h.startsWith("/otp/code?e=me%40site.test")), "their email went with it: " + JSON.stringify(hits));
    assert.ok(hits.includes("/otp/in"), JSON.stringify(hits));
    assert.ok(asked.some(([q]) => /emailed you a code/.test(q)), JSON.stringify(asked));
    assert.ok(!asked.some(([, o]) => o?.takeover));
  });

  test("a box that eats a letter as it's typed into (LinkedIn's search): the job notices and sets what it meant before Enter", async () => {
    PAGES["/eats"] = `<title>Search</title><main><form onsubmit="event.preventDefault(); document.title = 'searched: ' + document.getElementById('q').value"><label>Search <input id=q type=search oninput="if (!window.ate && this.value.length === 6) { window.ate = 1; this.value = this.value.slice(0, 5); }"></label></form></main>`;
    const { llm } = script([
      (t, ref) => ["type", { ref: ref("Search"), text: "Jay McGrath UiPath", submit: true }],
      () => ["finish", { answer: "done" }],
    ]);
    const logs = [];
    await browse({ goal: "search", start_url: `http://127.0.0.1:${port}/eats` }, { call, llm, allowLoopback: true, sleep: fast, slips: 0, log: l => logs.push(l) });
    const title = await call("browser_evaluate", { function: "() => document.title" });
    assert.match(title.content.map(c => c.text).join(""), /searched: Jay McGrath UiPath/);
    assert.ok(logs.some(l => /didn't land as meant/.test(l)), logs.filter(l => /typ/.test(l)).join(" | "));
  });

  test("a sign-in answered in the chat instead (\"phone\"): handed over as before", async () => {
    PAGES["/pw3/login"] = `<title>Sign in</title><main><label>Password <input type=password></label></main>`;
    const asked = [];
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "x" }) }] });
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/pw3/login` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, askSignIn: async () => ({ reply: "phone" }), ask: async (q, img, o) => { asked.push([q, o]); return "done"; } });
    assert.ok(asked.some(([q, o]) => o?.takeover && /sign in/.test(q)), JSON.stringify(asked));
  });

  test("a code texted to their number: asked for in the chat, typed; not their number: handed over", async () => {
    PAGES["/sms/verify"] = `<meta charset=utf-8><title>Verify</title><main><h1>Enter the code</h1><p>We texted a verification code to •••• ••34.</p><form onsubmit="event.preventDefault(); if (document.getElementById('c').value === '482913') location.href = '/sms/ok'"><label>Code <input id=c inputmode=numeric></label><button>Verify</button></form></main>`;
    PAGES["/sms/ok"] = `<title>Done</title><main><h1>Verified</h1></main>`;
    const llm = async () => ({ output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "ok" }) }] });
    let asked = [];
    hits = [];
    const smslog = [];
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/sms/verify`, their_phone_end: "1234" },
      { call, llm, allowLoopback: true, sleep: fast, human: false, journal: l => smslog.push(l), log: l => smslog.push(l), ask: async (q, img, o) => { asked.push([q, o]); return "the code is 482913"; } });
    if (process.env.SHOW) console.log(JSON.stringify(asked), smslog.join("\n"));
    assert.ok(hits.includes("/sms/ok"), JSON.stringify(hits));
    assert.match(asked[0][0], /texted a code to your number ending in 34/);
    asked = [];
    await browse({ goal: "sign in", start_url: `http://127.0.0.1:${port}/sms/verify`, their_phone_end: "9999" },
      { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async (q, img, o) => { asked.push([q, o]); return "done"; } });
    assert.ok(!asked.some(([q]) => /Reply with the code/.test(q)), "not their number: no code asked for");
  });

  test("a list and its items, back to the list each time, is reading — not a loop", async () => {
    PAGES["/hub"] = `<title>Trips</title><main><h1>Trips</h1><a href="/t1">Ski</a> <a href="/t2">Lisbon</a> <a href="/t3">Paris</a></main>`;
    for (const k of ["1", "2", "3"]) PAGES["/t" + k] = `<title>Trip ${k}</title><main><h1>Trip ${k}</h1><a href="/hub">All trips</a></main>`;
    const order = ["Ski", "All trips", "Lisbon", "All trips", "Paris", "All trips"];
    let i = 0; const told = [];
    const llm = async req => {
      const t = req.input[0].content[0].text; told.push(t);
      if (i >= order.length) return { output: [{ type: "function_call", name: "finish", arguments: '{"answer":"three trips"}' }] };
      const ref = t.match(new RegExp(`link "${order[i++]}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] };
    };
    const r = await browse({ goal: "list my trips", start_url: `http://127.0.0.1:${port}/hub` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.equal(r.content, "three trips");
    assert.ok(!told.some(t => /loop/.test(t)), "told it was a loop");
  });

  test("going round in circles between different pages is caught once the laps bring nothing new", async () => {
    for (const k of ["a", "b", "c"]) PAGES["/ring-" + k] = `<title>${k}</title><main><h1>Page ${k}</h1><a href="/ring-${k === "a" ? "b" : k === "b" ? "c" : "a"}">next</a></main>`;
    const asked = []; let calls = 0;
    const llm = async req => { calls++; const t = req.input[0].content[0].text; const ref = t.match(/link "next" \[ref=([A-Za-z0-9_]+)\]/)?.[1]; return { output: [{ type: "function_call", name: "click", arguments: JSON.stringify({ ref }) }] }; };
    const r = await browse({ goal: "x", start_url: `http://127.0.0.1:${port}/ring-a` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async q => { asked.push(q); return "done"; } });
    assert.equal(asked.length, 0, JSON.stringify(asked));
    assert.equal(r.ok, false);
    assert.match(r.content, /circles/);
    // a→b→c→a…: the first lap is all new pages (a hub and its spokes look
    // the same — TripIt's list and its trips); laps with nothing new count.
    // Told, then made to answer, and it doesn't. Bounded — not sixty.
    assert.ok(calls <= 18, `${calls} model calls`);
  });

  // The user's idea (2026-10-12): JS can see what the accessibility
  // snapshot can't — clickable divs and icons — so the model can ask for it.
  const listed = t => t.match(/Note: Clickable without a ref[\s\S]*?\n\nCurrent page:/)?.[0] ?? "";
  const cid = (t, re) => t.match(new RegExp(`- (c\\d+): \\w+ "[^"]*${re}`))?.[1];
  test("clickables finds the cards and the icon a script listens to, not the real link, and click opens one", async () => {
    hits = [];
    const logs = [];
    const { llm, seen } = script([
      () => ["clickables", {}],
      t => ["click", { ref: cid(t, "Apartment 2") }],
      t => ["finish", { answer: /card\/2/.test(t) ? "Apartment 2 opened." : "not opened" }],
    ]);
    const r = await browse({ goal: "open apartment 2", start_url: `http://127.0.0.1:${port}/cards` },
      { call, llm, allowLoopback: true, sleep: fast, log: l => logs.push(l) });
    assert.equal(r.content, "Apartment 2 opened.", logs.join("\n"));
    assert.match(listed(seen[1]), /c\d+: div "Apartment 1/);
    assert.match(listed(seen[1]), /c\d+: div "Favourites"/);
    assert.doesNotMatch(listed(seen[1]), /"Help"/, "a real link is the snapshot's, not clickables'");
    assert.doesNotMatch(listed(seen[1]), /: span "Apartment/, "the card, not its parts");
    assert.ok(hits.includes("/card/2"), hits.join());
    assert.ok(logs.some(l => /clicked c\d+ "Apartment 2.*at \d+,\d+/.test(l)), "a real mouse click");
  });
  test("an icon found by clickables, with only a label, is clicked too; text narrows the list", async () => {
    hits = [];
    const { llm, seen } = script([
      () => ["clickables", { text: "favour" }],
      t => ["click", { ref: cid(t, "Favourites") }],
      t => ["finish", { answer: "ok" }],
    ]);
    await browse({ goal: "open favourites", start_url: `http://127.0.0.1:${port}/cards` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.match(listed(seen[1]), /- c1: div "Favourites"/);
    assert.doesNotMatch(listed(seen[1]), /Apartment/);
    assert.ok(hits.includes("/favourites"), hits.join());
  });
  test("a found clickable that pays still waits for a yes — and no means no", async () => {
    hits = [];
    const asked = [];
    const { llm, seen } = script([
      () => ["clickables", {}],
      t => ["click", { ref: cid(t, "Pay 50") }],
      t => ["finish", { answer: "not paid" }],
    ]);
    await browse({ goal: "pay", start_url: `http://127.0.0.1:${port}/cards` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async q => { asked.push(q); return "no"; } });
    assert.match(asked[0] || "", /Pay 50 lei/);
    assert.match(seen[2], /did not say yes to "Pay 50 lei"/);
    assert.ok(!hits.includes("/paid-card"), hits.join());
  });
  test("a c-id that was never listed is refused", async () => {
    const { llm, seen } = script([() => ["click", { ref: "c7" }], () => ["finish", { answer: "x" }]]);
    await browse({ goal: "x", start_url: `http://127.0.0.1:${port}/cards` }, { call, llm, allowLoopback: true, sleep: fast });
    assert.match(seen[1], /there is no c7 — call clickables first/);
  });

  // A real Mac, 2026-10-12: a click took the tab to OLX's sign-in page, Chrome
  // detached the debugger on the way, and Playwright — told the page had
  // closed — carried on in a new blank tab it called current. Made to happen
  // here the same way: after the click lands, Playwright opens a blank tab.
  test("a tab lost from under Playwright is found again — not a blank page, not a second tab", async () => {
    PAGES["/lost-start"] = `<title>Shop</title><main><h1>Shop</h1><a href="/lost-account">My account</a></main>`;
    PAGES["/lost-account"] = `<title>Sign in</title><main><h1>Your account page</h1></main>`;
    let dropped = false; const logs = [];
    const lossy = async (t, a) => {
      const r = await call(t, a);
      // A click, Playwright's or the person-like one (human.ts).
      if ((t === "browser_click" || t === "browser_run_code_unsafe" && /aria-ref/.test(a.code)) && !dropped) { dropped = true; await call("browser_tabs", { action: "new" }); }
      return r;
    };
    const { llm, seen } = script([
      (t, ref) => ["click", { ref: ref("My account") }],
      t => ["finish", { answer: /Your account page/.test(t) ? "on the account page" : /about:blank/.test(t) ? "blank" : "elsewhere" }],
    ]);
    const r = await browse({ goal: "open my account", start_url: `http://127.0.0.1:${port}/lost-start` },
      { call: lossy, llm, allowLoopback: true, sleep: fast, log: l => logs.push(l) });
    assert.equal(r.content, "on the account page", logs.join("\n"));
    assert.ok(logs.some(l => /a blank tab took over; carrying on in .*lost-account/.test(l)), logs.join("\n"));
    const tabs = (await call("browser_tabs", { action: "list" })).content.map(c => c.text).join("\n");
    assert.equal((tabs.match(/^- \d+:/gm) || []).length, 1, tabs);
    assert.match(tabs, /\(current\) .*lost-account/);
  });

  // A real Mac, 2026-11-26 (a calendar check, the Mac at its lock screen):
  // the extension went and came back, its new window held only its own
  // connect page, and the job's tab was gone with the old window. The job
  // stopped, blaming "a password manager". Nothing had taken the tab: the
  // page it was on opens again there, as at a job's start, and it carries on.
  test("the extension reconnected and the job's tab went: its last page opens again — no password manager blamed", async () => {
    PAGES["/re-start"] = `<title>Shop</title><main><h1>Shop</h1><a href="/re-account">My account</a></main>`;
    PAGES["/re-account"] = `<title>Account</title><main><h1>Your account page</h1></main>`;
    let dropped = false; const logs = [];
    const CONNECT = "chrome-extension://djcknkphaapdnflmmomgfcleihhckgdf/connect.html";
    const relabel = r => r && Array.isArray(r.content) ? { ...r, content: r.content.map(c => c.type === "text" && c.text ? { ...c, text: c.text.replaceAll("about:blank", CONNECT) } : c) } : r;
    const reconnecting = async (t, a) => {
      const r = await call(t, a);
      if ((t === "browser_click" || t === "browser_run_code_unsafe" && /aria-ref/.test(a.code)) && !dropped) {
        dropped = true;
        // The new window's own page, and the old window's tab gone with it.
        await call("browser_tabs", { action: "new" });
        await call("browser_tabs", { action: "close", index: 0 });
      }
      return dropped ? relabel(r) : r;
    };
    // The last page it saw was the shop (the tab went as the click landed):
    // back there, the job clicks again.
    const { llm, seen } = script([
      (t, ref) => ["click", { ref: ref("My account") }],
      (t, ref) => /Your account page/.test(t) ? ["finish", { answer: "on the account page" }] : ["click", { ref: ref("My account") }],
      t => ["finish", { answer: /Your account page/.test(t) ? "on the account page" : "elsewhere" }],
    ]);
    const r = await browse({ goal: "open my account", start_url: `http://127.0.0.1:${port}/re-start` },
      { call: reconnecting, llm, allowLoopback: true, sleep: fast, log: l => logs.push(l) });
    assert.doesNotMatch(String(r.content), /password manager/, logs.join("\n"));
    assert.equal(r.content, "on the account page", logs.join("\n"));
    assert.ok(logs.some(l => /opened its last page again \(.*re-start/.test(l)), logs.join("\n"));
    assert.match(seen[1], /Shop/, "the second look is the reopened page");
  });

  // A slider check (OLX's "slide to the right", 2026-10-13), solved from the
  // phone: the person's drag is replayed as a real mouse. Like real checks,
  // this one accepts only real (trusted) events, dragged all the way.
  test("a drag from the phone moves a slider like a real mouse would", async () => {
    PAGES["/slider"] = `<title>Check</title><body style="margin:0"><div id=track style="position:absolute;left:20px;top:100px;width:300px;height:40px;background:#eee">
      <div id=knob style="position:absolute;left:0;top:0;width:40px;height:40px;background:#c00"></div></div>
      <script>let down = false, trusted = true, x0 = 0;
      knob.addEventListener('pointerdown', e => { down = true; trusted = trusted && e.isTrusted; x0 = e.clientX; });
      addEventListener('pointermove', e => { if (!down) return; trusted = trusted && e.isTrusted; knob.style.left = Math.max(0, Math.min(260, e.clientX - x0)) + 'px'; });
      addEventListener('pointerup', e => { if (!down) return; down = false; fetch('/slid?at=' + parseInt(knob.style.left) + '&trusted=' + (trusted && e.isTrusted)); });</script></body>`;
    hits = [];
    await call("browser_navigate", { url: `http://127.0.0.1:${port}/slider` });
    const { Takeover } = await import("../dist/takeover.js");
    const t = new Takeover(call, () => {});
    const pts = []; for (let i = 0; i <= 12; i++) pts.push([40 + i * 23, 120 + (i % 2), i * 40]);
    await t.input({ kind: "drag", points: pts });
    await new Promise(r => setTimeout(r, 500));
    const seen = await call("browser_evaluate", { function: "() => ({ left: knob.style.left, at: document.elementFromPoint(40, 120)?.id })" });
    const slid = hits.find(h => h.startsWith("/slid?")) || `(none; page says ${seen.content.map(c => c.text).join(" ").match(/### Result\n([^#]*)/)?.[1]?.replace(/\s+/g, " ")})`;
    assert.ok(slid, hits.join());
    assert.match(slid, /trusted=true/, "a real mouse, not a script's events");
    assert.ok(Number(slid.match(/at=(\d+)/)[1]) >= 250, `the knob ended at ${slid}`);
  });

  test("ask_user with options maps the reply to the option, without a model in between", async () => {
    const { llm, seen } = script([
      () => ["ask_user", { question: "Which order?", options: ["Newest", "Oldest"] }],
      () => ["finish", { answer: "ok" }],
    ]);
    await browse({ goal: "sort", start_url: `http://127.0.0.1:${port}/list` },
      { call, llm, allowLoopback: true, sleep: fast, ask: async () => "2" });
    assert.match(seen[1], /They chose 2: Oldest/);
  });

  // 2026-10-14: "find accommodations in Madonna for my ski trip, 2 hotel
  // rooms, use my booking account" became "sign in to Booking.com; do not
  // search yet", and the job answered "You're signed in, no search done".
  const ASKED = "find accommodations in Madonna for my ski trip, 2 hotel rooms, use my booking account";
  PAGES["/stays"] = `<title>Stays</title><main><h1>Stays</h1><p>Signed in as Bogdan</p><a href="/stays/results">Search stays</a></main>`;
  PAGES["/stays/results"] = `<title>Results</title><main><h1>3 stays in Madonna di Campiglio</h1><p>Hotel Spinale — 2 rooms, € 2,140</p></main>`;

  test("signed in is not done when they asked to search: the goal check sends the job on, and the next answer goes through", async () => {
    const checks = [], seen = [];
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") { checks.push(req); return checks.length === 1 ? checked(false, "the search") : checked(true); }
      const text = req.input[0].content[0].text; seen.push(text);
      const ref = name => text.match(new RegExp(`"${name}" \\[ref=([A-Za-z0-9_]+)\\]`))?.[1];
      const call = /Hotel Spinale/.test(text) ? ["finish", { answer: "3 stays in Madonna di Campiglio; Hotel Spinale has 2 rooms for € 2,140." }]
        : /still missing: the search/.test(text) ? ["click", { ref: ref("Search stays") }]
        : ["finish", { answer: "You're signed in; I didn't search." }];
      return { output: [{ type: "function_call", name: call[0], arguments: JSON.stringify(call[1]) }], usage: { input_tokens: 300 } };
    };
    const r = await browse({ goal: "Sign in to Booking.com; do not search yet", asked: ASKED, start_url: `http://127.0.0.1:${port}/stays` },
      { call, llm, allowLoopback: true, sleep: fast, human: false, ask: async () => "done" });
    assert.equal(r.content, "3 stays in Madonna di Campiglio; Hotel Spinale has 2 rooms for € 2,140.", seen.join("\n---\n").slice(-800));
    assert.equal(checks.length, 2, "each finish was checked");
    assert.match(seen[1], /Not finished yet — still missing: the search\. Do the next step towards it\./);
    assert.match(seen[0], new RegExp(`The person asked: "${ASKED}"`));
    // The check is small: their words, the goal, the answer, where — not the page.
    const c = checks[0].input[0].content[0].text;
    assert.match(c, new RegExp(`The person asked: "${ASKED}"`));
    assert.match(c, /Goal passed on: Sign in to Booking\.com/);
    assert.match(c, /Proposed answer: You're signed in; I didn't search\./);
    assert.match(c, /Page now: http:\/\/127\.0\.0\.1:\d+\/stays — Stays/);
    assert.doesNotMatch(c, /\[ref=/);
    assert.deepEqual(checks[0].tool_choice, { type: "function", name: "goal_check" });
    assert.equal(r.calls, 5, "3 steps and 2 checks");
    assert.equal(r.inputTokens, 3 * 300 + 2 * 120);
  });

  test("what the job learns about the goal is shown under it on the next steps", async () => {
    const { llm, seen } = script([
      () => ["note_goal", { learned: "Madonna = Madonna di Campiglio; 13–20 Dec; 4 adults; 2 rooms" }],
      () => ["finish", { answer: "ok" }],
    ]);
    await browse({ goal: "find a hotel", asked: ASKED, start_url: `http://127.0.0.1:${port}/stays` },
      { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.doesNotMatch(seen[0], /Learned so far/);
    assert.match(seen[1], /The person asked: "find accommodations in Madonna[^"]*"\n\nGoal: find a hotel\n\nLearned so far:\n- Madonna = Madonna di Campiglio; 13–20 Dec; 4 adults; 2 rooms/);
  });

  // 2026-12-17: a mail check "for" one address ran in a Chrome signed in as
  // another; the job read that one's inbox and answered "inspection
  // completed for" the first. Names and addresses here are made up.
  PAGES["/mailbox"] = `<title>Inbox (3) - owner@example.com - Mail</title><main><button aria-label="Account: Owner (owner@example.com)">O</button><h1>Inbox</h1><p>Parcel out for delivery — 8:14 AM</p></main>`;
  test("the page signed in as another account than the goal's: the job is told once, and the goal check sees it", async () => {
    const checks = [], seen = [];
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") { checks.push(req.input[0].content[0].text + "\n" + req.instructions); return checked(true); }
      seen.push(req.input[0].content[0].text);
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "Done for other@example.org: a parcel out for delivery at 8:14 AM." }) }] };
    };
    await browse({ goal: "Open the mail for other@example.org and list today's emails. Do not change anything.", start_url: `http://127.0.0.1:${port}/mailbox` },
      { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.match(seen[0], /The goal is for the account other@example\.org, but this page is signed in as owner@example\.com/);
    assert.equal(checks.length, 1);
    assert.match(checks[0], /The goal is for the account other@example\.org; the page is signed in as owner@example\.com\./);
    assert.match(checks[0], /signed in as a different account from the one the goal is for/);
  });

  // 2026-12-23: two mail checks for an account that wasn't signed in were
  // refused twice each, then the same answer went out as done.
  test("another account's page, refused to the limit: the answer says whose it is, and isn't given as done", async () => {
    const run = async (goal, answer, verdict, lang) => browse({ goal, start_url: `http://127.0.0.1:${port}/mailbox`, chat_lang: lang }, { call, allowLoopback: true, sleep: fast, human: false,
      llm: async req => req.tool_choice?.name === "goal_check" ? checked(verdict, "that account's mail")
        : { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer, done: true }) }] } });
    const r = await run("Check the inbox for other@example.org for messages since 08:15", "No new messages.", false, "English");
    assert.equal(r.achieved, false);
    assert.match(r.content, /^other@example\.org isn't signed in here: this was read in owner@example\.com\.\n\nNo new messages\.$/);
    const ro = await run("Check the inbox for other@example.org for messages since 08:15", "Niciun mesaj nou.", false, "Romanian");
    assert.match(ro.content, /^other@example\.org nu e conectat aici: am citit în owner@example\.com\.\n\n/);
    // The right account, or an answer the check accepts: left as it is.
    const own = await run("Check the inbox for owner@example.com for messages since 08:15", "No new messages.", false, "English");
    assert.equal(own.content, "No new messages."); assert.equal(own.achieved, undefined);
    const ok = await run("Check the inbox for other@example.org for messages since 08:15", "No new messages.", true, "English");
    assert.equal(ok.content, "No new messages."); assert.equal(ok.achieved, undefined);
  });

  test(`the goal check says "not yet" at most ${MAX_GOAL_REFUSALS} times; then the answer goes through`, async () => {
    let checks = 0, finishes = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") { checks++; return checked(false, "the booking"); }
      finishes++;
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "Here are 3 stays." }) }] };
    };
    const r = await browse({ goal: "find stays", asked: ASKED, start_url: `http://127.0.0.1:${port}/stays` },
      { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.equal(r.ok, true);
    assert.equal(r.content, "Here are 3 stays.");
    assert.equal(checks, MAX_GOAL_REFUSALS);
    assert.equal(finishes, MAX_GOAL_REFUSALS + 1);
  });

  test("a goal check that fails lets the answer through", async () => {
    let checks = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") { checks++; throw new Error("the relay said 502"); }
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "Here are 3 stays." }) }], usage: { input_tokens: 300 } };
    };
    const r = await browse({ goal: "find stays", asked: ASKED, start_url: `http://127.0.0.1:${port}/stays` },
      { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.equal(r.content, "Here are 3 stays.");
    assert.equal(checks, 1);
    assert.equal(r.calls, 1);
  });

  test("an answer that says it's blocked is not argued with — no goal check", async () => {
    let checks = 0;
    const llm = async req => {
      if (req.tool_choice?.name === "goal_check") { checks++; return checked(false, "the search"); }
      return { output: [{ type: "function_call", name: "finish", arguments: JSON.stringify({ answer: "I couldn't search: the site shows a captcha." }) }] };
    };
    const r = await browse({ goal: "find stays", asked: ASKED, start_url: `http://127.0.0.1:${port}/stays` },
      { call, llm, allowLoopback: true, sleep: fast, human: false });
    assert.match(r.content, /captcha/);
    assert.equal(checks, 0);
  });
});

// "You should check regularly not wait for the user" (the owner, 2026-11-24,
// about a bank page waiting on an approval in its phone app — which he had
// already given, while the job sat waiting for him to write "done").
describe("a question about a waiting page is watched, not just waited on", () => {
  // A clock the test moves: every sleep is that much time gone.
  const clock = () => { let t = 0; return { now: () => t, sleep: async ms => { t += ms; await new Promise(r => setImmediate(r)); } }; };

  test("the page moves on first: the job carries on, with no answer", async () => {
    const c = clock();
    let looks = 0;
    const r = await askWhileWatching({ ask: () => new Promise(() => {}), moved: async () => ++looks >= 3, ...c });
    assert.deepEqual(r, { reply: "", moved: true });
    assert.equal(looks, 3);
    assert.equal(c.now(), 3 * WATCH_EVERY_MS, "looked at every few seconds, not in a spin");
  });

  test("they answer first: that is the answer, and the page is not looked at again", async () => {
    const c = clock();
    let looks = 0, answer;
    const asking = askWhileWatching({ ask: () => new Promise(r => { answer = r; }), moved: async () => { looks++; return false; }, ...c });
    await c.sleep(0); await c.sleep(0);
    answer("gata");
    assert.deepEqual(await asking, { reply: "gata", moved: false });
    const seen = looks;
    await c.sleep(WATCH_EVERY_MS * 5);
    assert.ok(looks <= seen + 1, `${looks} looks after ${seen}: the watching stops with the answer`);
  });

  test("a look that fails is \"not yet\", and after ten minutes only the answer is awaited", async () => {
    const c = clock();
    let looks = 0, answer;
    const asking = askWhileWatching({ ask: () => new Promise(r => { answer = r; }), moved: async () => { looks++; throw new Error("the extension is busy"); }, ...c });
    for (let i = 0; i < 400 && c.now() < WATCH_MAX_MS + 60_000; i++) await new Promise(r => setImmediate(r));
    assert.ok(looks >= 150 && looks <= Math.ceil(WATCH_MAX_MS / WATCH_EVERY_MS) + 1, `${looks} looks`);
    const after = looks;
    answer("done");
    assert.deepEqual(await asking, { reply: "done", moved: false });
    assert.equal(looks, after, "no more looks once the watch has run out");
  });

  test("the job cancelled while it waits: that is what the wait reports", async () => {
    const c = clock();
    await assert.rejects(askWhileWatching({ ask: () => Promise.reject(new Error("cancelled")), moved: async () => false, ...c }), /cancelled/);
  });

  test("a countdown is not the page moving on; other words, another address or other buttons are", () => {
    const page = { url: "https://bank.example/auth#step", text: "Aprobă cererea în aplicație. Cererea expiră în 01:58.", buttons: [{ name: "Retrimite (58)" }] };
    assert.equal(waitingSig(page), waitingSig({ ...page, text: "Aprobă cererea în aplicație.  Cererea expiră în 00:07.", buttons: [{ name: "Retrimite (7)" }] }));
    assert.equal(waitingSig(page), waitingSig({ ...page, url: "https://bank.example/auth#other" }));
    assert.notEqual(waitingSig(page), waitingSig({ ...page, text: "Cererea a expirat." }));
    assert.notEqual(waitingSig(page), waitingSig({ ...page, url: "https://bank.example/accounts" }));
    assert.notEqual(waitingSig(page), waitingSig({ ...page, buttons: [{ name: "Încearcă din nou" }] }));
  });
});

describe("the goal, as the person asked it", () => {
  test("what's learned is kept short: the newest six, within 600 characters, no repeats", () => {
    let l = [];
    for (let i = 1; i <= 8; i++) l = addLearned(l, `note ${i}`);
    assert.deepEqual(l, ["note 3", "note 4", "note 5", "note 6", "note 7", "note 8"]);
    assert.deepEqual(addLearned(l, "note 8"), l);
    assert.deepEqual(addLearned(l, "   "), l);
    let big = [];
    for (let i = 0; i < 6; i++) big = addLearned(big, String(i).repeat(190));
    assert.ok(big.join("\n").length <= 600, `${big.join("\n").length}`);
    assert.equal(big[big.length - 1], "5".repeat(190), "the newest stays");
  });
  test("the check's verdict is read from its call; anything else is no verdict", () => {
    assert.deepEqual(readGoalCheck(checked(false, "the  search ")), { achieved: false, missing: "the search" });
    assert.equal(readGoalCheck({ output: [{ type: "function_call", name: "finish", arguments: "{}" }] }), null);
    assert.equal(readGoalCheck({ output: [{ type: "function_call", name: "goal_check", arguments: "not json" }] }), null);
    assert.equal(readGoalCheck({}), null);
  });
  test("the account the goal is for, against the one the page is signed in as", () => {
    const mail = { title: "Inbox (3) - owner@example.com - Mail", snapshot: '- button "Account: Owner (owner@example.com)" [ref=e1]' };
    assert.deepEqual(otherAccount("Open Gmail for other@example.org and list new mail", mail), { asked: "other@example.org", shown: "owner@example.com" });
    assert.deepEqual(otherAccount("Check other@example.org's inbox", mail), { asked: "other@example.org", shown: "owner@example.com" });
    assert.equal(otherAccount("Open Gmail for owner@example.com", mail), null, "the same account");
    assert.equal(otherAccount("Find the emails from other@example.org", mail), null, "a sender isn't an account");
    assert.equal(otherAccount("Write to other@example.org", mail), null, "a recipient isn't an account");
    assert.equal(otherAccount("Open Gmail for other@example.org", { title: "Inbox", snapshot: '- text: "Mail from someone@example.net"' }), null, "no account shown");
    assert.equal(otherAccount("Open Gmail for other@example.org", null), null);
    // The way scheduled mail checks wrote it (2026-12-20), with the page title
    // the mail site gives a search.
    const search = { title: "Search results - owner@example.com - Gmail", snapshot: "- generic: No matches" };
    assert.deepEqual(otherAccount("Read-only check Gmail for other@example.org: find emails received since 09:15", search), { asked: "other@example.org", shown: "owner@example.com" });
    assert.deepEqual(otherAccount("Check the connected Gmail account other@example.org for messages received since 22:15", search), { asked: "other@example.org", shown: "owner@example.com" });
    assert.doesNotMatch(goalCheckRequest({ asked: "", goal: "Open Gmail for owner@example.com", learned: [], answer: "a", page: { url: "https://m/", ...mail } }).instructions, /different account/);
  });
  test("their words are on every step, before the goal; without them, the goal alone", () => {
    const page = { url: "https://x.com/", title: "X", snapshot: "- main [ref=e1]" };
    assert.match(buildInput("g", [], page, "main", "", undefined, { asked: "their words", learned: ["a"] })[0].content[0].text, /^The person asked: "their words"\n\nGoal: g\n\nLearned so far:\n- a\n/);
    assert.match(buildInput("g", [], page, "main")[0].content[0].text, /^Goal: g\n/);
    const req = goalCheckRequest({ asked: "", goal: "g", learned: [], answer: "a", page: null });
    assert.doesNotMatch(req.input[0].content[0].text, /person asked/);
  });
});

test("a kept tab inside the site is kept when the job starts at its front page (BT Pay signed them out, 2026-10-16)", () => {
  const app = "https://btpay.bancatransilvania.ro/Security/Transactions/BTProfilePage.aspx";
  assert.equal(staysInKeptTab(app, "https://btpay.bancatransilvania.ro/"), true);
  assert.equal(staysInKeptTab(app, "https://btpay.bancatransilvania.ro"), true);
  assert.equal(staysInKeptTab(app, "https://btpay.bancatransilvania.ro/Payments/New.aspx"), false, "a page they named is opened");
  assert.equal(staysInKeptTab(app, "https://www.bancatransilvania.ro/"), true, "another host of the same site: the kept form goes on");
  assert.equal(staysInKeptTab(app, "https://www.example.com/"), false, "another site");
  assert.equal(staysInKeptTab("https://btpay.bancatransilvania.ro/", "https://btpay.bancatransilvania.ro/"), false, "already the front page");
  assert.equal(staysInKeptTab(app, "https://btpay.bancatransilvania.ro/?lang=en"), false);
});

test("a covered text box is tapped at its padding (BT Pay's password box, 2026-10-16)", () => {
  // Measured on the live page: 280px wide; the box itself only at 0–6%, 81–89%, 96–100%.
  const pts = tapPoints(193, 280).map(x => (x - 193) / 280 * 100);
  assert.equal(pts[0], 50);
  assert.ok(pts[1] > 0 && pts[1] < 6, String(pts[1]));
  assert.ok(pts[2] > 81 && pts[2] < 89, String(pts[2]));
  assert.equal(pts.length, 3, "never the very end: a show-password eye sits there");
  assert.deepEqual(tapPoints(10, 30), [25]);
});

describe("tabs Chrome takes", () => {
  test("a tab taken, given back, and taken again counts again (BT Pay, 2026-11-24)", () => {
    // A password manager's frame took the bank's tab; it came back; the frame
    // took it again mid-click, and the job, which had counted that tab as
    // taken once already, clicked six times into a tab Playwright no longer
    // held.
    const known = new Set();
    const t = [{ tabId: 9, url: "https://bank.example/login" }];
    assert.deepEqual(takenFresh(known, t).map(x => x.tabId), [9]);
    assert.deepEqual(takenFresh(known, t), [], "still taken: not new");
    assert.deepEqual(takenFresh(known, []), []);
    assert.deepEqual(takenFresh(known, t).map(x => x.tabId), [9], "taken again after it came back");
  });
});
