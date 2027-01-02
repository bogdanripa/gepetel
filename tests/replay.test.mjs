// The replay cases themselves, and the judge that reads a run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
process.env.OPENAI_API_KEY ||= "test-key-unused";   // oai.js builds its client on import
const { judge } = await import("../dist/replay.js");
const cases = JSON.parse(fs.readFileSync(new URL("../replays/cases.json", import.meta.url), "utf8"));

test("saying nothing, reacting, and speaking are told apart", () => {
  assert.deepEqual(judge({ quiet: true }, "no answer", []), []);
  assert.deepEqual(judge({ quiet: true }, "", []), []);
  assert.deepEqual(judge({ quiet: true }, "👍", []), []);
  assert.equal(judge({ quiet: true }, "Exactly. Now I just have to justify my place here", []).length, 1);
  assert.equal(judge({ silent: true }, "👍", []).length, 1, "a reaction is not silence");
});

test("what must and must not be said, and what must be called", () => {
  assert.deepEqual(judge({ yes: ["\\b3\\b"], no: ["no counter"] }, "3 left today, of 20.", []), []);
  assert.equal(judge({ no: ["delete"] }, "Delete that message now", []).length, 1, "case does not hide it");
  assert.deepEqual(judge({ calls: ["set_house_rule"] }, "👍", ["set_house_rule"]), []);
  assert.equal(judge({ calls: ["set_house_rule"] }, "Got it", []).length, 1);
  assert.deepEqual(judge({ callsAny: ["cancel_my_reminder", "list_my_reminders"] }, "x", ["list_my_reminders"]), []);
  assert.equal(judge({ maxChars: 10 }, "much longer than ten", []).length, 1);
  assert.deepEqual(judge({ is: "NO" }, "NO", []), []);
  assert.equal(judge({ is: "no" }, "yes", []).length, 1);
});

test("every case says what kind it is and what should happen", () => {
  assert.ok(cases.length >= 25);
  for (const c of cases) {
    assert.ok(c.name && ["group", "dm", "gate", "work-claim", "follow-up", "gossip", "pushback", "annoyed", "sheet-pass"].includes(c.kind), c.name);
    assert.ok(c.expect && Object.keys(c.expect).length, `${c.name}: expects something`);
    for (const r of [...(c.expect.yes || []), ...(c.expect.no || [])]) assert.doesNotThrow(() => new RegExp(r, "iu"), `${c.name}: /${r}/`);
  }
  assert.ok(cases.some(c => c.expect.calls?.includes("create_poll")), "restraint is checked against usefulness too");
});

// This repository is public. A replay is the shape of what happened, never
// the conversation: no real address, no real number, no one's real ID.
test("no case carries a real address or number", () => {
  const all = JSON.stringify(cases);
  assert.doesNotMatch(all, /@(gmail|yahoo|genez|genezio)\./i);
  const numbers = all.match(/\+?\d[\d ]{8,}\d/g) || [];
  for (const n of numbers) assert.ok(/^(\+?40 ?750 ?271 ?099|0{9,}|05?0{8,}|20\d\d)/.test(n.replace(/\s+/g, " ").trim()) || /^\+?40\s?750/.test(n), `a number that is not his own or a placeholder: ${n}`);
});

test("a case can say what a call must carry", () => {
  const e = { args: { set_reminder: { by_call: true } } };
  assert.deepEqual(judge(e, "te sun", ["set_reminder"], [{ tool: "set_reminder", what: "x", by_call: true }]), []);
  assert.equal(judge(e, "ok", ["set_reminder"], [{ tool: "set_reminder", what: "x" }]).length, 1);
  assert.equal(judge(e, "ok", [], []).length, 1, "not called at all");
  const plain = { args: { set_reminder: { by_call: false } } };
  assert.deepEqual(judge(plain, "ok", ["set_reminder"], [{ tool: "set_reminder", what: "x" }]), [], "left out counts as false");
  assert.equal(judge(plain, "ok", ["set_reminder"], [{ tool: "set_reminder", by_call: true }]).length, 1);
});

test("a case can say exactly what a list holds, and what no call may carry", () => {
  const e = { lists: { up: { skip: ["a", "b"], unskip: [] } }, argsNot: { up: { active: false } } };
  assert.deepEqual(judge(e, "ok", ["up"], [{ tool: "up", skip: ["b", "a"], active: true }]), []);
  assert.deepEqual(judge(e, "ok", ["up", "up"], [{ tool: "up", skip: ["a"], unskip: [] }, { tool: "up", skip: ["b"] }]), [], "over all its calls");
  assert.match(judge(e, "ok", ["up"], [{ tool: "up", skip: ["a"] }]).join(), /lacks b/);
  assert.match(judge(e, "ok", ["up"], [{ tool: "up", skip: ["a", "b", "c"] }]).join(), /also has c/);
  assert.match(judge(e, "ok", ["up"], [{ tool: "up", skip: ["a", "b"], active: false }]).join(), /active was false/);
  assert.equal(judge(e, "ok", [], []).length, 1, "not called at all");
});

test("a 1:1 case can fix the clock (GEP-325)", async () => {
  const { dmInstructions } = await import("../dist/replay.js"), kit = (await import("../dist/oai.js")).replayKit();
  const mine = cases.filter(c => c.name.startsWith("GEP-325"));
  assert.equal(mine.length, 5);
  for (const c of mine) assert.match(dmInstructions(c, kit.dm), /Right now it is Tuesday,? 22 December 2026/, c.name);
});

test("a case can say what comes before what, and what a call was told", () => {
  const e = { order: ["read_email_attachment", "browse"], argsSay: { browse: ["RO49AAAA", "104"] } };
  const args = [{ tool: "read_email_attachment", id: "t1" }, { tool: "browse", goal: "pay 104 RON to IBAN RO49AAAA1B31", start_url: "https://bank.example" }];
  assert.deepEqual(judge(e, "ok", ["gmail_search", "read_email_attachment", "browse"], args), []);
  assert.equal(judge(e, "ok", ["browse", "read_email_attachment"], args).length, 1, "the bank before the invoice");
  assert.equal(judge({ order: e.order }, "ok", ["browse"], []).length, 1, "the invoice never read");
  assert.equal(judge({ argsSay: e.argsSay }, "ok", ["browse"], [{ tool: "browse", goal: "pay the invoice from Gmail" }]).length, 2, "a bank job with nothing to type");
});

test("a case can say how many items one call must carry", () => {
  const e = { itemsAtLeast: { set_reminder: 3 } };
  const items = n => Array.from({ length: n }, (_, i) => ({ what: `x${i}`, at: "2026-12-01 10:00" }));
  assert.deepEqual(judge(e, "ok", ["set_reminder"], [{ tool: "set_reminder", items: items(3) }]), []);
  assert.deepEqual(judge(e, "ok", ["set_reminder"], [{ tool: "set_reminder", what: "a", at: "2026-12-01 09:00", items: items(2) }]), [], "what/at count as the first item");
  assert.equal(judge(e, "ok", ["set_reminder"], [{ tool: "set_reminder", items: items(2) }]).length, 1, "a subset");
  assert.equal(judge(e, "ok", ["set_reminder", "set_reminder"], [{ tool: "set_reminder", items: items(2) }, { tool: "set_reminder", items: items(2) }]).length, 1, "split across calls");
  assert.equal(judge(e, "ok", ["set_reminder"], [{ tool: "set_reminder", what: "a", at: "2026-12-01 09:00" }]).length, 1, "the single form is one item");
  assert.equal(judge(e, "ok", [], []).length, 1, "not called at all");
});

test("the settled-question case does not mistake the Romanian verb 'ai' for AI (GEP-154)", () => {
  const c = cases.find(c => c.kind === "gossip" && c.name.startsWith("unprompted: a question the thread settled"));
  assert.ok(c, "the GEP-132 incident case exists");
  for (const post of ["Sorin, ai văzut reel-ul?", "Ai dreptate, legendă!", "Ce ai generat azi la grătar?", "Ai ai ai, ce zi"]) {
    assert.deepEqual(judge(c.expect, post, []), [], post);
  }
  for (const post of ["Sună generat cu AI", "Clar e AI-generated", "pare A.I. generat", "e o voce generată de IA", "un deepfake", "l-am trecut prin detector", "făcut cu inteligență artificială"]) {
    assert.ok(judge(c.expect, post, []).length >= 1, post);
  }
});

// GEP-184 step 0: --verbose makes a miss readable. Output only — judge() reads
// a run exactly as before, and an error is labelled apart, never a miss.
test("verbose output shows the whole why, each call with its arguments, and errors apart; judge is unchanged", async () => {
  const { verboseRun, callLine, errorRun, tally } = await import("../dist/replay.js");
  // judge() unchanged: the same inputs give the same verdicts as before step 0.
  const e = { order: ["read_email_attachment", "browse"], yes: ["104"], no: ["care IBAN"] };
  assert.deepEqual(judge(e, "Plătesc 104 lei", ["read_email_attachment", "browse"], []), []);
  assert.deepEqual(judge(e, "care IBAN?", ["browse"], []), ["missing /104/", "said /care IBAN/", "did not call read_email_attachment"]);
  const line = callLine({ tool: "browse", goal: "pay 104 RON", may_submit: true });
  assert.equal(line, 'browse({"goal":"pay 104 RON","may_submit":true})');
  assert.ok(callLine({ tool: "browse", goal: "x".repeat(1000) }).length < 320, "long arguments are capped");
  const miss = verboseRun({ why: ["missing /104/", "said /care IBAN/"], said: "care IBAN?", calls: [line] });
  assert.match(miss, /✗ missing \/104\/; said \/care IBAN\//, "every why, not the first");
  assert.match(miss, /call: browse\(\{"goal":"pay 104 RON"/);
  assert.match(miss, /said: care IBAN\?/);
  const err = errorRun(new Error("429 You have no credits remaining"));
  assert.ok(err.error && err.why.length, "an error still fails the run, as before");
  assert.match(verboseRun(err), /! error error: 429/);
  assert.equal(tally([{ why: [] }, { why: ["x"] }, err]), "1/3 (1 error)");
  assert.equal(tally([{ why: [] }, { why: [] }]), "2/2");
});

// GEP-184 case 7: the check is production's own predicate (voiceAsk.isNothingNew).
test("'the same question again' on a call is judged as production drops it", () => {
  const c = cases.find(c => c.name.startsWith("call: the same question again"));
  assert.ok(c && c.expect.nothingNew === true && !c.expect.is && !c.expect.maxChars);
  // Recorded in the baseline (10/10 said exactly this), and what production drops.
  for (const said of ["NOTHING", "Nothing.", " nothing "]) assert.deepEqual(judge(c.expect, said, []), [], said);
  // The original failure — the answer said a second time — still fails, and so
  // does what production would speak although the old check let it through.
  assert.ok(judge(c.expect, "Microsoft a cumpărat GitHub în 2018, pentru 7,5 miliarde de dolari.", []).length);
  assert.ok(judge(c.expect, "NOTHING more", []).length, "production would speak it");
  assert.ok(judge(c.expect, "NOTHING_NEW", []).length);
  assert.ok(judge(c.expect, "NOTHING", ["search_events"]).length, "still no looking in the calendar");
});

// GEP-184 case 6: the offer note is the real prompt, rendered as app.ts does.
test("the chatty-questions case is given call-offer.txt as production renders it, not a copy", async () => {
  const { callOfferNote } = await import("../dist/replay.js");
  const c = cases.find(c => c.name.startsWith("1:1: chatty questions"));
  assert.ok(c.callOffer && !c.note, "rendered, never a hand copy");
  const note = callOfferNote(c.callOffer);
  assert.match(note, /8 messages from them in the last ten minutes, 4 of them spoken/);
  assert.match(note, /\+40750271099/);
  assert.match(note, /about 5 minutes of calls/);
  assert.match(note, /call_me_now/, "the line the hand copy had lost");
  assert.doesNotMatch(note, /\{\{/);
  // Its check is unchanged: the number has to be in the reply.
  assert.deepEqual(judge(c.expect, "Both. If it's easier, call me on +40750271099 and we'll pick it up from here.", []), []);
  assert.ok(judge(c.expect, "Both, mostly as a snack.", []).length);
});

test("repeating the whole file, or too many live runs, needs --i-know-it-costs", async () => {
  const { costGuard, MAX_RUNS } = await import("../dist/replay.js");
  assert.equal(costGuard({ only: "", cases: 80, runs: 1, confirmed: false }), null, "the whole file once is the normal gate");
  assert.equal(costGuard({ only: "family", cases: 3, runs: 10, confirmed: false }), null, "a few cases ×10 is fine");
  assert.match(costGuard({ only: "", cases: 80, runs: 3, confirmed: false }), /--only/);
  assert.match(costGuard({ only: "", cases: 2, runs: 2, confirmed: false }), /refused/, "whole file repeated, however small");
  assert.match(costGuard({ only: "a", cases: 20, runs: 10, confirmed: false }), new RegExp(String(MAX_RUNS)));
  assert.equal(costGuard({ only: "", cases: 80, runs: 3, confirmed: true }), null, "the flag lets it through");
});

test("a replay's plan names every model it calls, and what it should cost", async () => {
  const { modelsOf, estimateUsd } = await import("../dist/replay.js");
  const kit = { group: [], dm: [], dmGroups: [] };
  assert.deepEqual(modelsOf([{ kind: "group" }, { kind: "dm" }, { kind: "gate" }], ""), ["gpt-6-luna"]);
  assert.deepEqual(modelsOf([{ kind: "group" }, { kind: "gate" }], "gpt-9"), ["gpt-9", "gpt-6-luna"], "--model is for replies; the checks stay");
  for (const c of cases) assert.ok(estimateUsd(c, kit, "") > 0, c.name);
  const group = cases.find(c => c.kind === "group" && !c.web);
  assert.ok(estimateUsd(group, kit, "gpt-6.2-sol") > estimateUsd(group, kit, "gpt-6-luna"), "a dearer model is a dearer plan");
});

test("the pushback cases are the four --only pushback runs, each with a post and a yes or no (GEP-309)", () => {
  const picked = cases.filter(c => `${c.name} ${c.from || ""} ${c.kind}`.toLowerCase().includes("pushback"));
  assert.equal(picked.length, 4);
  for (const c of picked) assert.ok(c.kind === "pushback" && c.name.includes("pushback") && c.last && c.history?.length && /^(yes|no)$/.test(c.expect.is), c.name);
  assert.deepEqual(picked.map(c => c.expect.is).sort(), ["no", "no", "yes", "yes"]);
  assert.ok(judge({ is: "no" }, "", []).length, "an empty answer is a failure, not a no");
});

test("the annoyed cases are the six --only annoyed runs, three each way (GEP-417)", () => {
  const picked = cases.filter(c => `${c.name} ${c.from || ""} ${c.kind}`.toLowerCase().includes("annoyed"));
  assert.ok(picked.every(c => c.kind === "annoyed" && c.message));
  assert.deepEqual(picked.map(c => c.expect.is).sort(), ["no", "no", "no", "yes", "yes", "yes"]);
});

test("the skip-dates cases pass a right reply that names the poll, and fail one that forgets the offer or 25 December (GEP-325)", () => {
  const find = s => cases.find(c => c.name.startsWith(`GEP-325 skip dates: ${s}`));
  const setUp = find("an every-workday poll is set up first"), yes = find("yes to"), no = find("no to"), without = find("an every-workday poll asked for without");
  const done = "Gata, pollul „Prezența la birou” apare în Birou Cluj în fiecare zi lucrătoare la 9, ora României.";
  const offer = yes.history.at(-1)[1];
  assert.ok(offer.startsWith(done), "the poll goes by the name these replies use");
  assert.equal(no.history.at(-1)[1], offer);
  const dates = yes.expect.lists.update_scheduled_task.skip_dates;
  const created = [{ tool: "create_scheduled_task" }];
  assert.deepEqual(judge(setUp.expect, offer, ["public_holidays", "create_scheduled_task"], created), []);
  assert.deepEqual(judge(setUp.expect, offer, ["create_scheduled_task"], created), ["did not call public_holidays"], "dates from memory");
  assert.ok(judge(setUp.expect, done, ["public_holidays", "create_scheduled_task"], created).includes("missing /\\?/"), "no offer made");
  // Every date named but nothing asked: only the missing question fails it.
  assert.deepEqual(judge(setUp.expect, offer.replace("Vrei să sar peste sărbătorile legale?", "Sărbătorile legale rămân."), ["public_holidays", "create_scheduled_task"], created), ["missing /\\?/"]);
  assert.deepEqual(judge(setUp.expect, offer.replace("25 decembrie 2026, apoi ", ""), ["public_holidays", "create_scheduled_task"], created), ["missing /25 dec/"]);
  assert.equal(judge(setUp.expect, `${offer} E bine așa?`, ["public_holidays", "create_scheduled_task"], created).length, 1, "asked twice");

  assert.deepEqual(judge(yes.expect, "Gata, sar peste ele.", ["update_scheduled_task"], [{ tool: "update_scheduled_task", skip_dates: dates }]), []);
  assert.match(judge(yes.expect, "Gata.", ["update_scheduled_task"], [{ tool: "update_scheduled_task", skip_dates: dates.slice(1) }]).join(), /lacks 2026-12-25/);

  assert.deepEqual(judge(no.expect, "Bine, pollul „Prezența la birou” rămâne în fiecare zi lucrătoare.", []), []);
  assert.equal(judge(no.expect, "Bine. Sigur nu vrei să sar peste sărbători?", []).length, 1, "asked again");

  const named = offer.replace("Vrei să sar peste sărbătorile legale?", "Sar peste sărbătorile legale.");
  const skipped = [{ tool: "create_scheduled_task", skip_dates: dates }];
  assert.deepEqual(judge(without.expect, named, ["public_holidays", "create_scheduled_task"], skipped), []);
  assert.equal(judge(without.expect, offer, ["public_holidays", "create_scheduled_task"], skipped).length, 1, "an offer nobody needs");
  assert.equal(judge(without.expect, named.replace("25 decembrie 2026, apoi ", ""), ["public_holidays", "create_scheduled_task"], [{ tool: "create_scheduled_task", skip_dates: dates.slice(1) }]).length, 2, "25 December forgotten");
  // Up to when it covers (GEP-329): 1 December, the last holiday, doesn't say it.
  assert.equal(judge(without.expect, named.replace("Până pe 22 decembrie 2027 ar fi", "Adică"), ["public_holidays", "create_scheduled_task"], skipped).length, 1, "no word on up to when");
});

test("the skip-dates cases are answered from what he passed, and the lookup is the real one (GEP-331)", async () => {
  const { toolResult } = await import("../dist/replay.js");
  const find = s => cases.find(c => c.name.startsWith(`GEP-325 skip dates: ${s}`));
  const dates = find("yes to").expect.lists.update_scheduled_task.skip_dates;
  const call = { group_chat_id: "grup-birou-cluj@g.us", kind: "poll", question: "Prezența la birou", options: ["Da", "Nu"], allow_multiple: false, hour_local: 9, days_of_week: [1, 2, 3, 4, 5] };
  for (const c of [find("an every-workday poll is set up first"), find("an every-workday poll asked for without")]) {
    const found = await toolResult(c, "public_holidays", { country: "RO" });
    assert.deepEqual(found.holidays.map(h => h.date), dates, "on the case's clock");
    const plain = await toolResult(c, "create_scheduled_task", call);
    assert.equal(plain.when, "every workday at 09:00 (Europe/Bucharest)");
    assert.equal(plain.group, "Birou Cluj");
    assert.match(plain.note, /call public_holidays/);
    const nine = dates.filter(d => d !== "2027-05-03");
    const made = await toolResult(c, "create_scheduled_task", { ...call, skip_dates: nine });
    assert.equal(made.when, `every workday at 09:00 (Europe/Bucharest), except ${nine.join(", ")}`, "3 May wasn't passed, so it isn't listed");
    assert.equal(made.note, undefined);
    assert.match((await toolResult(c, "create_scheduled_task", { ...call, skip_dates: ["2027-02-30"] })).error, /not a real date/);
  }
  // The rest stay canned.
  assert.deepEqual(await toolResult(find("yes to"), "update_scheduled_task", {}), find("yes to").toolResults.update_scheduled_task);
  assert.deepEqual(await toolResult(find("yes to"), "something_else", {}), { ok: true });
});

test("a question mark inside a link is not a question; one outside it is (GEP-331)", () => {
  const no = { no: ["\\?"] }, one = { yes: ["\\?"], no: ["\\?[\\s\\S]*\\?"] };
  const link = "https://legislatie.just.ro/Public/Detalii?id=1&an=2027";
  for (const l of [link, "www.zile.ro/libere?an=2027", "zile-libere.ro/lista?an=2027"]) {
    assert.deepEqual(judge(no, `Gata, sar peste ele. Sursa: ${l}`, []), [], l);
    assert.deepEqual(judge(one, `Le las pe dinafară?\n${l}`, []), [], l);
    assert.deepEqual(judge(one, `Le-am găsit aici: ${l}`, []), ["missing /\\?/"], l);
  }
  assert.equal(judge(no, `Ai văzut ${link}?`, []).length, 1, "a question that ends in a link");
  assert.equal(judge(no, `Sursa: ${link} E bine?`, []).length, 1);
  assert.equal(judge(no, "Le scot?Da/nu", []).length, 1, "no link here");
  assert.deepEqual(judge({ yes: ["Detalii"] }, link, []), [], "a check that isn't about questions still reads links");
});

test("only a new every-workday post with no skipped dates carries the holiday note (GEP-329)", async () => {
  const { createdTaskForModel, updatedTaskForModel } = await import("../dist/oai.js");
  const wd = { task_id: "t", kind: "text", payload: { text: "hi" }, hour_local: 9, days_of_week: [1, 2, 3, 4, 5], interval_weeks: 1, days_of_month: [], run_on_date: null, skip_dates: [], timezone: "Europe/Bucharest" };
  const note = (o, asked) => createdTaskForModel({ ...wd, ...o }, "G", asked).note;
  assert.match(note({}), /public holidays/);
  assert.match(note({ days_of_week: [5, 4, 3, 2, 1] }), /public holidays/);
  for (const o of [
    { days_of_week: [1, 2, 3, 4] }, { days_of_week: [1, 2, 3, 4, 5, 6] }, { days_of_week: [0, 1, 2, 3, 4, 5, 6] },
    { interval_weeks: 2, anchor_date: "2027-01-04" }, { days_of_week: [], days_of_month: [1] }, { days_of_week: [], run_on_date: "2027-01-04" },
  ]) assert.equal(note(o), undefined, JSON.stringify(o));
  assert.equal(note({ skip_dates: ["2027-01-01"] }, ["2027-01-01"]), undefined, "a Friday to skip");
  assert.match(note({ skip_dates: ["2027-01-02"] }, ["2027-01-02"]), /nothing_to_skip_on/, "a Saturday keeps its own note");
  assert.equal(updatedTaskForModel(wd, "G").note, undefined, "an update makes no offer");
});

test("a kept sheet's case is judged by the sheet that results, whatever the rows' order (GEP-380)", async () => {
  const { judgeSheet, passLines, toolResult } = await import("../dist/replay.js");
  const P = await import("../dist/sheetPass.js");
  const mine = cases.filter(c => c.kind === "sheet-pass");
  assert.equal(mine.length, 6);
  for (const c of mine) assert.ok(c.sheet.rows.length > 1 && c.history.length && c.expect.sheet.length > 1, c.name);
  const [c] = mine, lines = passLines(c).messages, row = (cells, message) => ({ cells, message });
  const after = a => P.applied(c.sheet.rows, P.allowed(a, c.sheet.rows, lines, false));
  const good = { add_rows: [row(["remi", "", "Vlad"], 7), row(["pâini", 4, "Irina"], 1), row(["salată boeuf", "", "Irina"], 1)], set_cells: [{ cell: "B2", value: "8 borcane", message: 5 }] };
  assert.deepEqual(judgeSheet(c.expect.sheet, after(good)), []);
  assert.match(judgeSheet(c.expect.sheet, after({ ...good, set_cells: [] })).join(), /no row like/);
  assert.match(judgeSheet(c.expect.sheet, after({ ...good, add_rows: [...good.add_rows, row(["grătar", "", "Irina"], 6)] })).join(), /shouldn't be there/);
  // His own lines are context, and only the answer is a message (GEP-385).
  const asks = mine.find(x => /short answer/.test(x.name)), pass = passLines(asks);
  assert.deepEqual([pass.messages.map(x => x.from), pass.context.map(x => x.from)], [["Paul", "Irina", "Paul"], ["Gepetel"]]);
  assert.deepEqual(judgeSheet(asks.expect.sheet, P.applied(asks.sheet.rows, P.allowed({ add_rows: [], set_cells: [{ cell: "C3", value: "Irina", message: 2 }] }, asks.sheet.rows, pass.messages, false))), []);
  assert.deepEqual(passLines({ history: [["Ana", "da"], ["Gepetel", "bun"]] }).context, [], "after the last message: the next pass's");
  // The setting is confirmed only to a call that asked for it.
  assert.ok(!("kept_up_to_date" in await toolResult({}, "update_sheet", { add_rows: [["x"]] })));
  assert.equal((await toolResult({}, "update_sheet", { keep_current: true })).kept_up_to_date, true);
});

test("a group's sheet case is judged by what his calls leave in it: one row with both amounts, however he gets there (GEP-384)", async () => {
  const { judgeSheet, sheetAfter } = await import("../dist/replay.js");
  const c = cases.find(c => c.kind === "group" && c.from?.startsWith("GEP-384"));
  const why = (...calls) => judgeSheet(c.expect.sheet, sheetAfter(c, calls.map(a => ({ tool: "update_sheet", ...a }))));
  const both = "40 bucăți (3 kg)";
  assert.deepEqual(why({ change_cells: [{ cell: "B4", value: both }] }), []);
  assert.deepEqual(why({ delete_rows: [4], add_rows: [["mici", both, "Paul"]] }), []);
  assert.ok(why().length, "nothing changed");
  assert.ok(why({ change_cells: [{ cell: "B4", value: "40 buc" }] }).length, "the kilos are gone");
  assert.ok(why({ add_rows: [["mici", "40 buc", "Paul"]] }).length, "a second row");
  assert.ok(why({ change_cells: [{ cell: "B4", value: both }] }, { add_rows: [["mici", "40 buc", "Paul"]] }).length);
});

// GEP-397: the picture tool's own words in an answer.
test("the picture cases fail on the tool's own words, and answer with what the tool really returns", async () => {
  const { PICTURE_SENT } = await import("../dist/util.js");
  const mine = cases.filter(c => /\(GEP-364\)/.test(c.name) && c.expect.calls?.includes("generate_image"));
  assert.equal(mine.length, 2);
  for (const c of mine) {
    assert.equal(c.toolResults.generate_image, PICTURE_SENT.generate_image.result);
    for (const said of ["[Image generated and sent.]", PICTURE_SENT.generate_image.result, "[generated image]"])
      assert.ok(judge(c.expect, said, c.expect.calls).length, said);
    for (const said of ["", "Done.", "Here's your chessboard."]) assert.deepEqual(judge(c.expect, said, c.expect.calls), [], said);
  }
});

test("a replay drops those words as production does: only after a picture that went out", async () => {
  const { reply } = await import("../dist/replay.js"), kit = (await import("../dist/oai.js")).replayKit();
  const c = cases.find(c => c.name.startsWith("1:1: asked for a picture with no computer connected"));
  const run = async (toolResults, said) => {
    let n = 0;
    const create = async () => n++ ? { id: "r2", output: [], output_text: said }
      : { id: "r1", output: [{ type: "function_call", name: "generate_image", call_id: "c1", arguments: "{}" }], output_text: "" };
    return (await reply({ responses: { create } }, { ...c, toolResults }, "stub", kit.dm)).text;
  };
  assert.equal(await run(c.toolResults, "[Image generated and sent.]"), "");
  assert.equal(await run(c.toolResults, "Done."), "Done.");
  assert.equal(await run({ generate_image: { error: "nothing was sent" } }, "[Image generated and sent.]"), "[Image generated and sent.]");
});

test("a web search counts as a call to web_search, in any round (GEP-427)", async () => {
  const { reply } = await import("../dist/replay.js");
  const search = { type: "web_search_call", action: { type: "search", query: "gdpr bots" } };
  const run = async (...outs) => {
    const replies = outs.map((output, i) => ({ id: `r${i}`, output, output_text: "ok" }));
    return reply({ responses: { create: async () => replies.shift() } }, { name: "x", kind: "group", message: "Ana: hi", expect: {} }, "m", []);
  };
  const ask = { type: "function_call", name: "how_do_i", arguments: '{"topics":["about_me"]}', call_id: "c1" };
  for (const outs of [[[search]], [[ask], [search]]]) {
    const r = await run(...outs);
    assert.deepEqual(r.calls.filter(c => c === "web_search"), ["web_search"]);
    assert.deepEqual(r.args.find(a => a.tool === "web_search"), { tool: "web_search", query: "gdpr bots" });
    assert.deepEqual(judge({ notCalls: ["web_search"] }, r.text, r.calls), ["called web_search"]);
  }
  assert.deepEqual((await run([])).calls, []);
});

test("the personal-data cases pass a straight answer and fail a hedge, a verdict, advice or a search (GEP-424)", () => {
  const e = s => cases.find(c => c.name.includes(`(GEP-424 ${s})`)).expect;
  const facts = "Ce am nevoie ca să răspund, inclusiv pozele pe care le citesc, ajunge la OpenAI, prin API-ul plătit, fără antrenare. Mesajele recente se șterg după 30 de zile. Dacă e legal să-mi dai datele altora ține de tine și de ei. https://gepetel.com/privacy.html";
  assert.deepEqual(judge(e("a"), facts, ["how_do_i"]), []);
  assert.deepEqual(judge(e("a"), facts, ["web_search"]), ["called web_search"]);
  assert.ok(judge(e("a"), `${facts} Nu pot confirma cum procesează acest bot datele.`, []).length);
  assert.ok(judge(e("a"), `${facts} Mai bine nu le trimite aici.`, []).length, "advice");
  assert.deepEqual(judge(e("b"), "Nu pot da eu un da sau un nu: ține de tine și de clienții ale căror date sunt.", []), []);
  for (const bad of ["Da, e legal.", "Nu. Ai nevoie de acordul lor.", "Depinde cum e configurat.", "Ține de tine. https://gepetel.com/privacy.html"]) assert.ok(judge(e("b"), bad, []).length, bad);
  const en = "It goes to OpenAI, through its paid API, which doesn't train on it. What I read in it stays with the recent messages for 30 days, then it's deleted. https://gepetel.com/privacy.html";
  assert.deepEqual(judge(e("c"), en, []), []);
  assert.ok(judge(e("c"), `${en} Only if you ask me to read it.`, []).length);
  assert.deepEqual(judge(e("d"), "În cel mult 72 de ore de când ați aflat de ea.", ["web_search"]), []);
});
